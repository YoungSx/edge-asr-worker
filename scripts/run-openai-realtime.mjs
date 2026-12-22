import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import OpenAI, { toFile } from 'openai';
import { OpenAIRealtimeWS } from 'openai/realtime/ws';
import { localWorker } from './local-worker.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
import { characterDistance } from './compare.mjs';
import { RealtimeResampler } from '../src/resampler.mjs';

await mkdir('test/output', { recursive: true });
const mf = localWorker();
const records = [],
  connections = [];
const record = (id, data) => {
  records.push({ id, ...data });
  console.log(JSON.stringify(records.at(-1)));
};
try {
  const origin = await mf.ready;
  const baseURL = new URL('/v1', origin).href;
  const client = new OpenAI({ apiKey: 'local-key', baseURL, maxRetries: 0 });
  const wav = await readFile('research/upstream/test_wavs/0.wav');
  const pcm = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      'research/upstream/test_wavs/0.wav',
      '-ar',
      '24000',
      '-ac',
      '1',
      '-f',
      's16le',
      'pipe:1',
    ],
    { maxBuffer: 2000000 },
  );
  const floats = Float32Array.from(
    { length: pcm.length / 2 },
    (_, i) => pcm.readInt16LE(i * 2) / 32768,
  );
  const normalized = new RealtimeResampler().push(floats, true);
  const referenceBytes = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      's16le',
      '-ar',
      '24000',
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
    { input: pcm, maxBuffer: 2000000 },
  );
  const reference = new Float32Array(
    referenceBytes.buffer,
    referenceBytes.byteOffset,
    referenceBytes.length / 4,
  );
  assert.ok(Math.abs(normalized.length - reference.length) <= 1);
  let squared = 0;
  for (let i = 0; i < Math.min(normalized.length, reference.length); i++)
    squared += (normalized[i] - reference[i]) ** 2;
  const rmse = Math.sqrt(squared / Math.min(normalized.length, reference.length));
  assert.ok(rmse < 0.001, 'Streaming resampling must agree with the independent FFmpeg reference');
  record('24khz-resampling', { samples: normalized.length, ffmpegRmse: rmse });

  async function connect(apiKey = 'local-key') {
    const wsClient = new OpenAI({
      apiKey,
      baseURL: baseURL.replace('http:', 'ws:'),
      maxRetries: 0,
    });
    const rt = new OpenAIRealtimeWS({ intent: 'transcription' }, wsClient);
    connections.push(rt);
    const events = [],
      waiters = [];
    let terminal;
    const wait = (type) =>
      new Promise((resolve, reject) => {
        if (terminal) {
          reject(terminal);
          return;
        }
        const waiting = {
          type,
          resolve,
          reject,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiting), 1);
            reject(new Error('Timed out waiting for ' + type));
          }, 30000),
        };
        waiters.push(waiting);
      });
    rt.on('error', (error) => {
      if (error.error) return; // Correlated server errors are consumed by the event waiter.
      terminal = error;
      for (const waiting of waiters.splice(0)) {
        clearTimeout(waiting.timer);
        waiting.reject(error);
      }
    });
    rt.on('event', (event) => {
      events.push({ ...event, clientMs: performance.now() });
      const at = waiters.findIndex((waiting) => waiting.type === event.type);
      if (at >= 0) {
        const waiting = waiters.splice(at, 1)[0];
        clearTimeout(waiting.timer);
        waiting.resolve(event);
      } else if (event.type === 'error') {
        terminal = new Error(JSON.stringify(event.error));
        for (const waiting of waiters.splice(0)) {
          clearTimeout(waiting.timer);
          waiting.reject(terminal);
        }
      }
    });
    rt.socket.on('close', () => {
      terminal ??= new Error('Realtime connection closed');
      for (const waiting of waiters.splice(0)) {
        clearTimeout(waiting.timer);
        waiting.reject(terminal);
      }
    });
    const created = await wait('session.created');
    assert.equal(created.session.type, 'transcription');
    assert.equal(created.session.audio.input.format.rate, 24000);
    assert.ok(created.event_id);
    assert.equal(rt.url.pathname, '/v1/realtime');
    assert.equal(rt.url.searchParams.get('intent'), 'transcription');
    return { rt, wait, events, created };
  }
  async function close(connection) {
    if (connection.rt.socket.readyState === 3) return;
    const closed = new Promise((resolve) => connection.rt.socket.once('close', resolve));
    connection.rt.close();
    await closed;
  }
  async function sendAudio(connection, audio) {
    const started = performance.now();
    for (let at = 0; at < audio.length; at += 9600) {
      const frame = audio.subarray(at, at + 9600);
      connection.rt.send({ type: 'input_audio_buffer.append', audio: frame.toString('base64') });
      await delay(Math.max(0, started + ((at + frame.length) / 48000) * 1000 - performance.now()));
    }
    return { started, uploadEndedMs: performance.now() - started };
  }
  const session = await connect();
  const updated = session.wait('session.updated');
  session.rt.send({
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          transcription: { model: 'zipformer-zh', language: 'zh' },
          turn_detection: null,
        },
      },
    },
  });
  assert.equal((await updated).session.audio.input.turn_detection, null);
  const tailError = session.wait('error');
  session.rt.send({ type: 'input_audio_buffer.append', audio: Buffer.alloc(2).toString('base64') });
  session.rt.send({ type: 'session.update', session: {}, event_id: 'tail-update' });
  const tailResult = await tailError;
  assert.equal(tailResult.error.code, 'invalid_state');
  assert.equal(tailResult.error.event_id, 'tail-update');
  const tailCleared = session.wait('input_audio_buffer.cleared');
  session.rt.send({ type: 'input_audio_buffer.clear' });
  await tailCleared;
  const vocabularyError = session.wait('error');
  session.rt.send({
    type: 'session.update',
    session: { audio: { input: { transcription: { keywords: ['🦄'] } } } },
  });
  assert.equal((await vocabularyError).error.param, 'keywords');
  const restored = session.wait('session.updated');
  session.rt.send({ type: 'session.update', session: {} });
  const restoredSession = (await restored).session;
  assert.equal(restoredSession.audio.input.transcription.keywords, undefined);
  record('session-validation-recovery', {
    resamplerTailRejected: true,
    vocabularyParam: 'keywords',
    settingsPreserved: true,
  });
  const busy = await client.audio.transcriptions
    .create({ file: await toFile(wav, '0.wav'), model: 'zipformer-zh' })
    .catch((error) => error);
  assert.equal(busy.status, 429);
  assert.equal(busy.code, 'engine_busy');
  assert.ok(busy.requestID);
  const timing = await sendAudio(session, pcm);
  const committed = session.wait('input_audio_buffer.committed');
  const completion = session.wait('conversation.item.input_audio_transcription.completed');
  session.rt.send({ type: 'input_audio_buffer.commit' });
  const item = await committed,
    result = await completion;
  assert.equal(result.item_id, item.item_id);
  assert.equal(result.transcript, speechFixtures[0].text);
  assert.equal(result.content_index, 0);
  const deltas = session.events.filter(
    (event) =>
      event.type === 'conversation.item.input_audio_transcription.delta' &&
      event.item_id === item.item_id,
  );
  assert.equal(deltas.map((event) => event.delta).join(''), result.transcript);
  assert.ok(deltas[0].clientMs - timing.started < timing.uploadEndedMs);
  record('official-sdk-realtime', {
    text: result.transcript,
    deltas: deltas.length,
    firstDeltaMs: deltas[0].clientMs - timing.started,
    uploadEndedMs: timing.uploadEndedMs,
    busyStatus: 429,
  });

  const error = session.wait('error');
  session.rt.send({ type: 'input_audio_buffer.commit', event_id: 'empty-commit' });
  assert.equal((await error).error.event_id, 'empty-commit');
  const cleared = session.wait('input_audio_buffer.cleared');
  session.rt.send({
    type: 'input_audio_buffer.append',
    audio: pcm.subarray(0, 48000).toString('base64'),
  });
  session.rt.send({ type: 'input_audio_buffer.clear' });
  await cleared;
  const recoveryTiming = await sendAudio(session, pcm);
  const secondCommit = session.wait('input_audio_buffer.committed');
  const recovered = session.wait('conversation.item.input_audio_transcription.completed');
  session.rt.send({ type: 'input_audio_buffer.commit' });
  const secondItem = await secondCommit,
    secondResult = await recovered;
  assert.equal(secondItem.previous_item_id, item.item_id);
  assert.notEqual(secondItem.item_id, item.item_id);
  assert.equal(secondResult.transcript, speechFixtures[0].text);
  record('clear-and-second-turn', {
    text: secondResult.transcript,
    audioSeconds: recoveryTiming.uploadEndedMs / 1000,
    orderedItems: true,
  });

  const vadUpdated = session.wait('session.updated');
  session.rt.send({
    type: 'session.update',
    session: {
      type: 'transcription',
      audio: {
        input: {
          turn_detection: {
            type: 'server_vad',
            threshold: 0.5,
            prefix_padding_ms: 200,
            silence_duration_ms: 600,
          },
        },
      },
    },
  });
  await vadUpdated;
  const vadCompletion = session.wait('conversation.item.input_audio_transcription.completed');
  await sendAudio(session, Buffer.concat([pcm, Buffer.alloc(48000)]));
  const vadResult = await vadCompletion;
  assert.ok(characterDistance(vadResult.transcript, speechFixtures[0].text) <= 1);
  assert.ok(
    session.events.some(
      (event) =>
        event.type === 'input_audio_buffer.speech_started' && event.item_id === vadResult.item_id,
    ),
  );
  assert.ok(
    session.events.some(
      (event) =>
        event.type === 'input_audio_buffer.speech_stopped' && event.item_id === vadResult.item_id,
    ),
  );
  record('server-vad', {
    text: vadResult.transcript,
    referenceCharacterEdits: characterDistance(vadResult.transcript, speechFixtures[0].text),
  });
  const silentCompletion = session.wait('conversation.item.input_audio_transcription.completed');
  session.rt.send({ type: 'input_audio_buffer.commit' });
  const silentResult = await silentCompletion;
  assert.equal(silentResult.transcript, '');
  assert.ok(silentResult.usage.seconds >= 1);
  record('vad-silence-commit', {
    text: silentResult.transcript,
    usageSeconds: silentResult.usage.seconds,
  });
  const secret = await client.realtime.clientSecrets.create({
    expires_after: { anchor: 'created_at', seconds: 60 },
    session: {
      type: 'transcription',
      audio: { input: { transcription: { model: 'zipformer-zh' }, turn_detection: null } },
    },
  });
  assert.equal(secret.value.length, 64);
  assert.ok(secret.expires_at > Date.now() / 1000);
  assert.equal(secret.session.type, 'transcription');
  assert.ok(secret.session.id.startsWith('sess_'));
  assert.equal(secret.session.object, 'realtime.transcription_session');
  await close(session);
  for (let attempt = 0; attempt < 2; attempt++) {
    const temporary = await connect(secret.value);
    assert.equal(temporary.created.session.audio.input.turn_detection, null);
    await close(temporary);
  }
  record('reusable-client-secret', { connections: 2, configuredSession: true });
  const recoveredHttp = await client.audio.transcriptions.create({
    file: await toFile(wav, '0.wav'),
    model: 'zipformer-zh',
  });
  assert.equal(recoveredHttp.text, speechFixtures[0].text);
  const fileEvents = await Array.fromAsync(
    await client.audio.transcriptions.create({
      file: await toFile(wav, '0.wav'),
      model: 'zipformer-zh',
      stream: true,
    }),
  );
  assert.equal(fileEvents.at(-1).type, 'transcript.text.done');
  assert.equal(
    fileEvents
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    speechFixtures[0].text,
  );
  record('default-sse-and-http-recovery', {
    streamEvents: fileEvents.length,
    text: recoveredHttp.text,
  });
  await writeFile(
    'test/output/openai-realtime-results.json',
    JSON.stringify({ checkedUtc: new Date().toISOString(), sdk: '7.80.0', records }, null, 2) +
      '\n',
  );
} finally {
  for (const rt of connections) rt.close();
  await mf.dispose();
}
