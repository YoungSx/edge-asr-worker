import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { decodeWav } from '../src/audio.mjs';
import baseline from '../docs/evidence/native-results.json' with { type: 'json' };

// Frozen independent sherpa-onnx results; native reference generation is optional.
export const speechFixtures = baseline.map(({ id, text, duration }) => ({ id, text, duration }));
export async function prepareSpeechFixtures() {
  const source = decodeWav(new Uint8Array(await readFile('research/upstream/test_wavs/0.wav')));
  const samples = 15 * 16000;
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  for (const [offset, tag] of [
    [0, 'RIFF'],
    [8, 'WAVE'],
    [12, 'fmt '],
    [36, 'data'],
  ])
    bytes.set(new TextEncoder().encode(tag), offset);
  view.setUint32(4, bytes.length - 8, true);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(40, samples * 2, true);
  for (let i = 0; i < samples; i++)
    view.setInt16(44 + i * 2, Math.round(source[i % source.length] * 32768), true);
  await mkdir('research/upstream/test_wavs', { recursive: true });
  await writeFile('research/upstream/test_wavs/speech-15.wav', bytes);
}
