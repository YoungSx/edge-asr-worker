# Realtime transcription

## OpenAI GA transcription protocol

Connect to `GET /v1/realtime?intent=transcription` with a Bearer API key or a client secret created by `POST /v1/realtime/client_secrets`. Use the OpenAI SDK's transcription intent. The service sends `session.created` immediately. Send a configuration update and wait for `session.updated` before starting audio; this also completes model initialization.

```json
{
  "type": "session.update",
  "session": {
    "type": "transcription",
    "audio": {
      "input": {
        "format": { "type": "audio/pcm", "rate": 24000 },
        "transcription": { "model": "zipformer-zh", "language": "zh" },
        "turn_detection": null
      }
    }
  }
}
```

Session updates merge omitted fields with acknowledged settings. Updates are accepted between input buffers or after clearing the input. Failed updates preserve the acknowledged configuration. The supported input settings are:

| Setting                                | Supported values                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `format`                               | Mono PCM16: `audio/pcm` at 24000; G.711: `audio/pcmu` or `audio/pcma` at 8000      |
| `transcription.model`                  | `zipformer-zh`, `moonshine-zh` or `moonshine-en`                                   |
| `transcription.language` / `languages` | The model's `zh` / `en` language, or a one-element array; one hint per update      |
| `transcription.prompt`                 | Up to 256 characters; Moonshine accepts it for client compatibility but ignores it |
| `transcription.keywords`               | Zipformer only: existing hotword bounds, up to 32 phrases / 256 characters         |
| `turn_detection`                       | `null` for manual commits, or `type=server_vad`                                    |
| VAD `threshold`                        | 0–1, default 0.5; normalized energy sensitivity                                    |
| VAD `prefix_padding_ms`                | 0–1000 ms, default 300                                                             |
| VAD `silence_duration_ms`              | 20–5000 ms, default 500                                                            |
| `noise_reduction`                      | `null` or an object with `type=near_field` / `far_field` and `strength=0..1`       |

The default session enables server VAD. The detector uses energy and adaptive noise estimates at a 20 ms frame resolution. Its threshold expresses sensitivity and does not report a neural speech probability. A bounded 32-tap resampler converts 24 kHz input to the model's 16 kHz rate while retaining filter history across packets.

Send JSON audio events with Base64-encoded PCM. Each append may contain at most one audio second: 48,000 PCM16 bytes or 8,000 G.711 bytes. G.711 format objects contain `type` only; omit `rate`. Wait for `session.updated` before appending a different encoding. Queue and duration budgets normalize G.711 input to the equivalent PCM duration. 200 ms frames are a useful default. Pace audio at recording speed; this protocol does not require per-packet acknowledgements.

```json
{ "type": "input_audio_buffer.append", "audio": "BASE64_PCM16" }
```

For manual mode, send `{"type":"input_audio_buffer.commit"}` after the last audio frame. At least 100 ms of buffered audio is required. A commit produces `input_audio_buffer.committed` and a user `conversation.item.created` event. Its `item_id` matches the pending transcript deltas and the final `conversation.item.input_audio_transcription.completed` event. The `previous_item_id` links completed turns in order. The connection stays open for another turn.

`conversation.item.input_audio_transcription.delta` carries append-only `delta`, `item_id` and `content_index=0`. The corresponding completed event carries the complete `transcript` and duration usage. Concatenate deltas per item and require its completed event before accepting a final result. Empty recognized speech still has a completed event.

Inference failures associated with an item emit `conversation.item.input_audio_transcription.failed` with its `item_id`, `content_index=0` and a sanitized `transcription_error`. The service then emits the connection-level `error` and closes with 1011. The failed item has no successful completion event. Input validation errors preserve the existing correlated, recoverable error behavior.

Server VAD emits `input_audio_buffer.speech_started` and `speech_stopped` with integer audio positions and the utterance's item ID. It automatically commits completed utterances and produces the same transcription events as manual mode. It keeps live acoustic state across incoming packets and resets that state at committed utterance boundaries.

`input_audio_buffer.clear` discards queued/uncommitted audio, interrupts its inference at the next yield, and emits `input_audio_buffer.cleared`. An already-committed transcription continues to completion. Closing the socket cancels pending work and releases the active-session guard after that work settles. There is no separate standard session-end event.

Malformed events and unsupported settings emit a correlated `error`, preserving the client `event_id` inside `error.event_id` when supplied. Validation errors leave the connection available for recovery. Queue overflow, a slow consumer, exhausted budgets, inference failures and timeouts end the connection. Incoming audio is bounded to two queued seconds and 64 queued messages; outgoing messages and buffered output are also bounded.

Any accepted audio still retained in the resampler counts as buffered input for settings updates, including sub-frame tails. Clear or commit that input before updating the session. Unsupported vocabulary reports `error.param="keywords"`; a failed update leaves acknowledged settings available for another update.

A connection accepts 600 seconds of input, lasts 600 wall seconds and expires after 20 seconds of inactivity. It shares the existing one-active-session-per-isolate guard and persisted minute reservations. Cleared audio still counts against accepted audio and budget. Standard WebSockets keep acoustic state resident and consume active duration.

Create client secrets through an authenticated backend. The standard response contains `value`, `expires_at` and the configured session. Secrets are reusable until their 10–7200 second expiration and survive DO recreation through SQLite storage of their hashes/configuration. They authenticate `/v1/realtime`; the permanent key authenticates issuance and file APIs. Each accepted connection has its own session ID and audio state.

References were checked against the [official realtime-transcription guide](https://developers.openai.com/api/docs/guides/realtime-transcription), [session events](https://developers.openai.com/api/reference/resources/realtime) and [client-secret API](https://developers.openai.com/api/reference/resources/realtime/subresources/client_secrets/methods/create). The supported ASR subset uses the model and input settings above. Speech generation, WebRTC, learned noise reduction and semantic VAD are outside this implementation's advertised capabilities.

## Project legacy protocol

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

Optional `hotwords`, `hotword_score` and `prompt` have the same bounds as the file API. Moonshine rejects non-empty `keywords`/`hotwords` but accepts and ignores `prompt`. VAD defaults to true for realtime. The ready message advertises the PCM rate, maximum message size, session audio duration and one unacknowledged message.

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

## Optional scores and DSP

Set session `include=["item.input_audio_transcription.logprobs"]` for conditional token scores in delta/completed events. Score arrays concatenate per item, including the EOS tail. The model's score is conditional on the greedy alignment, not a calibrated transcript likelihood. `conversation.item.done` carries the completed item's transcript before its transcription-completed event. Clearing input resets score, resampler and DSP state; failed configuration updates preserve acknowledged settings.

`noise_reduction={"type":"near_field"}` or `far_field` enables a deterministic high-pass/DC-removal filter and smooth adaptive energy gate, default strength 1. `strength` accepts 0–1; omitted properties retain acknowledged settings. Strength 0 is an exact bypass. This is local DSP, not OpenAI's learned filter, and may affect recognition. Default `null` preserves input. It retains constant state across packets and manual/VAD commits, resetting on clear or an accepted settings update.

Existing message/output bounds also apply with scores enabled. Very long unsegmented turns can exceed the 256 KiB per-event limit; use VAD or manual commits to bound final score payloads. Backpressure, deadline and clear/cancel rules are unchanged.
