# Third-party sources

- [Chinese Zipformer 14M model](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23), revision `204ad334e2e683fd295359930cc16fc0432a23ac`: model card declares Apache-2.0. Model files, `tokens.txt`, and two example WAV files are downloaded and SHA256-verified using `config/model.json`. None are vendored in the source repository. The example audio has no separately verified redistribution grant.
- [ONNX Runtime](https://github.com/microsoft/onnxruntime), npm `onnxruntime-web@1.23.2`: MIT. The build uses its precompiled WASM and applies two checked JavaScript loader substitutions: disable Node pthread bootstrap and cap linear memory. npm retains the upstream license.
- [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx): Apache-2.0. Python `sherpa-onnx==2.0.4` supplies an independent native inference reference. Feature conventions follow its documented Kaldi configuration.
- [kaldi-native-fbank](https://github.com/csukuangfj/kaldi-native-fbank): Apache-2.0. Version 1.24.0 supplies the independent Fbank reference.
- [chibi-tts-worker](https://github.com/YoungSx/chibi-tts-worker): Apache-2.0. Its Workers/SQLite DO/Static Assets design and earlier precompiled ONNX loader experiment informed this independent PoC. No changes were made to that repository.

The checked-in `test/fixtures/tone.wav` is original project audio, and its Kaldi reference features are independently generated from that audio. These fixtures use the application's Apache-2.0 license.

Large model files, runtime binaries, source downloads, credentials and raw cloud logs are excluded from source control by `.gitignore`.
