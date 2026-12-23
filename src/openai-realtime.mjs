import { ApiError, errorBody } from './errors.mjs';
import { parseOptions } from './text.mjs';
import { resolveRealtimeModel, validateModelLanguage } from './capabilities.mjs';
import { VoiceActivityDetector, DEFAULT_VAD_CONFIG, parseVadConfig } from './vad.mjs';
import { RealtimeResampler } from './resampler.mjs';
import { decodeG711 } from './g711.mjs';
import { NoiseReducer, parseNoiseReduction } from './noise-reduction.mjs';

const id = (prefix) => prefix + crypto.randomUUID().replaceAll('-', '');
const invalid = (message, param, code = 'invalid_parameter') =>
  new ApiError(400, message, code, param);
function object(value, allowed, param) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw invalid('Invalid or unsupported fields.', param);
}

export function defaultTranscriptionSession() {
  return {
    type: 'transcription',
    audio: {
      input: {
        format: { type: 'audio/pcm', rate: 24000 },
        transcription: { model: 'zipformer-zh', language: 'zh' },
        noise_reduction: null,
        turn_detection: { ...DEFAULT_VAD_CONFIG },
      },
    },
  };
}

export function parseTranscriptionSession(update, current = defaultTranscriptionSession()) {
  object(update, ['type', 'audio', 'include'], 'session');
  if (update.type !== undefined && update.type !== 'transcription')
    throw invalid('Use a transcription session.', 'session.type');
  if (
    update.include !== undefined &&
    (!Array.isArray(update.include) ||
      update.include.length > 1 ||
      update.include.some((v) => v !== 'item.input_audio_transcription.logprobs'))
  )
    throw invalid('Use item.input_audio_transcription.logprobs.', 'session.include');
  const next = structuredClone(current);
  if (update.include !== undefined) next.include = [...update.include];
  if (update.audio !== undefined) {
    object(update.audio, ['input'], 'session.audio');
    if (update.audio.input !== undefined) {
      const input = update.audio.input;
      object(
        input,
        ['format', 'transcription', 'turn_detection', 'noise_reduction'],
        'session.audio.input',
      );
      if (input.format !== undefined) {
        object(input.format, ['type', 'rate'], 'session.audio.input.format');
        const format =
          input.format.type && input.format.type !== next.audio.input.format.type
            ? { ...input.format }
            : { ...next.audio.input.format, ...input.format };
        if (
          format.type === 'audio/pcm'
            ? format.rate !== 24000
            : !['audio/pcmu', 'audio/pcma'].includes(format.type) || format.rate !== undefined
        )
          throw invalid(
            'Use mono PCM16 at 24 kHz or G.711 at 8 kHz.',
            'session.audio.input.format',
          );
        next.audio.input.format = format;
      }
      if (input.noise_reduction !== undefined) {
        next.audio.input.noise_reduction = parseNoiseReduction(
          input.noise_reduction,
          next.audio.input.noise_reduction,
        );
      }
      if (input.transcription !== undefined) {
        object(
          input.transcription,
          ['model', 'language', 'languages', 'prompt', 'keywords'],
          'session.audio.input.transcription',
        );
        const transcription = { ...next.audio.input.transcription, ...input.transcription };
        if (input.transcription.languages !== undefined) delete transcription.language;
        if (input.transcription.language !== undefined) delete transcription.languages;
        const selected = resolveRealtimeModel(
          transcription.model,
          'session.audio.input.transcription.model',
        );
        if (
          input.transcription.model !== undefined &&
          input.transcription.model !== next.audio.input.transcription.model &&
          input.transcription.language === undefined &&
          input.transcription.languages === undefined
        ) {
          transcription.language = selected.capabilities.languages[0];
          delete transcription.languages;
        }
        if (
          input.transcription.language !== undefined &&
          input.transcription.languages !== undefined
        )
          throw invalid('Send one language hint.', 'session.audio.input.transcription');
        validateModelLanguage(
          selected,
          transcription.language,
          'session.audio.input.transcription.language',
        );
        if (
          transcription.languages !== undefined &&
          (!Array.isArray(transcription.languages) ||
            transcription.languages.length !== 1 ||
            transcription.languages[0] !== selected.capabilities.languages[0])
        )
          throw invalid(
            `Only ["${selected.capabilities.languages[0]}"] is supported.`,
            'session.audio.input.transcription.languages',
          );
        parseOptions({
          model: transcription.model,
          prompt: transcription.prompt,
          keywords: transcription.keywords,
        });
        next.audio.input.transcription = transcription;
      }
      if (input.turn_detection !== undefined) {
        if (input.turn_detection === null) next.audio.input.turn_detection = null;
        else {
          next.audio.input.turn_detection = parseVadConfig(
            input.turn_detection,
            next.audio.input.turn_detection,
            'session.audio.input.turn_detection',
          );
        }
      }
    }
  }
  return next;
}

export function secretSchema(sql) {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS realtime_secrets (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, session TEXT NOT NULL)',
  );
}
async function digest(value) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
}
export async function createClientSecret(ctx, body, reserve, now = Date.now()) {
  object(body, ['session', 'expires_after'], null);
  const session = parseTranscriptionSession(body.session ?? {});
  const expiration = body.expires_after ?? {};
  object(expiration, ['anchor', 'seconds'], 'expires_after');
  const seconds = expiration.seconds ?? 600;
  if (
    (expiration.anchor !== undefined && expiration.anchor !== 'created_at') ||
    !Number.isInteger(seconds) ||
    seconds < 10 ||
    seconds > 7200
  )
    throw invalid('Use created_at and an expiration of 10–7200 seconds.', 'expires_after');
  reserve();
  const value = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  const expires_at = Math.floor(now / 1000) + seconds;
  const hashed = await digest(value);
  ctx.storage.transactionSync(() => {
    ctx.storage.sql.exec(
      'DELETE FROM realtime_secrets WHERE expires_at<=?',
      Math.floor(now / 1000),
    );
    if (ctx.storage.sql.exec('SELECT COUNT(*) AS count FROM realtime_secrets').one().count >= 8)
      throw new ApiError(429, 'Too many active client secrets.', 'engine_busy');
    ctx.storage.sql.exec(
      'INSERT INTO realtime_secrets VALUES (?,?,?)',
      hashed,
      expires_at,
      JSON.stringify(session),
    );
  });
  return {
    value,
    expires_at,
    session: { ...session, id: id('sess_'), object: 'realtime.transcription_session' },
  };
}
export async function resolveClientSecret(ctx, value, now = Date.now()) {
  const row = ctx.storage.sql
    .exec('SELECT expires_at,session FROM realtime_secrets WHERE digest=?', await digest(value))
    .toArray()[0];
  if (!row || row.expires_at <= Math.floor(now / 1000))
    throw new ApiError(401, 'Invalid or expired client secret.', 'invalid_api_key');
  return JSON.parse(row.session);
}

export function openOpenAiRealtime(
  server,
  { createTranscriber, reserve, release, session = defaultTranscriptionSession() },
) {
  const started = Date.now();
  const sessionId = id('sess_');
  let configuration = session,
    queue = Promise.resolve(),
    queuedBytes = 0,
    queuedMessages = 0;
  let closed = false,
    released = false,
    epoch = 0,
    reservations = 1,
    totalRawSamples = 0;
  let transcriber,
    controller = new AbortController(),
    itemId,
    previousItemId = null,
    text = '';
  let emittedLogprobs = 0;
  let bufferSamples = 0,
    audioPosition = 0,
    committing = false;
  const inputRate = () => (configuration.audio.input.format.type === 'audio/pcm' ? 24000 : 8000);
  let resampler = new RealtimeResampler(inputRate()),
    pending = new Float32Array(),
    preRoll = [],
    idle;
  let noiseReducer = configuration.audio.input.noise_reduction
    ? new NoiseReducer(configuration.audio.input.noise_reduction)
    : null;
  let detector = new VoiceActivityDetector(configuration.audio.input.turn_detection ?? {});
  const describe = () => ({
    ...configuration,
    id: sessionId,
    object: 'realtime.transcription_session',
    expires_at: Math.floor(started / 1000) + 600,
  });
  const send = (event) => {
    controller.signal.throwIfAborted();
    if (closed) throw new Error('Connection closed.');
    const payload = JSON.stringify({ ...event, event_id: id('event_') });
    if (
      Number(server.bufferedAmount ?? 0) > 262144 ||
      new TextEncoder().encode(payload).length > 262144
    )
      throw new ApiError(429, 'Client is not reading results.', 'slow_consumer');
    server.send(payload);
  };
  const disposeTurn = () => {
    transcriber?.dispose();
    transcriber = undefined;
    itemId = undefined;
    text = '';
    emittedLogprobs = 0;
    controller = new AbortController();
  };
  const close = (code = 1000, reason = 'Closed') => {
    if (closed) return;
    closed = true;
    controller.abort();
    clearTimeout(idle);
    clearTimeout(lifetime);
    try {
      server.close(code, reason);
    } catch {
      /* Disconnected peer. */
    }
    void queue
      .finally(() => {
        if (released) return;
        released = true;
        try {
          disposeTurn();
        } finally {
          release();
        }
      })
      .catch(() => {});
  };
  const fail = (error, clientEventId, failedItemId) => {
    if (closed) return;
    const body = errorBody(error);
    try {
      if (failedItemId)
        server.send(
          JSON.stringify({
            type: 'conversation.item.input_audio_transcription.failed',
            event_id: id('event_'),
            item_id: failedItemId,
            content_index: 0,
            error: { ...body.error, type: 'transcription_error' },
          }),
        );
      server.send(
        JSON.stringify({
          type: 'error',
          event_id: id('event_'),
          error: {
            ...body.error,
            ...(typeof clientEventId === 'string' && clientEventId.length <= 512
              ? { event_id: clientEventId }
              : {}),
          },
        }),
      );
    } catch {
      close(1011, 'Transport error');
    }
    if (!(error instanceof ApiError) || error.status >= 500) close(1011, 'Inference failure');
    else if (error.status >= 429) close(1008, 'Session error');
  };
  const lifetime = setTimeout(() => {
    fail(new ApiError(408, 'Session exceeded 600 seconds.', 'session_timeout'));
    close(1008, 'Session lifetime exceeded');
  }, 600000);
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      fail(new ApiError(408, 'Session is idle.', 'session_timeout'));
      close(1008, 'Session idle');
    }, 20000);
  };
  const account = (samples = 0) => {
    const received = totalRawSamples + samples;
    if (received > 600 * 24000)
      throw invalid('Audio may not exceed 600 seconds.', 'audio', 'audio_too_long');
    const required = Math.max(
      1,
      Math.ceil(Math.max(received / 24000, (Date.now() - started) / 1000) / 60),
    );
    while (reservations < required) {
      reserve();
      reservations++;
    }
    totalRawSamples = received;
  };
  const ensureTranscriber = async (settings = configuration) => {
    if (transcriber) return;
    const options = parseOptions({
      model: settings.audio.input.transcription.model,
      prompt: settings.audio.input.transcription.prompt,
      keywords: settings.audio.input.transcription.keywords,
      include: settings.include?.length ? ['logprobs'] : [],
    });
    transcriber = await createTranscriber(options, controller.signal);
    controller.signal.throwIfAborted();
  };
  const delta = (value, logprobs = []) => {
    if (!value.startsWith(text)) throw new Error('Transcript revised an emitted prefix.');
    const addition = value.slice(text.length);
    text = value;
    const hasScores = configuration.include?.length && logprobs.length > emittedLogprobs;
    if (addition || hasScores)
      send({
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: itemId,
        content_index: 0,
        delta: addition,
        ...(configuration.include?.length ? { logprobs: logprobs.slice(emittedLogprobs) } : {}),
      });
    if (addition || hasScores) emittedLogprobs = logprobs.length;
  };
  const push = async (samples) => {
    if (!itemId) itemId = id('item_');
    await ensureTranscriber();
    for (const event of await transcriber.push(samples)) {
      controller.signal.throwIfAborted();
      if (event.type === 'transcription.partial') delta(event.text, event.logprobs);
    }
  };
  const commit = async () => {
    committing = true;
    try {
      if (!itemId) itemId = id('item_');
      await ensureTranscriber();
      send({
        type: 'input_audio_buffer.committed',
        item_id: itemId,
        previous_item_id: previousItemId,
      });
      send({
        type: 'conversation.item.created',
        previous_item_id: previousItemId,
        item: {
          id: itemId,
          type: 'message',
          role: 'user',
          status: 'completed',
          content: [{ type: 'input_audio' }],
        },
      });
      const events = await transcriber.push(new Float32Array(), true);
      controller.signal.throwIfAborted();
      const result = events.find((event) => event.type === 'transcription.done');
      if (!result) throw new Error('Missing final transcription.');
      delta(result.text, result.logprobs);
      send({
        type: 'conversation.item.done',
        previous_item_id: previousItemId,
        item: {
          id: itemId,
          type: 'message',
          role: 'user',
          status: 'completed',
          content: [{ type: 'input_audio', transcript: result.text }],
        },
      });
      send({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: itemId,
        content_index: 0,
        transcript: result.text,
        usage: { type: 'duration', seconds: Math.ceil(bufferSamples / 16000) },
        ...(configuration.include?.length ? { logprobs: result.logprobs ?? [] } : {}),
      });
      previousItemId = itemId;
      disposeTurn();
      bufferSamples = 0;
      preRoll = [];
      detector.active = false;
      detector.speech = 0;
    } finally {
      committing = false;
    }
  };
  const normalized = async (samples, final = false) => {
    if (noiseReducer) samples = noiseReducer.push(samples);
    if (configuration.audio.input.turn_detection === null) {
      bufferSamples += samples.length;
      audioPosition += samples.length;
      if (samples.length) await push(samples);
      return;
    }
    const combined = new Float32Array(pending.length + samples.length);
    combined.set(pending);
    combined.set(samples, pending.length);
    pending = combined;
    let at = 0;
    while (at + 320 <= pending.length || (final && at < pending.length)) {
      controller.signal.throwIfAborted();
      const frame = pending.slice(at, at + 320);
      at += frame.length;
      bufferSamples += frame.length;
      audioPosition += frame.length;
      const decision = detector.push(frame);
      if (!itemId) {
        preRoll.push(frame);
        const keep = Math.ceil(configuration.audio.input.turn_detection.prefix_padding_ms / 20) + 2;
        while (preRoll.length > keep) preRoll.shift();
        if (decision.start) {
          itemId = id('item_');
          const length = preRoll.reduce((sum, part) => sum + part.length, 0);
          send({
            type: 'input_audio_buffer.speech_started',
            item_id: itemId,
            audio_start_ms: Math.max(0, Math.round((audioPosition - length) / 16)),
          });
          for (const part of preRoll) await push(part);
          preRoll = [];
        }
      } else await push(frame);
      if (itemId && decision.end) {
        send({
          type: 'input_audio_buffer.speech_stopped',
          item_id: itemId,
          audio_end_ms: Math.round(audioPosition / 16),
        });
        await commit();
      }
    }
    pending = pending.slice(at);
  };
  const handle = async (message) => {
    if (message.type === 'session.update') {
      if (
        bufferSamples ||
        pending.length ||
        Math.ceil(resampler.total / resampler.ratio) > resampler.next
      )
        throw invalid(
          'Update settings between audio turns or clear the input buffer.',
          'session',
          'invalid_state',
        );
      const next = parseTranscriptionSession(message.session, configuration);
      disposeTurn();
      await ensureTranscriber(next);
      configuration = next;
      resampler = new RealtimeResampler(inputRate());
      noiseReducer = configuration.audio.input.noise_reduction
        ? new NoiseReducer(configuration.audio.input.noise_reduction)
        : null;
      detector = new VoiceActivityDetector(configuration.audio.input.turn_detection ?? {});
      send({ type: 'session.updated', session: describe() });
    } else if (message.type === 'input_audio_buffer.append') {
      const format = configuration.audio.input.format.type;
      if (message.format !== format)
        throw invalid(
          'Wait for session.updated before sending the new audio format.',
          'audio',
          'invalid_state',
        );
      let audio;
      if (format === 'audio/pcm') {
        if (message.pcm.length % 2)
          throw invalid('Use complete PCM16 samples.', 'audio', 'invalid_audio');
        const view = new DataView(
          message.pcm.buffer,
          message.pcm.byteOffset,
          message.pcm.byteLength,
        );
        audio = new Float32Array(message.pcm.length / 2);
        for (let i = 0; i < audio.length; i++) audio[i] = view.getInt16(i * 2, true) / 32768;
      } else audio = decodeG711(message.pcm, format);
      await normalized(resampler.push(audio));
    } else if (message.type === 'input_audio_buffer.commit') {
      const buffered =
        bufferSamples +
        pending.length +
        Math.max(0, Math.ceil(resampler.total / resampler.ratio) - resampler.next);
      if (buffered < 1600)
        throw invalid(
          'Commit requires at least 100 ms of audio.',
          null,
          'input_audio_buffer_commit_empty',
        );
      committing = true;
      try {
        await normalized(resampler.push(new Float32Array(), true), true);
      } finally {
        committing = false;
      }
      resampler = new RealtimeResampler(inputRate());
      if (bufferSamples >= 1600 || itemId) await commit();
    } else if (message.type === 'input_audio_buffer.clear') {
      disposeTurn();
      resampler = new RealtimeResampler(inputRate());
      pending = new Float32Array();
      noiseReducer = configuration.audio.input.noise_reduction
        ? new NoiseReducer(configuration.audio.input.noise_reduction)
        : null;
      preRoll = [];
      bufferSamples = 0;
      audioPosition = Math.ceil(totalRawSamples / 1.5);
      detector = new VoiceActivityDetector(configuration.audio.input.turn_detection ?? {});
      send({ type: 'input_audio_buffer.cleared' });
    }
  };
  server.addEventListener('message', (event) => {
    if (closed) return;
    let message;
    try {
      if (typeof event.data !== 'string' || event.data.length > 68000)
        throw invalid('Use bounded JSON audio/control events.', null, 'invalid_message');
      try {
        message = JSON.parse(event.data);
      } catch {
        throw invalid('Use JSON events.', null, 'invalid_message');
      }
      object(
        message,
        message?.type === 'input_audio_buffer.append'
          ? ['type', 'event_id', 'audio']
          : message?.type === 'session.update'
            ? ['type', 'event_id', 'session']
            : ['type', 'event_id'],
        null,
      );
      if (
        message.event_id !== undefined &&
        (typeof message.event_id !== 'string' || message.event_id.length > 512)
      )
        throw invalid('Invalid event_id.', 'event_id');
      if (
        ![
          'session.update',
          'input_audio_buffer.append',
          'input_audio_buffer.commit',
          'input_audio_buffer.clear',
        ].includes(message.type)
      )
        throw invalid('Unsupported transcription event.', 'type', 'invalid_event');
      let bytes = 0;
      if (message.type === 'input_audio_buffer.append') {
        if (
          typeof message.audio !== 'string' ||
          !message.audio.length ||
          message.audio.length > 64000 ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message.audio)
        )
          throw invalid(
            'Use Base64 little-endian PCM16, at most one second per event.',
            'audio',
            'invalid_audio',
          );
        const raw = atob(message.audio);
        const pcm = configuration.audio.input.format.type === 'audio/pcm';
        if (!raw.length || (pcm && raw.length % 2) || raw.length > (pcm ? 48000 : 8000))
          throw invalid(
            'Use complete samples, at most one second per event.',
            'audio',
            'invalid_audio',
          );
        message.pcm = Uint8Array.from(raw, (char) => char.charCodeAt(0));
        message.format = configuration.audio.input.format.type;
        delete message.audio;
        // Queue, session and budget accounting use equivalent 24 kHz PCM16 bytes.
        bytes = raw.length * (pcm ? 1 : 6);
      }
      if (queuedMessages >= 64 || queuedBytes + bytes > 96000)
        throw new ApiError(
          429,
          'Realtime input queue is full; pace audio at recording speed.',
          'backpressure',
        );
      account(bytes / 2);
      touch();
      if (message.type === 'input_audio_buffer.clear') {
        epoch++;
        if (!committing && itemId) controller.abort();
      }
      const generation = epoch;
      queuedBytes += bytes;
      queuedMessages++;
      queue = queue
        .then(async () => {
          if (
            closed ||
            (generation !== epoch &&
              ['input_audio_buffer.append', 'input_audio_buffer.commit'].includes(message.type))
          )
            return;
          try {
            await handle(message);
          } catch (error) {
            if (!closed && !(controller.signal.aborted && generation !== epoch)) {
              const failedItemId =
                !(error instanceof ApiError) || error.status >= 500 ? itemId : undefined;
              fail(error, message.event_id, failedItemId);
            }
          }
        })
        .finally(() => {
          queuedBytes -= bytes;
          queuedMessages--;
        });
    } catch (error) {
      fail(error, message?.event_id);
    }
  });
  server.addEventListener('close', () => close());
  server.addEventListener('error', () => close(1011, 'Transport error'));
  server.accept();
  touch();
  send({ type: 'session.created', session: describe() });
  return { close };
}
