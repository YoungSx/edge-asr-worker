import compiled from 'compiled-codec-wasm';
import { createAudioDecoder } from './codec-adapter.mjs';
import { decodeWav, decodePcm, MAX_AUDIO_SAMPLES } from './audio.mjs';
const decode = createAudioDecoder(compiled);
export function decodeAudio(bytes, filename) {
  if (/\.pcm$/i.test(filename)) return { samples: decodePcm(bytes), codecBytes: 0 };
  // Preserve the validated, lossless fast path for our canonical WAV input.
  if (
    bytes.length >= 44 &&
    new TextDecoder().decode(bytes.subarray(0, 4)) === 'RIFF' &&
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(24, true) === 16000
  ) {
    try {
      return { samples: decodeWav(bytes), codecBytes: 0 };
    } catch (error) {
      if (!String(error.message).includes('16 kHz')) throw error;
    }
  }
  return decode(bytes, MAX_AUDIO_SAMPLES);
}
