# Edge ASR Worker

[简体中文](README.zh-CN.md)

Self-hosted speech recognition using a single-threaded WASM runtime inside a SQLite Durable Object. A small Zipformer model is loaded from Cloudflare Static Assets. The service provides an OpenAI-style `POST /v1/audio/transcriptions` API.

Inference uses no Workers AI, GPU server, external STT API, or R2. The current model is the Chinese Zipformer 14M int8 transducer, with **24.13 MiB** of model files.

This is an experimental service. The original cloud validation passed 13 HTTP checks, including 15-second speech and silence; WASM memory reached **72.375 MiB**. Free-plan account verification, total isolate peak memory, and a Chinese CER benchmark remain incomplete. See [validation](docs/validation.md) for the evidence and its limits.

## Requirements and local verification

Node.js 24 is required. Normal tests run offline without Python, model files, or Cloudflare credentials.

```bash
npm ci
npm test
npm run prepare:models
npm run build
npm run test:local
```

Model preparation downloads a pinned upstream revision, verifies every file and asset part against SHA256, and generates the ignored `models/` directory. The real Chinese example audio is downloaded for local inference tests; it is not redistributed in this repository.

The model-backed local test uses workerd through Miniflare. Independent Python/Kaldi reference regeneration is an optional maintainer workflow described in [CONTRIBUTING.md](CONTRIBUTING.md).

## Deployment

Log in with Wrangler and deploy to your Cloudflare account:

```bash
npx wrangler login
npm run prepare:models
npm run deploy
npx wrangler secret put ASR_API_KEY --config wrangler.jsonc
```

The checked-in Wrangler configuration defines the SQLite DO migration and Static Assets binding. The build does not rewrite it. Set a long random private API key when prompted. Requests require Bearer authentication; `/health` is public liveness information.

For local Wrangler development, copy `.dev.vars.example` to `.dev.vars` and replace its placeholder. Local configuration, secrets, generated model files, and test outputs are excluded from Git.

## Transcription request

Set `ASR_BASE_URL` to the HTTPS origin printed by Wrangler and `ASR_API_KEY` to your configured secret:

```bash
curl --fail-with-body --max-time 45 \
  "$ASR_BASE_URL/v1/audio/transcriptions" \
  -H "Authorization: Bearer $ASR_API_KEY" \
  -F model=zipformer-zh \
  -F language=zh \
  -F response_format=json \
  -F file=@audio.wav
```

The JSON response is `{"text":"识别出的中文"}`. `response_format=text` returns plain text. See [API documentation](docs/api.md) for supported fields and error responses.

## Current limits

| Item               | Supported behavior                                                     |
| ------------------ | ---------------------------------------------------------------------- |
| Language and model | Chinese; `zipformer-zh`                                                |
| Audio              | 16 kHz, mono, PCM16 WAV, or little-endian PCM16 with a `.pcm` filename |
| Duration           | At most 15 seconds per upload                                          |
| Response           | JSON or plain text; no punctuation restoration or timestamps           |
| Concurrency        | One inference at a time per isolate; busy requests return 429          |
| Default quota      | 100 DO attempts per UTC day; failures also consume attempts            |
| Runtime            | WASM SIMD, one execution thread; WASM allocation capped at 96 MiB      |

MP3/M4A/OGG, automatic resampling, `prompt`, SRT/VTT, timestamp output, and real-time streaming are not implemented. The bundled precompiled ORT ABI uses shared linear memory without starting pthreads or Web Workers. The allocation cap covers WASM, while the platform's 128 MB limit also includes JavaScript and other isolate resources.

## Development and provenance

```bash
npm run format
npm run check
npm test
```

The repository check rejects private paths, credentials, personal deployment URLs, generated model/runtime artifacts, and oversized source files. CI runs formatting, public-source checks, offline tests, model preparation, and model-backed workerd tests without Cloudflare credentials.

See [architecture](docs/architecture.md), [experimental research notes](docs/handover.zh-CN.md), and [third-party notices](THIRD_PARTY_NOTICES.md). Application source is licensed under [Apache-2.0](LICENSE); downloaded models and runtime packages retain their upstream licenses.
