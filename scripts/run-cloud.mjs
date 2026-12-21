import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { MAX_BODY_BYTES, decodeWav } from '../src/audio.mjs';
import { characterDistance } from './compare.mjs';
import { speechFixtures, prepareSpeechFixtures } from './speech-fixtures.mjs';
const base = process.argv[2] ?? process.env.ASR_BASE_URL;
if (!base || new URL(base).protocol !== 'https:')
  throw new Error('Provide the deployed HTTPS origin.');
const key =
  process.env.ASR_API_KEY ??
  (await readFile(process.env.ASR_API_KEY_FILE ?? 'private/api-key', 'utf8')).trim();
if (!key) throw new Error('Provide ASR_API_KEY or ASR_API_KEY_FILE.');
const native = speechFixtures;
const local = JSON.parse(await readFile('test/output/local-results.json', 'utf8'));
await prepareSpeechFixtures();
await mkdir('test/output', { recursive: true });
const records = [];
async function request(id, pathname, options, expectedStatus, expectedText) {
  const start = performance.now();
  const clientStartUtc = new Date().toISOString();
  const response = await fetch(new URL(pathname, base), {
    ...options,
    signal: AbortSignal.timeout(45000),
  });
  const body = await response.text();
  const record = {
    id,
    status: response.status,
    wallMs: performance.now() - start,
    clientStartUtc,
    clientEndUtc: new Date().toISOString(),
    headers: Object.fromEntries(
      [...response.headers].filter(([name]) => name.startsWith('x-') || name === 'content-type'),
    ),
    body,
  };
  records.push(record);
  console.log(JSON.stringify(record));
  await writeFile('test/output/cloud-results.json', JSON.stringify(records, null, 2) + '\n');
  assert.equal(response.status, expectedStatus, body);
  if (expectedText !== undefined)
    assert.equal(
      record.headers['content-type']?.startsWith('text/plain') ? body : JSON.parse(body).text,
      expectedText,
      id,
    );
  if (response.headers.has('X-Wasm-Memory-Bytes'))
    assert.ok(Number(response.headers.get('X-Wasm-Memory-Bytes')) <= 96 * 1024 * 1024);
  return record;
}
const authorization = { Authorization: 'Bearer ' + key };
const upload = async (id, data, filename, text, format = 'json', status = 200) => {
  const form = new FormData();
  form.set('file', new Blob([data]), filename);
  form.set('model', 'zipformer-zh');
  form.set('language', 'zh');
  form.set('response_format', format);
  return request(
    id,
    '/v1/audio/transcriptions',
    { method: 'POST', headers: authorization, body: form },
    status,
    text,
  );
};
await request('health', '/health', {}, 200);
await request('unauthorized', '/v1/audio/transcriptions', { method: 'POST' }, 401);
await request('private-assets', '/encoder.part0', { headers: authorization }, 404);
for (const fixture of native) {
  const expected =
    fixture.id === 'speech-15'
      ? JSON.parse(local.find((r) => r.id === fixture.id).body).text
      : fixture.text;
  const record = await upload(
    'speech-' + fixture.id,
    await readFile(`research/upstream/test_wavs/${fixture.id}.wav`),
    fixture.id + '.wav',
    expected,
  );
  record.nativeTextMatch = JSON.parse(record.body).text === fixture.text;
  record.nativeCharacterDistance = characterDistance(JSON.parse(record.body).text, fixture.text);
  record.workerdTextMatch =
    JSON.parse(record.body).text === JSON.parse(local.find((r) => r.id === fixture.id).body).text;
  await writeFile('test/output/cloud-results.json', JSON.stringify(records, null, 2) + '\n');
}
await upload('silence-15s', new Uint8Array(480000), 'silence.pcm', '');
const fixture = native[0];
const wav = await readFile('research/upstream/test_wavs/0.wav');
await upload('repeat-text', wav, '0.wav', fixture.text, 'text');
const samples = decodeWav(new Uint8Array(wav));
const pcm = new Uint8Array(samples.length * 2);
const dv = new DataView(pcm.buffer);
for (let i = 0; i < samples.length; i++) dv.setInt16(i * 2, Math.round(samples[i] * 32768), true);
await upload('raw-pcm', pcm, '0.pcm', fixture.text);
await upload('audio-too-long', new Uint8Array(1920002), 'long.pcm', undefined, 'json', 400);
await upload('invalid-wav', new Uint8Array(100), 'bad.wav', undefined, 'json', 400);
await request(
  'oversize-stream',
  '/v1/audio/transcriptions',
  {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(MAX_BODY_BYTES + 1),
  },
  413,
);
const invalidModel = new FormData();
invalidModel.set('file', new Blob([wav]), '0.wav');
invalidModel.set('model', 'whisper-1');
await request(
  'invalid-model',
  '/v1/audio/transcriptions',
  { method: 'POST', headers: authorization, body: invalidModel },
  400,
);
console.log('All cloud checks passed.');
