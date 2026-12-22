import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const root = process.cwd(),
  directory = path.resolve('research/model-probe-build');
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: 'model-lifecycle',
    modules: [
      { type: 'ESModule', path: path.join(directory, 'index.js') },
      ...['ort', 'codecs'].map((name) => ({
        type: 'CompiledWasm',
        path: path.join(directory, name + '.wasm'),
      })),
    ],
    modulesRoot: directory,
    compatibilityDate: '2026-12-16',
    durableObjects: { PROBE: { className: 'ModelProbe', useSQLite: true } },
    assets: {
      directory: path.join(root, 'models'),
      binding: 'ASSETS',
      run_worker_first: true,
      routerConfig: { has_user_worker: true },
    },
  }),
);
try {
  const manifest = JSON.parse(await readFile('models/runtime-manifest.json', 'utf8'));
  const response = await mf.dispatchFetch('https://test/', {
    method: 'POST',
    body: JSON.stringify({ lifecycle: manifest.models.decoder }),
  });
  const report = await response.json();
  assert.equal(report.failures, 8, JSON.stringify(report));
  assert.equal(new Set(report.readings).size, 1, 'Released direct model allocations must plateau');
  assert.equal(report.outputs.length, 8);
  assert.equal(report.outputs[0].length, 320);
  for (const output of report.outputs) {
    assert.ok(output.every(Number.isFinite));
    assert.deepEqual(output, report.outputs[0]);
  }
  await mkdir('test/output', { recursive: true });
  await writeFile(
    'test/output/model-lifecycle.json',
    JSON.stringify(
      {
        checkedUtc: new Date().toISOString(),
        scope:
          'Actual ORT WASM/workerd: eight corrupt direct-session creations followed by successful load, inference and concurrent release',
        ...report,
        outputs: undefined,
        outputElements: 320,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    JSON.stringify({
      failures: report.failures,
      cycles: report.outputs.length,
      wasmBytes: report.readings[0],
      outputElements: 320,
    }),
  );
} finally {
  await mf.dispose();
}
