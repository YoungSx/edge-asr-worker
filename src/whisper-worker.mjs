import { DurableObject } from 'cloudflare:workers';
import { readBounded } from './audio.mjs';
import { ApiError, errorResponse } from './errors.mjs';
import { WHISPER_MAX_AUDIO_SECONDS } from './capabilities.mjs';
import { transcribeWhisper } from './whisper.mjs';

const maxBytes = WHISPER_MAX_AUDIO_SECONDS * 16000 * Float32Array.BYTES_PER_ELEMENT;
let busy = false;

export class WhisperEngine extends DurableObject {
  async fetch(request) {
    if (busy) return errorResponse(new ApiError(429, 'Engine is busy.', 'engine_busy'));
    busy = true;
    try {
      const bytes = await readBounded(request, 10000, maxBytes);
      if (!bytes.length || bytes.length % Float32Array.BYTES_PER_ELEMENT)
        throw new ApiError(400, 'Invalid audio samples.', 'invalid_audio', 'file');
      const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
      if (samples.some((sample) => !Number.isFinite(sample)))
        throw new ApiError(400, 'Invalid audio samples.', 'invalid_audio', 'file');
      return Response.json(await transcribeWhisper(this.env.ASSETS, samples, request.signal));
    } catch (error) {
      return errorResponse(error);
    } finally {
      busy = false;
    }
  }
}

export default {
  fetch(request, env) {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/transcribe')
      return errorResponse(new ApiError(404, 'Unknown endpoint.', 'not_found'));
    return env.ENGINE.getByName('whisper-v1').fetch(request);
  },
};
