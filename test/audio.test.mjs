import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  decodeWav,
  decodePcm,
  readBounded,
  parseTranscription,
  MAX_BODY_BYTES,
  normalizeLoudness,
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

test('probability arrays, nullable scalars and unavailable capabilities return precise errors', async () => {
  const wav = await readFile('test/fixtures/tone.wav');
  const parse = (fields) => {
    const body = new FormData();
    body.set('model', 'zipformer-zh');
    body.set('file', new Blob([wav]), 'tone.wav');
    for (const [key, value] of fields) body.append(key, value);
    return parseTranscription(new Request('https://test/', { method: 'POST', body }));
  };
  for (const fields of [[['include[]', 'logprobs']], [['include', '["logprobs"]']]])
    assert.equal((await parse(fields)).options.includeLogprobs, true);
  const nullable = await parse([
    ['stream', 'null'],
    ['temperature', '0.0'],
    ['languages', '["zh"]'],
    ['keywords', '["你好"]'],
  ]);
  assert.equal(nullable.options.stream, false);
  assert.deepEqual(nullable.options.hotwords, ['你好']);
  for (const fields of [
    [
      ['include', '["logprobs"]'],
      ['include[]', 'logprobs'],
    ],
    [['include[]', 'bad']],
    [
      ['include[]', 'logprobs'],
      ['response_format', 'verbose_json'],
    ],
  ])
    await assert.rejects(parse(fields), (e) => e.code === 'invalid_parameter');
  for (const fields of [
    [['response_format', 'diarized_json']],
    [['known_speaker_names', '["A"]']],
    [['temperature', '0.5']],
  ])
    await assert.rejects(parse(fields), (e) => e.code === 'unsupported_model_capability');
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

test('official multipart language, vocabulary and VAD fields retain their SDK structure', async () => {
  const wav = await readFile('test/fixtures/tone.wav');
  const parse = async (entries) => {
    const body = new FormData();
    body.set('model', 'zipformer-zh');
    body.set('file', new Blob([wav]), 'tone.wav');
    for (const [key, value] of entries) body.append(key, value);
    return parseTranscription(
      new Request('https://test/v1/audio/transcriptions', { method: 'POST', body }),
    );
  };
  const parsed = await parse([
    ['languages[]', 'zh'],
    ['keywords[]', '金融动荡'],
    ['keywords[]', '账户余额'],
    ['chunking_strategy[type]', 'server_vad'],
    ['chunking_strategy[threshold]', '5e-1'],
    ['chunking_strategy[prefix_padding_ms]', '100'],
    ['chunking_strategy[silence_duration_ms]', '800'],
  ]);
  assert.deepEqual(parsed.options.hotwords, ['金融动荡', '账户余额']);
  assert.equal(parsed.options.vocabularyParam, 'keywords');
  assert.equal(parsed.options.vad, true);
  assert.equal(parsed.options.normalizeAudio, false);
  assert.deepEqual(parsed.options.vadConfig, {
    type: 'server_vad',
    threshold: 0.5,
    prefix_padding_ms: 100,
    silence_duration_ms: 800,
  });
  assert.deepEqual(parsed.samples, decodeWav(new Uint8Array(wav)));
  for (const [entries, param] of [
    [
      [
        ['language', 'zh'],
        ['languages[]', 'zh'],
      ],
      'languages',
    ],
    [[['languages[]', 'en']], 'languages'],
    [
      [
        ['languages[]', 'zh'],
        ['languages[]', 'zh'],
      ],
      'languages',
    ],
    [
      [
        ['keywords[]', '词'],
        ['hotwords', '["词"]'],
      ],
      'keywords',
    ],
    [[['keywords[]', 'x'.repeat(33)]], 'keywords'],
    [
      [
        ['chunking_strategy', 'auto'],
        ['vad', 'true'],
      ],
      'chunking_strategy',
    ],
    [
      [
        ['chunking_strategy', 'auto'],
        ['chunking_strategy[type]', 'server_vad'],
      ],
      'chunking_strategy',
    ],
    [[['chunking_strategy[threshold]', 'NaN']], 'chunking_strategy[threshold]'],
    [[['chunking_strategy[silence_duration_ms]', '0']], 'chunking_strategy'],
    [[['chunking_strategy[unknown]', '1']], 'chunking_strategy[unknown]'],
    [[['chunking_strategy', '{"type":"semantic_vad"}']], 'chunking_strategy'],
    [[['prompt', new Blob(['context'])]], 'prompt'],
  ])
    await assert.rejects(parse(entries), (error) => error.status === 400 && error.param === param);
  const auto = await parse([['chunking_strategy', 'auto']]);
  assert.equal(auto.options.normalizeAudio, true);
  assert.equal(auto.options.vad, true);
  const rms = Math.sqrt(
    auto.samples.reduce((sum, sample) => sum + sample ** 2, 0) / auto.samples.length,
  );
  assert.ok(Math.abs(rms - 0.1) < 0.00001);
});

test('auto chunking loudness normalization bounds gain, preserves silence and prevents clipping', () => {
  const silence = new Float32Array(1600);
  normalizeLoudness(silence);
  assert.ok(silence.every((sample) => sample === 0));
  const low = Float32Array.from([0.0001, -0.0001]);
  normalizeLoudness(low);
  assert.ok(Math.abs(low[0] - 0.001) < 1e-8);
  const impulse = new Float32Array(1600);
  impulse[0] = 1;
  normalizeLoudness(impulse);
  assert.ok(impulse[0] <= 0.990001);
  const loud = Float32Array.from([0.8, -0.8]);
  normalizeLoudness(loud);
  assert.ok(Math.abs(loud[0] - 0.1) < 1e-7);
});
