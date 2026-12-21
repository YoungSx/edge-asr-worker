# API

This is an explicit subset of the OpenAI transcription API with additional realtime and resource controls. All endpoints except `/health` require `Authorization: Bearer <ASR_API_KEY>`, or a valid single-use realtime ticket.

## `POST /v1/audio/transcriptions`

Send `multipart/form-data`:

| Field             | Values                                                                        |
| ----------------- | ----------------------------------------------------------------------------- |
| `file`            | Required: PCM WAV, MP3, AAC/M4A, Vorbis OGG or raw `.pcm`                     |
| `model`           | Required: `zipformer-zh`                                                      |
| `language`        | Optional: `zh`                                                                |
| `response_format` | `json` (default), `text`, `verbose_json`, `srt`, `vtt`                        |
| `temperature`     | Optional: `0`                                                                 |
| `punctuation`     | `true` or `false` (default): rule-based punctuation                           |
| `vad`             | `true` or `false` (default): energy endpointing                               |
| `hotwords`        | JSON array, at most 32 strings of 1–32 characters, total 256 characters       |
| `hotword_score`   | 0–3, default 1.5; contextual logit bias, not a correction guarantee           |
| `prompt`          | At most 256 characters of vocabulary context; split on spaces and punctuation |
| `stream`          | `true` or `false` (default); SSE requires `json` or `verbose_json`            |

Unknown or repeated fields are rejected. Input decoding supports 8–96 kHz, one or two channels, and PCM WAV; stereo is averaged before resampling. Raw `.pcm` is always 16 kHz mono little-endian PCM16. File size is bounded to 2 MiB + 16 KiB including multipart overhead; decoded audio may not exceed 60 seconds. Upload reading has a 10-second deadline.

JSON returns `{"text":"识别出的中文"}`. Verbose JSON additionally reports `language`, `duration`, `segments`, `timestamp_kind: "token_emission"` and `punctuation_mode`. Each segment contains `id`, `start`, `end`, `text` and `words`; each word contains its model token text and approximate `start`/`end` times in seconds. These are emission times, not forced alignments or necessarily linguistic words.

SRT and VTT group token emissions into bounded cues. Empty speech returns an empty transcript/cue list. Rule punctuation is opt-in and adds no learned punctuation model.

Diagnostic headers report audio duration, daily attempt, ORT WASM bytes, codec WASM bytes, model-load chunk bytes and inference chunk count. They do not measure total isolate memory or CPU time.

## SSE

`stream=true` returns `text/event-stream` after the upload and model initialization. Events have JSON `data`:

- `transcription.started`: input duration.
- `speech.started` / `speech.stopped`: VAD endpoints when enabled.
- `transcription.partial`: complete cumulative text so far; replace your current display with `text`.
- `transcription.segment`: completed segment with its token times.
- `transcription.done`: complete transcript, segments, duration and diagnostic counters.
- `error`: structured API error; discard incomplete results.

SSE processing follows response pulls; disconnect cancellation stops decoding at its next yield and disposes session tensors. Clients must require `transcription.done` and must not interpret EOF alone as success. This interface does not stream the audio upload; use [WebSocket realtime](realtime.md) for that.

## Realtime endpoints

`GET /v1/audio/realtime` upgrades to WebSocket. `POST /v1/audio/realtime/sessions` issues an authenticated 30-second single-use ticket, returned as `{"ticket":"...","expires_in":30}`. Connect using `?ticket=...`; replay or expiration returns 401. Ticket issuance also consumes a daily reservation. Tickets are ephemeral and may become invalid after DO eviction; obtain another rather than retrying an old one.

The full message protocol, acknowledgements, resource bounds and examples are in [realtime.md](realtime.md).

## Errors and quotas

Errors use `{"error":{"message":"...","type":"invalid_request_error","param":null,"code":"..."}}`. HTTP statuses include 400 invalid input, 401 authentication, 403 disallowed CORS origin, 404 route, 405 method, 408 timeout, 413 body size, 426 missing WebSocket upgrade, 429 busy/budget and 500/503 inference/configuration failure.

Busy responses include `Retry-After: 1`; exhausted daily budgets point to the next UTC day. SQLite persists reservations before parsing, including failed and busy attempts. Defaults are 100 attempts and 6,000 reserved seconds per UTC day; each reservation covers 60 seconds. Realtime reserves again whenever audio or active wall time crosses the next minute. This is an application budget, not account-wide billing telemetry.

## Browser access and health

`CORS_ORIGINS` is an exact, comma-separated origin allowlist, disabled by default. Allowed origins receive preflight support for `Authorization` and `Content-Type`. CORS does not replace Bearer or ticket authentication.

`GET /health` returns model, experimental status, file limit and realtime limit without loading the model. It proves liveness, not inference readiness.
