import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { localWorker, upload } from './local-worker.mjs';
import { decodeWav } from '../src/audio.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
import { createAudioDecoder } from '../src/codec-adapter.mjs';
import { characterDistance } from './compare.mjs';
import OpenAI, { toFile } from 'openai';
import { setTimeout as delay } from 'node:timers/promises';
await mkdir('test/output/formats', { recursive: true });
const mf = localWorker({
    bindings: {
      ASR_API_KEY: 'local-key',
      DAILY_ATTEMPTS: '1000',
      DAILY_RESERVED_SECONDS: '10000',
      CORS_ORIGINS: 'https://client.example',
    },
  }),
  records = [];
const decodeCodec = createAudioDecoder(new WebAssembly.Module(await readFile('build/codecs.wasm')));
const record = (id, details) => {
  records.push({ id, ...details });
  console.log(JSON.stringify(records.at(-1)));
};
try {
  await mf.ready;
  const preflight = await mf.dispatchFetch('https://asr.test/v1/audio/transcriptions', {
    method: 'OPTIONS',
    headers: { Origin: 'https://client.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'https://client.example');
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /X-Client-Request-Id/);
  const denied = await mf.dispatchFetch('https://asr.test/v1/audio/transcriptions', {
    method: 'OPTIONS',
    headers: { Origin: 'https://untrusted.example' },
  });
  assert.equal(denied.status, 403);
  const unauthorized = await mf.dispatchFetch('https://asr.test/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Origin: 'https://client.example' },
  });
  assert.equal(unauthorized.status, 401);
  assert.ok(unauthorized.headers.get('X-Request-Id'));
  assert.match(unauthorized.headers.get('Access-Control-Expose-Headers'), /X-Request-Id/);
  record('cors-auth', { preflight: 204, denied: 403, unauthorized: 401 });
  const wav = await readFile('research/upstream/test_wavs/0.wav'),
    expected = speechFixtures[0].text;
  const client = new OpenAI({
    apiKey: 'local-key',
    baseURL: 'https://asr.test/v1',
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      // The SDK probes the fetch implementation's native FormData support.
      if (request.url.startsWith('data:')) return fetch(request);
      return mf.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: request.method === 'GET' ? undefined : await request.arrayBuffer(),
        signal: request.signal,
      });
    },
  });
  const models = await client.models.list();
  assert.deepEqual(
    models.data.map((model) => model.id),
    ['zipformer-zh', 'moonshine-zh', 'moonshine-en'],
  );
  assert.equal((await client.models.retrieve('zipformer-zh')).object, 'model');
  await assert.rejects(
    client.models.retrieve('unknown'),
    (error) => error.status === 404 && error.code === 'model_not_found',
  );
  const traced = await client.models
    .list({ headers: { 'X-Client-Request-Id': 'asr-sdk-check' } })
    .withResponse();
  assert.ok(traced.response.headers.get('X-Request-Id'));
  for (const value of ['x'.repeat(513), 'non-ascii-é'])
    await assert.rejects(
      client.models.list({ headers: { 'X-Client-Request-Id': value } }),
      (error) => error.status === 400 && error.param === 'X-Client-Request-Id' && !!error.requestID,
    );
  const { data: sdkResult, response: sdkResponse } = await client.audio.transcriptions
    .create({
      file: await toFile(wav, '0.wav'),
      model: 'zipformer-zh',
    })
    .withResponse();
  assert.equal(sdkResult.text, expected);
  assert.ok(sdkResponse.headers.get('X-Request-Id'));
  const hinted = await client.audio.transcriptions.create({
    file: await toFile(wav, '0.wav'),
    model: 'zipformer-zh',
    languages: ['zh'],
    keywords: ['研究'],
  });
  assert.equal(hinted.text, expected);
  for (const [fields, param] of [
    [{ languages: ['en'] }, 'languages'],
    [{ languages: ['zh'], language: 'zh' }, 'languages'],
    [{ keywords: ['研究'], hotwords: '["研究"]' }, 'keywords'],
    [{ keywords: ['🦄'] }, 'keywords'],
    [{ chunking_strategy: { type: 'server_vad', silence_duration_ms: 0 } }, 'chunking_strategy'],
  ])
    await assert.rejects(
      client.audio.transcriptions.create({
        file: await toFile(wav, '0.wav'),
        model: 'zipformer-zh',
        ...fields,
      }),
      (error) => error.status === 400 && error.param === param && !!error.requestID,
    );
  record('openai-request-fields', {
    languageHint: 'zh',
    keywordBias: true,
    clientRequestIdValidation: true,
    structuredErrors: 5,
  });
  const timestampResult = await client.audio.transcriptions.create({
    file: await toFile(wav, '0.wav'),
    model: 'zipformer-zh',
    response_format: 'verbose_json',
    timestamp_granularities: ['word', 'segment'],
  });
  assert.equal(timestampResult.text, expected);
  assert.ok(timestampResult.words.length > 0);
  assert.deepEqual(
    timestampResult.words,
    timestampResult.segments.flatMap((segment) => segment.words),
  );
  const sdkEvents = await Array.fromAsync(
    await client.audio.transcriptions.create({
      file: await toFile(wav, '0.wav'),
      model: 'zipformer-zh',
      stream: true,
    }),
  );
  assert.ok(sdkEvents.length > 2);
  assert.ok(sdkEvents.slice(0, -1).every((event) => event.type === 'transcript.text.delta'));
  assert.equal(sdkEvents.at(-1).type, 'transcript.text.done');
  assert.equal(sdkEvents.at(-1).text, expected);
  assert.equal(
    sdkEvents
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    expected,
  );
  const sdkCancelled = await client.audio.transcriptions.create({
    file: await toFile(wav, '0.wav'),
    model: 'zipformer-zh',
    stream: true,
  });
  const sdkIterator = sdkCancelled[Symbol.asyncIterator]();
  assert.equal((await sdkIterator.next()).value.type, 'transcript.text.delta');
  await sdkIterator.return();
  const recoveryStarted = performance.now();
  let sdkRecovered;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      sdkRecovered = await client.audio.transcriptions.create({
        file: await toFile(wav, '0.wav'),
        model: 'zipformer-zh',
      });
      break;
    } catch (error) {
      // HTTP disconnect propagation can outlive the SDK iterator's return.
      if (error.status !== 429 || error.code !== 'engine_busy' || attempt === 2) throw error;
      await delay(Math.min(1000, Number(error.headers.get('Retry-After') ?? 1) * 1000));
    }
  }
  assert.equal(sdkRecovered.text, expected);
  record('openai-sdk', {
    model: models.data[0].id,
    timestampWords: timestampResult.words.length,
    streamEvents: sdkEvents.length,
    cancellationRecovery: true,
    cancellationRecoveryMs: performance.now() - recoveryStarted,
  });
  for (const format of ['verbose_json', 'srt', 'vtt']) {
    const response = await upload(mf, wav, '0.wav', { response_format: format });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    if (format === 'verbose_json') {
      const r = JSON.parse(body);
      assert.equal(r.text, expected);
      assert.ok(r.segments[0].words.length > 0);
      assert.ok(
        r.segments.flatMap((s) => s.words).every((w) => w.start <= w.end && w.end <= r.duration),
      );
    } else assert.ok(body.includes('-->'));
    record(format, { status: response.status });
  }
  const punctuated = await (await upload(mf, wav, '0.wav', { punctuation: true })).json();
  assert.match(punctuated.text, /[。？]$/u);
  record('punctuation', { text: punctuated.text });
  for (const [format, args] of [
    ['mp3', ['-c:a', 'libmp3lame', '-b:a', '64k']],
    ['m4a', ['-c:a', 'aac', '-b:a', '64k']],
    ['ogg', ['-c:a', 'libvorbis', '-q:a', '4']],
    ['opus', ['-c:a', 'libopus', '-b:a', '32k']],
    ['webm', ['-c:a', 'libopus', '-b:a', '32k']],
    ['flac', ['-c:a', 'flac']],
    ['wav', ['-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le']],
  ]) {
    const destination = `test/output/formats/speech.${format}`;
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      'research/upstream/test_wavs/0.wav',
      ...args,
      destination,
    ]);
    const response = await upload(mf, await readFile(destination), `speech.${format}`);
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const encoded = await readFile(destination),
      own = decodeCodec(encoded, 960000).samples;
    const nativeBytes = execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        ...(['opus', 'webm'].includes(format) ? ['-c:a', 'libopus'] : []),
        '-i',
        destination,
        ...(format === 'wav' ? ['-af', 'pan=mono|c0=0.5*c0+0.5*c1'] : []),
        '-ar',
        '16000',
        '-ac',
        '1',
        '-f',
        'f32le',
        'pipe:1',
      ],
      { maxBuffer: 4000000 },
    );
    const native = new Float32Array(
      nativeBytes.buffer,
      nativeBytes.byteOffset,
      nativeBytes.byteLength / 4,
    );
    assert.ok(Math.abs(own.length - native.length) <= 1, 'Decoded sample count must match FFmpeg');
    let squared = 0;
    for (let i = 0; i < Math.min(own.length, native.length); i++)
      squared += (own[i] - native[i]) ** 2;
    const rmse = Math.sqrt(squared / Math.min(own.length, native.length));
    assert.ok(rmse < 0.001, `Independent FFmpeg audio RMSE ${rmse}`);
    const nativePcm = new Uint8Array(native.length * 2),
      nativeView = new DataView(nativePcm.buffer);
    for (let i = 0; i < native.length; i++)
      nativeView.setInt16(
        i * 2,
        Math.max(-32768, Math.min(32767, Math.round(native[i] * 32768))),
        true,
      );
    const nativeText = (await (await upload(mf, nativePcm, 'native.pcm')).json()).text;
    assert.ok(
      characterDistance(JSON.parse(body).text, nativeText) <= 2,
      'Independent normalized audio transcript',
    );
    assert.ok(Number(response.headers.get('X-Codec-Memory-Bytes')) <= 16 * 1024 * 1024);
    record(format, {
      status: response.status,
      codecBytes: Number(response.headers.get('X-Codec-Memory-Bytes')),
      rmse,
      nativeCharacterDistance: characterDistance(JSON.parse(body).text, nativeText),
      text: JSON.parse(body).text,
    });
  }
  const stream = await upload(mf, wav, '0.wav', { stream: true, stream_format: 'legacy' });
  assert.match(stream.headers.get('Content-Type'), /event-stream/);
  const reader = stream.body.getReader(),
    decoder = new TextDecoder();
  let text = '',
    reads = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    reads++;
  }
  assert.match(text, /event: transcription.partial/);
  assert.match(text, /event: transcription.done/);
  assert.ok(reads > 2);
  assert.ok(text.includes(expected));
  record('sse', { reads });
  const cancelledStream = await upload(mf, wav, '0.wav', { stream: true, stream_format: 'legacy' });
  const cancelledReader = cancelledStream.body.getReader();
  await cancelledReader.read();
  await cancelledReader.cancel();
  const afterCancelledStream = await upload(mf, wav, '0.wav');
  assert.equal(afterCancelledStream.status, 200);
  assert.equal((await afterCancelledStream.json()).text, expected);
  record('sse-cancel-recovery', { passed: true });

  const source = decodeWav(new Uint8Array(wav));
  const long = new Uint8Array(32 * 16000 * 2),
    view = new DataView(long.buffer);
  for (let i = 0; i < long.length / 2; i++)
    view.setInt16(
      i * 2,
      i >= 15 * 16000 && i < 16 * 16000 ? 0 : Math.round(source[i % source.length] * 32768),
      true,
    );
  const response = await upload(mf, long, 'long.pcm', {
      vad: true,
      response_format: 'verbose_json',
    }),
    result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.ok(result.segments.length >= 2);
  record('long-vad', {
    duration: result.duration,
    segments: result.segments.length,
    text: result.text,
  });
  const configuredVad = await client.audio.transcriptions.create({
    file: await toFile(long, 'long.pcm'),
    model: 'zipformer-zh',
    response_format: 'verbose_json',
    languages: ['zh'],
    chunking_strategy: {
      type: 'server_vad',
      threshold: 0.5,
      prefix_padding_ms: 200,
      silence_duration_ms: 1500,
    },
  });
  assert.equal(configuredVad.duration, 32);
  assert.equal(configuredVad.segments.length, 1);
  assert.ok(configuredVad.text.length > 100);
  record('openai-configured-vad', {
    duration: configuredVad.duration,
    segments: configuredVad.segments.length,
    legacyDefaultSegments: result.segments.length,
  });
  const autoEvents = await Array.fromAsync(
    await client.audio.transcriptions.create({
      file: await toFile(wav, '0.wav'),
      model: 'zipformer-zh',
      chunking_strategy: 'auto',
      stream: true,
    }),
  );
  assert.equal(autoEvents.at(-1).type, 'transcript.text.done');
  const autoText = autoEvents.at(-1).text;
  assert.equal(
    autoEvents
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    autoText,
  );
  assert.ok(characterDistance(autoText, expected) <= 2);
  record('openai-auto-chunking-sse', {
    events: autoEvents.length,
    text: autoText,
    referenceCharacterEdits: characterDistance(autoText, expected),
  });
  const punctuatedEvents = await Array.fromAsync(
    await client.audio.transcriptions.create({
      file: await toFile(long, 'long.pcm'),
      model: 'zipformer-zh',
      stream: true,
      stream_format: 'openai',
      vad: true,
      punctuation: true,
    }),
  );
  assert.equal(punctuatedEvents.at(-1).type, 'transcript.text.done');
  assert.ok(punctuatedEvents.length >= 3);
  assert.equal(
    punctuatedEvents
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    punctuatedEvents.at(-1).text,
  );
  assert.match(punctuatedEvents.at(-1).text, /[。？]$/u);
  record('openai-sse-punctuation', {
    events: punctuatedEvents.length,
    text: punctuatedEvents.at(-1).text,
  });
  const silence = await (
    await upload(mf, new Uint8Array(30 * 16000 * 2), 'silence.pcm', { vad: true })
  ).json();
  assert.equal(silence.text, '');
  record('vad-silence', { text: silence.text });
  const hotword = await upload(mf, await readFile('research/upstream/test_wavs/1.wav'), '1.wav', {
    hotwords: JSON.stringify(['金融动荡']),
    hotword_score: 3,
  });
  const hot = await hotword.json();
  assert.equal(hotword.status, 200, JSON.stringify(hot));
  assert.ok(hot.text.includes('金融动荡'));
  record('hotword', { text: hot.text });
  const keyword = await client.audio.transcriptions.create({
    file: await toFile(await readFile('research/upstream/test_wavs/1.wav'), '1.wav'),
    model: 'zipformer-zh',
    keywords: ['金融动荡'],
    hotword_score: 3,
  });
  assert.equal(keyword.text, hot.text);
  record('openai-keywords', { matchesLegacyBias: true, text: keyword.text });
  // Real protocol through workerd's WebSocketPair, without replacing model inference.
  const socketResponse = await mf.dispatchFetch('https://asr.test/v1/audio/realtime', {
    headers: { Authorization: 'Bearer local-key', Upgrade: 'websocket' },
  });
  assert.equal(socketResponse.status, 101);
  const ws = socketResponse.webSocket;
  ws.accept();
  const events = [];
  let waiter;
  ws.addEventListener('message', (e) => {
    const event = JSON.parse(e.data);
    events.push(event);
    if (event.type === 'error') waiter?.reject(new Error(JSON.stringify(event)));
    else if (waiter?.type === event.type) {
      waiter.resolve(event);
      waiter = undefined;
    }
  });
  const wait = (type) =>
    new Promise((resolve, reject) => {
      waiter = { type, resolve, reject };
    });
  let ready = wait('session.ready');
  ws.send(
    JSON.stringify({
      type: 'session.start',
      model: 'zipformer-zh',
      sample_rate: 16000,
      vad: false,
    }),
  );
  await ready;
  const pcm = new Uint8Array(source.length * 2),
    dv = new DataView(pcm.buffer);
  for (let i = 0; i < source.length; i++) dv.setInt16(i * 2, Math.round(source[i] * 32768), true);
  for (let at = 0; at < pcm.length; at += 6400) {
    const ack = wait('audio.ack');
    ws.send(pcm.slice(at, at + 6400));
    await ack;
  }
  assert.ok(
    events.some((e) => e.type === 'transcription.partial'),
    'Must emit text before EOS',
  );
  const done = wait('transcription.done');
  ws.send('{"type":"session.end"}');
  const final = await done;
  assert.equal(final.text, expected);
  record('websocket', { events: events.length, partialBeforeEnd: true, text: final.text });
  await writeFile('test/output/feature-results.json', JSON.stringify(records, null, 2) + '\n');
} finally {
  await mf.dispose();
}
