import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createAudioDecoder } from '../src/codec-adapter.mjs';
import { decodeG711 } from '../src/g711.mjs';
import { RealtimeResampler } from '../src/resampler.mjs';

await mkdir('test/output/codecs', { recursive: true });
const decode = createAudioDecoder(new WebAssembly.Module(await readFile('build/codecs.wasm')));
const records = [];
const ffmpeg = (args, options = {}) =>
  execFileSync('ffmpeg', ['-v', 'error', ...args], { maxBuffer: 16000000, ...options });
const floats = (bytes) => new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
const compare = (own, reference) => {
  assert.ok(Math.abs(own.length - reference.length) <= 1, `${own.length} != ${reference.length}`);
  let squared = 0;
  for (let i = 0; i < Math.min(own.length, reference.length); i++)
    squared += (own[i] - reference[i]) ** 2;
  const rmse = Math.sqrt(squared / Math.min(own.length, reference.length));
  assert.ok(rmse < 0.001, String(rmse));
  return rmse;
};
for (const [type, format] of [
  ['audio/pcmu', 'mulaw'],
  ['audio/pcma', 'alaw'],
]) {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  const reference = floats(
    ffmpeg(['-f', format, '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-f', 'f32le', 'pipe:1'], {
      input: all,
    }),
  );
  assert.deepEqual(decodeG711(all, type), reference);
  records.push({ id: format + '-all-codewords', exact: true });
  const speech = ffmpeg([
    '-i',
    'research/upstream/test_wavs/0.wav',
    '-ar',
    '8000',
    '-ac',
    '1',
    '-f',
    format,
    'pipe:1',
  ]);
  const normalized = new RealtimeResampler(8000).push(decodeG711(speech, type), true);
  const normalizedReference = floats(
    ffmpeg(
      [
        '-f',
        format,
        '-ar',
        '8000',
        '-ac',
        '1',
        '-i',
        'pipe:0',
        '-ar',
        '16000',
        '-f',
        'f32le',
        'pipe:1',
      ],
      { input: speech },
    ),
  );
  records.push({
    id: format + '-resampled-speech',
    samples: normalized.length,
    rmse: compare(normalized, normalizedReference),
  });
}
for (const container of ['opus', 'webm'])
  for (const channels of [1, 2])
    for (const frame of [2.5, 20, 60]) {
      const file = `test/output/codecs/${container}-${channels}-${frame}.${container}`;
      ffmpeg([
        '-y',
        '-i',
        'research/upstream/test_wavs/0.wav',
        '-ac',
        String(channels),
        '-ar',
        '48000',
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-frame_duration',
        String(frame),
        file,
      ]);
      const encoded = await readFile(file),
        actual = decode(encoded, 960000),
        reference = floats(
          ffmpeg([
            '-c:a',
            'libopus',
            '-i',
            file,
            ...(channels === 2 ? ['-af', 'pan=mono|c0=0.5*c0+0.5*c1'] : []),
            '-ar',
            '16000',
            '-ac',
            '1',
            '-f',
            'f32le',
            'pipe:1',
          ]),
        );
      const rmse = compare(actual.samples, reference);
      const damaged = Uint8Array.from(encoded);
      damaged[Math.floor(damaged.length / 2)] ^= 0xff;
      if (container === 'opus') {
        assert.throws(() => decode(damaged, 960000), /damaged/);
        assert.throws(() => decode(encoded.subarray(0, encoded.length - 1), 960000), /damaged/);
      }
      assert.throws(() => decode(encoded, 16000), /60 seconds/);
      assert.equal(decode(encoded, 960000).samples.length, reference.length);
      records.push({
        id: `${container}-${channels}ch-${frame}ms`,
        samples: actual.samples.length,
        rmse,
        codecBytes: actual.codecBytes,
      });
    }
// Pipe output uses unknown Segment size, as browser MediaRecorder streams do.
const streamed = ffmpeg([
  '-i',
  'research/upstream/test_wavs/0.wav',
  '-c:a',
  'libopus',
  '-f',
  'webm',
  'pipe:1',
]);
const own = decode(streamed, 960000).samples;
const ref = floats(
  ffmpeg(['-c:a', 'libopus', '-i', 'pipe:0', '-ar', '16000', '-ac', '1', '-f', 'f32le', 'pipe:1'], {
    input: streamed,
  }),
);
records.push({ id: 'webm-unknown-segment-size', samples: own.length, rmse: compare(own, ref) });
for (const container of ['opus', 'webm']) {
  const file = `test/output/codecs/boundary.${container}`;
  ffmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=mono',
    '-t',
    '60',
    '-c:a',
    'libopus',
    file,
  ]);
  const result = decode(await readFile(file), 960000);
  assert.equal(result.samples.length, 960000);
  records.push({
    id: container + '-60seconds',
    samples: result.samples.length,
    codecBytes: result.codecBytes,
  });
}
await writeFile(
  'test/output/codec-validation.json',
  JSON.stringify(
    {
      checkedUtc: new Date().toISOString(),
      reference: 'FFmpeg with libopus, independent PCM and all G.711 codewords',
      records,
    },
    null,
    2,
  ) + '\n',
);
console.log(JSON.stringify(records));
