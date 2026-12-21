# Architecture

The application keeps ordinary Worker CPU work small and runs all model computation in a SQLite-backed Durable Object.

```mermaid
flowchart LR
  Client[Authenticated audio upload] --> Worker[Worker: auth and routing]
  Worker --> DO[SQLite DO: quota and audio validation]
  DO --> Features[Fbank and bounded transducer chunks]
  Features --> Runtime[Single-threaded ORT WASM]
  Assets[Static Assets: pinned model parts] --> Runtime
  Runtime --> Result[JSON or text transcript]
```

## Code layout

| Path                   | Responsibility                                            |
| ---------------------- | --------------------------------------------------------- |
| `src/worker.mjs`       | HTTP routing, Bearer authentication, DO coordination      |
| `src/audio.mjs`        | Bounded multipart reading and strict WAV/PCM16 decoding   |
| `src/errors.mjs`       | Structured API errors and retry hints                     |
| `src/quota.mjs`        | Persisted UTC daily attempts and duration reservations    |
| `src/fbank.mjs`        | Kaldi-compatible 80-bin feature extraction                |
| `src/engine.mjs`       | Model initialization, per-request state, greedy decoding  |
| `src/model-assets.mjs` | Stream model parts directly into preallocated WASM memory |
| `src/runtime.mjs`      | Pinned ONNX Runtime ABI and memory measurement            |
| `config/model.json`    | Immutable model revision, file sizes, and SHA256          |
| `scripts/build.mjs`    | Precompiled WASM loader adapter and bundle generation     |

## Runtime and model loading

The runtime uses `onnxruntime-web@1.23.2`. Internal module imports and two checked JavaScript substitutions are deliberately version-specific: disable the Node pthread bootstrap and reduce the WASM memory maximum to 1,536 pages, or 96 MiB. Upstream changes cause the adapter to fail loudly instead of silently applying a partial patch.

WASM is statically imported as a `CompiledWasm` module. No executable binary is fetched or compiled at runtime. SIMD is enabled, thread count is one, and proxy/GPU backends are disabled. The upstream precompiled WASM ABI still uses shared linear memory; no pthread or Web Worker is started.

The host verifies original model files and 16 MiB asset parts against the checked-in manifest. Inside the DO, each file is preallocated with `_malloc`; Static Assets stream chunks are written to the current `HEAPU8` view. ORT receives a view into its own heap, avoiding a complete JS model buffer and a virtual-file-system copy. ORT's internal parsing and inference allocations still consume memory.

Model sessions are cached once per isolate. An isolate-level busy guard prevents overlapping inference or multiple model loads, including when multiple DOs share the isolate. Each transcription initializes fresh acoustic caches and token history, then disposes temporary tensors. SQLite stores only quota state; the service does not persist uploaded audio or transcripts.

## Resource bounds

The input is at most 15 seconds of mono 16 kHz PCM16. Feature extraction adds 0.3 seconds of trailing silence. Encoder chunks contain 39 feature frames with a stride of 32; greedy decoding is bounded by the resulting encoder frames.

Upload reading has a 10-second deadline and model asset loading has a 15-second deadline. Their timers are cleared after completion. JavaScript timers cannot preempt synchronous WASM; the platform enforces its CPU limit. The application does not raise the default DO CPU limit.

The 96 MiB cap applies to WASM alone. Cloudflare's 128 MB isolate limit also includes JavaScript and other resources. A successful memory-bounded fixture is evidence for that fixture, not a guarantee for all workloads or an account-plan verification.

`DAILY_ATTEMPTS` defaults to 100, and `DAILY_RESERVED_SECONDS` defaults to 6,000. One attempt reserves 60 seconds before body reading. This intentionally leaves substantial headroom under the documented Free duration allocation, but does not include other services or all account-level requests.
