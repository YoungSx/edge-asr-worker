import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import OpenAI, { toFile } from 'openai';
import WebSocket from 'ws';
import { localWorker } from './local-worker.mjs';
import { characterDistance } from './compare.mjs';
import { speechFixtures } from './speech-fixtures.mjs';
import { memoryProfile } from './memory-profile.mjs';

const remote = process.argv.includes('--cloud');
// A bounded repeat after a resource-only revision. Full protocol/error coverage
// is exercised by the normal mode; this mode still uses real files and sockets.
const resourceCheck = process.argv.includes('--resource-check');
const mf = remote ? null : localWorker();
const origin = remote ? process.env.ASR_BASE_URL : String(await mf.ready);
if (!origin || (remote && new URL(origin).protocol !== 'https:'))
  throw new Error('Provide ASR_BASE_URL as an HTTPS origin.');
const key = remote
  ? (process.env.ASR_API_KEY ??
    (await readFile(process.env.ASR_API_KEY_FILE ?? 'private/api-key', 'utf8')).trim())
  : 'local-key';
const client = new OpenAI({ baseURL: new URL('/v1', origin).href, apiKey: key, maxRetries: 0 });
const records = [],
  sockets = [];
let profile = mf ? await memoryProfile(mf) : null;
const record = (id, data) => {
  records.push({ id, ...data });
  console.log(JSON.stringify(records.at(-1)));
};
const wav = await readFile('research/upstream/test_wavs/0.wav');
const scores = (list) => {
  assert.ok(Array.isArray(list) && list.length > 0);
  for (const entry of list) {
    assert.ok(Number.isFinite(entry.logprob) && entry.logprob <= 0);
    assert.deepEqual(entry.bytes, [...new TextEncoder().encode(entry.token)]);
  }
};
const transcribe = async (fields = {}, bytes = wav, filename = '0.wav') =>
  client.audio.transcriptions.create({
    model: 'zipformer-zh',
    file: await toFile(bytes, filename),
    ...fields,
  });
async function recover() {
  for (let i = 0; i < 4; i++)
    try {
      return await transcribe();
    } catch (error) {
      if (error.code !== 'engine_busy' || i === 3) throw error;
      await delay(1000);
    }
}
try {
  const model = await client.models.retrieve('zipformer-zh');
  assert.equal(model.capabilities.translation, false);
  assert.equal(model.capabilities.logprobs, 'greedy_alignment_conditional');
  const { data: result, response: scoreResponse } = await client.audio.transcriptions
    .create({
      model: 'zipformer-zh',
      file: await toFile(wav, '0.wav'),
      include: ['logprobs'],
      temperature: 0,
    })
    .withResponse();
  assert.equal(result.text, speechFixtures[0].text);
  assert.deepEqual(result.usage, { type: 'duration', seconds: 6 });
  scores(result.logprobs);
  assert.equal(
    result.logprobs
      .map((p) => p.token)
      .join('')
      .trim(),
    result.text,
  );
  const verbose = await transcribe({ response_format: 'verbose_json' });
  assert.equal(verbose.text, result.text);
  for (const s of verbose.segments) {
    assert.equal(s.tokens.length, s.words.length);
    for (const field of ['avg_logprob', 'compression_ratio', 'seek', 'temperature'])
      assert.ok(Number.isFinite(s[field]));
    assert.equal(s.no_speech_prob, undefined);
  }
  record('conditional-logprobs-usage-segments', {
    tokens: result.logprobs.length,
    usage: result.usage,
    unchangedText: true,
  });
  for (const extra of resourceCheck
    ? []
    : [{}, { punctuation: true }, { chunking_strategy: 'auto' }]) {
    const events = await Array.fromAsync(
      await transcribe({ stream: true, include: ['logprobs'], ...extra }),
    );
    const final = events.at(-1),
      deltas = events.slice(0, -1);
    assert.equal(final.type, 'transcript.text.done');
    assert.equal(deltas.map((e) => e.delta).join(''), final.text);
    assert.deepEqual(
      deltas.flatMap((e) => e.logprobs),
      final.logprobs,
    );
    scores(final.logprobs);
    record('sse-logprobs', { extra, events: events.length, tokens: final.logprobs.length });
  }
  for (const fields of resourceCheck
    ? []
    : [
        { response_format: 'diarized_json' },
        { known_speaker_names: ['A'] },
        { known_speaker_references: ['data:audio/wav;base64,AA=='] },
        { temperature: 0.5 },
        { chunking_strategy: { type: 'semantic_vad' } },
      ])
    await assert.rejects(
      transcribe(fields),
      (e) => e.status === 400 && e.code === 'unsupported_model_capability',
    );
  for (const pathname of resourceCheck
    ? []
    : ['/v1/audio/translations', '/v1/realtime/translations']) {
    const r = await fetch(new URL(pathname, origin), {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
    });
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.code, 'unsupported_model_capability');
  }
  if (!resourceCheck) record('capability-errors', { cases: 7, structured: true });
  await mkdir('test/output/formats', { recursive: true });
  for (const [extension, args] of [
    ['flac', ['-c:a', 'flac']],
    ['opus', ['-c:a', 'libopus', '-b:a', '32k']],
    ['webm', ['-c:a', 'libopus', '-b:a', '32k']],
    ['mulaw', ['-ar', '8000', '-c:a', 'pcm_mulaw', '-f', 'mulaw']],
    ['alaw', ['-ar', '8000', '-c:a', 'pcm_alaw', '-f', 'alaw']],
  ]) {
    const path = `test/output/formats/compat.${extension}`;
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-i',
      'research/upstream/test_wavs/0.wav',
      ...args,
      path,
    ]);
    const file = await readFile(path);
    const actual = await transcribe({}, file, `audio.${extension}`);
    assert.ok(characterDistance(actual.text, result.text) <= 3, actual.text);
    record('file-' + extension, {
      text: actual.text,
      referenceCharacterEdits: characterDistance(actual.text, result.text),
      usage: actual.usage,
    });
  }
  for (const [type, extension, rate, bytesPerSample, noise] of [
    ['audio/pcmu', 'mulaw', 8000, 1, null],
    ['audio/pcma', 'alaw', 8000, 1, null],
    ['audio/pcm', 's16le', 24000, 2, { type: 'near_field', strength: 0.5 }],
    ['audio/pcm', 's16le', 24000, 2, { type: 'far_field', strength: 1 }],
  ]) {
    const pcm =
      extension === 's16le'
        ? execFileSync('ffmpeg', [
            '-v',
            'error',
            '-i',
            'research/upstream/test_wavs/0.wav',
            '-ar',
            String(rate),
            '-ac',
            '1',
            '-f',
            's16le',
            'pipe:1',
          ])
        : await readFile(`test/output/formats/compat.${extension}`);
    const url = new URL('/v1/realtime?intent=transcription', origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + key } });
    sockets.push(ws);
    const events = [],
      pending = [];
    let terminal;
    ws.on('error', (e) => {
      terminal = e;
      for (const p of pending.splice(0)) {
        clearTimeout(p.timer);
        p.reject(e);
      }
    });
    ws.on('message', (data) => {
      const e = JSON.parse(data);
      events.push(e);
      if (e.type === 'error') {
        terminal = new Error(JSON.stringify(e.error));
        for (const p of pending.splice(0)) {
          clearTimeout(p.timer);
          p.reject(terminal);
        }
        return;
      }
      const i = pending.findIndex((p) => p.type === e.type);
      if (i >= 0) {
        const p = pending.splice(i, 1)[0];
        clearTimeout(p.timer);
        p.resolve(e);
      }
    });
    const wait = (type) =>
      new Promise((resolve, reject) => {
        if (terminal) return reject(terminal);
        const p = {
          type,
          resolve,
          reject,
          timer: setTimeout(() => reject(new Error('Timeout: ' + type)), 30000),
        };
        pending.push(p);
      });
    await wait('session.created');
    const ready = wait('session.updated');
    ws.send(
      JSON.stringify({
        type: 'session.update',
        session: {
          type: 'transcription',
          include: ['item.input_audio_transcription.logprobs'],
          audio: {
            input: {
              format: type === 'audio/pcm' ? { type, rate } : { type },
              noise_reduction: noise,
              turn_detection: null,
            },
          },
        },
      }),
    );
    await ready;
    const started = performance.now(),
      chunk = (rate * bytesPerSample) / 5;
    for (let at = 0; at < pcm.length; at += chunk) {
      ws.send(
        JSON.stringify({
          type: 'input_audio_buffer.append',
          audio: pcm.subarray(at, at + chunk).toString('base64'),
        }),
      );
      await delay(
        Math.max(
          0,
          started +
            (Math.min(at + chunk, pcm.length) / (rate * bytesPerSample)) * 1000 -
            performance.now(),
        ),
      );
    }
    const completed = wait('conversation.item.input_audio_transcription.completed');
    ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    const final = await completed;
    const deltas = events.filter(
      (e) => e.type === 'conversation.item.input_audio_transcription.delta',
    );
    assert.equal(deltas.map((e) => e.delta).join(''), final.transcript);
    assert.deepEqual(
      deltas.flatMap((e) => e.logprobs),
      final.logprobs,
    );
    scores(final.logprobs);
    assert.ok(characterDistance(final.transcript, result.text) <= 3, final.transcript);
    assert.ok(
      events.some((e) => e.type === 'conversation.item.done' && e.item.id === final.item_id),
    );
    record('realtime-' + type, {
      noise,
      text: final.transcript,
      tokens: final.logprobs.length,
      usage: final.usage,
    });
    const closed = new Promise((resolve) => ws.once('close', resolve));
    ws.close();
    await closed;
    assert.equal((await recover()).text, result.text);
  }
  const report = {
    checkedUtc: new Date().toISOString(),
    resourceCheck,
    scope: remote
      ? 'Cloudflare deployed Worker, official SDK and actual WebSocket inference'
      : 'Local workerd, official SDK and actual WebSocket inference',
    records,
  };
  if (profile) {
    report.localMemory = await profile.finish(
      Number(scoreResponse.headers.get('X-Wasm-Memory-Bytes')),
      JSON.parse(await readFile('build/build-info.json', 'utf8')).uncompressedBundleBytes,
    );
    profile = null;
    assert.ok(
      report.localMemory.accountedMemoryBytes < 128_000_000,
      JSON.stringify(report.localMemory),
    );
  }
  await writeFile(
    `test/output/compatibility-${remote ? 'cloud' : 'local'}.json`,
    JSON.stringify(report, null, 2) + '\n',
  );
} finally {
  for (const socket of sockets) socket.close();
  if (profile) await profile.finish(0, 0);
  await mf?.dispose();
}
