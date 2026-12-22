import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';
import { localWorker, upload } from './local-worker.mjs';
import { memoryProfile } from './memory-profile.mjs';

const cloud = process.argv.includes('--cloud');
const origin = cloud ? process.env.ASR_BASE_URL : 'https://asr.test';
if (cloud && !origin) throw new Error('Set ASR_BASE_URL');
const key = cloud
  ? (await readFile(process.env.ASR_API_KEY_FILE ?? 'private/api-key', 'utf8')).trim()
  : 'local-key';
const mf = cloud ? undefined : localWorker();
const records = [];
const record = (check, details = {}) => {
  records.push({ check, ...details });
  console.log(JSON.stringify(records.at(-1)));
};
const request = async (path, options = {}) => {
  const url = new URL(path, origin);
  const headers = { Authorization: 'Bearer ' + key, ...options.headers };
  return cloud
    ? fetch(url, { ...options, headers, signal: AbortSignal.timeout(60000) })
    : mf.dispatchFetch(url, { ...options, headers });
};
const file = async (audio, name, fields) => {
  if (!cloud) return upload(mf, audio, name, fields);
  const form = new FormData();
  form.set('file', new Blob([audio]), name);
  for (const [name, value] of Object.entries(fields)) form.set(name, String(value));
  return request('/v1/audio/transcriptions', { method: 'POST', body: form });
};
const stream = async (response, started = performance.now()) => {
  assert.equal(
    response.status,
    200,
    await (response.status === 200 ? Promise.resolve('') : response.text()),
  );
  let pending = '',
    delta = '',
    done;
  const events = [];
  let first;
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true });
    for (;;) {
      const end = pending.indexOf('\n\n');
      if (end < 0) break;
      const block = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const line = block.split('\n').find((line) => line.startsWith('data: '));
      if (!line) continue;
      const event = JSON.parse(line.slice(6));
      events.push(event);
      assert.notEqual(event.type, 'error', JSON.stringify(event));
      if (event.type === 'transcript.text.delta') {
        first ??= performance.now() - started;
        delta += event.delta;
      }
      if (event.type === 'transcript.text.done') {
        assert.equal(done, undefined);
        done = event;
      }
    }
  }
  assert.ok(done, 'Require a done event');
  assert.equal(delta, done.text);
  assert.ok(events.length > 1);
  return { events, text: done.text, firstPartialMs: first, doneMs: performance.now() - started };
};
async function socket(path) {
  let ws;
  if (cloud) {
    const url = new URL(path, origin);
    url.protocol = 'wss:';
    ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + key } });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
  } else {
    const response = await request(path, { headers: { Upgrade: 'websocket' } });
    assert.equal(response.status, 101);
    ws = response.webSocket;
  }
  const events = [];
  const waits = new Set();
  ws.addEventListener('message', (message) => {
    const event = JSON.parse(
      typeof message.data === 'string' ? message.data : new TextDecoder().decode(message.data),
    );
    events.push(event);
    if (event.type === 'error') {
      for (const wait of waits) {
        clearTimeout(wait.timer);
        wait.reject(new Error(JSON.stringify(event)));
      }
      waits.clear();
      return;
    }
    for (const wait of waits)
      if (wait.predicate(event)) {
        clearTimeout(wait.timer);
        waits.delete(wait);
        wait.resolve(event);
      }
  });
  if (!cloud) ws.accept();
  const next = (predicate) => {
    const ready = events.find(predicate);
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const wait = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          waits.delete(wait);
          reject(new Error('WebSocket event timeout: ' + JSON.stringify(events.slice(-3))));
        }, 30000),
      };
      waits.add(wait);
    });
  };
  return {
    ws,
    events,
    next,
    close() {
      for (const wait of waits) clearTimeout(wait.timer);
      waits.clear();
      ws.close(1000, 'test complete');
    },
  };
}

let profile;
let peakWasm = 0;
await mkdir('test/output', { recursive: true });
try {
  if (mf) {
    await mf.ready;
    profile = await memoryProfile(mf);
  }
  const discovery = await request('/v1/models');
  const catalog = await discovery.json();
  assert.equal(discovery.status, 200);
  assert.deepEqual(
    catalog.data.map((model) => model.id),
    ['zipformer-zh', 'moonshine-zh', 'moonshine-en'],
  );
  assert.deepEqual(catalog.data[2].capabilities.languages, ['en']);
  record('model-discovery');
  const chinese = await readFile('research/upstream/test_wavs/0.wav');
  const englishSource = 'research/benchmark/fleurs-en-3.wav';
  const englishFile = 'test/output/model-integration-en.wav';
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-i',
    englishSource,
    '-ar',
    '16000',
    '-ac',
    '1',
    englishFile,
  ]);
  const english = await readFile(englishFile);
  const texts = {};
  for (const model of ['moonshine-zh', 'moonshine-en', 'zipformer-zh', 'moonshine-en']) {
    const audio = model.endsWith('-en') ? english : chinese;
    const response = await file(audio, 'speech.wav', {
      model,
      response_format: 'verbose_json',
      'timestamp_granularities[]': 'word',
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.language, model.endsWith('-en') ? 'en' : 'zh');
    assert.ok(result.text);
    if (texts[model]) assert.equal(result.text, texts[model]);
    else texts[model] = result.text;
    peakWasm = Math.max(peakWasm, Number(response.headers.get('X-Wasm-Memory-Bytes')));
    assert.ok(peakWasm <= 96 * 1024 * 1024);
    if (!cloud && model.startsWith('moonshine')) {
      const source = model.endsWith('-en') ? englishFile : 'research/upstream/test_wavs/0.wav';
      const native = JSON.parse(
        execFileSync(
          process.env.ASR_MODEL_PYTHON ?? '.venv/bin/python',
          [
            'scripts/moonshine-reference.py',
            `research/moonshine/${model}`,
            source,
            '--incremental',
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(
        result.text,
        native.text,
        'Match independent native ORT with the same incremental acoustic windows',
      );
    }
    record('file-and-model-switch', { model, wasmBytes: peakWasm });
  }
  for (const model of ['moonshine-zh', 'moonshine-en']) {
    const audio = model.endsWith('-en') ? english : chinese;
    const started = performance.now();
    const result = await stream(
      await file(audio, 'speech.wav', { model, stream: true, include: '["logprobs"]' }),
      started,
    );
    assert.ok(result.text);
    assert.ok(result.firstPartialMs < result.doneMs);
    const scores = result.events.find((event) => event.type === 'transcript.text.done').logprobs;
    assert.ok(
      scores.length &&
        scores.every((score) => Number.isFinite(score.logprob) && score.logprob <= 0),
    );
    record('sse-append-only-and-logprobs', {
      model,
      firstPartialMs: result.firstPartialMs,
      doneMs: result.doneMs,
    });
    const connection = await socket('/v1/audio/realtime');
    try {
      connection.ws.send(
        JSON.stringify({ type: 'session.start', model, sample_rate: 16000, vad: false }),
      );
      await connection.next((event) => event.type === 'session.ready');
      const data = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
      let at = 12,
        bytes;
      while (at + 8 <= audio.length) {
        const name = audio.toString('ascii', at, at + 4),
          size = data.getUint32(at + 4, true);
        if (name === 'data') {
          bytes = audio.subarray(at + 8, at + 8 + size);
          break;
        }
        at += 8 + size + (size % 2);
      }
      assert.ok(bytes);
      for (let at = 0, sequence = 1; at < bytes.length; at += 6400, sequence++) {
        connection.ws.send(bytes.subarray(at, at + 6400));
        await connection.next((event) => event.type === 'audio.ack' && event.sequence === sequence);
      }
      connection.ws.send(JSON.stringify({ type: 'session.end' }));
      const done = await connection.next((event) => event.type === 'transcription.done');
      assert.equal(done.text, result.text);
      assert.equal(
        connection.events.filter((event) => event.type === 'transcription.done').length,
        1,
      );
      assert.ok(!connection.events.some((event) => event.type === 'error'));
      peakWasm = Math.max(peakWasm, done.wasmBytes ?? 0);
      record('raw-realtime-completion', {
        model,
        partials: connection.events.filter((event) => event.type === 'transcription.partial')
          .length,
      });
    } finally {
      connection.close();
    }
  }
  const standard = await socket('/v1/realtime?intent=transcription');
  try {
    await standard.next((event) => event.type === 'session.created');
    standard.ws.send(
      JSON.stringify({
        type: 'session.update',
        session: {
          audio: { input: { transcription: { model: 'moonshine-en' }, turn_detection: null } },
        },
      }),
    );
    const updated = await standard.next((event) => event.type === 'session.updated');
    assert.equal(updated.session.audio.input.transcription.language, 'en');
    const pcmFile = 'test/output/model-integration-en.pcm';
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-i',
      englishFile,
      '-ar',
      '24000',
      '-ac',
      '1',
      '-f',
      's16le',
      pcmFile,
    ]);
    const bytes = await readFile(pcmFile);
    for (let at = 0; at < bytes.length; at += 9600) {
      standard.ws.send(
        JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: bytes.subarray(at, at + 9600).toString('base64'),
        }),
      );
      // The GA protocol has no per-packet acknowledgement; keep input paced
      // within its advertised two-second queue instead of sending a burst.
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    standard.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    const done = await standard.next(
      (event) => event.type === 'conversation.item.input_audio_transcription.completed',
    );
    assert.ok(done.transcript);
    const delta = standard.events
      .filter((event) => event.type === 'conversation.item.input_audio_transcription.delta')
      .map((event) => event.delta)
      .join('');
    assert.equal(delta, done.transcript);
    assert.ok(!standard.events.some((event) => event.type === 'error'));
    record('openai-realtime-english-completion');
  } finally {
    standard.close();
  }
  const cancel = await file(chinese, 'speech.wav', { model: 'moonshine-zh', stream: true });
  assert.equal(cancel.status, 200);
  const reader = cancel.body.getReader();
  await reader.read();
  await reader.cancel();
  const recoveryStarted = performance.now();
  let recovery, silence;
  for (let attempt = 0; attempt < 6; attempt++) {
    recovery = await file(new Uint8Array(16000 * 2), 'silence.pcm', { model: 'moonshine-en' });
    silence = await recovery.json();
    if (recovery.status === 200) break;
    assert.equal(recovery.status, 429);
    assert.equal(silence.error.code, 'engine_busy');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal(recovery.status, 200, JSON.stringify(silence));
  assert.equal(silence.text, '');
  record('cancel-recovery-and-silence', { recoveryMs: performance.now() - recoveryStarted });
  for (const fields of [
    { model: 'moonshine-en', language: 'zh' },
    { model: 'moonshine-en', keywords: '["hello"]' },
  ]) {
    const response = await file(english, 'speech.wav', fields);
    assert.equal(response.status, 400);
    record('capability-rejection', { param: (await response.json()).error.param });
  }
  const memory = profile
    ? await profile.finish(
        peakWasm,
        JSON.parse(await readFile('build/build-info.json')).uncompressedBundleBytes,
      )
    : undefined;
  profile = undefined;
  const evidence = {
    checkedUtc: new Date().toISOString(),
    scope: cloud
      ? 'Actual Cloudflare functional acceptance; platform memory telemetry is separate'
      : 'Actual local workerd, native reference, functional acceptance and sampled memory accounting',
    records,
    peakWasm,
    memory,
  };
  await writeFile(
    `test/output/model-integration${cloud ? '-cloud' : ''}.json`,
    JSON.stringify(evidence, null, 2) + '\n',
  );
  console.log(
    JSON.stringify({
      checks: records.length,
      peakWasm,
      accountedMemoryBytes: memory?.accountedMemoryBytes,
    }),
  );
} finally {
  if (profile) await profile.finish(peakWasm, 0);
  if (mf) await mf.dispose();
}
