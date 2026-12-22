import manifest from '../models/runtime-manifest.json';
import moonshineManifest from '../models/moonshine-manifest.json';
import { StreamingFbank } from './fbank.mjs';
import { HotwordBias, punctuate } from './text.mjs';
import { VoiceActivityDetector } from './vad.mjs';
import { selectedLogProbability } from './probability.mjs';
import { ort, initializeRuntime, wasmMemoryBytes } from './runtime.mjs';
import { loadSession, modelLoadMaxChunkBytes } from './model-assets.mjs';
import { initializeMoonshine } from './moonshine.mjs';
import { resolveModel } from './capabilities.mjs';

let enginePromise;
let engineId;

async function initialize(env) {
  await initializeRuntime();
  const sessions = {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Model asset load timed out')), 15000);
  try {
    for (const role of ['encoder', 'decoder', 'joiner'])
      sessions[role] = await loadSession(env.ASSETS, manifest.models[role], controller.signal);
    const response = await env.ASSETS.fetch('https://assets.internal/tokens.txt', {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('Tokens asset unavailable');
    const tokens = [];
    for (const line of (await response.text()).trim().split('\n')) {
      const match = line.trim().match(/^(.*)\s+(\d+)$/);
      // The last two entries are lexicon disambiguation symbols, outside logits.
      if (match && Number(match[2]) < 5537) tokens[Number(match[2])] = match[1];
    }
    if (tokens.length !== 5537 || Array.from(tokens).some((token) => typeof token !== 'string'))
      throw new Error('Unexpected vocabulary');
    return {
      ...sessions,
      tokens,
      family: 'zipformer',
      modelId: 'zipformer-zh',
      language: 'zh',
      async release() {
        await Promise.allSettled(Object.values(sessions).map((session) => session.release()));
        this.tokens = [];
      },
    };
  } catch (error) {
    // Direct ORT models retain their backing allocation until session release.
    // A failed later load must not strand earlier sessions before a retry.
    await Promise.allSettled(Object.values(sessions).map((session) => session.release()));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function getEngine(env, id = 'zipformer-zh') {
  resolveModel(id);
  if (enginePromise && engineId !== id) {
    // The isolate-level active guard prevents a second request during a switch.
    const previous = await enginePromise;
    await previous.release();
    enginePromise = undefined;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!enginePromise) {
    engineId = id;
    enginePromise =
      id === 'zipformer-zh' ? initialize(env) : initializeMoonshine(env, moonshineManifest[id]);
    void enginePromise.catch(() => {
      enginePromise = undefined;
    });
  }
  return enginePromise;
}

const createDecoder = (engine, options, signal) =>
  engine.createDecoder
    ? engine.createDecoder(options, signal)
    : new StreamingDecoder(engine, options, signal);

function dispose(tensors) {
  for (const tensor of Object.values(tensors)) tensor.dispose();
}
const float = (data, dims) => new ort.Tensor('float32', data, dims);
const integers = (values) =>
  new ort.Tensor('int64', BigInt64Array.from(values, BigInt), [1, values.length]);

export class StreamingDecoder {
  constructor(engine, options = {}, signal) {
    this.engine = engine;
    this.signal = signal;
    this.features = new StreamingFbank();
    this.states = {};
    this.history = [-1, 0];
    this.words = [];
    this.logprobs = [];
    this.recordProbabilities = options.includeLogprobs || options.format === 'verbose_json';
    this.pending = new Float32Array();
    this.chunks = 0;
    this.disposed = false;
    this.bias = new HotwordBias(
      engine.tokens,
      options.hotwords,
      options.hotwordScore,
      options.vocabularyParam,
    );
    for (const meta of engine.encoder.inputMetadata) {
      if (meta.name === 'x') continue;
      const dims = meta.shape.map((d) => (typeof d === 'number' ? d : 1)),
        size = dims.reduce((a, b) => a * b, 1);
      this.states[meta.name] = new ort.Tensor(
        meta.type,
        meta.type === 'int64' ? new BigInt64Array(size) : new Float32Array(size),
        dims,
      );
    }
  }
  async updateDecoder() {
    const y = integers(this.history.slice(-2));
    try {
      const output = await this.engine.decoder.run({ y });
      this.decoded?.dispose();
      this.decoded = output.decoder_out;
    } finally {
      y.dispose();
    }
  }
  get text() {
    return this.history
      .slice(2)
      .map((t) => this.engine.tokens[t])
      .join('')
      .replaceAll('▁', ' ')
      .trim();
  }
  async push(samples, final = false) {
    if (this.disposed) throw new Error('Decoder is closed.');
    this.signal?.throwIfAborted();
    const features = this.features.push(samples, final).data;
    const joined = new Float32Array(this.pending.length + features.length);
    joined.set(this.pending);
    joined.set(features, this.pending.length);
    this.pending = joined;
    if (!this.decoded) await this.updateDecoder();
    let start = 0;
    while (start + 39 * 80 <= this.pending.length) {
      this.signal?.throwIfAborted();
      const x = float(this.pending.slice(start, start + 39 * 80), [1, 39, 80]);
      let output;
      try {
        output = await this.engine.encoder.run({ x, ...this.states });
      } finally {
        x.dispose();
      }
      for (const name of Object.keys(this.states)) {
        this.states[name].dispose();
        this.states[name] = output['new_' + name];
      }
      const encoded = output.encoder_out;
      try {
        for (let t = 0; t < encoded.dims[1]; t++) {
          this.signal?.throwIfAborted();
          const encoder_out = float(encoded.data.slice(t * 320, (t + 1) * 320), [1, 320]);
          let joined;
          try {
            joined = await this.engine.joiner.run({ encoder_out, decoder_out: this.decoded });
          } finally {
            encoder_out.dispose();
          }
          let best = 0;
          let logprob;
          try {
            const logits = joined.logit.data,
              biases = this.bias.phrases.length ? this.bias.next(this.history.slice(2)) : null;
            if (biases) {
              for (let i = 1; i < logits.length; i++)
                if (logits[i] + (biases.get(i) ?? 0) > logits[best] + (biases.get(best) ?? 0))
                  best = i;
            } else {
              for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
            }
            if (this.recordProbabilities && best !== 0 && best !== 2)
              logprob = selectedLogProbability(logits, best);
          } finally {
            dispose(joined);
          }
          if (best !== 0 && best !== 2) {
            this.history.push(best);
            if (this.recordProbabilities) {
              const token = this.engine.tokens[best].replaceAll('▁', ' ');
              this.logprobs.push({ token, bytes: [...new TextEncoder().encode(token)], logprob });
            }
            const start = this.chunks * 0.32 + t * 0.04;
            this.words.push({
              word: this.engine.tokens[best].replaceAll('▁', ' '),
              start,
              end: start + 0.04,
            });
            await this.updateDecoder();
          }
        }
      } finally {
        encoded.dispose();
      }
      this.chunks++;
      start += 32 * 80;
    }
    this.pending = this.pending.slice(start);
    return this.text;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    dispose(this.states);
    this.states = {};
    this.decoded?.dispose();
    this.decoded = undefined;
    this.pending = new Float32Array();
    this.features.samples = new Float32Array();
  }
}

export class StreamingTranscriber {
  constructor(engine, options = {}, signal) {
    this.engine = engine;
    this.options = options;
    this.signal = signal;
    this.total = 0;
    this.chunks = 0;
    this.segments = [];
    this.tokenIds = [];
    this.logprobs = [];
    this.detector = new VoiceActivityDetector(options.vadConfig);
    this.preRoll = [];
    this.pending = new Float32Array();
    this.offset = 0;
    this.done = false;
    if (!options.vad) this.decoder = createDecoder(engine, options, signal);
  }
  partial() {
    return [...this.segments.map((s) => s.text), this.decoder?.text ?? '']
      .filter(Boolean)
      .join(this.engine.language === 'en' ? ' ' : '');
  }
  probabilities() {
    return [...this.logprobs, ...(this.decoder?.logprobs ?? [])];
  }
  async finishSegment(end, events) {
    if (!this.decoder) return;
    await this.decoder.push(new Float32Array(), true);
    const duration = this.total / 16000;
    const words = this.decoder.words.map((w) => ({
      ...w,
      start: Math.min(duration, this.offset + w.start),
      end: Math.min(duration, this.offset + w.end),
    }));
    let text = this.decoder.text;
    if (this.options.punctuation) text = punctuate(text, this.engine.language);
    const segment = {
      id: this.segments.length,
      start: this.offset,
      end: Math.min(duration, end),
      text,
      words,
      tokens: this.decoder.history.slice(2),
      seek: Math.round(this.offset * 100),
      temperature: 0,
      ...(this.options.includeLogprobs ? { logprobs: [...this.decoder.logprobs] } : {}),
      ...(this.decoder.logprobs.length
        ? {
            avg_logprob:
              this.decoder.logprobs.reduce((n, p) => n + p.logprob, 0) /
              this.decoder.logprobs.length,
          }
        : {}),
    };
    this.logprobs.push(...this.decoder.logprobs);
    this.tokenIds.push(...this.decoder.history.slice(2));
    this.chunks += this.decoder.chunks;
    this.decoder.dispose();
    this.decoder = undefined;
    if (text) {
      this.segments.push(segment);
      events.push({ type: 'transcription.segment', ...segment });
    }
  }
  async feed(samples, end, events) {
    let at = 0;
    while (at < samples.length) {
      if (!this.decoder) {
        this.offset = end - (samples.length - at) / 16000;
        this.decoder = createDecoder(this.engine, this.options, this.signal);
      }
      const remaining =
        this.decoder.maxSamples === undefined
          ? samples.length - at
          : this.decoder.maxSamples - this.decoder.samples;
      const count = Math.min(samples.length - at, remaining);
      await this.decoder.push(samples.subarray(at, at + count));
      at += count;
      if (
        this.decoder.maxSamples !== undefined &&
        this.decoder.samples === this.decoder.maxSamples
      ) {
        const boundary = end - (samples.length - at) / 16000;
        await this.finishSegment(boundary, events);
        this.offset = boundary;
        this.decoder = createDecoder(this.engine, this.options, this.signal);
      }
    }
  }
  async push(samples, final = false) {
    if (this.done) throw new Error('Transcription is already finished.');
    this.signal?.throwIfAborted();
    const events = [];
    const before = this.partial();
    this.total += samples.length;
    if (!this.options.vad) await this.feed(samples, this.total / 16000, events);
    else {
      const joined = new Float32Array(this.pending.length + samples.length);
      joined.set(this.pending);
      joined.set(samples, this.pending.length);
      this.pending = joined;
      let at = 0;
      while (at + 320 <= this.pending.length || (final && at < this.pending.length)) {
        const frame = this.pending.slice(at, at + 320);
        at += frame.length;
        const end = (this.total - this.pending.length + at) / 16000;
        const decision = this.detector.push(frame);
        if (!this.decoder) {
          this.preRoll.push(frame);
          const keep = this.options.vadConfig
            ? Math.ceil(this.options.vadConfig.prefix_padding_ms / 20) + 2
            : 10;
          if (this.preRoll.length > keep) this.preRoll.shift();
          if (decision.start) {
            this.offset = end - this.preRoll.reduce((n, f) => n + f.length, 0) / 16000;
            this.decoder = createDecoder(this.engine, this.options, this.signal);
            const length = this.preRoll.reduce((n, f) => n + f.length, 0);
            let elapsed = 0;
            for (const f of this.preRoll) {
              elapsed += f.length;
              await this.feed(f, end - (length - elapsed) / 16000, events);
            }
            this.preRoll = [];
            events.push({ type: 'speech.started', start: this.offset });
          }
        } else await this.feed(frame, end, events);
        if (this.decoder && decision.end) {
          await this.finishSegment(end, events);
          this.detector.active = false;
          this.detector.speech = 0;
          events.push({ type: 'speech.stopped', end });
        }
      }
      this.pending = this.pending.slice(at);
    }
    if (this.partial() !== before)
      events.push({
        type: 'transcription.partial',
        text: this.partial(),
        ...(this.options.includeLogprobs ? { logprobs: this.probabilities() } : {}),
      });
    if (final) {
      await this.finishSegment(this.total / 16000, events);
      this.done = true;
      events.push({ type: 'transcription.done', ...this.result() });
    }
    return events;
  }
  result() {
    return {
      text: this.segments.map((s) => s.text).join(this.engine.language === 'en' ? ' ' : ''),
      language: this.engine.language ?? 'zh',
      timestampKind: this.engine.family === 'moonshine' ? 'token_commit' : 'token_emission',
      logprobKind:
        this.engine.family === 'moonshine'
          ? 'autoregressive_conditional'
          : 'greedy_alignment_conditional',
      segments: this.segments,
      duration: this.total / 16000,
      usage: { type: 'duration', seconds: Math.ceil(this.total / 16000) },
      ...(this.options.includeLogprobs ? { logprobs: this.probabilities() } : {}),
      punctuation: !!this.options.punctuation,
      chunks: this.chunks + (this.decoder?.chunks ?? 0),
      wasmBytes: wasmMemoryBytes(),
      maxAssetChunkBytes: modelLoadMaxChunkBytes(),
    };
  }
  dispose() {
    this.decoder?.dispose();
    this.decoder = undefined;
    this.pending = new Float32Array();
    this.preRoll = [];
    this.done = true;
    this.engine = undefined;
  }
}
export async function transcribe(engine, samples, signal, options = {}) {
  const stream = new StreamingTranscriber(engine, { ...options, deferDecoding: true }, signal);
  try {
    for (let at = 0; at < samples.length; at += 3200)
      await stream.push(samples.subarray(at, at + 3200));
    await stream.push(new Float32Array(), true);
    return { ...stream.result(), tokenIds: stream.tokenIds };
  } finally {
    stream.dispose();
  }
}
