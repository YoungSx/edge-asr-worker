# Test fixtures

`tone.wav` is original, deterministic 16 kHz mono PCM16 audio containing 440 Hz and 997 Hz tones. It is distributed under the project's Apache-2.0 license.

`tone.fbank.f32` is an independent reference produced by `kaldi-native-fbank==1.24.0`, with the same documented feature configuration and 0.3 seconds of trailing silence. It is little-endian Float32 with 80 values per frame. `manifest.json` records its size, frame count, and SHA256.

Maintainers can regenerate both files with `python scripts/generate-test-fixtures.py`. Normal `npm test` does not require Python, model weights, network access, or Cloudflare credentials.

The real Chinese model examples are downloaded from a pinned upstream revision by `npm run prepare:models`; their audio is not redistributed in this repository.
