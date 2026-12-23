import { ApiError, errorBody } from './errors.mjs';
import { parseOptions } from './text.mjs';
import { resolveRealtimeModel } from './capabilities.mjs';

export const MAX_SESSION_SAMPLES = 600 * 16000;
export const MAX_MESSAGE_BYTES = 32000;
export function openRealtime(server, { createTranscriber, reserve, release }) {
  const controller = new AbortController();
  let transcriber,
    queue = Promise.resolve(),
    pending = false,
    closed = false,
    released = false;
  let samples = 0,
    sequence = 0,
    reservations = 1;
  const started = Date.now();
  let idle;
  const send = (event) => {
    if (Number(server.bufferedAmount ?? 0) > 262144)
      throw new ApiError(429, 'Client is not reading results.', 'slow_consumer');
    const payload = JSON.stringify(event);
    if (new TextEncoder().encode(payload).length > 2 * 1024 * 1024)
      throw new ApiError(
        429,
        'Realtime result exceeded the message size bound.',
        'result_too_large',
      );
    server.send(payload);
  };
  const dispose = () => {
    if (released) return;
    released = true;
    clearTimeout(idle);
    clearTimeout(lifetime);
    try {
      transcriber?.dispose();
      transcriber = undefined;
    } finally {
      release();
    }
  };
  const close = (code = 1000, reason = 'Completed') => {
    if (closed) return;
    closed = true;
    controller.abort();
    clearTimeout(idle);
    clearTimeout(lifetime);
    try {
      server.close(code, reason);
    } catch {
      /* Peer may already have disconnected. */
    }
    queue.finally(dispose).catch(() => {});
  };
  const fail = (error) => {
    if (closed) return;
    try {
      send({ type: 'error', ...errorBody(error) });
    } catch {
      /* Disconnected or too slow. */
    }
    close(1008, 'Session error');
  };
  const resetIdle = () => {
    clearTimeout(idle);
    idle = setTimeout(
      () => fail(new ApiError(408, 'Realtime session is idle.', 'session_timeout')),
      20000,
    );
  };
  const lifetime = setTimeout(
    () =>
      fail(new ApiError(408, 'Realtime session exceeded 10 minutes wall time.', 'session_timeout')),
    600000,
  );
  const handle = async (data) => {
    controller.signal.throwIfAborted();
    if (typeof data === 'string') {
      if (data.length > 4096)
        throw new ApiError(400, 'Control message is too large.', 'invalid_message');
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        throw new ApiError(400, 'Use JSON control messages.', 'invalid_message');
      }
      if (!message || typeof message !== 'object' || Array.isArray(message))
        throw new ApiError(400, 'Invalid control message.', 'invalid_message');
      if (message.type === 'session.start' && !transcriber) {
        const allowed = new Set([
          'type',
          'model',
          'sample_rate',
          'vad',
          'punctuation',
          'hotwords',
          'hotword_score',
          'prompt',
        ]);
        if (Object.keys(message).some((k) => !allowed.has(k)) || message.sample_rate !== 16000)
          throw new ApiError(
            400,
            'Use a supported model and sample_rate=16000.',
            'invalid_parameter',
          );
        resolveRealtimeModel(message.model);
        const options = parseOptions({ ...message, vad: message.vad ?? true });
        transcriber = await createTranscriber(options, controller.signal);
        controller.signal.throwIfAborted();
        send({
          type: 'session.ready',
          model: options.model,
          sample_rate: 16000,
          max_message_bytes: MAX_MESSAGE_BYTES,
          max_audio_seconds: 600,
          max_unacknowledged_messages: 1,
        });
      } else if (
        message.type === 'session.end' &&
        transcriber &&
        Object.keys(message).length === 1
      ) {
        for (const event of await transcriber.push(new Float32Array(), true)) {
          controller.signal.throwIfAborted();
          send(event);
        }
        close();
      } else
        throw new ApiError(
          400,
          'Start a session once, then send audio and session.end.',
          'invalid_message',
        );
      return;
    }
    if (
      !(data instanceof ArrayBuffer) ||
      !transcriber ||
      !data.byteLength ||
      data.byteLength % 2 ||
      data.byteLength > MAX_MESSAGE_BYTES
    )
      throw new ApiError(
        400,
        'Send complete little-endian PCM16 samples after session.ready, at most 32,000 bytes per message.',
        'invalid_audio',
      );
    samples += data.byteLength / 2;
    if (samples > MAX_SESSION_SAMPLES)
      throw new ApiError(400, 'Realtime audio may not exceed 600 seconds.', 'audio_too_long');
    const required = Math.max(
      1,
      Math.ceil(Math.max(samples / 16000, (Date.now() - started) / 1000) / 60),
    );
    while (reservations < required) {
      reserve();
      reservations++;
    }
    const view = new DataView(data),
      audio = new Float32Array(data.byteLength / 2);
    for (let i = 0; i < audio.length; i++) audio[i] = view.getInt16(i * 2, true) / 32768;
    for (const event of await transcriber.push(audio)) {
      controller.signal.throwIfAborted();
      send(event);
    }
    controller.signal.throwIfAborted();
    send({ type: 'audio.ack', sequence: ++sequence, audio_duration: samples / 16000 });
  };
  server.addEventListener('message', (event) => {
    if (closed) return;
    resetIdle();
    // Cancellation bypasses the queue and interrupts inference at its next yield.
    let cancelled = false;
    if (typeof event.data === 'string' && event.data.length <= 4096) {
      try {
        const message = JSON.parse(event.data);
        cancelled = message?.type === 'session.cancel' && Object.keys(message).length === 1;
      } catch {
        /* Report malformed JSON through the normal path. */
      }
    }
    if (cancelled) {
      try {
        send({ type: 'session.cancelled' });
      } catch {
        /* Closed peer. */
      }
      close(1000, 'Cancelled');
      return;
    }
    if (pending) {
      fail(
        new ApiError(
          429,
          'Wait for session.ready or audio.ack before sending another message.',
          'backpressure',
        ),
      );
      return;
    }
    pending = true;
    queue = queue
      .then(() => handle(event.data))
      .catch(fail)
      .finally(() => {
        pending = false;
        if (closed) dispose();
      });
  });
  server.addEventListener('close', () => close(1000, 'Peer closed'));
  server.addEventListener('error', () => close(1011, 'Connection error'));
  server.binaryType = 'arraybuffer';
  server.accept();
  resetIdle();
  return { close };
}
