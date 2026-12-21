"""Independent native sherpa-onnx oracle and Kaldi feature extraction."""

import json
from pathlib import Path
import time
import wave
import numpy as np
import onnxruntime as ort
import kaldi_native_fbank as knf
import sherpa_onnx

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "research/upstream"
OUT = ROOT / "test/output/reference"
OUT.mkdir(parents=True, exist_ok=True)


def main():
    metadata = {}
    for role in ["encoder", "decoder", "joiner"]:
        s = ort.InferenceSession(
            str(next(SOURCE.glob(role + "*.onnx"))), providers=["CPUExecutionProvider"]
        )
        metadata[role] = {
            "metadata": s.get_modelmeta().custom_metadata_map,
            "inputs": [
                {"name": x.name, "shape": x.shape, "type": x.type}
                for x in s.get_inputs()
            ],
            "outputs": [
                {"name": x.name, "shape": x.shape, "type": x.type}
                for x in s.get_outputs()
            ],
        }
    (OUT / "model-io.json").write_text(json.dumps(metadata, indent=2) + "\n")
    r = sherpa_onnx.OnlineRecognizer.from_transducer(
        tokens=str(SOURCE / "tokens.txt"),
        encoder=str(next(SOURCE.glob("encoder*.onnx"))),
        decoder=str(next(SOURCE.glob("decoder*.onnx"))),
        joiner=str(next(SOURCE.glob("joiner*.onnx"))),
        num_threads=1,
        sample_rate=16000,
        feature_dim=80,
        decoding_method="greedy_search",
        provider="cpu",
        enable_endpoint_detection=False,
    )
    with wave.open(str(SOURCE / "test_wavs/0.wav")) as w:
        raw = w.readframes(w.getnframes())
    with wave.open(str(SOURCE / "test_wavs/speech-15.wav"), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes((raw * 3)[: 15 * 16000 * 2])
    records = []
    for name in ["0", "1", "speech-15"]:
        p = SOURCE / "test_wavs" / f"{name}.wav"
        with wave.open(str(p)) as w:
            assert (
                w.getnchannels() == 1
                and w.getsampwidth() == 2
                and w.getframerate() == 16000
            )
            samples = (
                np.frombuffer(w.readframes(w.getnframes()), dtype="<i2").astype(
                    np.float32
                )
                / 32768
            )
        padded = np.concatenate((samples, np.zeros(4800, np.float32)))
        stream = r.create_stream()
        stream.accept_waveform(16000, padded)
        stream.input_finished()
        start = time.perf_counter()
        while r.is_ready(stream):
            r.decode_stream(stream)
        result = {
            "id": name,
            "duration": len(samples) / 16000,
            "nativeSeconds": time.perf_counter() - start,
            "text": r.get_result(stream),
            "source": "pinned upstream human speech"
            if name in ["0", "1"]
            else "upstream 0.wav repeated and clipped to 15 seconds",
        }
        opts = knf.FbankOptions()
        opts.frame_opts.dither = 0
        opts.frame_opts.snip_edges = False
        opts.mel_opts.num_bins = 80
        opts.mel_opts.high_freq = -400
        f = knf.OnlineFbank(opts)
        f.accept_waveform(16000, padded.tolist())
        f.input_finished()
        features = np.stack([f.get_frame(i) for i in range(f.num_frames_ready)])
        features.astype("<f4").tofile(OUT / f"{name}.fbank.f32")
        # Diagnose backend differences with the pinned ORT version, independently
        # of sherpa-onnx's bundled ORT and its session optimization settings.
        if name == "speech-15":
            sessions = {
                role: ort.InferenceSession(
                    str(next(SOURCE.glob(role + "*.onnx"))),
                    providers=["CPUExecutionProvider"],
                )
                for role in ["encoder", "decoder", "joiner"]
            }
            states = {
                x.name: np.zeros(
                    [d if isinstance(d, int) else 1 for d in x.shape],
                    np.int64 if x.type == "tensor(int64)" else np.float32,
                )
                for x in sessions["encoder"].get_inputs()
                if x.name != "x"
            }
            history = [-1, 0]
            decoder = sessions["decoder"].run(
                None, {"y": np.asarray([history], np.int64)}
            )[0]
            for begin in range(0, len(features) - 39 + 1, 32):
                outputs = sessions["encoder"].run(
                    None, {"x": features[None, begin : begin + 39, :], **states}
                )
                states = {
                    meta.name.removeprefix("new_"): value
                    for meta, value in zip(
                        sessions["encoder"].get_outputs()[1:], outputs[1:]
                    )
                }
                for vector in outputs[0][0]:
                    best = int(
                        sessions["joiner"]
                        .run(
                            None,
                            {"encoder_out": vector[None, :], "decoder_out": decoder},
                        )[0]
                        .argmax()
                    )
                    if best not in [0, 2]:
                        history.append(best)
                        decoder = sessions["decoder"].run(
                            None, {"y": np.asarray([history[-2:]], np.int64)}
                        )[0]
            tokens = {
                int(line.rsplit(" ", 1)[1]): line.rsplit(" ", 1)[0]
                for line in (SOURCE / "tokens.txt").read_text().splitlines()
            }
            result["ort1232Text"] = (
                "".join(tokens[i] for i in history[2:]).replace("▁", " ").strip()
            )
        result["featureFrames"] = len(features)
        print(json.dumps(result, ensure_ascii=False))
        records.append(result)
    (OUT / "native-results.json").write_text(
        json.dumps(records, ensure_ascii=False, indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
