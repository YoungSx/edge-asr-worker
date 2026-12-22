# Third-party sources

- [Chinese Zipformer 14M model](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23), revision `204ad334e2e683fd295359930cc16fc0432a23ac`: model card declares Apache-2.0. Model files, `tokens.txt`, and two example WAV files are downloaded and SHA256-verified using `config/model.json`. None are vendored in the source repository. The example audio has no separately verified redistribution grant.
- [ONNX Runtime](https://github.com/microsoft/onnxruntime), npm `onnxruntime-web@1.23.2`: MIT. The build uses its precompiled WASM and applies checked JavaScript adapter changes: disable Node pthread bootstrap, cap linear memory, and retain caller-owned model memory only for explicit direct ORT initializer loading. Model preparation uses pinned Python ONNX Runtime 1.23.2, ONNX 1.20.1 (Apache-2.0) and NumPy 2.5.5 (BSD-3-Clause); generated ORT graphs remain derived from the pinned upstream model and are not redistributed in source control. npm retains the upstream license.
- [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx): Apache-2.0. Python `sherpa-onnx==2.0.4` supplies an independent native inference reference. Feature conventions follow its documented Kaldi configuration.
- [kaldi-native-fbank](https://github.com/csukuangfj/kaldi-native-fbank): Apache-2.0. Version 1.24.0 supplies the independent Fbank reference.
- [chibi-tts-worker](https://github.com/YoungSx/chibi-tts-worker): Apache-2.0. Its Workers/SQLite DO/Static Assets design and earlier precompiled ONNX loader experiment informed this independent PoC. No changes were made to that repository.

The checked-in `test/fixtures/tone.wav` is original project audio, and its Kaldi reference features are independently generated from that audio. These fixtures use the application's Apache-2.0 license.

Large model files, runtime binaries, source downloads, credentials and raw cloud logs are excluded from source control by `.gitignore`.

- [Symphonia](https://github.com/pdeljanov/Symphonia), version 0.5.5 and its codec/format crates: MPL-2.0. The public Rust wrapper and locked dependency versions provide the corresponding build recipe; upstream sources and licenses are available through [crates.io](https://crates.io/crates/symphonia/0.5.5) and Cargo's registry. No upstream codec source is modified. The build enables PCM/WAV, MP3, AAC/ISOMP4, Vorbis/OGG, FLAC and Matroska/WebM demuxing. Rust dependency licensing remains separate from the Apache-2.0 wrapper.
- [KeSpeech](https://github.com/KeSpeech/KeSpeech): optional local accent research only under its [noncommercial, no-distribution dataset license](https://github.com/KeSpeech/KeSpeech/blob/main/dataset_license.md). Restricted audio/transcripts are excluded; public evidence contains aggregate metrics only. It is not a runtime dependency or part of CI.
- [FFmpeg](https://ffmpeg.org/): optional host reference tool for audio decoding/resampling and original synthetic format fixtures. No FFmpeg binary or library is deployed or redistributed.

- [FLEURS](https://huggingface.co/datasets/google/fleurs), revision `70bb2e84b976b7e960aa89f1c648e09c59f894dd`: CC BY 4.0. The benchmark uses six Mandarin reading prompts from the fixed test-archive prefix, verifies transcript metadata and per-WAV SHA256, and streams only the required archive prefix. Audio is not redistributed.

- [opus-rs](https://crates.io/crates/opus-rs/0.1.42), pinned version 0.1.42: BSD-3-Clause. Pure-Rust Opus packet decoding runs in the bounded codec WASM; container parsing is supplied by Symphonia and project metadata validation. No libopus or FFmpeg runtime is deployed.
