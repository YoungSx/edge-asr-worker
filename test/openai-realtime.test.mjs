import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { RealtimeResampler } from '../src/resampler.mjs';
import { ApiError } from '../src/errors.mjs';
import {
  openOpenAiRealtime,
  parseTranscriptionSession,
  defaultTranscriptionSession,
  secretSchema,
  createClientSecret,
  resolveClientSecret,
} from '../src/openai-realtime.mjs';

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
  close(code) {
    this.closed = true;
    this.closeCode = code;
  }
  message(value) {
    this.dispatchEvent(
      new MessageEvent('message', {
        data: typeof value === 'string' ? value : JSON.stringify(value),
      }),
    );
  }
}
const audio = (samples = 4800) => ({
  type: 'input_audio_buffer.append',
  audio: Buffer.alloc(samples * 2).toString('base64'),
});
const manual = {
  type: 'session.update',
  session: { type: 'transcription', audio: { input: { turn_detection: null } } },
};
function fake() {
  return {
    async push(samples, final) {
      return [{ type: final ? 'transcription.done' : 'transcription.partial', text: '你好' }];
    },
    dispose() {},
  };
}
function open(socket, overrides = {}) {
  return openOpenAiRealtime(socket, {
    createTranscriber: async () => fake(),
    reserve() {},
    release() {},
    ...overrides,
  });
}

test('24 kHz streaming resampling preserves packet boundaries, tone and a bounded tail', () => {
  const input = Float32Array.from(
    { length: 2400 },
    (_, i) => 0.2 * Math.sin((2 * Math.PI * 440 * i) / 24000),
  );
  const reference = new RealtimeResampler().push(input, true);
  assert.equal(reference.length, 1600);
  let squared = 0;
  for (let i = 32; i < reference.length - 32; i++)
    squared += (reference[i] - 0.2 * Math.sin((2 * Math.PI * 440 * i) / 16000)) ** 2;
  assert.ok(Math.sqrt(squared / (reference.length - 64)) < 0.001);
  for (const packet of [1, 3, 479, 2400]) {
    const resampler = new RealtimeResampler(),
      parts = [];
    for (let at = 0; at < input.length; at += packet) {
      parts.push(resampler.push(input.subarray(at, at + packet)));
      assert.ok(resampler.samples.length <= 33);
    }
    parts.push(resampler.push(new Float32Array(), true));
    assert.deepEqual(Float32Array.from(parts.flatMap((part) => [...part])), reference);
    assert.throws(() => resampler.push(input), /finished/);
  }
  const high = new RealtimeResampler().push(
    Float32Array.from(
      { length: 2400 },
      (_, i) => 0.2 * Math.sin((2 * Math.PI * 10000 * i) / 24000),
    ),
    true,
  );
  assert.ok(
    Math.sqrt(
      high.slice(32, -32).reduce((sum, value) => sum + value ** 2, 0) / (high.length - 64),
    ) < 0.01,
  );
});

test('session updates merge omitted fields and validate supported GA transcription settings', () => {
  const configured = parseTranscriptionSession({
    type: 'transcription',
    audio: {
      input: {
        turn_detection: { type: 'server_vad', silence_duration_ms: 800 },
        transcription: { model: 'zipformer-zh', keywords: ['金融动荡'] },
      },
    },
  });
  const updated = parseTranscriptionSession(
    { audio: { input: { transcription: { prompt: '账户余额' } } } },
    configured,
  );
  assert.equal(updated.audio.input.turn_detection.silence_duration_ms, 800);
  assert.deepEqual(updated.audio.input.transcription.keywords, ['金融动荡']);
  assert.equal(configured.audio.input.transcription.prompt, undefined);
  for (const input of [
    { format: { type: 'audio/pcm', rate: 16000 } },
    { noise_reduction: { type: 'unsupported' } },
    { transcription: { model: 'whisper-1' } },
    { transcription: { languages: ['en'] } },
    { turn_detection: { type: 'semantic_vad' } },
    { turn_detection: { threshold: 2 } },
  ])
    assert.throws(() => parseTranscriptionSession({ audio: { input } }));
  assert.equal(parseTranscriptionSession(manual.session).audio.input.turn_detection, null);
});

test('standard realtime appends require no ack and multiple committed turns have ordered IDs', async (t) => {
  const socket = new Socket();
  let released = 0;
  const session = open(socket, { release: () => released++ });
  t.after(() => session.close());
  assert.equal(socket.events[0].type, 'session.created');
  assert.equal(socket.events[0].session.audio.input.format.rate, 24000);
  socket.message(manual);
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'session.updated');
  for (let turn = 0; turn < 2; turn++) {
    socket.message(audio());
    socket.message(audio());
    socket.message({ type: 'input_audio_buffer.commit' });
    await nextTurn();
  }
  const committed = socket.events.filter((event) => event.type === 'input_audio_buffer.committed');
  const completed = socket.events.filter(
    (event) => event.type === 'conversation.item.input_audio_transcription.completed',
  );
  assert.equal(completed.length, 2);
  assert.equal(committed[0].previous_item_id, null);
  assert.equal(committed[1].previous_item_id, committed[0].item_id);
  assert.notEqual(committed[0].item_id, committed[1].item_id);
  for (const event of completed) {
    assert.equal(event.transcript, '你好');
    assert.equal(event.content_index, 0);
    assert.equal(event.usage.type, 'duration');
    assert.equal(
      socket.events
        .filter(
          (part) =>
            part.type === 'conversation.item.input_audio_transcription.delta' &&
            part.item_id === event.item_id,
        )
        .map((part) => part.delta)
        .join(''),
      event.transcript,
    );
  }
  assert.equal(new Set(socket.events.map((event) => event.event_id)).size, socket.events.length);
  assert.ok(!socket.events.some((event) => event.type === 'audio.ack'));
  session.close();
  await nextTurn();
  assert.equal(released, 1);
});

test('invalid realtime events return correlated recoverable errors', async (t) => {
  const socket = new Socket(),
    session = open(socket);
  t.after(() => session.close());
  socket.message({ type: 'input_audio_buffer.commit', event_id: 'empty_commit' });
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'input_audio_buffer_commit_empty');
  assert.equal(socket.events.at(-1).error.event_id, 'empty_commit');
  assert.ok(!socket.closed);
  socket.message({
    type: 'input_audio_buffer.append',
    audio: 'not base64',
    event_id: 'invalid_pcm',
  });
  assert.equal(socket.events.at(-1).error.event_id, 'invalid_pcm');
  socket.message(manual);
  await nextTurn();
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.commit' });
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'conversation.item.input_audio_transcription.completed');
});

test('G.711 rate accounting, score deltas, completed item and format rollback', async (t) => {
  for (const type of ['audio/pcmu', 'audio/pcma']) {
    const socket = new Socket();
    let samples = 0;
    const logprobs = [
      { token: '你好', bytes: [...new TextEncoder().encode('你好')], logprob: -0.1 },
    ];
    const session = open(socket, {
      createTranscriber: async (options) => {
        assert.equal(options.includeLogprobs, true);
        return {
          async push(input, final) {
            samples += input.length;
            return [
              {
                type: final ? 'transcription.done' : 'transcription.partial',
                text: '你好',
                logprobs,
              },
            ];
          },
          dispose() {},
        };
      },
    });
    t.after(() => session.close());
    socket.message({
      type: 'session.update',
      session: {
        include: ['item.input_audio_transcription.logprobs'],
        audio: { input: { format: { type }, turn_detection: null } },
      },
    });
    await nextTurn();
    socket.message({
      type: 'input_audio_buffer.append',
      audio: Buffer.alloc(800, type === 'audio/pcmu' ? 255 : 213).toString('base64'),
    });
    socket.message({ type: 'input_audio_buffer.commit' });
    await nextTurn();
    assert.equal(samples, 1600);
    const completed = socket.events.at(-1);
    assert.equal(completed.usage.seconds, 1);
    assert.deepEqual(completed.logprobs, logprobs);
    assert.ok(
      socket.events.some(
        (e) => e.type === 'conversation.item.done' && e.item.content[0].transcript === '你好',
      ),
    );
    assert.deepEqual(
      socket.events
        .filter((e) => e.type.endsWith('transcription.delta'))
        .flatMap((e) => e.logprobs),
      logprobs,
    );
    socket.message({
      type: 'session.update',
      session: { audio: { input: { format: { type: 'audio/pcm', rate: 16000 } } } },
    });
    await nextTurn();
    assert.equal(socket.events.at(-1).type, 'error');
    socket.message({ type: 'session.update', session: {} });
    await nextTurn();
    assert.equal(socket.events.at(-1).session.audio.input.format.type, type);
    session.close();
  }
});

test('failed configuration updates preserve the last acknowledged settings', async (t) => {
  const socket = new Socket();
  const session = open(socket, {
    createTranscriber: async (options) => {
      if (options.hotwords.includes('未知'))
        throw new ApiError(400, 'Unsupported vocabulary.', 'invalid_parameter');
      return fake();
    },
  });
  t.after(() => session.close());
  socket.message(manual);
  await nextTurn();
  socket.message({
    type: 'session.update',
    session: { audio: { input: { transcription: { keywords: ['未知'] } } } },
  });
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'error');
  socket.message({ type: 'session.update', session: {} });
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'session.updated');
  assert.equal(socket.events.at(-1).session.audio.input.transcription.keywords, undefined);
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.commit' });
  await nextTurn();
  assert.equal(socket.events.at(-1).transcript, '你好');
});

test('clearing input interrupts uncommitted inference and discards queued audio', async (t) => {
  const socket = new Socket();
  let created = 0,
    disposed = 0;
  const session = open(socket, {
    createTranscriber: async (options, signal) => {
      const first = created++ === 0;
      return {
        async push(samples, final) {
          if (first)
            await new Promise((resolve) =>
              signal.addEventListener('abort', resolve, { once: true }),
            );
          return [
            {
              type: final ? 'transcription.done' : 'transcription.partial',
              text: first ? '丢弃' : '你好',
            },
          ];
        },
        dispose() {
          disposed++;
        },
      };
    },
  });
  t.after(() => session.close());
  socket.message(manual);
  await nextTurn();
  socket.message(audio());
  await nextTurn();
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.clear' });
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'input_audio_buffer.cleared');
  assert.ok(!socket.events.some((event) => event.delta === '丢弃'));
  assert.equal(disposed, 1);
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.commit' });
  await nextTurn();
  assert.equal(socket.events.at(-1).transcript, '你好');
});

test('clear leaves already committed inference running to completion', async (t) => {
  const socket = new Socket();
  let finish;
  const deferred = new Promise((resolve) => (finish = resolve));
  const session = open(socket, {
    createTranscriber: async () => ({
      async push(samples, final) {
        if (final) await deferred;
        return [{ type: final ? 'transcription.done' : 'transcription.partial', text: '你好' }];
      },
      dispose() {},
    }),
  });
  t.after(() => session.close());
  socket.message(manual);
  await nextTurn();
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.commit' });
  await nextTurn();
  assert.ok(socket.events.some((event) => event.type === 'input_audio_buffer.committed'));
  socket.message({ type: 'input_audio_buffer.clear' });
  finish();
  await nextTurn();
  assert.ok(
    socket.events.some(
      (event) => event.type === 'conversation.item.input_audio_transcription.completed',
    ),
  );
  assert.equal(socket.events.at(-1).type, 'input_audio_buffer.cleared');
});

test('standard realtime limits queued audio and releases after pending inference settles', async () => {
  const socket = new Socket();
  let finish,
    released = 0;
  const deferred = new Promise((resolve) => (finish = resolve));
  open(socket, {
    release: () => released++,
    createTranscriber: async () => ({
      async push() {
        await deferred;
        return [];
      },
      dispose() {},
    }),
  });
  socket.message(manual);
  await nextTurn();
  socket.message(audio(24000));
  await nextTurn();
  socket.message(audio(24000));
  socket.message(audio(24000));
  assert.equal(socket.events.at(-1).error.code, 'backpressure');
  assert.equal(released, 0);
  finish();
  await nextTurn();
  assert.equal(released, 1);
});

test('realtime inference failure is sanitized and releases the session without completion', async () => {
  const socket = new Socket();
  let released = 0;
  open(socket, {
    release: () => released++,
    createTranscriber: async () => ({
      async push() {
        throw new Error('private backend detail');
      },
      dispose() {},
    }),
  });
  socket.message(manual);
  await nextTurn();
  socket.message(audio());
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'error');
  assert.equal(socket.events.at(-1).error.message, 'Inference failed.');
  const failed = socket.events.find(
    (event) => event.type === 'conversation.item.input_audio_transcription.failed',
  );
  assert.ok(failed.item_id.startsWith('item_'));
  assert.equal(failed.content_index, 0);
  assert.equal(failed.error.type, 'transcription_error');
  assert.equal(failed.error.message, 'Inference failed.');
  assert.ok(
    !socket.events.some(
      (event) => event.type === 'conversation.item.input_audio_transcription.completed',
    ),
  );
  assert.equal(socket.closeCode, 1011);
  assert.equal(released, 1);
});

test('failed EOS identifies the committed item and preserves error event correlation', async () => {
  const socket = new Socket();
  let released = 0;
  open(socket, {
    release: () => released++,
    createTranscriber: async () => ({
      async push(samples, final) {
        if (final) throw new Error('private EOS detail');
        return [{ type: 'transcription.partial', text: '你' }];
      },
      dispose() {},
    }),
  });
  socket.message(manual);
  await nextTurn();
  socket.message(audio());
  socket.message({ type: 'input_audio_buffer.commit', event_id: 'commit-1' });
  await nextTurn();
  const committed = socket.events.find((event) => event.type === 'input_audio_buffer.committed');
  const failed = socket.events.find(
    (event) => event.type === 'conversation.item.input_audio_transcription.failed',
  );
  assert.equal(failed.item_id, committed.item_id);
  assert.equal(socket.events.at(-1).error.event_id, 'commit-1');
  assert.doesNotMatch(JSON.stringify(socket.events), /private EOS detail/);
  assert.equal(socket.closeCode, 1011);
  assert.equal(released, 1);
});

test('session updates cannot bypass a resampler tail smaller than one model sample', async (t) => {
  const socket = new Socket(),
    session = open(socket);
  t.after(() => session.close());
  socket.message(manual);
  await nextTurn();
  socket.message(audio(1));
  socket.message({ type: 'session.update', session: {} });
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'invalid_state');
  socket.message({ type: 'input_audio_buffer.clear' });
  await nextTurn();
  socket.message({ type: 'session.update', session: {} });
  await nextTurn();
  assert.equal(socket.events.at(-1).type, 'session.updated');
});

test('standard realtime wall and idle deadlines release the active session', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const idle = new Socket();
  let released = 0;
  open(idle, { release: () => released++ });
  t.mock.timers.tick(20000);
  await nextTurn();
  assert.equal(released, 1);
  const active = new Socket();
  let reserved = 0;
  open(active, { release: () => released++, reserve: () => reserved++ });
  for (let i = 0; i < 31; i++) {
    t.mock.timers.tick(19000);
    active.message(manual);
    await nextTurn();
  }
  assert.equal(reserved, 9);
  assert.equal(released, 1);
  t.mock.timers.tick(11000);
  await nextTurn();
  assert.equal(released, 2);
  assert.equal(active.events.at(-1).error.code, 'session_timeout');
});

test('standard realtime reserves 600 accepted seconds and rejects overflow without corrupting the turn', async (t) => {
  // Filtering has its own independent signal test; isolate admission accounting here.
  t.mock.method(RealtimeResampler.prototype, 'push', function (input) {
    this.total += input.length;
    const samples = Math.ceil(input.length / 1.5);
    this.next += samples;
    return new Float32Array(samples);
  });
  const socket = new Socket();
  let reserved = 0,
    released = 0;
  const session = open(socket, { reserve: () => reserved++, release: () => released++ });
  t.after(() => session.close());
  socket.message(manual);
  await nextTurn();
  const packet = audio(24000);
  for (let second = 0; second < 600; second++) {
    socket.message(packet);
    await nextTurn();
  }
  assert.equal(reserved, 9);
  socket.message(audio(1));
  await nextTurn();
  assert.equal(socket.events.at(-1).error.code, 'audio_too_long');
  socket.message({ type: 'input_audio_buffer.commit' });
  await nextTurn();
  assert.equal(socket.events.at(-1).transcript, '你好');
  assert.equal(socket.events.at(-1).usage.seconds, 600);
  session.close();
  await nextTurn();
  assert.equal(released, 1);
});

test('client secrets persist as hashes, support reuse and enforce expiration and capacity', async (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ctx = {
    storage: {
      transactionSync(callback) {
        db.exec('BEGIN');
        try {
          const value = callback();
          db.exec('COMMIT');
          return value;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      sql: {
        exec(query, ...parameters) {
          const statement = db.prepare(query);
          const rows = statement.all(...parameters);
          return {
            one() {
              return rows[0];
            },
            toArray() {
              return rows;
            },
          };
        },
      },
    },
  };
  secretSchema(ctx.storage.sql);
  let reserved = 0;
  const now = 1000000;
  const token = await createClientSecret(
    ctx,
    { session: manual.session, expires_after: { anchor: 'created_at', seconds: 10 } },
    () => reserved++,
    now,
  );
  assert.equal(token.expires_at, now / 1000 + 10);
  assert.equal(token.value.length, 64);
  assert.ok(token.session.id.startsWith('sess_'));
  assert.equal(token.session.object, 'realtime.transcription_session');
  assert.equal(
    (await resolveClientSecret(ctx, token.value, now + 1)).audio.input.turn_detection,
    null,
  );
  assert.equal((await resolveClientSecret(ctx, token.value, now + 2)).type, 'transcription');
  assert.ok(
    !JSON.stringify(db.prepare('SELECT * FROM realtime_secrets').all()).includes(token.value),
  );
  secretSchema(ctx.storage.sql);
  assert.deepEqual(
    await resolveClientSecret(ctx, token.value, now),
    parseTranscriptionSession(manual.session),
  );
  await assert.rejects(
    resolveClientSecret(ctx, token.value, now + 10000),
    (error) => error.status === 401,
  );
  for (let i = 0; i < 8; i++) await createClientSecret(ctx, {}, () => reserved++, now + 10000);
  await assert.rejects(
    createClientSecret(ctx, {}, () => reserved++, now + 10000),
    (error) => error.status === 429,
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM realtime_secrets').get().count, 8);
  assert.equal(reserved, 10);
});
