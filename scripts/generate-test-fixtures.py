"""Regenerate small, original test audio and independent Kaldi Fbank oracles.

Requires only kaldi-native-fbank==1.24.0. This is an optional maintainer task;
normal npm tests use the checked-in fixtures without Python or model downloads.
"""

import hashlib
import json
import math
from pathlib import Path
import struct
import wave

import kaldi_native_fbank as knf

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "test/fixtures"


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    pcm = [
        int(
            32768
            * (
                0.2 * math.sin(2 * math.pi * 440 * i / 16000)
                + 0.1 * math.sin(2 * math.pi * 997 * i / 16000)
            )
        )
        for i in range(8000)
    ]
    with wave.open(str(OUT / "tone.wav"), "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(16000)
        audio.writeframes(struct.pack("<" + "h" * len(pcm), *pcm))
    samples = [value / 32768 for value in pcm]
    options = knf.FbankOptions()
    options.frame_opts.dither = 0
    options.frame_opts.snip_edges = False
    options.mel_opts.num_bins = 80
    options.mel_opts.high_freq = -400
    features = knf.OnlineFbank(options)
    features.accept_waveform(16000, samples + [0.0] * 4800)
    features.input_finished()
    with (OUT / "tone.fbank.f32").open("wb") as output:
        for index in range(features.num_frames_ready):
            output.write(struct.pack("<80f", *features.get_frame(index)))
    entries = {}
    for name in ["tone.wav", "tone.fbank.f32"]:
        data = (OUT / name).read_bytes()
        entries[name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
    (OUT / "manifest.json").write_text(
        json.dumps(
            {
                "source": "original deterministic two-tone PCM16 audio",
                "reference": "kaldi-native-fbank==1.24.0",
                "frames": features.num_frames_ready,
                "files": entries,
            },
            indent=2,
        )
        + "\n"
    )


if __name__ == "__main__":
    main()
