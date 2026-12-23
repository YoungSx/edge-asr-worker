import { ApiError } from './errors.mjs';
import { parseOptions } from './text.mjs';
import { resolveModel, validateModelLanguage, WHISPER_ID } from './capabilities.mjs';

export const MAX_AUDIO_SAMPLES = 60 * 16000;
export const MAX_BODY_BYTES = 2 * 1024 * 1024 + 16384;

export async function readBounded(request, timeoutMs = 10000, maxBytes = MAX_BODY_BYTES) {
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))
    throw new ApiError(413, 'Request is too large.', 'audio_too_large', 'file');
  if (!request.body) throw new ApiError(400, 'An audio file is required.', 'missing_file', 'file');
  const reader = request.body.getReader();
  const parts = [];
  let size = 0;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new ApiError(408, 'Audio upload timed out.', 'upload_timeout', 'file')),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new ApiError(413, 'Request is too large.', 'audio_too_large', 'file');
      }
      parts.push(value);
    }
  } catch (error) {
    await reader.cancel();
    throw error;
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export function decodeWav(bytes, allowFloat = false) {
  const fail = (message) => {
    throw new ApiError(400, message, 'invalid_audio', 'file');
  };
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') fail('Expected a PCM WAV file.');
  if (v.getUint32(4, true) + 8 !== bytes.length) fail('Invalid WAV length.');
  let fmt, data;
  for (let at = 12; at < bytes.length; ) {
    if (at + 8 > bytes.length) fail('Truncated WAV chunk.');
    const size = v.getUint32(at + 4, true),
      start = at + 8,
      end = start + size;
    if (end > bytes.length) fail('Truncated WAV data.');
    if (tag(at) === 'fmt ') {
      if (fmt || size < 16) fail('Invalid WAV format chunk.');
      fmt = {
        codec: v.getUint16(start, true),
        channels: v.getUint16(start + 2, true),
        rate: v.getUint32(start + 4, true),
        byteRate: v.getUint32(start + 8, true),
        align: v.getUint16(start + 12, true),
        bits: v.getUint16(start + 14, true),
      };
    } else if (tag(at) === 'data') {
      if (data) fail('Multiple WAV data chunks are unsupported.');
      data = [start, size];
    }
    at = end + (size & 1);
    if (at > bytes.length) fail('Missing WAV chunk padding.');
  }
  if (
    !fmt ||
    !data ||
    !((fmt.codec === 1 && fmt.bits === 16) || (allowFloat && fmt.codec === 3 && fmt.bits === 32)) ||
    fmt.channels !== 1 ||
    fmt.rate !== 16000 ||
    fmt.align !== fmt.channels * (fmt.bits / 8) ||
    fmt.byteRate !== fmt.rate * fmt.align ||
    data[1] % fmt.align !== 0
  )
    fail(
      allowFloat
        ? 'Audio must be 16 kHz mono PCM16 or IEEE float32 WAV.'
        : 'Audio must be 16 kHz mono PCM16 WAV.',
    );
  const payload = bytes.subarray(data[0], data[0] + data[1]);
  if (fmt.codec === 1) return decodePcm(payload);
  if (!payload.length) fail('WAV must contain audio samples.');
  if (payload.length / 4 > MAX_AUDIO_SAMPLES)
    throw new ApiError(400, 'Audio may not exceed 60 seconds.', 'audio_too_long', 'file');
  const samples = new Float32Array(payload.length / 4);
  const values = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (let i = 0; i < samples.length; i++) {
    const value = values.getFloat32(i * 4, true);
    if (!Number.isFinite(value)) fail('WAV contains invalid floating-point samples.');
    samples[i] = value;
  }
  return samples;
}

export function decodePcm(bytes) {
  if (!bytes.length || bytes.length % 2)
    throw new ApiError(400, 'PCM16 must contain complete samples.', 'invalid_audio', 'file');
  if (bytes.length / 2 > MAX_AUDIO_SAMPLES)
    throw new ApiError(400, 'Audio may not exceed 60 seconds.', 'audio_too_long', 'file');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const samples = new Float32Array(bytes.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = v.getInt16(i * 2, true) / 32768;
  return samples;
}

export async function parseTranscription(request, decodeAudio, allowWhisper = true) {
  if (!/^multipart\/form-data\s*;/i.test(request.headers.get('Content-Type') ?? ''))
    throw new ApiError(400, 'Use multipart/form-data.', 'invalid_content_type');
  const bytes = await readBounded(request);
  let form;
  try {
    form = await new Response(bytes, {
      headers: { 'Content-Type': request.headers.get('Content-Type') },
    }).formData();
  } catch {
    throw new ApiError(400, 'Malformed multipart form.', 'invalid_form');
  }
  const allowed = new Set([
    'file',
    'model',
    'language',
    'languages[]',
    'keywords[]',
    'include[]',
    'include',
    'keywords',
    'languages',
    'timestamp_granularities',
    'known_speaker_names[]',
    'known_speaker_references[]',
    'known_speaker_names',
    'known_speaker_references',
    'chunking_strategy',
    'chunking_strategy[type]',
    'chunking_strategy[threshold]',
    'chunking_strategy[prefix_padding_ms]',
    'chunking_strategy[silence_duration_ms]',
    'response_format',
    'temperature',
    'prompt',
    'hotwords',
    'hotword_score',
    'punctuation',
    'vad',
    'stream',
    'stream_format',
    'timestamp_granularities[]',
  ]);
  const seen = new Set();
  for (const key of form.keys()) {
    if (!allowed.has(key) || (seen.has(key) && !key.endsWith('[]')))
      throw new ApiError(400, 'Unknown or repeated parameter.', 'invalid_parameter', key);
    seen.add(key);
  }
  for (const [key, value] of form)
    if (key !== 'file' && typeof value !== 'string')
      throw new ApiError(
        400,
        'Use text fields for transcription settings.',
        'invalid_parameter',
        key,
      );
  const selected = resolveModel(form.get('model'));
  if (!allowWhisper && selected.id === WHISPER_ID)
    throw new ApiError(400, 'Use a model listed by GET /v1/models.', 'invalid_model', 'model');
  validateModelLanguage(selected, form.has('language') ? form.get('language') : undefined);
  const values = Object.fromEntries([...form].filter(([key]) => key !== 'file'));
  for (const name of ['known_speaker_names', 'known_speaker_references'])
    if (form.has(name + '[]') || form.has(name))
      throw new ApiError(
        400,
        'Speaker identification is unavailable for this model.',
        'unsupported_model_capability',
        name,
      );
  if (values.response_format === 'diarized_json')
    throw new ApiError(
      400,
      'Speaker diarization is unavailable for this model.',
      'unsupported_model_capability',
      'response_format',
    );
  for (const name of ['timestamp_granularities', 'keywords', 'languages', 'include']) {
    if (form.has(name) && form.has(name + '[]'))
      throw new ApiError(400, 'Send one array representation.', 'invalid_parameter', name);
    if (form.has(name + '[]')) values[name] = form.getAll(name + '[]');
    else if (form.has(name)) {
      try {
        values[name] = JSON.parse(form.get(name));
      } catch {
        throw new ApiError(400, 'Use a JSON array.', 'invalid_parameter', name);
      }
      if (!Array.isArray(values[name]))
        throw new ApiError(400, 'Use a JSON array.', 'invalid_parameter', name);
    }
  }
  if (values.languages !== undefined) {
    if (form.has('language'))
      throw new ApiError(
        400,
        'Send language or languages, not both.',
        'invalid_parameter',
        'languages',
      );
    if (values.languages.length !== 1 || values.languages[0] !== selected.capabilities.languages[0])
      throw new ApiError(
        400,
        `Only ["${selected.capabilities.languages[0]}"] is supported.`,
        'invalid_parameter',
        'languages',
      );
  }
  const chunkingEntries = [...form].filter(([key]) => key.startsWith('chunking_strategy['));
  if (chunkingEntries.length) {
    if (form.has('chunking_strategy'))
      throw new ApiError(
        400,
        'Send one chunking_strategy representation.',
        'invalid_parameter',
        'chunking_strategy',
      );
    values.chunking_strategy = Object.fromEntries(
      chunkingEntries.map(([key, value]) => {
        const name = key.slice('chunking_strategy['.length, -1);
        if (name !== 'type' && !/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
          throw new ApiError(400, 'Use numeric VAD settings.', 'invalid_parameter', key);
        return [name, name === 'type' ? value : Number(value)];
      }),
    );
  }
  const options = parseOptions(values);
  if (form.has('temperature')) {
    let temperature;
    try {
      temperature = JSON.parse(form.get('temperature'));
    } catch {
      throw new ApiError(400, 'Use temperature=0.', 'invalid_parameter', 'temperature');
    }
    if (temperature !== null && temperature !== 0)
      throw new ApiError(
        400,
        'Only deterministic greedy decoding is supported.',
        'unsupported_model_capability',
        'temperature',
      );
  }
  const file = form.get('file');
  if (!file || typeof file === 'string')
    throw new ApiError(400, 'file is required.', 'missing_file', 'file');
  const audio = new Uint8Array(await file.arrayBuffer());
  const decoded = decodeAudio
    ? decodeAudio(audio, file.name, selected.id === WHISPER_ID)
    : { samples: /\.pcm$/i.test(file.name) ? decodePcm(audio) : decodeWav(audio), codecBytes: 0 };
  if (
    selected.capabilities.max_audio_seconds &&
    decoded.samples.length > selected.capabilities.max_audio_seconds * 16000
  )
    throw new ApiError(
      400,
      `Audio may not exceed ${selected.capabilities.max_audio_seconds} seconds for ${selected.id}.`,
      'audio_too_long',
      'file',
    );
  if (options.normalizeAudio) normalizeLoudness(decoded.samples);
  return { ...decoded, options, format: options.format };
}

// Auto chunking targets -20 dBFS RMS with at most 20 dB gain and peak protection.
export function normalizeLoudness(samples) {
  let energy = 0,
    peak = 0;
  for (const sample of samples) {
    energy += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  const rms = Math.sqrt(energy / samples.length);
  if (!Number.isFinite(rms) || rms < 1e-6) return;
  const gain = Math.min(10, 0.1 / rms, 0.99 / peak);
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
}
