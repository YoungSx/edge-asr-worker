import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { localWorker, upload } from './local-worker.mjs';
import { decodeWav } from '../src/audio.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
import { characterDistance } from './compare.mjs';
const mf = localWorker();
try {
  await mf.ready;
  const wav = await readFile('research/upstream/test_wavs/0.wav'),
    source = decodeWav(new Uint8Array(wav));
  const response = await mf.dispatchFetch('https://asr.test/v1/audio/realtime', {
    headers: { Authorization: 'Bearer local-key', Upgrade: 'websocket' },
  });
  assert.equal(response.status, 101);
  const socket = response.webSocket;
  socket.accept();
  let waiting;
  const completedSegments = [];
  let partials = 0;
  socket.addEventListener('message', (event) => {
    const data = JSON.parse(event.data);
    if (data.type === 'transcription.segment') completedSegments.push(data);
    if (data.type === 'transcription.partial') partials++;
    if (data.type === 'error') {
      waiting?.reject(new Error(JSON.stringify(data)));
      return;
    }
    if (waiting?.type === data.type) {
      waiting.resolve(data);
      waiting = undefined;
    }
  });
  socket.addEventListener('close', () =>
    waiting?.reject(new Error('Closed before expected event')),
  );
  const wait = (type) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Endurance event timeout: ' + type)), 20000);
      waiting = {
        type,
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  let ready = wait('session.ready');
  socket.send(
    JSON.stringify({ type: 'session.start', model: 'zipformer-zh', sample_rate: 16000, vad: true }),
  );
  await ready;
  const seconds = 600,
    samples = seconds * 16000,
    period = source.length + 16000;
  const started = performance.now();
  let audioDuration;
  for (let at = 0; at < samples; at += 16000) {
    const length = Math.min(16000, samples - at),
      pcm = new Uint8Array(length * 2),
      view = new DataView(pcm.buffer);
    for (let i = 0; i < length; i++) {
      const position = (at + i) % period;
      view.setInt16(
        i * 2,
        position < source.length ? Math.round(source[position] * 32768) : 0,
        true,
      );
    }
    const ack = wait('audio.ack');
    socket.send(pcm);
    audioDuration = (await ack).audio_duration;
  }
  assert.equal(audioDuration, 600);
  assert.ok(partials > 0);
  const final = wait('transcription.done');
  socket.send('{"type":"session.end"}');
  const result = await final;
  assert.equal(result.duration, 600);
  assert.ok(result.segments.length >= 89);
  assert.equal(completedSegments.length, result.segments.length);
  assert.ok(
    result.segments.every(
      (segment, i) =>
        segment.start >= 0 &&
        segment.start <= segment.end &&
        segment.end <= 600 &&
        (!i || segment.start >= result.segments[i - 1].end),
    ),
    'Segment timeline must remain ordered for the whole session',
  );
  const expected = speechFixtures[0].text;
  const complete = result.segments.filter((segment) => segment.end - segment.start > 5.5),
    edits = complete.map((segment) => characterDistance(segment.text, expected));
  assert.ok(complete.length >= 89, 'All complete utterances must produce a segment');
  assert.ok(
    edits.every((distance) => distance <= 4),
    'Long session must preserve the repeated reference utterance',
  );
  assert.ok(result.wasmBytes <= 96 * 1024 * 1024);
  const recovery = await upload(mf, wav, '0.wav');
  assert.equal(recovery.status, 200);
  assert.equal((await recovery.json()).text, expected);
  const report = {
    checkedUtc: new Date().toISOString(),
    audioSeconds: 600,
    wallSeconds: (performance.now() - started) / 1000,
    segments: result.segments.length,
    completeUtterances: complete.length,
    maxReferenceCharacterEdits: Math.max(...edits),
    partialEvents: partials,
    wasmBytes: result.wasmBytes,
    orderedTimeline: true,
    recoveryStatus: 200,
    scope:
      'Actual workerd WebSocket and model inference; audio sent faster than realtime. The 600-second wall timer is separately tested with the protocol clock.',
  };
  await writeFile(
    'test/output/realtime-endurance-results.json',
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(report));
} finally {
  await mf.dispose();
}
