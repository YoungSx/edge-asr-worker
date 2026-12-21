import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { localWorker, upload } from './local-worker.mjs';
import { memoryProfile } from './memory-profile.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
const mf = localWorker(),
  wav = await readFile('research/upstream/test_wavs/0.wav'),
  snapshots = [],
  records = [];
let profile;
try {
  await mf.ready;
  profile = await memoryProfile(mf);
  let sharedBytes = 0;
  const wasmReadings = [];
  for (let i = 0; i < 12; i++) {
    const response = await upload(mf, wav, '0.wav'),
      r = await response.json();
    assert.equal(response.status, 200, JSON.stringify(r));
    assert.equal(r.text, speechFixtures[0].text);
    const wasmBytes = Number(response.headers.get('X-Wasm-Memory-Bytes'));
    wasmReadings.push(wasmBytes);
    sharedBytes = Math.max(sharedBytes, wasmBytes);
    if (i === 2 || i === 5 || i === 11) snapshots.push(await profile.checkpoint());
  }
  const stereo = await upload(mf, await readFile('test/output/formats/speech.wav'), 'stereo.wav');
  assert.equal(stereo.status, 200);
  await stereo.text();
  await profile.checkpoint();
  const boundary = await upload(mf, new Uint8Array(60 * 16000 * 2), 'boundary.pcm', { vad: true });
  assert.equal(boundary.status, 200);
  assert.equal((await boundary.json()).text, '');
  records.push({ id: 'sixty-second-boundary', passed: true });
  const memory = await profile.finish(
    sharedBytes,
    JSON.parse(await readFile('build/build-info.json')).uncompressedBundleBytes,
  );
  profile = undefined;
  // Sampled accounting has an explicit boundary and is not branded as platform peak.
  assert.ok(memory.accountedMemoryBytes < 128_000_000, JSON.stringify(memory));
  assert.equal(
    new Set(wasmReadings).size,
    1,
    'WASM allocation must plateau across repeated fixed-shape inference',
  );
  records.push({ id: 'repeat-and-memory', calls: 12, wasmReadings, snapshots, memory });
  const response = await mf.dispatchFetch('https://asr.test/v1/audio/realtime', {
    headers: { Authorization: 'Bearer local-key', Upgrade: 'websocket' },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket;
  ws.accept();
  const concurrent = await upload(mf, wav, '0.wav');
  assert.equal(concurrent.status, 429);
  assert.equal((await concurrent.json()).error.code, 'engine_busy');
  const cancelled = new Promise((resolve) =>
    ws.addEventListener('message', (e) => {
      if (JSON.parse(e.data).type === 'session.cancelled') resolve();
    }),
  );
  ws.send('{ "type": "session.cancel" }');
  await cancelled;
  const recovery = await upload(mf, wav, '0.wav');
  assert.equal(recovery.status, 200);
  assert.equal((await recovery.json()).text, speechFixtures[0].text);
  records.push({ id: 'concurrent-reject-cancel-recovery', passed: true });
  const tickets = await mf.dispatchFetch('https://asr.test/v1/audio/realtime/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer local-key' },
  });
  const { ticket } = await tickets.json();
  assert.equal(ticket.length, 64);
  const first = await mf.dispatchFetch(`https://asr.test/v1/audio/realtime?ticket=${ticket}`, {
    headers: { Upgrade: 'websocket' },
  });
  assert.equal(first.status, 101);
  first.webSocket.accept();
  first.webSocket.send('{"type":"session.cancel"}');
  const replay = await mf.dispatchFetch(`https://asr.test/v1/audio/realtime?ticket=${ticket}`, {
    headers: { Upgrade: 'websocket' },
  });
  assert.equal(replay.status, 401);
  records.push({ id: 'single-use-ticket', passed: true });
  await writeFile('test/output/stability-results.json', JSON.stringify(records, null, 2) + '\n');
  console.log(JSON.stringify(records));
} finally {
  if (profile) await profile.finish(0, 0);
  await mf.dispose();
}
