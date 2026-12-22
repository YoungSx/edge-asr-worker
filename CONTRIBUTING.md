# Contributing

Use Node.js 24 and install dependencies with `npm ci`. Run `npm test` for offline audio, feature extraction, request validation, and SQLite quota tests. Checked-in fixtures are original project audio with independent Kaldi reference features.

For model-backed changes, run:

```bash
npm run prepare:models
npm run build
npm run test:local
```

The model and real speech examples are pinned in `config/model.json`. Do not change model revisions or expected transcripts to make a failing test pass. Two complete Chinese recordings must match the frozen native sherpa-onnx reference; the 15-second clipped fixture must preserve its two complete utterances. Differences in the clipped final utterance are recorded separately.

## Optional native reference tools

Native reference regeneration is performed on the host, not inside a Worker:

```bash
python3 -m venv .venv
.venv/bin/pip install -r scripts/requirements.txt
.venv/bin/python scripts/reference.py
```

New native results and feature files go to ignored `test/output/reference/`. Regenerate the small checked-in test fixtures with `scripts/generate-test-fixtures.py` only when deliberately updating the independent Kaldi baseline.

The platform research tool saves official documentation under ignored `research/docs/` and new source metadata under `test/output/`. Historical public evidence under `docs/evidence/` is retained as a dated snapshot.

## Cloud verification

Cloud tests require your own configured deployment. Run the local model-backed test first, then provide the HTTPS origin and secret through the environment:

```bash
ASR_BASE_URL="$ASR_BASE_URL" ASR_API_KEY="$ASR_API_KEY" npm run test:cloud
```

Alternatively set `ASR_API_KEY_FILE` to a private key file. Cloud checks use only the pinned public test recordings and generated silence; new results go to ignored `test/output/`. Do not add credentials, raw tail logs, account identifiers, or personal deployment hostnames to Git.

For an existing personal deployment, a root `wrangler.local.jsonc` can override the Worker name. That file is ignored. The public build and checked-in configuration remain independent of it.

## Before submitting

```bash
npm run format
git add .
npm run check
npm test
```

Keep source changes focused. Include model-backed verification when runtime, loading, inference, or model parameters change. Do not describe WASM memory measurements as total isolate memory, native transcript agreement as CER, or successful deployment as confirmed Free-plan account validation.

## Realtime and codec changes

Full builds require `rustup target add wasm32-unknown-unknown`. Run `cargo fmt --manifest-path codecs/Cargo.toml -- --check`, `npm run test:features` and `npm run test:stability` after transport, codec or inference lifecycle changes. Feature tests use host FFmpeg as an independent PCM reference, real workerd WebSocketPair processing and the pinned Chinese samples. CI includes these checks without cloud credentials.

Cargo's locked build artifacts belong under ignored `research/codec-target`; do not move them into `build`, where Wrangler discovers deployable WASM modules. Keep codec imports empty and preserve the memory cap.

`npm run prepare:benchmark && npm run benchmark` evaluates pinned FLEURS human references, noise and silence. Do not silently alter fixtures or reference strings to improve CER. Optional restricted accent research remains local; public evidence must not redistribute its audio/transcripts. Always distinguish local sampled resource accounting from Cloudflare periodic isolate-memory telemetry. Use `npm run check:cloud:resources` with private environment credentials and a bounded audit interval to verify observed platform memory and limit-error counters.

Default file SSE clients require `transcript.text.done`; project realtime and `stream_format=legacy` clients require `transcription.done`. Standard realtime clients require each item's `conversation.item.input_audio_transcription.completed`. Cancellation, errors, premature EOF and disconnected sessions must not be presented as successful transcripts. Changes must preserve exactly-once session cleanup and bounded queues.

`test:features` uses the pinned official OpenAI JavaScript SDK against actual workerd for model discovery, file transcription, multipart timestamp arrays, default append-only SSE and cancellation recovery. Keep the explicitly selected legacy SSE behavior compatible.

`npm run test:openai` exercises the official HTTP and Realtime WebSocket SDKs over a real local workerd socket. It checks independent FFmpeg resampling, paced 24 kHz audio, exact reference text, manual commit IDs, input clearing, multiple turns, server VAD, reusable client secrets and HTTP recovery. Protocol changes require this check. Document supported settings and migration requirements; preserve the final-event contract and correlated recoverable errors.

`npm run test:endurance` validates a real 600-second workerd WebSocket session, repeated reference utterances, ordered segment timestamps, stable WASM memory and post-session recovery. It is included in CI; audio is sent faster than realtime to keep host validation bounded.
