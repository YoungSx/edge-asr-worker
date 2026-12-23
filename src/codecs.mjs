import compiled from 'compiled-codec-wasm';
import { createAudioDecoder } from './codec-adapter.mjs';
import { decodeWav, decodePcm, MAX_AUDIO_SAMPLES } from './audio.mjs';
import { decodeG711 } from './g711.mjs';
import { RealtimeResampler } from './resampler.mjs';
import { ApiError } from './errors.mjs';
const decode = createAudioDecoder(compiled);
export function decodeAudio(bytes, filename, allowFloatWav = false) {
  if (/\.(?:ulaw|mulaw|alaw)$/i.test(filename)) {
    if (!bytes.length || bytes.length > MAX_AUDIO_SAMPLES / 2)
      throw new ApiError(400, 'Use at most 60 seconds of G.711 audio.', 'invalid_audio', 'file');
    const type = /\.alaw$/i.test(filename) ? 'audio/pcma' : 'audio/pcmu';
    return {
      samples: new RealtimeResampler(8000).push(decodeG711(bytes, type), true),
      codecBytes: 0,
    };
  }
  if (/\.pcm$/i.test(filename)) return { samples: decodePcm(bytes), codecBytes: 0 };
  // Preserve the validated, lossless fast path for our canonical WAV input.
  if (
    bytes.length >= 44 &&
    new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(24, true) === 16000
  ) {
    try {
      return { samples: decodeWav(bytes, allowFloatWav), codecBytes: 0 };
    } catch (error) {
      if (!String(error.message).includes('16 kHz')) throw error;
    }
  }
  return decode(bytes, MAX_AUDIO_SAMPLES);
}
