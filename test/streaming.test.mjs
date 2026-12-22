import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { decodeWav } from '../src/audio.mjs';
import { StreamingFbank, fbank } from '../src/fbank.mjs';
import { VoiceActivityDetector } from '../src/vad.mjs';
import { HotwordBias, parseOptions, formatTranscript, punctuate } from '../src/text.mjs';
import { eventStream, openAiTranscriptEvents } from '../src/stream.mjs';
import { openRealtime } from '../src/realtime.mjs';

test('incremental Fbank is invariant to PCM packet boundaries and retains a bounded tail', async () => {
  const audio = decodeWav(new Uint8Array(await readFile('test/fixtures/tone.wav')));
  const expected = fbank(audio).data;
  for (const packet of [1, 159, 320, 997, 3200]) {
    const features = new StreamingFbank(),
      parts = [];
    for (let at = 0; at < audio.length; at += packet) {
      parts.push(features.push(audio.subarray(at, at + packet)).data);
      assert.ok(features.samples.length <= 400);
    }
    parts.push(features.push(new Float32Array(), true).data);
    assert.deepEqual(Float32Array.from(parts.flatMap((p) => [...p])), expected);
    assert.throws(() => features.push(new Float32Array()), /finished/);
  }
});
test('interleaved feature streams keep independent reusable FFT workspaces', () => {
  const a = Float32Array.from({ length: 4800 }, (_, i) => 0.2 * Math.sin(i * 0.2));
  const b = Float32Array.from({ length: 4800 }, (_, i) => 0.3 * Math.cos(i * 0.07));
  const expectedA = fbank(a).data,
    expectedB = fbank(b).data;
  const first = new StreamingFbank(),
    second = new StreamingFbank(),
    partsA = [],
    partsB = [];
  for (let at = 0; at < a.length; at += 320) {
    partsA.push(...first.push(a.subarray(at, at + 320)).data);
    partsB.push(...second.push(b.subarray(at, at + 320)).data);
  }
  partsA.push(...first.push(new Float32Array(), true).data);
  partsB.push(...second.push(new Float32Array(), true).data);
  assert.deepEqual(Float32Array.from(partsA), expectedA);
  assert.deepEqual(Float32Array.from(partsB), expectedB);
});
test('VAD suppresses silence, detects onset and requires hangover before endpoint', () => {
  const vad = new VoiceActivityDetector(),
    silence = new Float32Array(320),
    speech = Float32Array.from({ length: 320 }, (_, i) => 0.1 * Math.sin(i));
  for (let i = 0; i < 40; i++) assert.equal(vad.push(silence).start, false);
  assert.equal(vad.push(speech).start, false);
  assert.equal(vad.push(speech).start, true);
  for (let i = 0; i < 29; i++) assert.equal(vad.push(silence).end, false);
  assert.equal(vad.push(silence).end, true);
});

test('configured VAD thresholds and silence durations change endpointing in audio time', () => {
  const speech = new Float32Array(320).fill(0.01),
    silence = new Float32Array(320);
  const sensitive = new VoiceActivityDetector({ threshold: 0.25, silence_duration_ms: 100 });
  const strict = new VoiceActivityDetector({ threshold: 1 });
  sensitive.push(speech);
  assert.equal(sensitive.push(speech).start, true);
  strict.push(speech);
  assert.equal(strict.push(speech).start, false);
  for (let i = 0; i < 4; i++) assert.equal(sensitive.push(silence).end, false);
  assert.equal(sensitive.push(silence).end, true);
});
test('context bias rewards only vocabulary paths and bounds configuration', () => {
  const bias = new HotwordBias(['<blk>', 'x', '<unk>', '金', '融', '动', '荡'], ['金融动荡'], 1.5);
  assert.equal(bias.next([3, 4, 5]).get(6), 1.5);
  assert.equal(bias.next([3]).get(4), 1.5);
  assert.throws(() => new HotwordBias(['<blk>'], ['金融']), /vocabulary/);
  assert.throws(() => parseOptions({ hotwords: '[123]' }), /hotwords/);
  assert.throws(() => parseOptions({ hotword_score: 4 }), /between/);
  assert.throws(() => parseOptions({ vad: 'yes' }), /true or false/);
  assert.equal(parseOptions({ prompt: '金融动荡，账户余额' }).hotwords.length, 2);
});
test('subtitles use numeric emission timestamps and text punctuation stays explicit', () => {
  const result = {
    text: '你好',
    duration: 1,
    punctuation: false,
    segments: [
      {
        id: 0,
        start: 0,
        end: 1,
        text: '你好',
        words: [
          { word: '你', start: 0.123, end: 0.163 },
          { word: '好', start: 0.8, end: 0.84 },
        ],
      },
    ],
  };
  assert.match(formatTranscript(result, 'srt').body, /00:00:00,123 --> 00:00:00,840/);
  assert.match(formatTranscript(result, 'vtt').body, /^WEBVTT\n\n00:00:00.123/);
  assert.equal(
    JSON.parse(formatTranscript(result, 'verbose_json').body).timestamp_kind,
    'token_emission',
  );
  assert.equal(punctuate('余额是多少呢'), '余额是多少呢？');
  assert.equal(punctuate(''), '');
  const words = JSON.parse(formatTranscript(result, 'verbose_json', ['word']).body);
  assert.equal(words.task, 'transcribe');
  assert.deepEqual(words.words, result.segments[0].words);
  assert.equal(words.segments, undefined);
  const both = JSON.parse(formatTranscript(result, 'verbose_json', ['segment', 'word']).body);
  assert.deepEqual(both.segments, result.segments);
  assert.deepEqual(both.words, result.segments[0].words);
});
test('SSE is pull-driven and sends explicit failure instead of successful completion', async () => {
  let pulled = 0,
    released = 0;
  async function* events() {
    pulled++;
    yield { type: 'transcription.partial', text: '你' };
    throw new Error('private internal detail');
  }
  const body = eventStream(events(), () => released++, new AbortController());
  assert.equal(pulled, 0);
  const reader = body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /partial/);
  const error = new TextDecoder().decode((await reader.read()).value);
  assert.match(error, /event: error/);
  assert.doesNotMatch(error, /private internal|transcription.done/);
  assert.equal((await reader.read()).done, true);
  assert.equal(released, 1);
});
test('SSE cancellation releases the generator and aborts its computation', async () => {
  let released = 0,
    returned = 0;
  const controller = new AbortController();
  async function* events() {
    try {
      yield { type: 'transcription.partial' };
      yield { type: 'transcription.done' };
    } finally {
      returned++;
    }
  }
  const reader = eventStream(events(), () => released++, controller).getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(controller.signal.aborted, true);
  assert.equal(released, 1);
  assert.equal(returned, 1);
});
class Socket extends EventTarget {
  constructor() {
    super();
    this.events = [];
    this.bufferedAmount = 0;
  }
  accept() {}
  send(value) {
    this.events.push(JSON.parse(value));
  }
  close() {
    this.closed = true;
  }
  message(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}
const start = '{"type":"session.start","model":"zipformer-zh","sample_rate":16000,"vad":false}';
const fake = () => ({
  async push(samples, final) {
    return [{ type: final ? 'transcription.done' : 'transcription.partial', text: '你好' }];
  },
  dispose() {},
});
test('realtime acknowledges audio, finishes explicitly and releases once', async () => {
  const socket = new Socket();
  let released = 0;
  openRealtime(socket, {
    createTranscriber: async () => fake(),
    reserve: () => {},
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  assert.equal(socket.events[0].type, 'session.ready');
  socket.message(new ArrayBuffer(640));
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'audio.ack');
  socket.message('{"type":"session.end"}');
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'transcription.done');
  assert.equal(released, 1);
});
test('realtime rejects unacknowledged packets and cleans up after pending inference', async () => {
  const socket = new Socket();
  let finish,
    released = 0;
  const deferred = new Promise((resolve) => (finish = resolve));
  openRealtime(socket, {
    createTranscriber: async () => ({
      async push() {
        await deferred;
        return [];
      },
      dispose() {},
    }),
    reserve: () => {},
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  socket.message(new ArrayBuffer(640));
  await nextTurn();
  socket.message(new ArrayBuffer(640));
  assert.equal(socket.events.at(-1).error.code, 'backpressure');
  assert.equal(released, 0);
  finish();
  await nextTurn();
  assert.equal(released, 1);
});
test('realtime cancellation interrupts pending inference and does not emit done', async () => {
  const socket = new Socket();
  let released = 0;
  openRealtime(socket, {
    createTranscriber: async (options, signal) => ({
      async push() {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        return [];
      },
      dispose() {},
    }),
    reserve: () => {},
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  socket.message(new ArrayBuffer(640));
  await nextTurn();
  socket.message('{"type":"session.cancel"}');
  await nextTurn();
  assert.equal(released, 1);
  assert.ok(!socket.events.some((e) => e.type === 'transcription.done'));
});

test('realtime reserves each minute, accepts 600 seconds and rejects further samples', async () => {
  const socket = new Socket();
  let reserved = 0,
    released = 0;
  openRealtime(socket, {
    createTranscriber: async () => fake(),
    reserve: () => reserved++,
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  const second = new ArrayBuffer(32000);
  for (let i = 0; i < 600; i++) {
    socket.message(second);
    await nextTurn();
  }
  assert.equal(socket.events.at(-1).audio_duration, 600);
  assert.equal(reserved, 9);
  socket.message(new ArrayBuffer(2));
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'audio_too_long');
  assert.equal(released, 1);
});

test('realtime idle deadline closes the session and releases model state', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new Socket();
  let released = 0;
  openRealtime(socket, {
    createTranscriber: async () => fake(),
    reserve: () => {},
    release: () => released++,
  });
  t.mock.timers.tick(20000);
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'session_timeout');
  assert.equal(released, 1);
});

test('SSE cleanup survives a failing generator return', async () => {
  let released = 0;
  const controller = new AbortController();
  const body = eventStream(
    {
      async next() {
        return { done: false, value: { type: 'transcription.partial' } };
      },
      async return() {
        throw new Error('Exit failed');
      },
    },
    () => released++,
    controller,
  );
  const reader = body.getReader();
  await reader.read();
  await assert.rejects(reader.cancel(), /Exit failed/);
  assert.equal(released, 1);
});
test('SSE abort releases a suspended response without another client pull', async () => {
  let released = 0;
  async function* events() {
    yield { type: 'transcription.partial' };
    yield { type: 'transcription.done' };
  }
  const controller = new AbortController(),
    reader = eventStream(events(), () => released++, controller).getReader();
  await reader.read();
  controller.abort();
  await nextTurn();
  assert.equal(released, 1);
  assert.equal((await reader.read()).done, true);
});
test('SSE final event releases resources even when the client does not read EOF', async () => {
  let released = 0;
  async function* events() {
    yield { type: 'transcription.done', text: '你好' };
  }
  const reader = eventStream(events(), () => released++, new AbortController()).getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /transcription.done/);
  assert.equal(released, 1);
});
test('realtime cancellation during EOS suppresses the completion event', async () => {
  const socket = new Socket();
  let finish,
    released = 0;
  const deferred = new Promise((resolve) => (finish = resolve));
  openRealtime(socket, {
    createTranscriber: async () => ({
      async push() {
        await deferred;
        return [{ type: 'transcription.done', text: '你好' }];
      },
      dispose() {},
    }),
    reserve: () => {},
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  socket.message('{"type":"session.end"}');
  await nextTurn();
  socket.message('{"type":"session.cancel"}');
  finish();
  await nextTurn();
  assert.equal(released, 1);
  assert.ok(!socket.events.some((e) => e.type === 'transcription.done'));
});

test('OpenAI SSE emits append-only deltas and releases resources on its done event', async () => {
  let released = 0;
  async function* events() {
    yield { type: 'transcription.started' };
    yield { type: 'transcription.partial', text: '你' };
    yield { type: 'transcription.partial', text: '你' };
    yield { type: 'transcription.partial', text: '你好' };
    yield { type: 'transcription.done', text: '你好呀' };
  }
  const reader = eventStream(
    openAiTranscriptEvents(events()),
    () => released++,
    new AbortController(),
  ).getReader();
  const received = [];
  for (let i = 0; i < 4; i++) {
    const wire = new TextDecoder().decode((await reader.read()).value);
    const event = JSON.parse(
      wire
        .split('\n')
        .find((line) => line.startsWith('data: '))
        .slice(6),
    );
    assert.match(wire, new RegExp(`^event: ${event.type}\\n`));
    received.push(event);
  }
  assert.deepEqual(
    received.map((event) => event.type),
    [
      'transcript.text.delta',
      'transcript.text.delta',
      'transcript.text.delta',
      'transcript.text.done',
    ],
  );
  assert.equal(
    received
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    '你好呀',
  );
  assert.equal(received.at(-1).text, '你好呀');
  assert.equal(released, 1);
  assert.equal((await reader.read()).done, true);
});

test('OpenAI SSE commits punctuated utterances without revising emitted text', async () => {
  async function* events() {
    yield { type: 'transcription.partial', text: '他说但是' };
    yield { type: 'transcription.segment', text: '他说，但是。' };
    yield { type: 'transcription.partial', text: '他说，但是。你好' };
    yield { type: 'transcription.segment', text: '你好。' };
    yield { type: 'transcription.done', text: '他说，但是。你好。' };
  }
  const received = await Array.fromAsync(openAiTranscriptEvents(events(), { punctuation: true }));
  assert.equal(
    received
      .slice(0, -1)
      .map((event) => event.delta)
      .join(''),
    received.at(-1).text,
  );
  assert.equal(received.at(-1).text, '他说，但是。你好。');
});

test('OpenAI SSE reports inference failure and cleans up after cancellation', async () => {
  let released = 0,
    returned = 0;
  async function* events() {
    try {
      yield { type: 'transcription.partial', text: '你' };
      throw new Error('private inference detail');
    } finally {
      returned++;
    }
  }
  const reader = eventStream(
    openAiTranscriptEvents(events()),
    () => released++,
    new AbortController(),
  ).getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /transcript.text.delta/);
  const error = new TextDecoder().decode((await reader.read()).value);
  assert.match(error, /event: error/);
  assert.doesNotMatch(error, /private inference detail|transcript.text.done/);
  assert.equal((await reader.read()).done, true);
  assert.equal(released, 1);
  assert.equal(returned, 1);

  const controller = new AbortController();
  async function* suspended() {
    try {
      yield { type: 'transcription.partial', text: '你' };
      yield { type: 'transcription.done', text: '你好' };
    } finally {
      returned++;
    }
  }
  const cancelled = eventStream(
    openAiTranscriptEvents(suspended()),
    () => released++,
    controller,
  ).getReader();
  await cancelled.read();
  await cancelled.cancel();
  assert.equal(controller.signal.aborted, true);
  assert.equal(released, 2);
  assert.equal(returned, 2);
});

test('realtime wall deadline ends an active session at 600 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const socket = new Socket();
  let released = 0,
    reservations = 0;
  openRealtime(socket, {
    createTranscriber: async () => fake(),
    reserve: () => reservations++,
    release: () => released++,
  });
  socket.message(start);
  await nextTurn();
  for (let i = 0; i < 31; i++) {
    t.mock.timers.tick(19000);
    socket.message(new ArrayBuffer(640));
    await nextTurn();
  }
  assert.equal(released, 0);
  assert.equal(reservations, 9);
  t.mock.timers.tick(11000);
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'session_timeout');
  assert.equal(released, 1);
});
