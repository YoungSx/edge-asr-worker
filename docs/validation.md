# Validation

The current implementation has independent host, actual workerd and Cloudflare verification. Lightweight dated results live under `docs/evidence/realtime-*.json`; private deployment metadata, credentials, raw tail logs and downloaded audio are excluded.

The earlier OpenAI protocol additions were verified locally on 2026-12-22 with official OpenAI JavaScript SDK 7.80.0 against actual workerd and the pinned model. File verification covers model discovery, JSON transcription, multipart timestamp selections, default append-only SSE, punctuated utterance SSE and bounded cancellation recovery. The dedicated realtime check uses real HTTP/WebSocket sockets and verifies paced 24 kHz input, independent FFmpeg resampling, manual commits, exact reference text, clearing and a second turn, server VAD, reusable client secrets and HTTP recovery. The 2026-12-21 cloud evidence describes the earlier source revision; it does not certify these later protocol additions.

The [OpenAI protocol evidence](evidence/openai-protocol.json) records the dated SDK cases, source/artifact hashes, file-stream cancellation recovery, retained legacy endurance and sampled local resource accounting. Its resource boundary is local workerd, with separate Cloudflare deployment/telemetry scope.

## Current performance delivery

The batch-1 ORT/direct-initializer revision reduces the measured ORT WASM high-water from 72.375 to 40.875 MiB. Fixed-sample local and cloud file timings improve; see the [performance report](performance-optimization.zh-CN.md) for sample counts, model provenance, exact equivalence checks and limits. The temporary-worker GraphQL datasets returned no periodic measurements, so this revision has no newly certified total-isolate cloud peak. All older memory observations below retain their historical scope.

## Previous compatibility delivery

The later 2026-12-22 delivery adds conditional token logprobs, duration usage, real verbose segment metadata, G.711 file/realtime audio, FLAC, OGG/Opus, WebM/Opus and optional deterministic DSP. Local actual-model checks and the deployed Cloudflare checks both validate file JSON/SSE, score-array consistency, G.711, PCM noise reduction and recovery. See the [itemized closure](compatibility-closure.zh-CN.md) and [current evidence](evidence/compatibility-closure.json). Older snapshots below retain their dated scope.

The independent codec suite checks all G.711 codewords and resampled speech, mono/stereo Opus at 2.5/20/60 ms packet durations, unknown-size WebM, damage/truncation, decoder recovery and exact 60-second boundaries. Sample counts match FFmpeg/libopus and normalized PCM RMSE stays below 0.001. Codec WASM stays below its 16 MiB cap; observed 60-second codec allocation is below 11 MiB. This suite runs separately from model-quality tests.

Candidate model experiments use the same bounded ORT WASM/workerd runtime and isolated model files. Successful load or one inference is not a quality or cloud certification. English and speaker-embedding candidates failed capacity/operator gates; language-ID and segmentation probes did not establish a complete, accepted production feature. These functions remain unavailable and are explicitly reported by model capabilities.

## Functional verification

55 offline tests cover strict WAV/request validation, unknown-length upload caps, upload cancellation, the independent Kaldi Fbank oracle, arbitrary incremental packet boundaries, persisted UTC budgets, VAD endpoints, bounded hotword paths, subtitles, SSE backpressure/error/cancel cleanup and realtime acknowledgement/cancel behavior, EOS cancellation and browser-client terminal states. They also cover multipart timestamp/language/vocabulary fields, nested VAD configuration, bounded loudness normalization, OpenAI delta/final consistency, 24 kHz resampling/filter bounds, GA session configuration, correlated and per-item errors, resampler-tail updates, failed-update rollback, multiple commits, clear/commit races, queue/deadline cleanup and persisted client-secret reuse/expiration/capacity.

The compatibility-hardening check uses SDK 7.80.0 to send `languages`, `keywords` and nested `chunking_strategy` through actual workerd. The 32-second fixture changes from two segments with legacy VAD to one segment with an explicit 1500 ms silence boundary. Auto-normalized file SSE preserves the complete reference utterance in the recorded test. Realtime checks exercise recoverable configuration errors after a one-sample append and an unsupported keyword. Per-item inference failure and EOS failure use injected errors in offline tests; they do not replace the successful real-model checks.

Model-backed workerd tests preserve the two complete frozen native Chinese transcripts and the complete preceding sentences in the 15-second clipped fixture. Tests additionally cover MP3, AAC/M4A, Vorbis OGG, 44.1 kHz stereo resampling, punctuation, verbose timestamps, SRT/VTT, SSE, a 32-second VAD recording, silence, hotword enhancement and real WebSocketPair inference before EOS. Independent FFmpeg comparisons require decoded PCM RMSE below 0.001 and record remaining small numerical/backend transcript differences.

The actual workerd endurance test sends 600 seconds of audio through WebSocket: 91 ordered segments, 90 complete reference utterances with at most one character edit, 478 partial events, stable 72.375 MiB ORT memory and successful recovery after completion. Audio is sent faster than realtime; the 600-second wall deadline is separately exercised with the protocol clock. See [endurance evidence](evidence/realtime-endurance.json).

Stability tests repeat real model inference, sample memory, verify concurrent rejection and cancellation recovery, and reject ticket replay. The cloud suite repeats the original HTTP/error checks and verifies the new formats, subtitles, hotwords, SSE timing, paced WebSocket upload, single-use tickets, concurrent rejection, cancellation, long VAD input and repeated requests, plus SSE disconnect recovery using the server retry hint.

The [compatibility-hardening evidence](evidence/openai-compatibility-hardening.json) records the updated source/artifact hashes, SDK cases, 600-second legacy endurance and sampled local memory accounting. Earlier cloud evidence covers the previously deployed source revision.

## Recognition quality

The benchmark uses pinned human transcriptions rather than native model output. Six FLEURS Mandarin clips are tested clean and with seeded additive white noise at 10 dB SNR. An optional local noncommercial accent experiment uses six KeSpeech clips with corpus-provided Mandarin/Northeastern labels. Restricted accent audio/transcripts are not redistributed; only aggregate metrics and fixture hashes belong in public evidence.

Six test-archive-prefix clips were selected before observing recognition results. The recorded small sample produced Mandarin CER **25.45%**, white-noise CER **30.80%**, and accent-experiment CER **21.95%**. These are character-weighted edit rates after NFKC, lowercasing and punctuation/whitespace removal. The sample is small and number spelling is not normalized; these numbers are a baseline, not a production accuracy guarantee or a comparison of different ASR models. The recorded silence fixture returned empty text.

Host RTF includes transport and cold loading. Cloud client wall time includes network; DO CPU is taken from sanitized tail traces. Clock differences inside synchronous WASM are not treated as CPU measurements.

## Resources and Free plan

The user explicitly confirmed **Workers Free** on 2026-12-21. The earlier subscription API attempt returned 403; billing access was not rechecked for this delivery. The plan source remains that dated `user_confirmation`. A bounded final audit temporarily used 166 reservations and 10,000 reserved seconds without resetting persisted counters; the deployed budget was restored to 100 / 6,000 afterward. The cloud build uses SQLite DOs, Static Assets, default CPU configuration, no Workers AI and no paid inference service.

Successful inference retains ORT WASM at **75,890,688 bytes / 72.375 MiB**. Canonical WAV bypasses codec WASM; decoded format fixtures use a separately capped codec heap. The stability harness samples local V8 allocated heap, embedder memory and backing storage every 20 ms, adds the observed shared ORT heap and a compiled-artifact allowance, and verifies the resulting accounting stays under 128 MB for the fixtures.

For the current compatibility delivery, the broad post-fix cloud interval observed **125.87 MiB**, and the final G.711-only interval observed **109.84 MiB**, with zero CPU/memory-limit errors in both. The earlier compatibility candidate reached 136.55 MiB despite successful requests and was rejected. Reusing Fbank scratch buffers and releasing per-file codec linear memory closed the bounded resource gate. See [current cloud resource evidence](evidence/compatibility-cloud-resources.json). Production defaults were restored after a bounded 166-reservation audit; same-day exhaustion remains until the next UTC day.

The following 2026-12-21 results are historical. The local accounting is separate from platform telemetry. A subsequent Cloudflare GraphQL query of `durableObjectsPeriodicGroups.max.memoryUsageBytes`, whose schema describes “Maximum isolate memory usage reported by Durable Object periodic metrics - bytes”, measured an observed peak of **132,766,916 bytes / 126.62 MiB** during the final audit, with **zero CPU and memory limit errors**. The scope follows the DO namespace/object used by this Worker in 19:24–19:28 UTC, while the final source/runtime artifacts were unchanged; periodic metrics do not expose script versions. See [platform resource evidence](evidence/realtime-cloud-resources.json).

This closes the platform memory measurement for the tested audit interval. It is an observed periodic peak, not a proof of every transient or possible workload. Native/code/platform overhead cannot be inferred from local CDP alone, and ORT/codec caps do not cap JavaScript. The observed peak leaves little memory headroom, so retain one active session and the existing input bounds.

Standard WebSockets intentionally keep acoustic state resident. They consume active duration and are bounded by audio/wall/idle limits and persisted reservations. Busy requests return 429 instead of loading a second model/session into a shared isolate.

## Reproduce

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
npm run test:endurance
npm run prepare:benchmark
npm run benchmark
```

`test:features` and the benchmark use host FFmpeg. For the optional restricted local accent experiment, supply a private manifest with the same fixture shape to `node scripts/run-benchmark.mjs <private-manifest>`; do not commit its audio or transcripts.

Cloud verification requires a configured origin and secret outside source control:

```bash
ASR_BASE_URL="$ASR_BASE_URL" ASR_API_KEY_FILE="$ASR_API_KEY_FILE" npm run test:cloud
npm run test:cloud:features
npm run test:cloud:compatibility
```

The feature script can read ignored personal `deployment.json` when no environment origin is set. `npm run check:cloud:resources` independently reads the platform's periodic DO memory and resource-limit error counters. Supply `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `ASR_WORKER_NAME`, `ASR_AUDIT_START` and `ASR_AUDIT_END` through the environment; results contain no account, namespace, object or deployment IDs. Use a bounded interval with known, unchanged deployed artifacts. Cloudflare trace capture is optional and must remain private until sanitized. CI needs no Cloudflare credentials and does not deploy.

## Retained history

The original PoC on 2026-12-21 passed 13 HTTP checks, two complete native transcript comparisons, 15-second speech/silence and bounded WASM loading. The original clipped third utterance differed from native sherpa-onnx by two character edits. Original files such as `summary.json`, `cloud-results.json` and `cleanup-validation.json` remain historical snapshots; they do not claim current capabilities, current timings or streaming coverage.
