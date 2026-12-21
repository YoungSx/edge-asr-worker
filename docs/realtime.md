# Realtime transcription

Connect to `GET /v1/audio/realtime` using a WebSocket upgrade with Bearer authentication. Browser clients can first obtain a 30-second single-use ticket through authenticated `POST /v1/audio/realtime/sessions` and connect with `?ticket=...`. Permanent API keys must not appear in connection URLs.

## Start

Send one JSON message and wait for `session.ready`:

```json
{
  "type": "session.start",
  "model": "zipformer-zh",
  "sample_rate": 16000,
  "vad": true,
  "punctuation": false
}
```

Optional `hotwords`, `hotword_score` and `prompt` have the same bounds as the file API. VAD defaults to true for realtime. The ready message advertises the PCM rate, maximum message size, session audio duration and one unacknowledged message.

## Audio and backpressure

Send binary little-endian PCM16, 16 kHz mono, at most 32,000 bytes (one second) per message. 200 ms / 6,400-byte frames are a reasonable default. Wait for `audio.ack` before sending another frame. Its `sequence` starts at 1 and `audio_duration` is cumulative seconds.

The server incrementally extracts features and runs encoder/decoder chunks while audio arrives. Fbank windows, acoustic caches and token history remain live across packets. Only the final input or a VAD endpoint appends tail padding. Partial text therefore arrives before the complete recording has been uploaded.

Sending a second packet while the first is processing fails with `backpressure`; invalid PCM, oversized frames or a client that is not reading results fail explicitly. The server bounds its outgoing buffered amount and closes the session after an error. This acknowledgement protocol also bounds incoming queued audio; it is not a general-purpose arbitrary message queue.

## Results and completion

`transcription.partial` contains the entire transcript so far; replace the current partial display. `transcription.segment` marks a completed VAD utterance. Segments include token emission times in seconds. The energy VAD uses adaptive noise floor, 200 ms pre-roll and 600 ms silence hangover; it does not reliably distinguish all speech from background noise.

Send `{"type":"session.end"}` only after the last audio acknowledgement. The server flushes pending features and trailing silence, sends `transcription.done`, disposes session tensors and closes normally. Accept the final result only after this event.

Send `{"type":"session.cancel"}` to interrupt. Cancellation bypasses the audio queue, aborts at the next inference yield, sends `session.cancelled` when possible, and releases resources after pending work settles. Disconnects and errors use the same cleanup path. The shared model stays cached for subsequent requests; acoustic and transcript state belong to one session and are discarded.

## Resource model

A session accepts at most 600 audio seconds, lasts at most 600 wall seconds, and expires after 20 seconds without a message. Each connection reserves 60 seconds from the persisted daily budget, and reserves more as audio or active wall time crosses minute boundaries. A ticket issuance is also a reservation. Invalid/busy attempts count.

One active transcription or realtime session is permitted per isolate, including DOs sharing its heap. Other requests receive 429. Standard WebSockets keep active acoustic state in memory and intentionally prevent hibernation: their active duration counts against the Free allocation. Timers are cleared on cleanup. In-memory WASM caches cannot survive DO hibernation; reconnection starts a new session.

The normal Worker handles authentication and forwarding. Model processing runs in the SQLite DO. No enlarged CPU configuration or paid inference API is used. JavaScript cancellation and timers cannot preempt a currently synchronous WASM invocation; checks occur between inference calls.

## Clients

[examples/realtime.mjs](../examples/realtime.mjs) uses Node `ws`, reads canonical WAV, sends paced 200 ms PCM frames and prints partial/final results. Set `ASR_BASE_URL` and `ASR_API_KEY`, then run `node examples/realtime.mjs audio.wav`.

[examples/browser-client.mjs](../examples/browser-client.mjs) connects using a ticket and exposes acknowledgement-aware `send`, `finish` and `cancel`. Obtain the ticket through an authenticated backend, keep credentials out of frontend bundles, and configure the origin allowlist for cross-origin HTTP requests. Microphone input must be converted to the advertised mono 16 kHz PCM16 format before sending.
