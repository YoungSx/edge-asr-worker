import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { decodeWav } from '../src/audio.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
const base =
  process.env.ASR_BASE_URL ?? JSON.parse(await readFile('deployment.json', 'utf8')).origin;
const key =
  process.env.ASR_API_KEY ??
  (await readFile(process.env.ASR_API_KEY_FILE ?? 'private/api-key', 'utf8')).trim();
if (new URL(base).protocol !== 'https:') throw new Error('Provide a deployed HTTPS origin.');
const authorization = { Authorization: 'Bearer ' + key };
const records = [];
const record = (id, details) => {
  records.push({ id, ...details });
  console.log(JSON.stringify(records.at(-1)));
};
const post = async (bytes, filename, fields = {}) => {
  const form = new FormData();
  form.set('file', new Blob([bytes]), filename);
  form.set('model', 'zipformer-zh');
  for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
  return fetch(new URL('/v1/audio/transcriptions', base), {
    method: 'POST',
    headers: authorization,
    body: form,
    signal: AbortSignal.timeout(60000),
  });
};
const wav = await readFile('research/upstream/test_wavs/0.wav'),
  source = decodeWav(new Uint8Array(wav));
for (const format of ['verbose_json', 'srt', 'vtt']) {
  const response = await post(wav, '0.wav', { response_format: format }),
    body = await response.text();
  assert.equal(response.status, 200, body);
  if (format === 'verbose_json') assert.equal(JSON.parse(body).text, speechFixtures[0].text);
  else assert.ok(body.includes('-->'));
  record(format, { status: response.status });
}
for (const format of ['mp3', 'm4a', 'ogg', 'wav']) {
  const local = JSON.parse(await readFile('test/output/feature-results.json', 'utf8')).find(
    (r) => r.id === format,
  );
  const response = await post(
      await readFile(`test/output/formats/speech.${format}`),
      `speech.${format}`,
    ),
    r = await response.json();
  assert.equal(response.status, 200, JSON.stringify(r));
  assert.equal(r.text, local.text);
  record(format, {
    status: response.status,
    text: r.text,
    codecBytes: Number(response.headers.get('X-Codec-Memory-Bytes')),
  });
}
const hot = await post(await readFile('research/upstream/test_wavs/1.wav'), '1.wav', {
  hotwords: '["金融动荡"]',
  hotword_score: 3,
  punctuation: true,
});
const hotBody = await hot.json();
assert.equal(hot.status, 200, JSON.stringify(hotBody));
assert.ok(hotBody.text.includes('金融动荡'));
assert.match(hotBody.text, /[。？]$/u);
record('hotword-punctuation', { text: hotBody.text });
const start = performance.now(),
  response = await post(wav, '0.wav', { stream: true, stream_format: 'legacy' });
assert.equal(response.status, 200);
assert.match(response.headers.get('content-type'), /event-stream/);
const reader = response.body.getReader(),
  decoder = new TextDecoder();
let buffer = '',
  partials = 0,
  firstPartialMs,
  doneMs,
  final;
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  for (;;) {
    const at = buffer.indexOf('\n\n');
    if (at < 0) break;
    const block = buffer.slice(0, at);
    buffer = buffer.slice(at + 2);
    const line = block.split('\n').find((s) => s.startsWith('data: '));
    if (!line) continue;
    const event = JSON.parse(line.slice(6));
    assert.notEqual(event.type, 'error', JSON.stringify(event));
    if (event.type === 'transcription.partial') {
      partials++;
      firstPartialMs ??= performance.now() - start;
    }
    if (event.type === 'transcription.done') {
      doneMs = performance.now() - start;
      final = event;
    }
  }
}
assert.equal(final?.text, speechFixtures[0].text);
assert.ok(
  doneMs - firstPartialMs > 100,
  'SSE partial text must reach the client before inference completes',
);
record('sse', { partials, firstPartialMs, doneMs, text: final.text });
const cancelResponse = await post(wav, '0.wav', { stream: true, stream_format: 'legacy' }),
  cancelReader = cancelResponse.body.getReader();
await cancelReader.read();
await cancelReader.cancel();
await delay(100);
const recoveryStart = performance.now();
let sseRecovery;
for (let attempt = 0; attempt < 3; attempt++) {
  sseRecovery = await post(wav, '0.wav');
  if (sseRecovery.status !== 429) break;
  const error = await sseRecovery.json();
  assert.equal(error.error.code, 'engine_busy');
  await delay(Math.min(1000, Number(sseRecovery.headers.get('Retry-After') ?? 1) * 1000));
}
assert.equal(sseRecovery.status, 200);
assert.equal((await sseRecovery.json()).text, speechFixtures[0].text);
record('sse-cancel-recovery', {
  recoveryStatus: 200,
  recoveryMs: performance.now() - recoveryStart,
});

const ticketResponse = await fetch(new URL('/v1/audio/realtime/sessions', base), {
  method: 'POST',
  headers: authorization,
  signal: AbortSignal.timeout(10000),
});
const ticketBody = await ticketResponse.json();
assert.equal(ticketResponse.status, 200, JSON.stringify(ticketBody));
async function session(ticket) {
  const url = new URL('/v1/audio/realtime', base);
  url.protocol = 'wss:';
  if (ticket) url.searchParams.set('ticket', ticket);
  const ws = new WebSocket(url, ticket ? {} : { headers: authorization });
  const events = [];
  let waiter;
  const wait = (type) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error('WebSocket event timeout: ' + type)),
        25000,
      );
      waiter = {
        type,
        resolve: (e) => {
          clearTimeout(timeout);
          resolve(e);
        },
        reject: (e) => {
          clearTimeout(timeout);
          reject(e);
        },
      };
    });
  ws.on('message', (data) => {
    const event = JSON.parse(data);
    events.push({ ...event, clientMs: performance.now() });
    if (event.type === 'error') {
      waiter?.reject(new Error(JSON.stringify(event)));
      return;
    }
    if (waiter?.type === event.type) {
      waiter.resolve(event);
      waiter = undefined;
    }
  });
  ws.on('error', (error) => waiter?.reject(error));
  ws.on('close', () => {
    if (waiter) {
      waiter.reject(new Error('Closed before ' + waiter.type));
      waiter = undefined;
    }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, events, wait };
}
const realtime = await session(ticketBody.ticket);
let ready = realtime.wait('session.ready');
realtime.ws.send(
  JSON.stringify({ type: 'session.start', model: 'zipformer-zh', sample_rate: 16000, vad: false }),
);
await ready;
const replayURL = new URL('/v1/audio/realtime', base);
replayURL.searchParams.set('ticket', ticketBody.ticket);
const replay = await fetch(replayURL, { signal: AbortSignal.timeout(10000) });
assert.equal(replay.status, 401);
record('single-use-ticket', { replayStatus: replay.status });
const wsStart = performance.now();
for (let at = 0; at < source.length; at += 3200) {
  const frame = source.subarray(at, at + 3200),
    pcm = new Uint8Array(frame.length * 2),
    view = new DataView(pcm.buffer);
  for (let i = 0; i < frame.length; i++) view.setInt16(i * 2, Math.round(frame[i] * 32768), true);
  const ack = realtime.wait('audio.ack');
  realtime.ws.send(pcm);
  await ack;
  await delay(Math.max(0, wsStart + ((at + frame.length) / 16000) * 1000 - performance.now()));
}
const uploadEndedMs = performance.now() - wsStart;
assert.ok(realtime.events.some((e) => e.type === 'transcription.partial'));
const completed = realtime.wait('transcription.done');
realtime.ws.send('{"type":"session.end"}');
const finished = await completed;
assert.equal(finished.text, speechFixtures[0].text);
record('paced-websocket', {
  audioSeconds: source.length / 16000,
  firstPartialMs:
    realtime.events.find((e) => e.type === 'transcription.partial').clientMs - wsStart,
  uploadEndedMs,
  doneMs: performance.now() - wsStart,
  partials: realtime.events.filter((e) => e.type === 'transcription.partial').length,
  text: finished.text,
});
const cancel = await session();
ready = cancel.wait('session.ready');
cancel.ws.send(
  JSON.stringify({ type: 'session.start', model: 'zipformer-zh', sample_rate: 16000 }),
);
await ready;
const busy = await post(wav, '0.wav');
assert.equal(busy.status, 429);
const busyBody = await busy.json();
assert.equal(busyBody.error.code, 'engine_busy');
const cancelled = cancel.wait('session.cancelled');
cancel.ws.send('{ "type": "session.cancel" }');
await cancelled;
await delay(100);
const recovered = await post(wav, '0.wav');
assert.equal(recovered.status, 200);
assert.equal((await recovered.json()).text, speechFixtures[0].text);
record('concurrent-cancel-recovery', { busyStatus: 429, recoveryStatus: 200 });
const long = new Uint8Array(32 * 16000 * 2),
  longView = new DataView(long.buffer);
for (let i = 0; i < long.length / 2; i++)
  longView.setInt16(
    i * 2,
    i >= 15 * 16000 && i < 16 * 16000 ? 0 : Math.round(source[i % source.length] * 32768),
    true,
  );
const longResponse = await post(long, 'long.pcm', { vad: true, response_format: 'verbose_json' }),
  longBody = await longResponse.json();
assert.equal(longResponse.status, 200, JSON.stringify(longBody));
assert.equal(longBody.duration, 32);
assert.ok(longBody.segments.length >= 2);
record('long-vad', { duration: 32, segments: longBody.segments.length });
for (let i = 0; i < 5; i++) {
  const response = await post(wav, '0.wav');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, speechFixtures[0].text);
}
record('repeated', { requests: 5, passed: true });
await writeFile(
  'test/output/cloud-feature-results.json',
  JSON.stringify(
    {
      checkedUtc: new Date().toISOString(),
      plan: { name: 'Workers Free', source: 'user_confirmation', confirmedUtcDate: '2026-12-21' },
      records,
    },
    null,
    2,
  ) + '\n',
);
