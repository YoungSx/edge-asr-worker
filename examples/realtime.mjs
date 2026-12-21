// ASR_BASE_URL and ASR_API_KEY must come from the environment. Input: canonical WAV.
import WebSocket from 'ws';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeWav } from '../src/audio.mjs';
const samples = decodeWav(new Uint8Array(await readFile(process.argv[2])));
const base = new URL('/v1/audio/realtime', process.env.ASR_BASE_URL);
base.protocol = 'wss:';
const socket = new WebSocket(base, {
  headers: { Authorization: 'Bearer ' + process.env.ASR_API_KEY },
});
const waits = new Map();
let done = false;
socket.on('message', (data) => {
  const event = JSON.parse(data);
  if (event.type === 'error') {
    console.error(event.error);
    process.exitCode = 1;
    socket.close();
    for (const wait of waits.values()) wait.reject(new Error(event.error.message));
    return;
  }
  if (event.type === 'transcription.partial' || event.type === 'transcription.done')
    console.log(JSON.stringify(event));
  if (event.type === 'transcription.done') done = true;
  waits.get(event.type)?.resolve(event);
  waits.delete(event.type);
});
socket.on('close', () => {
  if (!done) {
    process.exitCode = 1;
    for (const wait of waits.values()) wait.reject(new Error('Closed without transcription.done'));
  }
});
socket.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
const wait = (type) => new Promise((resolve, reject) => waits.set(type, { resolve, reject }));
await new Promise((resolve) => socket.once('open', resolve));
const ready = wait('session.ready');
socket.send(
  JSON.stringify({
    type: 'session.start',
    model: 'zipformer-zh',
    sample_rate: 16000,
    vad: true,
    punctuation: true,
  }),
);
await ready;
const startedAt = performance.now();
for (let at = 0; at < samples.length; at += 3200) {
  const frame = samples.subarray(at, at + 3200),
    pcm = new Uint8Array(frame.length * 2),
    view = new DataView(pcm.buffer);
  for (let i = 0; i < frame.length; i++) view.setInt16(i * 2, Math.round(frame[i] * 32768), true);
  const ack = wait('audio.ack');
  socket.send(pcm);
  await ack;
  await delay(Math.max(0, startedAt + ((at + frame.length) / 16000) * 1000 - performance.now()));
}
const final = wait('transcription.done');
socket.send('{"type":"session.end"}');
await final;
