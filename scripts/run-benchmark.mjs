import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import manifest from '../config/benchmark.json' with { type: 'json' };
import { localWorker, upload } from './local-worker.mjs';
import { decodeWav } from '../src/audio.mjs';
import { characterDistance } from './compare.mjs';
const accents = process.argv[2] ? JSON.parse(await readFile(process.argv[2], 'utf8')) : [];
const fixtures = [...manifest, ...accents];
await mkdir('test/output', { recursive: true });
const normalize = (text) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, '');
const pcmBytes = (samples) => {
  const bytes = new Uint8Array(samples.length * 2),
    v = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++)
    v.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), true);
  return bytes;
};
const noise = (samples, snr = 10) => {
  let seed = 0x12345678;
  let power = 0;
  for (const sample of samples) power += sample * sample;
  const scale = Math.sqrt(power / samples.length / 10 ** (snr / 10)) * Math.sqrt(3);
  return Float32Array.from(samples, (sample) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return Math.max(-1, Math.min(0.9999, sample + (((seed >>> 0) / 4294967296) * 2 - 1) * scale));
  });
};
const mf = localWorker(),
  results = [];
try {
  await mf.ready;
  const run = async (fixture, bytes, filename, group) => {
    const start = performance.now(),
      response = await upload(mf, bytes, filename, { response_format: 'verbose_json' });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    const reference = normalize(fixture.reference),
      hypothesis = normalize(result.text),
      edits = characterDistance(hypothesis, reference),
      wallMs = performance.now() - start;
    const record = {
      id: fixture.id,
      group,
      accent: fixture.accent,
      duration: result.duration,
      wallMs,
      rtf: wallMs / 1000 / result.duration,
      referenceCharacters: reference.length,
      edits,
      cer: reference.length ? edits / reference.length : null,
      nonempty: !!result.text,
    };
    results.push(record);
    console.log(JSON.stringify(record));
  };
  for (const fixture of fixtures) {
    const bytes = await readFile(`research/benchmark/${fixture.id}.wav`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), fixture.sha256);
    const canonical = `test/output/${fixture.id}-canonical.wav`;
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      `research/benchmark/${fixture.id}.wav`,
      '-ar',
      '16000',
      '-ac',
      '1',
      canonical,
    ]);
    await run(
      fixture,
      await readFile(canonical),
      fixture.id + '.wav',
      fixture.dataset === 'google/fleurs' ? 'mandarin' : 'accent',
    );
    if (fixture.dataset === 'google/fleurs') {
      const target = `test/output/${fixture.id}-normalized.wav`;
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        `research/benchmark/${fixture.id}.wav`,
        '-ar',
        '16000',
        '-ac',
        '1',
        target,
      ]);
      await run(
        { ...fixture, id: fixture.id + '-noise10db' },
        pcmBytes(noise(decodeWav(new Uint8Array(await readFile(target))))),
        'noise.pcm',
        'white_noise_10db',
      );
    }
  }
  await run(
    { id: 'silence', reference: '', accent: 'none' },
    new Uint8Array(5 * 16000 * 2),
    'silence.pcm',
    'silence',
  );
  const groups = {};
  for (const record of results) {
    const group = (groups[record.group] ??= {
      clips: 0,
      characters: 0,
      edits: 0,
      audioSeconds: 0,
      wallSeconds: 0,
    });
    group.clips++;
    group.characters += record.referenceCharacters;
    group.edits += record.edits;
    group.audioSeconds += record.duration;
    group.wallSeconds += record.wallMs / 1000;
  }
  for (const group of Object.values(groups)) {
    group.cer = group.characters ? group.edits / group.characters : null;
    group.rtf = group.wallSeconds / group.audioSeconds;
  }
  const report = {
    checkedUtc: new Date().toISOString(),
    model: 'zipformer-zh',
    normalization: 'NFKC; lowercase; strip punctuation and whitespace',
    referenceSource:
      'FLEURS reading prompts and optional KeSpeech reading transcripts; not native model output',
    groups,
    results,
    limitations: [
      'Small fixed sample, not a production accuracy guarantee.',
      'Accent labels are corpus labels, not independently verified.',
      'Noise is seeded additive white noise at 10 dB SNR.',
      'Local wall time includes transport and cold loading.',
      'Restricted accent audio and transcripts are neither included nor redistributed.',
    ],
  };
  await writeFile('test/output/benchmark-results.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ groups }));
} finally {
  await mf.dispose();
}
