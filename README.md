# Edge ASR Worker

[简体中文](README.zh-CN.md)

Self-hosted Chinese ASR on Cloudflare Workers: a SQLite Durable Object runs a single-threaded ONNX/WASM transducer, with pinned model files in Static Assets. No Workers AI, GPU service, external STT API or R2 is required.

The service supports file transcription, incremental SSE transcripts and **bidirectional realtime WebSocket audio/transcripts**. Realtime processing keeps feature, encoder and decoder state across packets, with ordered commits, bounded queues, cancellation, endpointing and EOS flushing. Clients must require the completion event for their selected protocol; EOF alone is not success.

The Chinese Zipformer 14M int8 upstream weights total **24.13 MiB**; preparation specializes batch size 1 and emits optimized ORT models with retained initializer buffers. See the [performance evidence](docs/performance-optimization.zh-CN.md). This is an experimental service: punctuation is rule-based, timestamps are token emission estimates, and VAD uses energy detection. See [validation](docs/validation.md) for accuracy, resource measurements and evidence boundaries.

The service also offers `moonshine-zh` and `moonshine-en`, using pinned 2026 Moonshine Streaming Tiny packages. They support file, SSE and both realtime protocols, with ten-second internal segments, token commit timestamps and conditional logprobs. Context vocabulary bias is currently available only for Zipformer. See [model selection and validation](docs/models.zh-CN.md).

`whisper-tiny-en-int8` adds English file transcription for audio up to 30 seconds. It runs in a separate private Worker and supports only `json` and `text` file responses. It has no SSE, realtime, VAD, timestamps or logprobs. `npm run deploy` deploys the private inference Worker first, then deploys the API Worker with its Service Binding. The default model remains `zipformer-zh`.

## Setup and verification

Use Node.js 24. Full builds require Python 3.13 with the pinned model-conversion dependencies, and Rust with the `wasm32-unknown-unknown` target. Offline unit tests need no model or credentials. Format verification uses host FFmpeg as an independent reference; the deployed service does not run FFmpeg.

```bash
npm ci
npm test
rustup target add wasm32-unknown-unknown
python3 -m venv .venv
.venv/bin/python -m pip install -r scripts/requirements-models.txt
ASR_MODEL_PYTHON=.venv/bin/python npm run prepare:models
npm run build
npm run test:local
npm run test:features
npm run test:openai
npm run test:codecs
npm run test:compatibility
npm run test:stability
```

The preparation script verifies pinned model files and downloaded examples against SHA256. They are not redistributed in source control. The bounded audio decoder is built from locked Symphonia dependencies and imports no filesystem, threads or network functions.

## Deploy

```bash
npx wrangler login
ASR_MODEL_PYTHON=.venv/bin/python npm run prepare:models
npm run deploy
npx wrangler secret put ASR_API_KEY --config wrangler.jsonc
```

Use a long private random key. Requests require Bearer authentication; `/health` is public liveness only. SQLite DO migrations and the asset binding are already configured.

For browser cross-origin access, set the comma-separated `CORS_ORIGINS` allowlist. It defaults to disabled. An authenticated backend can issue a 30-second single-use WebSocket ticket; never put the permanent API key in a URL or public frontend bundle.

## API

Set the deployed HTTPS origin and private key through `ASR_BASE_URL` and `ASR_API_KEY`:

```bash
curl --fail-with-body --max-time 60 \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh -F file=@audio.m4a \
  -F response_format=verbose_json -F punctuation=true
```

Responses support JSON, text, verbose JSON with emission timestamps, SRT and VTT. Optional energy VAD handles continuous recordings; bounded hotword bias accepts `hotwords='["金融动荡"]'` and `hotword_score=3`. `prompt` supplies vocabulary context, not instructions.

Official clients can also pass `languages=["zh"]`, `keywords=["金融动荡"]` and `chunking_strategy="auto"` or a `server_vad` object. Auto chunking normalizes loudness before endpointing. See the [file chunking settings](docs/api.md#file-chunking).

Authenticated `GET /v1/models` advertises `zipformer-zh`, `moonshine-zh` and `moonshine-en` with their actual capabilities. Verbose requests accept `timestamp_granularities[]=word` and/or `segment`. Responses include `X-Request-Id` for diagnostics.

For incremental results while a file is decoded:

```bash
curl --no-buffer --fail-with-body \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh -F file=@audio.wav -F stream=true
```

File streaming defaults to OpenAI `transcript.text.delta` and `transcript.text.done` events. Existing clients expecting the project's cumulative events can set `-F stream_format=legacy`. See the [official SDK example and compatibility scope](docs/api.md#openai-style-sse).

SSE waits for the file upload before inference. Standard realtime uses `GET /v1/realtime?intent=transcription`, `session.update`, Base64 24 kHz PCM16 and per-item transcription events. `POST /v1/realtime/client_secrets` provides reusable temporary Bearer credentials. See the [standard realtime protocol](docs/realtime.md#openai-ga-transcription-protocol).

The existing project WebSocket protocol and example remain available:

```bash
node examples/realtime.mjs audio.wav
```

See the [API](docs/api.md), [realtime protocol](docs/realtime.md) and [browser client](examples/browser-client.mjs).

## Limits

| Capability           | Bound                                                                                                     |
| -------------------- | --------------------------------------------------------------------------------------------------------- |
| Language/model       | Chinese: `zipformer-zh` / `moonshine-zh`; English: `moonshine-en`                                         |
| File formats         | PCM WAV, FLAC, MP3, AAC/M4A, OGG/Vorbis/Opus, WebM/Opus, G.711; mono conversion and resampling            |
| Decoder input        | 8–96 kHz, one or two channels; raw `.pcm` is 16 kHz mono LE PCM16                                         |
| File duration/body   | 60 decoded seconds; multipart body at most 2 MiB + 16 KiB                                                 |
| Realtime packets     | Standard: Base64 24 kHz PCM16 (48,000 B) or 8 kHz G.711 (8,000 B); legacy: binary 16 kHz / 32,000 B       |
| Realtime session     | 600 audio seconds and 600 wall seconds; 20-second idle timeout                                            |
| Concurrency          | One active transcription/session per isolate; busy requests return 429                                    |
| Default daily budget | 100 reservations and 6,000 reserved seconds; failures count                                               |
| Realtime budget      | Reserve at connection and each additional 60 seconds of audio or active time; ticket issuance also counts |
| Runtime caps         | ORT WASM 96 MiB; codec WASM 16 MiB; platform total isolate limit includes other resources                 |

Translation, speaker diarization, semantic VAD and forced alignment remain unavailable. File and realtime APIs support real conditional token logprobs; JSON reports duration usage. Standard realtime also accepts G.711 and opt-in deterministic DSP noise reduction. See the [closure and model assessment](docs/compatibility-closure.zh-CN.md). Timestamps are approximate. Evaluate each model's noise, accent and domain vocabulary accuracy for your application.

## Development

```bash
npm run format
cargo fmt --manifest-path codecs/Cargo.toml
npm run check
npm test
npm run test:openai
npm run test:codecs
npm run test:compatibility
npm run prepare:benchmark
npm run benchmark
```

CI builds and tests actual workerd inference, audio formats, streaming and resource recovery without cloud credentials. Public-source checks reject credentials, personal deployment URLs, generated binaries and model files.

See [architecture](docs/architecture.md), [contributing](CONTRIBUTING.md) and [third-party sources](THIRD_PARTY_NOTICES.md). Application source is Apache-2.0; dependencies and downloaded assets retain their licenses.
