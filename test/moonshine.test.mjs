import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoonshineTokenizer, decodeMoonshineTokens } from '../src/moonshine-tokenizer.mjs';
import { parseOptions, formatTranscript } from '../src/text.mjs';
import { parseTranscriptionSession } from '../src/openai-realtime.mjs';

test('Moonshine byte tokens preserve split UTF-8 across incremental updates', () => {
  const tokens = [
    new Uint8Array(),
    new Uint8Array(),
    new Uint8Array(),
    Uint8Array.of(0xe4),
    Uint8Array.of(0xbd),
    Uint8Array.of(0xa0),
    new TextEncoder().encode('▁hello'),
  ];
  assert.equal(decodeMoonshineTokens(tokens, [3]), '');
  assert.equal(decodeMoonshineTokens(tokens, [3, 4]), '');
  assert.equal(decodeMoonshineTokens(tokens, [3, 4, 5]), '你');
  assert.equal(decodeMoonshineTokens(tokens, [3, 4, 5, 6], true), '你 hello');
});

test('Moonshine tokenizer rejects truncation, extra bytes and mismatched vocabulary', () => {
  const data = Uint8Array.of(0, 0, 0, 1, 65, 129, 0, 66);
  assert.deepEqual(
    parseMoonshineTokenizer(data, 5).map((bytes) => [...bytes]),
    [[], [], [], [65], [66]],
  );
  for (const [bytes, count] of [
    [data, 4],
    [data, 6],
    [data.subarray(0, 7), 5],
    [Uint8Array.of(128), 1],
  ])
    assert.throws(() => parseMoonshineTokenizer(bytes, count));
});

test('model selection validates language and handles Moonshine contextual fields', () => {
  assert.equal(parseOptions({ model: 'moonshine-en' }).language, 'en');
  assert.equal(parseOptions({ model: 'moonshine-zh' }).language, 'zh');
  assert.throws(
    () => parseOptions({ model: 'moonshine-en', language: 'zh' }),
    (error) => error.param === 'language',
  );
  for (const setting of [{ keywords: ['hello'] }, { hotwords: ['hello'] }])
    assert.throws(
      () => parseOptions({ model: 'moonshine-en', ...setting }),
      (error) => error.code === 'unsupported_model_capability',
    );
  assert.deepEqual(parseOptions({ model: 'moonshine-en', prompt: 'speech context' }).hotwords, []);
  const session = parseTranscriptionSession({
    audio: { input: { transcription: { model: 'moonshine-en' } } },
  });
  assert.equal(session.audio.input.transcription.language, 'en');
  const arraySession = parseTranscriptionSession({
    audio: { input: { transcription: { model: 'moonshine-en', languages: ['en'] } } },
  });
  assert.deepEqual(arraySession.audio.input.transcription.languages, ['en']);
  assert.throws(() =>
    parseTranscriptionSession({ audio: { input: { transcription: { language: 'zh' } } } }, session),
  );
  const body = JSON.parse(
    formatTranscript(
      {
        text: 'hello',
        language: 'en',
        segments: [],
        timestampKind: 'token_commit',
        logprobKind: 'autoregressive_conditional',
      },
      'verbose_json',
    ).body,
  );
  assert.equal(body.language, 'en');
  assert.equal(body.timestamp_kind, 'token_commit');
  assert.equal(body.logprob_kind, 'autoregressive_conditional');
});
