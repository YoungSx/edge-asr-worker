import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  decodeWav,
  decodePcm,
  readBounded,
  parseTranscription,
  MAX_BODY_BYTES,
} from '../src/audio.mjs';
import { fbank } from '../src/fbank.mjs';

test('WAV rejects malformed RIFF, unsupported rate, and truncation', async () => {
  const bytes = new Uint8Array(await readFile('test/fixtures/tone.wav'));
  assert.ok(decodeWav(bytes).length > 0);
  assert.throws(() => decodeWav(bytes.subarray(0, bytes.length - 1)), /length/);
  const wrong = bytes.slice();
  new DataView(wrong.buffer).setUint32(24, 44100, true);
  assert.throws(() => decodeWav(wrong), /16 kHz/);
  assert.throws(() => decodePcm(new Uint8Array(1920002)), /60 seconds/);
  assert.throws(() => decodePcm(new Uint8Array(3)), /complete samples/);
});
test('unknown-length upload enforces the actual streamed body size', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(MAX_BODY_BYTES + 1));
    },
    cancel() {
      canceled = true;
    },
  });
  await assert.rejects(
    readBounded(new Request('https://test/', { method: 'POST', body: stream, duplex: 'half' })),
    /too large/,
  );
  assert.equal(canceled, true);
});
test('slow upload is canceled when its bounded read deadline expires', async () => {
  let canceled = false;
  const stream = new ReadableStream({
    cancel() {
      canceled = true;
    },
  });
  await assert.rejects(
    readBounded(new Request('https://test/', { method: 'POST', body: stream, duplex: 'half' }), 20),
    /timed out/,
  );
  assert.equal(canceled, true);
});
test('Fbank matches the checked-in independent kaldi-native-fbank oracle', async () => {
  const samples = decodeWav(new Uint8Array(await readFile('test/fixtures/tone.wav')));
  const { data, frames } = fbank(samples);
  const bytes = await readFile('test/fixtures/tone.fbank.f32');
  const reference = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  assert.equal(data.length, reference.length);
  let squared = 0,
    max = 0;
  for (let i = 0; i < data.length; i++) {
    const d = data[i] - reference[i];
    squared += d * d;
    max = Math.max(max, Math.abs(d));
  }
  console.log(
    JSON.stringify({ frames, fbankMaxAbs: max, fbankRmse: Math.sqrt(squared / data.length) }),
  );
  assert.ok(Math.sqrt(squared / data.length) < 1e-4, 'Feature extraction RMS error');
  assert.ok(max < 0.01, 'Feature extraction maximum error');
});
test('multipart API validates supported fields and rejects duplicate or unsupported parameters', async () => {
  const audio = await readFile('test/fixtures/tone.wav');
  const form = () => {
    const f = new FormData();
    f.set('file', new Blob([audio]), 'tone.wav');
    f.set('model', 'zipformer-zh');
    return f;
  };
  const parse = (f) =>
    parseTranscription(
      new Request('https://test/v1/audio/transcriptions', { method: 'POST', body: f }),
    );
  const accepted = await parse(form());
  assert.equal(accepted.samples.length, 8000);
  assert.equal(accepted.format, 'json');
  const repeated = form();
  repeated.append('model', 'zipformer-zh');
  await assert.rejects(parse(repeated), /repeated parameter/);
  const unsupported = form();
  unsupported.set('unknown', 'example');
  await assert.rejects(parse(unsupported), /Unknown/);
  const model = form();
  model.set('model', 'whisper-1');
  await assert.rejects(parse(model), /zipformer-zh/);
  const language = form();
  language.set('language', 'en');
  await assert.rejects(parse(language), /Only zh/);
});

test('OpenAI multipart timestamp arrays preserve both values and reject invalid combinations', async () => {
  const audio = await readFile('test/fixtures/tone.wav');
  const form = () => {
    const body = new FormData();
    body.set('file', new Blob([audio]), 'tone.wav');
    body.set('model', 'zipformer-zh');
    body.set('response_format', 'verbose_json');
    return body;
  };
  const parse = (body) =>
    parseTranscription(
      new Request('https://test/v1/audio/transcriptions', { method: 'POST', body }),
    );
  const both = form();
  both.append('timestamp_granularities[]', 'word');
  both.append('timestamp_granularities[]', 'segment');
  assert.deepEqual((await parse(both)).options.timestampGranularities, ['word', 'segment']);
  for (const values of [['word', 'word'], ['unknown'], ['word', 'segment', 'word']]) {
    const invalid = form();
    for (const value of values) invalid.append('timestamp_granularities[]', value);
    await assert.rejects(parse(invalid), /granularities/);
  }
  const wrongFormat = form();
  wrongFormat.set('response_format', 'json');
  wrongFormat.append('timestamp_granularities[]', 'word');
  await assert.rejects(parse(wrongFormat), /verbose_json/);
});

test('OpenAI SSE is the default and legacy streaming remains explicitly selectable', async () => {
  const audio = await readFile('test/fixtures/tone.wav');
  const parse = async (fields) => {
    const body = new FormData();
    body.set('file', new Blob([audio]), 'tone.wav');
    body.set('model', 'zipformer-zh');
    for (const [key, value] of Object.entries(fields)) body.set(key, value);
    return parseTranscription(
      new Request('https://test/v1/audio/transcriptions', { method: 'POST', body }),
    );
  };
  assert.equal((await parse({ stream: 'true' })).options.streamFormat, 'openai');
  assert.equal(
    (await parse({ stream: 'true', stream_format: 'legacy' })).options.streamFormat,
    'legacy',
  );
  assert.equal(
    (await parse({ stream: 'true', stream_format: 'openai' })).options.streamFormat,
    'openai',
  );
  await assert.rejects(parse({ stream_format: 'openai' }), /stream=true/);
  await assert.rejects(parse({ stream: 'true', stream_format: 'unknown' }), /stream_format/);
  await assert.rejects(
    parse({ stream: 'true', stream_format: 'openai', response_format: 'verbose_json' }),
    /response_format=json/,
  );
});
