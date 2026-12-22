# Architecture

The ordinary Worker performs authentication, origin handling, size checks and routing. All multipart parsing, audio decoding and model inference run in a SQLite Durable Object.

```mermaid
flowchart LR
  File[Authenticated file upload] --> Worker[Worker: auth, CORS, routing]
  PCM[Realtime PCM and acknowledgements] <--> Worker
  Worker <--> DO[SQLite DO: budget and active-session guard]
  DO --> Codec[Bounded audio codec WASM]
  DO <--> Features[Incremental Fbank and energy VAD]
  Codec --> Features
  Features <--> Runtime[Cached single-threaded ORT WASM]
  Assets[Pinned Static Assets] --> Runtime
  Runtime --> Results[Partial/final text, emission times, subtitles]
  Results --> DO
```

## Runtime lifecycle

The isolate retains one selected model. `zipformer-zh` uses the original transducer; `moonshine-zh` and `moonshine-en` use independent pinned streaming packages. Selection validates the model and language before inference. A switch awaits release of previous sessions and caller-owned weights before loading the new model; all routes share the existing active-task guard and budget object.

ORT 1.23.2 is statically imported as a `CompiledWasm` module. Checked loader substitutions disable the Node pthread bootstrap and cap imported linear memory at 96 MiB. SIMD is enabled, thread count is one, and GPU/proxy backends are disabled. The upstream ABI still uses shared linear memory; no pthread or Web Worker starts.

Source model files are host-verified against pinned SHA256 and converted offline with pinned tools into batch-1 ORT format. Each generated asset has its own recorded SHA256. The DO loads asset parts directly into preallocated ORT memory using bounded readers, without a complete JS model buffer or virtual filesystem. ORT directly references the retained model buffer for initializers. A checked, version-specific adapter keeps this buffer alive through session release; ordinary ONNX probes retain upstream ownership. Build checks verify the conversion recipe and every generated asset before bundling. ORT still allocates graph and inference storage.

Symphonia audio decoding is compiled from locked Rust dependencies into a second precompiled module, capped at 16 MiB. It imports no filesystem, threads or network functions. Its linear memory belongs to one file decode and is released afterward; compiled code remains reusable. Its packet decoder downmixes one/two channels and applies a bounded windowed-sinc resampler to 16 kHz. MP3 gapless information and simple M4A edit-list priming are handled. The canonical PCM16 WAV path retains strict RIFF validation and bypasses this module.

Cargo artifacts live in ignored `research/codec-target`, outside the deployable `build` directory; only `index.js`, `ort.wasm` and `codecs.wasm` are deployable modules. This prevents cached crate binaries from being uploaded through Wrangler's module rules.

## Incremental inference

Moonshine uses a carried waveform frontend, bounded sliding encoder windows, absolute adapter offsets and an autoregressive decoder. The split frontend weights are dequantized once into owned WASM buffers. Cross-attention and self-attention outputs reuse explicit CPU tensors in that same shared heap, using a checked ORT adapter to preserve caller ownership through memory growth. Each buffer is freed after its inference scope. Stable live prefixes require agreement between successive decodes and keep an uncommitted tail; file inference decodes each fully encoded segment. Ten-second segment boundaries cap attention memory. Timestamp metadata identifies token commitment rather than forced alignment.

`StreamingFbank` emits ready 25 ms frames with 10 ms shift, retaining only the next window's samples. It appends 0.3 seconds of silence once at utterance EOS. `StreamingDecoder` consumes 39 feature frames at stride 32 and keeps acoustic caches, decoder context and token history across packets. Temporary tensors are disposed after every inference; all per-session tensors are disposed on endpoint, completion, cancellation or error.

Each feature stream reuses its FFT and frame workspace. This avoids allocating roughly 11 KiB per feature frame and reduces garbage during paced realtime input. Workspaces belong to one stream so interleaved streams cannot overwrite one another.

`StreamingTranscriber` optionally adds energy VAD with 200 ms pre-roll and 600 ms hangover. It emits cumulative partials and completed segments, rebuilding acoustic state at detected utterance boundaries. Continuous speech does not reset merely because a packet or 15-second boundary has passed. Long recordings are stitched from completed segments in order.

Standard file `chunking_strategy` settings share the realtime VAD parser and use configurable sensitivity, pre-roll and silence duration. The `auto` strategy applies bounded RMS loudness normalization to decoded samples before feature extraction. An explicit `server_vad` configuration preserves loudness; the older `vad=true` extension retains its original defaults. File `keywords[]` and `languages[]` retain the multipart representation emitted by the official SDK.

Hotwords supply bounded vocabulary-path logit biases; they do not post-replace arbitrary text. Rule punctuation is optional. Token emission times derive from model chunk/frame positions, are clamped to audio duration, and are approximate. SRT/VTT group those emissions into bounded cues.

## Transport and cleanup

HTTP file processing waits for the bounded upload, then returns a completed result or a pull-driven SSE generator. SSE has explicit done/error events and cancellation cleanup. Raw connection EOF never substitutes for completion.

The default OpenAI adapter converts cumulative project partials to append-only `transcript.text.delta` events and a `transcript.text.done` event. `stream_format=legacy` selects the original project events. With rule punctuation enabled, the adapter commits formatted utterances at segment completion to preserve the emitted prefix. Both formats release their session on the terminal event without waiting for an extra client pull. Model discovery and request-ID response headers run in the outer Worker; discovery does not load ONNX assets or consume inference reservations.

The GA OpenAI realtime endpoint uses standard WebSockets, JSON events and Base64 24 kHz PCM16. A streaming windowed-sinc resampler retains its filter history, and each active utterance has its own streaming transcriber and cancellation signal. Manual or VAD commits produce ordered item IDs and final transcript events without closing the connection. Clearing input cancels uncommitted inference and drops older queued audio; committed inference remains live. Recoverable validation errors preserve session settings. Client secrets store only a SHA256 digest, expiration and validated configuration in SQLite and remain reusable until expiration.

The project realtime endpoint retains binary 16 kHz PCM16 and one audio acknowledgement before the next frame. Both endpoints bound control size, PCM message size, queued input, output buffering, idle time, total wall time and audio duration. Disposal waits until pending inference yields and settles. The isolate-level active guard is then released exactly once.

Standard WebSockets keep acoustic state resident and prevent hibernation. This consumes active duration and is capped to ten minutes. Short-lived browser tickets are single-use and ephemeral; they may expire on DO eviction. The service does not persist uploaded audio, transcripts or acoustic state.

## Budgets and measurement

SQLite stores a single UTC-day budget row. A reservation is 60 seconds and occurs before parsing; failed/busy attempts count. Realtime reserves additional minutes based on the greater of received audio and elapsed wall time. Default service budgets are below documented Free allocations, but do not account for other services on the account.

The model and active session guard are shared across DOs in an isolate. The implementation allows one active request/session at a time and retains one model cache. It does not increase the platform CPU configuration. JavaScript timers/cancellation cannot preempt synchronous WASM; checks occur between model calls.

ORT/codec byte headers measure their own linear memories. The stability harness separately samples CDP V8 heap, embedder heap and backing stores, adds shared ORT memory and a compiled-artifact allowance, and records the accounting boundary. The local accounting is not platform telemetry. The separate `check:cloud:resources` script reads Cloudflare's periodic DO isolate-memory peak and CPU/memory-limit counters for the audited namespace/object and interval; unsampled transients and other workloads remain outside its scope. Actual cloud acceptance covers bounded inputs, repeat calls, realtime, cancellation and recovery without resource-limit errors.

## Compatibility additions

Pinned pure-Rust Opus decoding shares the existing 16 MiB codec module with FLAC and other formats. OGG integrity checks and WebM padding metadata parsing reject damaged inputs and preserve Opus pre-skip, gain and trailing trim. Raw G.711 uses a bounded JavaScript decoder and full-source-bandwidth 8 kHz reconstruction; realtime accounting normalizes its 8 kHz frames to the equivalent 24 kHz PCM byte budget.

Token scores are computed only on request or for verbose segment averages, from the unmodified joiner distribution along the greedy path. Scores do not alter decoding. Realtime optional DSP has constant state and operates on resampled 16 kHz audio before VAD/features. Model discovery lists actual capabilities; the separate host-only model-probe entrypoint never enters deployment output.
