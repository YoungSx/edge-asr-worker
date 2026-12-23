# API

This service implements an OpenAI file-transcription and GA realtime-transcription subset for `zipformer-zh`, `moonshine-zh` and `moonshine-en`, with bounded resources and a separately retained project realtime protocol. All endpoints except `/health` require Bearer authentication. Standard realtime also accepts reusable short-lived client secrets; the project realtime endpoint accepts its single-use tickets. See [model selection](models.zh-CN.md) for language hints, contextual vocabulary and timestamp differences.

## Model discovery

Authenticated `GET /v1/models` returns an OpenAI-style list containing all three available models. `GET /v1/models/<id>` returns its model object. Discovery does not initialize the model or reserve inference budget. The `created` timestamp identifies each pinned model's version date; `owned_by` identifies this hosting service. Unknown model IDs return 404 with `model_not_found`.

## `POST /v1/audio/transcriptions`

Send `multipart/form-data`:

| Field                       | Values                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------- |
| `file`                      | Required: PCM WAV, FLAC, MP3, AAC/M4A, OGG/Vorbis or Opus, WebM/Opus, raw `.pcm` or G.711 |
| `model`                     | Required: `zipformer-zh`, `moonshine-zh` or `moonshine-en`                                |
| `language`                  | Optional: the selected model's language (`zh` or `en`)                                    |
| `languages[]`               | Optional array containing the selected model's one language; use one hint field           |
| `keywords[]`                | Vocabulary array, at most 32 phrases / 256 characters, 1–32 per phrase                    |
| `chunking_strategy`         | Optional `auto`, `null`, or `server_vad` configuration                                    |
| `response_format`           | `json` (default), `text`, `verbose_json`, `srt`, `vtt`                                    |
| `include[]`                 | Optional: `logprobs`; requires `response_format=json`                                     |
| `temperature`               | Optional: `0` or `null`                                                                   |
| `punctuation`               | `true` or `false` (default): rule-based punctuation                                       |
| `vad`                       | `true` or `false` (default): energy endpointing                                           |
| `hotwords`                  | JSON array, at most 32 strings of 1–32 characters, total 256 characters                   |
| `hotword_score`             | 0–3, default 1.5; contextual logit bias, not a correction guarantee                       |
| `prompt`                    | At most 256 characters of vocabulary context; split on spaces and punctuation             |
| `stream`                    | `true` or `false` (default); SSE requires `json` or `verbose_json`                        |
| `stream_format`             | Project extension: `openai` (default) or `legacy`; requires `stream=true`                 |
| `timestamp_granularities[]` | Distinct `word` and/or `segment`; requires `verbose_json`                                 |

Unknown fields and repeated scalar fields are rejected. Array parameters also accept a single JSON-encoded array under the unbracketed field name; mixing the two representations is rejected. `stream=null` uses the default `false`, and `temperature=0.0` is equivalent to `0`. Raw `.mulaw`/`.ulaw` and `.alaw` files are mono 8 kHz G.711. The timestamp array accepts one field per distinct value. Input decoding supports 8–96 kHz, one or two channels, and PCM WAV; stereo is averaged before resampling. Raw `.pcm` is always 16 kHz mono little-endian PCM16. File size is bounded to 2 MiB + 16 KiB including multipart overhead; decoded audio may not exceed 60 seconds. Upload reading has a 10-second deadline.

The standard `keywords` array uses the same bounded contextual bias as `hotwords`. Supply one vocabulary field. `languages=["zh"]` and `language="zh"` are alternative language hints. Conflicting fields return 400 with the relevant `error.param`. Multipart parameters other than `file` must be text parts. The SDK serializes array values as repeated `keywords[]` / `languages[]` fields.

### File chunking

`chunking_strategy="auto"` normalizes decoded audio loudness, then applies energy VAD to select utterance boundaries. Normalization targets -20 dBFS RMS, caps amplification at 20 dB and protects sample peaks at 0.99. Silence remains unchanged. This mode can change recognition text because it changes model input and utterance boundaries.

An object with `type="server_vad"` controls boundaries explicitly. It accepts `threshold` from 0 to 1 (default 0.5), `prefix_padding_ms` from 0 to 1000 (default 300), and `silence_duration_ms` from 20 to 5000 (default 500). Processing uses 20 ms frames. File and realtime VAD share these configuration bounds and defaults. Explicit `server_vad` preserves decoded loudness.

Official SDKs can pass the object directly. Multipart fields use bracketed names such as `chunking_strategy[type]` and `chunking_strategy[silence_duration_ms]`. A JSON-encoded object in the single `chunking_strategy` field is also accepted. Use one representation per request. An omitted strategy preserves existing file behavior; `null` disables file VAD. The existing `vad=true` extension retains its 200 ms pre-roll and 600 ms silence settings. Supply `chunking_strategy` or `vad` per request.

```python
with open("audio.wav", "rb") as audio:
    result = client.audio.transcriptions.create(
        model="zipformer-zh",
        file=audio,
        languages=["zh"],
        keywords=["金融动荡"],
        response_format="verbose_json",
        chunking_strategy={
            "type": "server_vad",
            "prefix_padding_ms": 200,
            "silence_duration_ms": 800,
        },
    )
```

JSON returns `text` and `usage: {"type":"duration","seconds":N}`, where `N` is the input duration rounded up to whole seconds. Verbose JSON additionally reports `language`, `duration`, `segments`, `timestamp_kind: "token_emission"` and `punctuation_mode`. Each segment contains `id`, `start`, `end`, `text` and `words`; each word contains its model token text and approximate `start`/`end` times in seconds. These are emission times, not forced alignments or necessarily linguistic words.

Verbose JSON also includes `task: "transcribe"`. With no timestamp selection, the existing segment structure remains the default. Selecting `word` adds top-level `words`; selecting only `word` omits `segments`. Selecting both returns both structures. Repeat the bracketed form field once per value. Segment fields report the available emission estimates; segments also include this model's `tokens`, a 10 ms `seek` offset, `temperature:0`, a real conditional `avg_logprob`, and UTF-8/zlib `compression_ratio`. `no_speech_prob` is omitted because the transducer has no calibrated silence classifier.

SRT and VTT group token emissions into bounded cues. Empty speech returns an empty transcript/cue list. Rule punctuation is opt-in and adds no learned punctuation model.

Diagnostic headers report audio duration, daily attempt, ORT WASM bytes, codec WASM bytes, model-load chunk bytes and inference chunk count. They do not measure total isolate memory or CPU time.

## SSE

`stream=true` returns OpenAI-style `text/event-stream` after upload and model initialization. Existing project clients can select `stream_format=legacy` to receive the following events with JSON `data`:

- `transcription.started`: input duration.
- `speech.started` / `speech.stopped`: VAD endpoints when enabled.
- `transcription.partial`: complete cumulative text so far; replace your current display with `text`.
- `transcription.segment`: completed segment with its token times.
- `transcription.done`: complete transcript, segments, duration and diagnostic counters.
- `error`: structured API error; discard incomplete results.

SSE processing follows response pulls; disconnect cancellation stops decoding at its next yield and disposes session tensors. Clients must require `transcription.done` and must not interpret EOF alone as success. This interface does not stream the audio upload; use [WebSocket realtime](realtime.md) for that.

### OpenAI-style SSE

Set `stream=true` and use `response_format=json` (the default). This mode emits the standard transcript events on successful inference:

- `transcript.text.delta` contains `type` and an append-only `delta` string.
- `transcript.text.done` contains `type` and the complete `text`.

Concatenated deltas equal the final text. Empty speech still emits `transcript.text.done` with an empty string. Failures emit the structured `error` event and omit the successful terminal event. Cancellation and final-event cleanup use the same pull-driven lifecycle as the default stream.

With `punctuation=false` (the default), deltas arrive during decoding. With `punctuation=true`, deltas are committed at completed utterances because rule punctuation can insert commas into previously displayed partial text. Use `vad=true` for multiple completed utterances.

Official clients can use the default stream directly. For example:

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["ASR_API_KEY"],
    base_url=os.environ["ASR_BASE_URL"].rstrip("/") + "/v1",
)
client.models.list()

with open("audio.wav", "rb") as audio:
    events = client.audio.transcriptions.create(
        model="zipformer-zh",
        file=audio,
        stream=True,
    )
    final = None
    with events:
        for event in events:
            if event.type == "transcript.text.delta":
                print(event.delta, end="", flush=True)
            elif event.type == "transcript.text.done":
                final = event.text
    if final is None:
        raise RuntimeError("Stream closed without transcript.text.done")
```

Field and event references were checked against the [official transcription API](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create) and [speech-to-text guide](https://developers.openai.com/api/docs/guides/speech-to-text). Compatibility covers the supported file-transcription fields and default SSE schema, with the model, language, input and resource limits described here.

## Realtime endpoints

`GET /v1/realtime?intent=transcription` implements the GA OpenAI transcription WebSocket protocol. It accepts Base64 mono PCM16 at 24 kHz or G.711 μ-law/A-law at 8 kHz and emits `session.created`, `session.updated`, input-buffer and per-item transcription events. Send `session.update` with `session.type=transcription`, `input_audio_buffer.append` for audio, and `input_audio_buffer.commit` for manual completion. A completed turn leaves the connection open for the next turn.

`POST /v1/realtime/client_secrets` accepts JSON `session` and optional `expires_after` settings and returns `value`, `expires_at` and the configured session. Expiration defaults to 600 seconds and accepts 10–7200 seconds with `anchor=created_at`. Use the returned value as a Bearer token for standard realtime. It can open multiple connections until expiration. SQLite stores its SHA256 digest and validated configuration; expiration does not terminate an already-open connection. At most eight unexpired secrets are retained. Issuance and each connection reserve application budget.

`GET /v1/audio/realtime` retains the project's binary 16 kHz protocol. `POST /v1/audio/realtime/sessions` issues its authenticated 30-second single-use ticket, returned as `{"ticket":"...","expires_in":30}`. Connect using `?ticket=...`; replay or expiration returns 401. Ticket issuance also consumes a daily reservation. These legacy tickets are ephemeral and may become invalid after DO eviction.

The full message protocol, acknowledgements, resource bounds and examples are in [realtime.md](realtime.md).

## Protocol migration

File SSE now defaults to `transcript.text.delta` and `transcript.text.done`. Clients expecting cumulative `transcription.partial` events must set `stream_format=legacy`, including clients streaming `verbose_json`. Standard OpenAI SDK calls need no additional stream selector. Existing project WebSocket paths and their binary protocol remain available alongside `/v1/realtime`.

## Errors and quotas

Errors use `{"error":{"message":"...","type":"invalid_request_error","param":null,"code":"..."}}`. HTTP statuses include 400 invalid input, 401 authentication, 403 disallowed CORS origin, 404 route, 405 method, 408 timeout, 413 body size, 426 missing WebSocket upgrade, 429 busy/budget and 500/503 inference/configuration failure.

Busy responses include `Retry-After: 1`; exhausted daily budgets point to the next UTC day. SQLite persists reservations before parsing, including failed and busy attempts. The production budget is 1,000 attempts and 10,000 reserved seconds per UTC day; each reservation covers 60 seconds, so the reservation bound allows at most 166 one-minute reservations. These are application budgets, not account-wide billing telemetry. Realtime reserves again whenever audio or active wall time crosses the next minute.

Every HTTP response and WebSocket upgrade includes a server-generated `X-Request-Id`, including authentication and validation errors. Allowed CORS origins can read this header and `Retry-After`. Request IDs follow the [OpenAI diagnostic convention](https://developers.openai.com/api/reference/overview).

`X-Client-Request-Id` is accepted in requests and allowed in CORS preflights. Values must contain only ASCII and be at most 512 characters. Invalid values return 400 with `error.param="X-Client-Request-Id"` and a server request ID. This service validates the caller's ID; log retention depends on deployment observability settings.

## Browser access and health

`CORS_ORIGINS` is an exact, comma-separated origin allowlist, disabled by default. Allowed origins receive preflight support for `Authorization` and `Content-Type`. CORS does not replace Bearer or ticket authentication.

`GET /health` returns model, experimental status, file limit and realtime limit without loading the model. It proves liveness, not inference readiness.

## Scores and capability discovery

`include=["logprobs"]` enables token `token`, UTF-8 `bytes` and `logprob` entries in file JSON and SSE delta/done events. Concatenating delta score arrays reproduces the final array. Generated rule punctuation has no model token or score. No scores are computed on the default JSON path.

Scores are log-softmax values from the original joiner distribution, including blank, conditional on the greedy acoustic alignment. Hotword bias affects token selection but is excluded from the reported score. These values are not RNN-T alignment-marginalized transcript likelihoods, calibrated confidence, or Whisper probabilities. Verbose JSON advertises `logprob_kind="greedy_alignment_conditional"`; model discovery advertises the same semantic boundary.

Model objects include a service-specific `capabilities` object listing real file/realtime formats, Chinese-only language support and unavailable model functions. Official model IDs are not aliases for Zipformer. Translation routes, diarization formats, known-speaker fields, nonzero temperature and semantic VAD return `400 unsupported_model_capability` with the relevant parameter. Unknown model IDs remain errors. No null or fabricated silence probabilities or speaker labels are returned.

Opus is decoded by pinned pure-Rust `opus-rs` with mono/stereo mapping family 0. OGG pages require valid CRCs, sequencing and EOS; chained/multiplexed streams are rejected. WebM supports finite or unknown Segment/Cluster sizes, demuxed packets and signed DiscardPadding. Both apply Opus pre-skip and output gain. This is file upload support; the realtime endpoint accepts PCM/G.711, not container fragments.
