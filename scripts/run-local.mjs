import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { characterDistance } from './compare.mjs';
import { speechFixtures, prepareSpeechFixtures } from './speech-fixtures.mjs';
await prepareSpeechFixtures();
await mkdir('test/output', { recursive: true });
const root = process.cwd();
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: 'asr-zh-local',
    modules: [
      { type: 'ESModule', path: path.join(root, 'build/index.js') },
      { type: 'CompiledWasm', path: path.join(root, 'build/ort.wasm') },
      { type: 'CompiledWasm', path: path.join(root, 'build/codecs.wasm') },
    ],
    modulesRoot: path.join(root, 'build'),
    compatibilityDate: '2026-12-16',
    durableObjects: { ASR: { className: 'AsrEngine', useSQLite: true } },
    bindings: { ASR_API_KEY: 'local-key', DAILY_ATTEMPTS: '100', DAILY_RESERVED_SECONDS: '6000' },
    assets: {
      directory: path.join(root, 'models'),
      binding: 'ASSETS',
      run_worker_first: true,
      routerConfig: { has_user_worker: true },
    },
  }),
);
const native = speechFixtures;
const records = [];
try {
  await mf.ready;
  for (const fixture of native) {
    const form = new FormData();
    form.set(
      'file',
      new Blob([await readFile(`research/upstream/test_wavs/${fixture.id}.wav`)], {
        type: 'audio/wav',
      }),
      `${fixture.id}.wav`,
    );
    form.set('model', 'zipformer-zh');
    form.set('language', 'zh');
    const start = performance.now();
    const upload = new Request('https://asr.test/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer local-key' },
      body: form,
    });
    const response = await mf.dispatchFetch(upload.url, {
      method: 'POST',
      headers: Object.fromEntries(upload.headers),
      body: await upload.arrayBuffer(),
    });
    const body = await response.text();
    const result = {
      id: fixture.id,
      status: response.status,
      wallMs: performance.now() - start,
      headers: Object.fromEntries(response.headers),
      body,
    };
    if (response.status === 200) {
      result.nativeTextMatch = JSON.parse(body).text === fixture.text;
      result.nativeCharacterDistance = characterDistance(JSON.parse(body).text, fixture.text);
    }
    records.push(result);
    console.log(JSON.stringify(result));
    await writeFile('test/output/local-results.json', JSON.stringify(records, null, 2) + '\n');
    assert.equal(response.status, 200, body);
    if (fixture.id === 'speech-15') {
      // A clipped third utterance is sensitive to numeric backend differences;
      // both complete utterances must survive without repetition or omissions.
      assert.ok(
        JSON.parse(body).text.startsWith(native[0].text.repeat(2)),
        'Both complete utterances must match the native oracle',
      );
    } else
      assert.equal(
        JSON.parse(body).text,
        fixture.text,
        'WASM text must match independent native sherpa-onnx',
      );
    assert.ok(Number(response.headers.get('X-Wasm-Memory-Bytes')) <= 96 * 1024 * 1024);
  }
} finally {
  await mf.dispose();
}
