// Host benchmark. Use the same runtime/artifact/asset pairs for honest A/B runs.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { localWorker, upload } from './local-worker.mjs';
import { memoryProfile } from './memory-profile.mjs';
import { speechFixtures } from './speech-fixtures.mjs';

const [label = 'current', moduleDirectory = 'build', assetDirectory = 'models'] =
  process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(label)) throw new Error('Use a simple benchmark label');
const modulesRoot = path.resolve(moduleDirectory),
  assetsRoot = path.resolve(assetDirectory);
const wav = await readFile('research/upstream/test_wavs/0.wav'),
  runs = [];
await mkdir('test/output', { recursive: true });
for (let round = 0; round < 3; round++) {
  const mf = localWorker({
    modulesRoot,
    modules: [
      { type: 'ESModule', path: path.join(modulesRoot, 'index.js') },
      ...['ort', 'codecs'].map((name) => ({
        type: 'CompiledWasm',
        path: path.join(modulesRoot, name + '.wasm'),
      })),
    ],
    assets: {
      directory: assetsRoot,
      binding: 'ASSETS',
      run_worker_first: true,
      routerConfig: { has_user_worker: true },
    },
  });
  let profile;
  try {
    const readyAt = performance.now();
    await mf.ready;
    const runtimeStartupMs = performance.now() - readyAt;
    profile = await memoryProfile(mf);
    const times = [];
    let wasmBytes = 0;
    let result;
    for (let i = 0; i < 5; i++) {
      const started = performance.now(),
        response = await upload(mf, wav, '0.wav', { response_format: 'verbose_json' });
      result = await response.json();
      times.push(performance.now() - started);
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.equal(result.text, speechFixtures[0].text);
      wasmBytes = Number(response.headers.get('X-Wasm-Memory-Bytes'));
    }
    const memory = await profile.finish(
      wasmBytes,
      JSON.parse(await readFile(path.join(modulesRoot, 'build-info.json'))).uncompressedBundleBytes,
    );
    profile = null;
    const canonical = JSON.stringify({
      text: result.text,
      duration: result.duration,
      segments: result.segments,
    });
    const run = {
      round,
      runtimeStartupMs,
      coldFileMs: times[0],
      warmFileMs: times.slice(1),
      wasmBytes,
      memory,
      resultSha256: createHash('sha256').update(canonical).digest('hex'),
    };
    runs.push(run);
    console.log(JSON.stringify(run));
  } finally {
    if (profile) await profile.finish(0, 0);
    await mf.dispose();
  }
}
const sorted = (values) => values.toSorted((a, b) => a - b),
  median = (values) => {
    const v = sorted(values);
    return (v[Math.floor((v.length - 1) / 2)] + v[Math.ceil((v.length - 1) / 2)]) / 2;
  };
const report = {
  checkedUtc: new Date().toISOString(),
  label,
  scope:
    'Three isolated local workerd runtimes, each one cold and four warm verbose file requests, fixed 5.6115-second Chinese WAV; client wall time, no cloud timing claim',
  inputAudioSeconds: 5.6115,
  runs,
  summary: {
    coldMedianMs: median(runs.map((r) => r.coldFileMs)),
    warmMedianMs: median(runs.flatMap((r) => r.warmFileMs)),
    wasmPeakBytes: Math.max(...runs.map((r) => r.wasmBytes)),
    sampledAccountedPeakBytes: Math.max(...runs.map((r) => r.memory.accountedMemoryBytes)),
  },
};
await writeFile(`test/output/performance-${label}.json`, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report.summary));
