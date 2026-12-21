// Import from your application. Obtain tickets through an authenticated backend;
// keep the permanent API key out of frontend bundles and connection URLs.
export async function connectRealtime(base, ticket, options, onEvent = () => {}) {
  const url = new URL('/v1/audio/realtime', base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket);
  const socket = new WebSocket(url);
  let ready = false,
    finished = false,
    terminal,
    pending;
  const settle = (error, event) => {
    if (!pending) return;
    const waiting = pending;
    pending = undefined;
    clearTimeout(waiting.timer);
    if (error) waiting.reject(error);
    else waiting.resolve(event);
  };
  const fail = (error) => {
    terminal ??= error;
    settle(terminal);
    socket.close();
  };
  const wait = (type) =>
    new Promise((resolve, reject) => {
      pending = {
        type,
        resolve,
        reject,
        timer: setTimeout(() => fail(new Error(`Timed out waiting for ${type}`)), 25000),
      };
    });
  socket.addEventListener('open', () => {
    if (pending?.type === 'open') settle(undefined);
  });
  socket.addEventListener('error', () => fail(new Error('Realtime connection failed')));
  socket.addEventListener('close', () => {
    if (!finished) fail(new Error('Closed without transcription.done'));
  });
  socket.addEventListener('message', (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch {
      fail(new Error('Invalid realtime event'));
      return;
    }
    if (data.type === 'error') {
      fail(new Error(data.error?.message ?? 'Realtime session failed'));
      return;
    }
    if (data.type === 'session.cancelled') {
      fail(new Error('Realtime session cancelled'));
      return;
    }
    if (data.type === 'session.ready') ready = true;
    if (data.type === 'transcription.done') finished = true;
    if (pending?.type === data.type) settle(undefined, data);
    onEvent(data);
  });
  const sendAndWait = (type, message) => {
    if (terminal) return Promise.reject(terminal);
    if (pending || finished || socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('Wait for acknowledgement before sending another message'));
    const result = wait(type);
    try {
      socket.send(message);
    } catch (error) {
      fail(error);
    }
    return result;
  };
  await wait('open');
  if (terminal) throw terminal;
  await sendAndWait(
    'session.ready',
    JSON.stringify({
      ...options,
      type: 'session.start',
      model: 'zipformer-zh',
      sample_rate: 16000,
    }),
  );
  return {
    async send(pcm16) {
      if (!ready || terminal) throw terminal ?? new Error('Session is not ready');
      if (!(pcm16 instanceof ArrayBuffer) && !ArrayBuffer.isView(pcm16))
        throw new Error('Use binary PCM16 frames');
      if (!pcm16.byteLength || pcm16.byteLength > 32000 || pcm16.byteLength % 2)
        throw new Error('Use complete PCM16 frames of 1–32,000 bytes');
      return sendAndWait('audio.ack', pcm16);
    },
    async finish() {
      return sendAndWait('transcription.done', '{"type":"session.end"}');
    },
    cancel() {
      if (terminal || finished) return;
      try {
        socket.send('{"type":"session.cancel"}');
      } finally {
        fail(new Error('Realtime session cancelled'));
      }
    },
  };
}
