import manifest from '../config/model.json';
import { fbank } from './fbank.mjs';
import { ort, initializeRuntime, wasmMemoryBytes } from './runtime.mjs';
import { loadSession, modelLoadMaxChunkBytes } from './model-assets.mjs';

let enginePromise;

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
    return { ...sessions, tokens };
  } catch (error) {
    for (const session of Object.values(sessions)) await session.release();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function getEngine(env) {
  if (!enginePromise) {
    enginePromise = initialize(env);
    void enginePromise.catch(() => {
      enginePromise = undefined;
    });
  }
  return enginePromise;
}

function dispose(tensors) {
  for (const tensor of Object.values(tensors)) tensor.dispose();
}
const float = (data, dims) => new ort.Tensor('float32', data, dims);
const integers = (values) =>
  new ort.Tensor('int64', BigInt64Array.from(values, BigInt), [1, values.length]);

export async function transcribe(engine, samples, signal) {
  const features = fbank(samples);
  const states = {};
  for (const meta of engine.encoder.inputMetadata) {
    if (meta.name === 'x') continue;
    const dims = meta.shape.map((d) => (typeof d === 'number' ? d : 1)),
      size = dims.reduce((a, b) => a * b, 1);
    states[meta.name] = new ort.Tensor(
      meta.type,
      meta.type === 'int64' ? new BigInt64Array(size) : new Float32Array(size),
      dims,
    );
  }
  const history = [-1, 0];
  let decoded,
    chunks = 0;
  const updateDecoder = async () => {
    const y = integers(history.slice(-2));
    try {
      const output = await engine.decoder.run({ y });
      decoded?.dispose();
      decoded = output.decoder_out;
    } finally {
      y.dispose();
    }
  };
  try {
    await updateDecoder();
    for (let start = 0; start + 39 <= features.frames; start += 32) {
      signal?.throwIfAborted();
      const x = float(features.data.slice(start * 80, (start + 39) * 80), [1, 39, 80]);
      let output;
      try {
        output = await engine.encoder.run({ x, ...states });
      } finally {
        x.dispose();
      }
      chunks++;
      for (const name of Object.keys(states)) {
        states[name].dispose();
        states[name] = output['new_' + name];
      }
      const encoded = output.encoder_out;
      try {
        for (let t = 0; t < encoded.dims[1]; t++) {
          const encoder_out = float(encoded.data.slice(t * 320, (t + 1) * 320), [1, 320]);
          let joined;
          try {
            joined = await engine.joiner.run({ encoder_out, decoder_out: decoded });
          } finally {
            encoder_out.dispose();
          }
          let best = 0;
          try {
            const logits = joined.logit.data;
            for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
          } finally {
            dispose(joined);
          }
          if (best !== 0 && best !== 2) {
            history.push(best);
            await updateDecoder();
          }
        }
      } finally {
        encoded.dispose();
      }
    }
    return {
      text: history
        .slice(2)
        .map((t) => engine.tokens[t])
        .join('')
        .replaceAll('▁', ' ')
        .trim(),
      tokenIds: history.slice(2),
      chunks,
      featureFrames: features.frames,
      wasmBytes: wasmMemoryBytes(),
      maxAssetChunkBytes: modelLoadMaxChunkBytes(),
    };
  } finally {
    dispose(states);
    decoded?.dispose();
  }
}
