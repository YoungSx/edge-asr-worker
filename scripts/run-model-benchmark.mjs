import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { localWorker, upload } from './local-worker.mjs';
import { memoryProfile } from './memory-profile.mjs';
import { decodeWav } from '../src/audio.mjs';
import { characterDistance } from './compare.mjs';
import chinese from '../config/benchmark.json' with { type: 'json' };
import english from '../config/benchmark-en.json' with { type: 'json' };

await mkdir('test/output/model-benchmark', { recursive: true });
const normalize = (text) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]/gu, '');
const words = (text) =>
  text.normalize('NFKC').toLowerCase().replace(/\p{P}/gu, '').trim().split(/\s+/u).filter(Boolean);
const pcm = (samples) => {
  const data = new Uint8Array(samples.length * 2),
    view = new DataView(data.buffer);
  samples.forEach((sample, i) =>
    view.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(sample * 32768))), true),
  );
  return data;
};
const noise = (samples) => {
  let seed = 0x12345678;
  const power = samples.reduce((n, x) => n + x * x, 0) / samples.length;
  const scale = Math.sqrt(power / 10) * Math.sqrt(3);
  return Float32Array.from(samples, (sample) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return Math.max(-1, Math.min(0.9999, sample + (((seed >>> 0) / 4294967296) * 2 - 1) * scale));
  });
};
const requested = process.argv.slice(2);
const report = {
  checkedUtc: new Date().toISOString(),
  scope:
    'Sequential isolated local workerd runtimes; six fixed FLEURS clips per language, native ORT whole-utterance file reference; no cloud certification',
  models: {},
};
for (const model of requested.length
  ? requested
  : ['zipformer-zh', 'moonshine-zh', 'moonshine-en']) {
  assert.ok(['zipformer-zh', 'moonshine-zh', 'moonshine-en'].includes(model));
  const language = model.endsWith('-en') ? 'en' : 'zh';
  const fixtures = language === 'en' ? english : chinese;
  const mf = localWorker();
  let profile;
  const results = [];
  let wasmBytes = 0;
  try {
    await mf.ready;
    profile = await memoryProfile(mf);
    for (const fixture of fixtures) {
      const source = `research/benchmark/${fixture.id}.wav`;
      const bytes = await readFile(source);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), fixture.sha256);
      const canonical = `test/output/model-benchmark/${fixture.id}.wav`;
      execFileSync('ffmpeg', [
        '-v',
        'error',
        '-y',
        '-i',
        source,
        '-ar',
        '16000',
        '-ac',
        '1',
        canonical,
      ]);
      const clean = await readFile(canonical);
      for (const group of ['clean', 'white_noise_10db']) {
        const audio = group === 'clean' ? clean : pcm(noise(decodeWav(new Uint8Array(clean))));
        const started = performance.now();
        const response = await upload(
          mf,
          audio,
          group === 'clean' ? fixture.id + '.wav' : 'noise.pcm',
          { model, response_format: 'verbose_json' },
        );
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        assert.equal(result.language, language);
        wasmBytes = Math.max(wasmBytes, Number(response.headers.get('X-Wasm-Memory-Bytes')));
        const reference =
          language === 'en' ? words(fixture.reference) : normalize(fixture.reference);
        const hypothesis = language === 'en' ? words(result.text) : normalize(result.text);
        const record = {
          id: fixture.id,
          group,
          duration: result.duration,
          wallMs: performance.now() - started,
          units: reference.length,
          edits: characterDistance(hypothesis, reference),
          nonempty: !!result.text,
        };
        if (model.startsWith('moonshine') && group === 'clean') {
          const native = JSON.parse(
            execFileSync(
              process.env.ASR_MODEL_PYTHON ?? '.venv/bin/python',
              [
                'scripts/moonshine-reference.py',
                `research/moonshine/${model}`,
                canonical,
                '--incremental',
              ],
              { encoding: 'utf8' },
            ),
          );
          assert.equal(native.eos, true, 'Native reference must reach EOS');
          record.nativeTokenEdits = characterDistance(
            result.segments.flatMap((segment) => segment.tokens),
            native.ids,
          );
          record.nativeTextEdits = characterDistance(
            normalize(result.text),
            normalize(native.text),
          );
          record.nativeTextMatch = native.text === result.text;
        }
        results.push(record);
        console.log(JSON.stringify({ model, ...record }));
      }
    }
    const response = await upload(mf, new Uint8Array(5 * 16000 * 2), 'silence.pcm', { model });
    const silence = await response.json();
    assert.equal(response.status, 200, JSON.stringify(silence));
    assert.equal(silence.text, '');
    const memory = await profile.finish(
      wasmBytes,
      JSON.parse(await readFile('build/build-info.json')).uncompressedBundleBytes,
    );
    profile = undefined;
    const groups = {};
    for (const group of ['clean', 'white_noise_10db']) {
      const rows = results.filter((row) => row.group === group);
      const units = rows.reduce((n, row) => n + row.units, 0),
        edits = rows.reduce((n, row) => n + row.edits, 0);
      const audioSeconds = rows.reduce((n, row) => n + row.duration, 0),
        wallSeconds = rows.reduce((n, row) => n + row.wallMs / 1000, 0);
      groups[group] = {
        clips: rows.length,
        metric: language === 'en' ? 'WER' : 'CER',
        units,
        edits,
        errorRate: edits / units,
        audioSeconds,
        wallSeconds,
        rtf: wallSeconds / audioSeconds,
      };
    }
    report.models[model] = { language, groups, wasmBytes, memory, results, silenceEmpty: true };
    await writeFile('test/output/model-benchmark.json', JSON.stringify(report, null, 2) + '\n');
    console.log(
      JSON.stringify({
        model,
        groups,
        wasmBytes,
        accountedMemoryBytes: memory.accountedMemoryBytes,
      }),
    );
  } finally {
    if (profile) await profile.finish(wasmBytes, 0);
    await mf.dispose();
  }
}
