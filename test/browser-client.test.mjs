import test from 'node:test';
import assert from 'node:assert/strict';
import { connectRealtime } from '../examples/browser-client.mjs';
class Socket extends EventTarget {
  static OPEN = 1;
  constructor() {
    super();
    this.readyState = 0;
    Socket.current = this;
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(data) {
    this.sent ??= [];
    this.sent.push(data);
    if (typeof data === 'string' && JSON.parse(data).type === 'session.start')
      queueMicrotask(() => this.event({ type: 'session.ready' }));
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
  event(data) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}
test('browser client awaits each acknowledgement and accepts final completion', async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const client = await connectRealtime('https://asr.test', 'ticket', {}, () => {}),
    socket = Socket.current;
  const ack = client.send(new Uint8Array(640));
  await assert.rejects(client.send(new Uint8Array(640)), /acknowledgement/);
  socket.event({ type: 'audio.ack' });
  await ack;
  const final = client.finish();
  socket.event({ type: 'transcription.done', text: '你好' });
  assert.equal((await final).text, '你好');
  socket.close();
  await assert.rejects(client.send(new Uint8Array(640)), /acknowledgement/);
});
test('browser client rejects cancelled pending audio and subsequent writes', async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const client = await connectRealtime('https://asr.test', 'ticket', {}),
    ack = client.send(new Uint8Array(640));
  client.cancel();
  await assert.rejects(ack, /cancelled/);
  await assert.rejects(client.finish(), /cancelled/);
});
test('browser client rejects closed sessions even when no request is pending', async (t) => {
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const client = await connectRealtime('https://asr.test', 'ticket', {});
  Socket.current.close();
  await assert.rejects(client.send(new Uint8Array(640)), /Closed without/);
});
test('browser client rejects premature connection close before readiness', async (t) => {
  class Closed extends Socket {
    constructor() {
      super();
      queueMicrotask(() => this.close());
    }
    send() {}
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Closed;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  await assert.rejects(connectRealtime('https://asr.test', 'ticket', {}), /Closed without/);
});
