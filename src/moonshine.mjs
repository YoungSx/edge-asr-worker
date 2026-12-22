import { ort, initializeRuntime } from './runtime.mjs';
import { loadSession } from './model-assets.mjs';
import { parseMoonshineTokenizer, decodeMoonshineTokens } from './moonshine-tokenizer.mjs';
import { selectedLogProbability } from './probability.mjs';
import { ApiError } from './errors.mjs';
import { WasmFloatBuffer } from './wasm-tensor.mjs';

const dispose = (values) => {
  for (const value of Object.values(values)) value.dispose();
};
const float = (data, dims) => new ort.Tensor('float32', data, dims);
const integer = (data, dims) => new ort.Tensor('int64', BigInt64Array.from(data, BigInt), dims);
const BLOCK_SAMPLES = 3200;
const DECODE_FRAMES = 40;
const UNSTABLE_TOKENS = 4;

async function readAsset(assets, entry, signal) {
  const response = await assets.fetch('https://assets.internal' + entry.path, { signal });
  if (!response.ok) throw new Error('Moonshine metadata asset unavailable');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length !== entry.bytes) throw new Error('Moonshine metadata asset truncated');
  return bytes;
}

export async function initializeMoonshine(env, manifest) {
  await initializeRuntime();
  const sessions = {};
  let weights = {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Model asset load timed out')), 15000);
  try {
    const config = JSON.parse(
      new TextDecoder().decode(await readAsset(env.ASSETS, manifest.config, controller.signal)),
    );
    if (
      config.depth !== 6 ||
      config.encoder_dim !== 320 ||
      config.decoder_dim !== 320 ||
      config.nheads !== 8 ||
      config.head_dim !== 40 ||
      config.total_lookahead !== 16 ||
      ![12288, 32768].includes(config.vocab_size)
    )
      throw new Error('Unsupported Moonshine streaming geometry');
    const tokens = parseMoonshineTokenizer(
      await readAsset(env.ASSETS, manifest.tokenizer, controller.signal),
      config.vocab_size,
    );
    // Dequantize the small frontend once, then release its model/session.
    const weightSession = await loadSession(
      env.ASSETS,
      manifest.models['frontend-weights'],
      controller.signal,
    );
    try {
      const fetches = {};
      try {
        for (const meta of weightSession.outputMetadata) {
          const buffer = new WasmFloatBuffer(meta.shape.reduce((n, d) => n * d, 1));
          weights[meta.name] = { buffer, dims: meta.shape };
        }
        for (const [name, weight] of Object.entries(weights))
          fetches[name] = weight.buffer.tensor(weight.dims);
        await weightSession.run({}, fetches);
      } finally {
        dispose(fetches);
      }
    } finally {
      await weightSession.release();
    }
    for (const role of ['frontend-model', 'encoder', 'adapter', 'cross_kv', 'decoder_kv'])
      sessions[role] = await loadSession(env.ASSETS, manifest.models[role], controller.signal);
    for (const meta of sessions['frontend-model'].inputMetadata)
      if (
        !(meta.name in config.frontend_state_shapes) &&
        meta.name !== 'audio_chunk' &&
        !weights[meta.name]
      )
        throw new Error('Moonshine frontend weight input is missing');
    return {
      ...sessions,
      weights,
      config,
      tokens,
      family: 'moonshine',
      modelId: manifest.id,
      language: manifest.language,
      createDecoder(options, signal) {
        return new MoonshineDecoder(this, options, signal);
      },
      async release() {
        for (const weight of Object.values(weights)) weight.buffer.release();
        weights = {};
        this.weights = {};
        this.tokens = [];
        await Promise.allSettled(Object.values(sessions).map((session) => session.release()));
      },
    };
  } catch (error) {
    for (const weight of Object.values(weights)) weight.buffer.release();
    await Promise.allSettled(Object.values(sessions).map((session) => session.release()));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export class MoonshineDecoder {
  constructor(engine, options = {}, signal) {
    this.engine = engine;
    this.signal = signal;
    this.recordProbabilities = options.includeLogprobs || options.format === 'verbose_json';
    this.deferDecoding = !!options.deferDecoding;
    this.maxSamples = 10 * 16000;
    this.samples = 0;
    this.pending = new Float32Array();
    this.features = new Float32Array();
    this.featureOffset = 0;
    this.featureCount = 0;
    this.encodedFrames = 0;
    this.nextDecode = DECODE_FRAMES;
    this.buffers = [];
    const allocate = (elements) => {
      const buffer = new WasmFloatBuffer(elements);
      this.buffers.push(buffer);
      return buffer;
    };
    try {
      this.memory = allocate(this.maxSamples);
      this.logitsBuffer = allocate(8 * engine.config.vocab_size);
    } catch (error) {
      for (const buffer of this.buffers) buffer.release();
      throw error;
    }
    this.states = {};
    this.history = [-1, engine.config.bos_id];
    this.draft = [];
    this.words = [];
    this.logprobs = [];
    this.chunks = 0;
    this.hasSpeech = false;
    this.disposed = false;
    this.final = false;
    for (const meta of engine['frontend-model'].inputMetadata) {
      const dims = engine.config.frontend_state_shapes[meta.name];
      if (!dims) continue;
      this.states[meta.name] = new ort.Tensor(
        meta.type,
        meta.type === 'int64'
          ? new BigInt64Array(dims.reduce((a, b) => a * b, 1))
          : new Float32Array(dims.reduce((a, b) => a * b, 1)),
        dims,
      );
    }
  }
  get text() {
    return decodeMoonshineTokens(this.engine.tokens, this.history.slice(2), this.final);
  }

  async frontend(samples) {
    const audio = float(samples, [1, samples.length]);
    const weights = Object.fromEntries(
      Object.entries(this.engine.weights).map(([name, weight]) => [
        name,
        weight.buffer.tensor(weight.dims),
      ]),
    );
    let output;
    try {
      output = await this.engine['frontend-model'].run({
        audio_chunk: audio,
        ...this.states,
        ...weights,
      });
    } finally {
      audio.dispose();
      dispose(weights);
    }
    try {
      const joined = new Float32Array(this.features.length + output.features.data.length);
      joined.set(this.features);
      joined.set(output.features.data, this.features.length);
      this.features = joined;
      this.featureCount += output.features.dims[1];
      for (const name of Object.keys(this.states)) {
        this.states[name].dispose();
        this.states[name] = output[name + '_out'];
        delete output[name + '_out'];
      }
    } finally {
      dispose(output);
    }
  }

  async encode(final) {
    const stable = final
      ? this.featureCount
      : Math.max(0, this.featureCount - this.engine.config.total_lookahead);
    const count = stable - this.encodedFrames;
    if (count <= 0) return;
    const window = Math.max(0, this.encodedFrames - 16 * this.engine.config.depth);
    const features = float(this.features.subarray((window - this.featureOffset) * 320), [
      1,
      this.featureCount - window,
      320,
    ]);
    let encoded;
    try {
      encoded = await this.engine.encoder.run({ features });
    } finally {
      features.dispose();
    }
    const begin = (this.encodedFrames - window) * 320;
    const slice = float(encoded.encoded.data.slice(begin, begin + count * 320), [1, count, 320]);
    dispose(encoded);
    const position = integer([this.encodedFrames], [1]);
    let adapted;
    try {
      adapted = await this.engine.adapter.run({ encoded: slice, pos_offset: position });
    } finally {
      slice.dispose();
      position.dispose();
    }
    try {
      this.memory
        .view(adapted.memory.data.length, this.encodedFrames * 320)
        .set(adapted.memory.data);
    } finally {
      dispose(adapted);
    }
    this.encodedFrames = stable;
    // Retain only the encoder's required left context and outstanding lookahead.
    const retain = Math.max(0, stable - 16 * this.engine.config.depth);
    this.features = this.features.slice((retain - this.featureOffset) * 320);
    this.featureOffset = retain;
    this.chunks++;
  }

  async generate(final) {
    if (!this.hasSpeech || !this.encodedFrames) return;
    const limit = Math.min(160, Math.floor((this.samples / 16000) * 6.5) + 2);
    const temporary = [];
    const allocate = (elements) => {
      const buffer = new WasmFloatBuffer(elements);
      temporary.push(buffer);
      return buffer;
    };
    try {
      this.crossBuffers = [
        allocate(6 * 8 * this.encodedFrames * 40),
        allocate(6 * 8 * this.encodedFrames * 40),
      ];
      this.selfBuffers = Array.from({ length: 2 }, () => [
        allocate(6 * 8 * (limit + 2) * 40),
        allocate(6 * 8 * (limit + 2) * 40),
      ]);
      const memory = this.memory.tensor([1, this.encodedFrames, 320]);
      let cross;
      const crossShape = [6, 1, 8, this.encodedFrames, 40];
      const crossFetches = {
        k_cross: this.crossBuffers[0].tensor(crossShape),
        v_cross: this.crossBuffers[1].tensor(crossShape),
      };
      try {
        cross = await this.engine.cross_kv.run({ memory }, crossFetches);
      } catch (error) {
        dispose(crossFetches);
        throw error;
      } finally {
        memory.dispose();
      }
      let cacheLength = 0,
        active = 0;
      const step = async (ids) => {
        this.signal?.throwIfAborted();
        const token = integer(ids, [1, ids.length]);
        const self = {
          k_self: this.selfBuffers[active][0].tensor([6, 1, 8, cacheLength, 40]),
          v_self: this.selfBuffers[active][1].tensor([6, 1, 8, cacheLength, 40]),
        };
        const outputShape = [6, 1, 8, cacheLength + ids.length, 40];
        const fetches = {
          logits: this.logitsBuffer.tensor([1, ids.length, this.engine.config.vocab_size]),
          out_k_self: this.selfBuffers[1 - active][0].tensor(outputShape),
          out_v_self: this.selfBuffers[1 - active][1].tensor(outputShape),
        };
        let result;
        const currentCross = {
          out_k_cross: this.crossBuffers[0].tensor(crossShape),
          out_v_cross: this.crossBuffers[1].tensor(crossShape),
        };
        try {
          result = await this.engine.decoder_kv.run({ token, ...self, ...currentCross }, fetches);
        } finally {
          token.dispose();
          dispose(self);
          dispose(currentCross);
          dispose(fetches);
        }
        cacheLength += ids.length;
        active = 1 - active;
        const logits = this.logitsBuffer.view(
          this.engine.config.vocab_size,
          (ids.length - 1) * this.engine.config.vocab_size,
        );
        return logits;
      };
      try {
        const committed = this.history.slice(2);
        const prefix = [this.engine.config.bos_id, ...committed];
        let logits;
        for (let at = 0; at < prefix.length; at += 8) logits = await step(prefix.slice(at, at + 8));
        const ids = [...committed],
          scores = [];
        let eos = false;
        while (ids.length < limit) {
          let best = 0;
          for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
          if (best === this.engine.config.eos_id) {
            eos = true;
            break;
          }
          if (best < 3) break;
          ids.push(best);
          scores.push(this.recordProbabilities ? selectedLogProbability(logits, best) : undefined);
          logits = await step([best]);
          if (ids.length % 8 === 0) {
            // Let transport, cancellation and GC run during a long file decode.
            await new Promise((resolve) => setTimeout(resolve, 0));
            this.signal?.throwIfAborted();
          }
        }
        if (!eos && ids.length === limit) {
          let best = 0;
          for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
          eos = best === this.engine.config.eos_id;
        }
        if (final && !eos)
          throw new ApiError(
            422,
            'Moonshine did not finish within its bounded token budget.',
            'inference_limit',
          );
        let keep = ids.length;
        if (!final) {
          let shared = 0;
          while (
            shared < ids.length &&
            shared < this.draft.length &&
            ids[shared] === this.draft[shared]
          )
            shared++;
          keep = Math.max(committed.length, Math.min(shared, ids.length - UNSTABLE_TOKENS));
        }
        const textDecoder = new TextDecoder();
        // Replay committed bytes so a byte-fallback token crossing this update's
        // boundary is decoded without emitting a replacement character.
        for (const id of committed) textDecoder.decode(this.engine.tokens[id], { stream: true });
        for (let i = committed.length; i < keep; i++) {
          const id = ids[i],
            bytes = this.engine.tokens[id];
          const word = textDecoder.decode(bytes, { stream: true }).replaceAll('▁', ' ');
          const time = Math.max(0, this.samples / 16000 - 0.02);
          this.history.push(id);
          this.words.push({ word, start: time, end: time + 0.02 });
          if (this.recordProbabilities)
            this.logprobs.push({
              token: new TextDecoder().decode(bytes).replaceAll('▁', ' '),
              bytes: [...bytes],
              logprob: scores[i - committed.length],
            });
        }
        this.draft = ids;
      } finally {
        dispose(cross);
      }
    } finally {
      for (const buffer of temporary) buffer.release();
      this.crossBuffers = [];
      this.selfBuffers = [];
    }
  }

  async push(samples, final = false) {
    if (this.disposed || this.final) throw new Error('Decoder is closed.');
    this.signal?.throwIfAborted();
    if (this.samples + samples.length > this.maxSamples)
      throw new Error('Moonshine segment exceeds its memory bound');
    this.samples += samples.length;
    for (const sample of samples)
      if (Math.abs(sample) > 0.002) {
        this.hasSpeech = true;
        break;
      }
    const joined = new Float32Array(this.pending.length + samples.length);
    joined.set(this.pending);
    joined.set(samples, this.pending.length);
    this.pending = joined;
    let at = 0;
    while (at + BLOCK_SAMPLES <= this.pending.length) {
      this.signal?.throwIfAborted();
      await this.frontend(this.pending.subarray(at, at + BLOCK_SAMPLES));
      if (this.featureCount - this.engine.config.total_lookahead >= this.nextDecode) {
        await this.encode(false);
        if (!this.deferDecoding) await this.generate(false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        this.signal?.throwIfAborted();
        this.nextDecode += DECODE_FRAMES;
      }
      at += BLOCK_SAMPLES;
    }
    this.pending = this.pending.slice(at);
    if (final) {
      if (this.pending.length) {
        const padded = new Float32Array(Math.ceil(this.pending.length / 640) * 640);
        padded.set(this.pending);
        await this.frontend(padded);
        this.pending = new Float32Array();
      }
      await this.encode(true);
      await this.generate(true);
      this.final = true;
    }
    return this.text;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    dispose(this.states);
    this.states = {};
    this.pending = new Float32Array();
    this.features = new Float32Array();
    for (const buffer of this.buffers) buffer.release();
    this.buffers = [];
    this.draft = [];
    this.engine = undefined;
  }
}
