import manifest from '../research/whisper-assets/whisper-manifest.json';
import { ApiError } from './errors.mjs';
import { WHISPER_MAX_AUDIO_SECONDS } from './capabilities.mjs';
import { getRuntime, initializeRuntime, ort, wasmMemoryBytes } from './runtime.mjs';
import { loadSession, modelLoadMaxChunkBytes } from './model-assets.mjs';
import { WasmFloatBuffer } from './wasm-tensor.mjs';
import { whisperFeatures } from './whisper-features.mjs';

const maxSamples = WHISPER_MAX_AUDIO_SECONDS * 16000;

async function asset(assets, path, signal) {
  const response = await assets.fetch('https://assets.internal' + path, { signal });
  if (!response.ok) throw new Error('Whisper model asset is unavailable');
  return response;
}

async function loadProjection(assets, entry, pointer, signal) {
  let offset = 0,
    sinceYield = 0,
    maxChunkBytes = 0;
  for (const part of entry.parts) {
    const response = await asset(assets, part.path, signal);
    let partBytes = 0;
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      partBytes += chunk.byteLength;
      if (partBytes > part.bytes || offset + chunk.byteLength > entry.bytes)
        throw new Error('Whisper projection part exceeds its manifest size');
      getRuntime().HEAPU8.set(chunk, pointer + offset);
      offset += chunk.byteLength;
      maxChunkBytes = Math.max(maxChunkBytes, chunk.byteLength);
      sinceYield += chunk.byteLength;
      if (sinceYield >= 1024 * 1024) {
        sinceYield = 0;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    if (partBytes !== part.bytes) throw new Error('Whisper projection part is truncated');
  }
  if (offset !== entry.bytes) throw new Error('Whisper projection is truncated');
  return maxChunkBytes;
}

function decodeTokens({ kind, vocab }, ids) {
  if (kind !== 'ByteLevel') throw new Error('Unexpected Whisper tokenizer');
  const bytes = [];
  const included = [
    ...Array.from({ length: 94 }, (_, i) => i + 33),
    ...Array.from({ length: 12 }, (_, i) => i + 161),
    ...Array.from({ length: 82 }, (_, i) => i + 174),
  ];
  const mapping = new Map(included.map((byte) => [String.fromCharCode(byte), byte]));
  let codepoint = 256;
  for (let byte = 0; byte < 256; byte++)
    if (!included.includes(byte)) mapping.set(String.fromCharCode(codepoint++), byte);
  for (const id of ids)
    for (const char of vocab[id] ?? '') {
      const byte = mapping.get(char);
      if (byte === undefined) throw new Error('Whisper tokenizer contains an unknown byte symbol');
      bytes.push(byte);
    }
  return new TextDecoder().decode(Uint8Array.from(bytes)).trim();
}

async function decode(assets, model, hidden, signal) {
  const { projection, generation } = model;
  const [rows, width] = projection.shape;
  if (projection.bytes !== rows * width) throw new Error('Invalid Whisper projection shape');
  const table = Float32Array.from(
    { length: 256 },
    (_, i) => (i - projection.zero) * projection.scale,
  );
  const suppress = new Set(generation.suppress_tokens ?? []);
  const forced = new Map(generation.forced_decoder_ids ?? []);
  if (!forced.has(1) || projection.startTokenEmbedding?.length !== width)
    throw new Error('Unexpected Whisper start token configuration');
  const beginSuppress = new Set(generation.begin_suppress_tokens ?? []);
  const upperToken = generation.no_timestamps_token_id ?? rows - 1;
  const heads = 6,
    headWidth = width / heads;
  const crossFrames = 1500;
  const crossNames = [],
    selfNames = [];
  const cross = new Map();
  const self = [{}, {}];
  const dispose = (tensors) => {
    for (const tensor of Object.values(tensors)) tensor.dispose();
  };
  const makeTensor = (buffer, frames, offset = 0) =>
    new ort.Tensor('float32', buffer.view(frames * width, offset), [1, heads, frames, headWidth]);
  function ensureSelfCapacity(slot, frames) {
    if (slot.capacity >= frames) return;
    slot.buffer?.release();
    slot.capacity = Math.min(generation.max_length, 16 * Math.ceil(frames / 16));
    slot.buffer = new WasmFloatBuffer(selfNames.length * slot.capacity * width);
  }
  let decoder, projectionPointer;
  try {
    decoder = await loadSession(assets, model.decoder, signal);
    let projectionChunkBytes = 0;
    for (const { name } of decoder.inputMetadata) {
      if (name.startsWith('past_key_values.'))
        (name.includes('.encoder.') ? crossNames : selfNames).push(name);
    }
    const present = (name) => name.replace(/^past_key_values\./, 'present.');
    const tokens = [];
    let next = generation.decoder_start_token_id;
    for (let step = 0; step < generation.max_length - 1; step++) {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
      const source = self[step % 2],
        destination = self[1 - (step % 2)];
      ensureSelfCapacity(destination, step + 1);
      // The first step builds cross-attention state and emits a forced token.
      // Delay the large projection allocation until logits are needed.
      if (step === 1) {
        projectionPointer = getRuntime()._malloc(projection.bytes);
        if (!projectionPointer) throw new Error('Whisper projection allocation failed');
        projectionChunkBytes = await loadProjection(assets, projection, projectionPointer, signal);
      }
      const weights = step
        ? getRuntime().HEAPU8.subarray(
            projectionPointer + next * width,
            projectionPointer + (next + 1) * width,
          )
        : projection.startTokenEmbedding;
      const embedding = Float32Array.from(weights, (value) => table[value]);
      const feeds = {},
        fetches = {};
      let output;
      try {
        feeds.input_ids = new ort.Tensor('int64', BigInt64Array.of(BigInt(next)), [1, 1]);
        feeds.use_cache_branch = new ort.Tensor('bool', Uint8Array.of(Number(step > 0)), [1]);
        feeds.input_embeddings = new ort.Tensor('float32', embedding, [1, 1, width]);
        feeds.encoder_hidden_states = hidden.tensor([1, crossFrames, width]);
        const empty = () => new ort.Tensor('float32', new Float32Array(), [1, heads, 0, headWidth]);
        fetches.logits = null;
        for (const name of crossNames) {
          if (!step) cross.set(name, new WasmFloatBuffer(crossFrames * width));
          const buffer = cross.get(name);
          feeds[name] = step ? makeTensor(buffer, crossFrames) : empty();
          if (!step) fetches[present(name)] = makeTensor(buffer, crossFrames);
        }
        for (const [index, name] of selfNames.entries()) {
          feeds[name] = step
            ? makeTensor(source.buffer, step, index * source.capacity * width)
            : empty();
          fetches[present(name)] = makeTensor(
            destination.buffer,
            step + 1,
            index * destination.capacity * width,
          );
        }
        output = await decoder.run(feeds, fetches);
      } finally {
        dispose(feeds);
        if (!output)
          dispose(Object.fromEntries(Object.entries(fetches).filter(([, value]) => value)));
      }
      try {
        const forcedToken = forced.get(step + 1);
        if (forcedToken !== undefined) next = forcedToken;
        else {
          const logits = output.logits.data;
          const weights = getRuntime().HEAPU8;
          const suppressAtStart = step === forced.size;
          let bestScore = -Infinity;
          next = -1;
          for (let row = 0; row <= upperToken; row++) {
            if (suppress.has(row) || (suppressAtStart && beginSuppress.has(row))) continue;
            let score = 0;
            const offset = projectionPointer + row * width;
            for (let col = 0; col < width; col++)
              score += logits[col] * table[weights[offset + col]];
            score = Math.fround(score);
            if (score > bestScore) {
              bestScore = score;
              next = row;
            }
          }
          if (next < 0) throw new Error('Whisper decoder produced no valid token');
        }
        if (next === generation.eos_token_id) return { tokens, projectionChunkBytes };
        tokens.push(next);
      } finally {
        for (const tensor of Object.values(output)) tensor.dispose();
      }
    }
    throw new ApiError(
      422,
      'Whisper did not finish within its token limit.',
      'decoding_incomplete',
    );
  } finally {
    if (projectionPointer) getRuntime()._free(projectionPointer);
    for (const buffer of cross.values()) buffer.release();
    for (const slot of self) slot.buffer?.release();
    await decoder?.release();
  }
}

export async function transcribeWhisper(assets, samples, signal) {
  await initializeRuntime();
  if (samples.length > maxSamples)
    throw new ApiError(
      400,
      `Whisper accepts up to ${WHISPER_MAX_AUDIO_SECONDS} seconds of audio.`,
      'audio_too_long',
      'file',
    );
  const controller = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
  if (!samples.some((sample) => Math.abs(sample) > 1 / 32768))
    return {
      text: '',
      language: manifest.language,
      duration: samples.length / 16000,
      usage: { type: 'duration', seconds: Math.ceil(samples.length / 16000) },
      chunks: 0,
      wasmBytes: wasmMemoryBytes(),
      maxAssetChunkBytes: 0,
    };
  let hidden;
  try {
    const encoder = await loadSession(assets, manifest.encoder, controller);
    try {
      const features = whisperFeatures(samples);
      hidden = new WasmFloatBuffer(1500 * 384);
      const input = new ort.Tensor('float32', features, [1, 80, 3000]);
      const output = hidden.tensor([1, 1500, 384]);
      try {
        await encoder.run({ [encoder.inputNames[0]]: input }, { last_hidden_state: output });
      } finally {
        input.dispose();
        output.dispose();
      }
    } finally {
      await encoder.release();
    }
    const { tokens, projectionChunkBytes } = await decode(assets, manifest, hidden, controller);
    hidden.release();
    const tokenizer = await (await asset(assets, manifest.tokens.path, controller)).json();
    return {
      text: decodeTokens(tokenizer, tokens),
      language: manifest.language,
      duration: samples.length / 16000,
      usage: { type: 'duration', seconds: Math.ceil(samples.length / 16000) },
      chunks: 1,
      wasmBytes: wasmMemoryBytes(),
      maxAssetChunkBytes: Math.max(projectionChunkBytes, modelLoadMaxChunkBytes()),
    };
  } finally {
    hidden?.release();
  }
}
