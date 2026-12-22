"""Independent whole-utterance reference using native ORT and pinned assets.

No Worker code, online prefix commitments, VAD or external STT service is used.
This intentionally checks file inference, not identical online hypotheses.
"""
import json
import math
import sys
import time
import wave
from pathlib import Path

import numpy as np
import onnxruntime as ort


def transcribe(directory, path, incremental=False, audio=None):
    config = json.loads((directory / "streaming_config.json").read_text())
    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    sessions = {name: ort.InferenceSession(str(directory / file), options, providers=["CPUExecutionProvider"])
                for name, file in {"weights": "frontend.weights.ort", "frontend": "frontend.model.ort", "encoder": "encoder.ort", "adapter": "adapter.ort", "cross": "cross_kv.ort", "decoder": "decoder_kv.ort"}.items()}
    if audio is None:
        with wave.open(str(path)) as wav:
            if wav.getframerate() != 16000 or wav.getnchannels() != 1 or wav.getsampwidth() != 2:
                raise ValueError("Use canonical 16 kHz PCM16 WAV")
            audio = np.frombuffer(wav.readframes(wav.getnframes()), "<i2").astype(np.float32) / 32768
    if len(audio) > 160000:
        parts = [transcribe(directory, path, incremental, audio[at:at+160000]) for at in range(0, len(audio), 160000)]
        return {"text": (" " if directory.name.endswith("-en") else "").join(part["text"] for part in parts), "ids": [token for part in parts for token in part["ids"]], "eos": all(part["eos"] for part in parts), "incremental": incremental, "wallMs": sum(part["wallMs"] for part in parts)}
    started = time.perf_counter()
    padded = np.pad(audio, (0, math.ceil(len(audio) / 640) * 640 - len(audio)))
    weights = dict(zip([x.name for x in sessions["weights"].get_outputs()], sessions["weights"].run(None, {})))
    feeds = {"audio_chunk": padded[None], **weights}
    for name, shape in config["frontend_state_shapes"].items():
        feeds[name] = np.zeros(shape, np.int64 if name in ["sample_len", "frame_count"] else np.float32)
    if not incremental:
        features = sessions["frontend"].run(["features"], feeds)[0]
        encoded = sessions["encoder"].run(None, {"features": features})[0]
        memory = sessions["adapter"].run(None, {"encoded": encoded, "pos_offset": np.zeros(1, np.int64)})[0]
    else:
        # Follow the pinned native runtime's frontend state carry, bounded
        # encoder window and adapter offsets. Quantization scales can depend on
        # window length, so whole-utterance outputs are a separate reference.
        accumulated = np.empty((1, 0, 320), np.float32)
        memories = []
        emitted, next_update = 0, 40
        def encode(stable):
            nonlocal emitted
            if stable <= emitted:
                return
            begin = max(0, emitted - 16 * config["depth"])
            encoded = sessions["encoder"].run(None, {"features": accumulated[:, begin:]})[0]
            selected = encoded[:, emitted-begin:stable-begin]
            memories.append(sessions["adapter"].run(None, {"encoded": selected, "pos_offset": np.asarray([emitted], np.int64)})[0])
            emitted = stable
        for at in range(0, len(padded), 3200):
            feeds["audio_chunk"] = padded[None, at:at+3200]
            output = dict(zip([x.name for x in sessions["frontend"].get_outputs()], sessions["frontend"].run(None, feeds)))
            accumulated = np.concatenate([accumulated, output["features"]], axis=1)
            for name in config["frontend_state_shapes"]:
                feeds[name] = output[name + "_out"]
            stable = max(0, accumulated.shape[1] - config["total_lookahead"])
            if at + 3200 <= len(audio) and stable >= next_update:
                encode(stable)
                next_update += 40
        encode(accumulated.shape[1])
        memory = np.concatenate(memories, axis=1)
    k_cross, v_cross = sessions["cross"].run(None, {"memory": memory})
    shape = (config["depth"], 1, config["nheads"], 0, config["head_dim"])
    k_self, v_self = np.zeros(shape, np.float32), np.zeros(shape, np.float32)
    ids = []
    token = config["bos_id"]
    eos = False
    limit = min(160, int(len(audio) / 16000 * 6.5) + 2)
    for _ in range(limit + 1):
        outputs = sessions["decoder"].run(["logits", "out_k_self", "out_v_self"], {
            "token": np.asarray([[token]], np.int64), "k_self": k_self, "v_self": v_self,
            "out_k_cross": k_cross, "out_v_cross": v_cross})
        logits, k_self, v_self = outputs
        token = int(logits[0, -1].argmax())
        if token == config["eos_id"]:
            eos = True
            break
        if token < 3:
            break
        ids.append(token)
    raw = (directory / "tokenizer.bin").read_bytes()
    tokens, at = [], 0
    while at < len(raw):
        length = raw[at]
        at += 1
        if length >= 128:
            length = raw[at] * 128 + length - 128
            at += 1
        tokens.append(raw[at:at+length])
        at += length
    text = b"".join(tokens[i] for i in ids).decode("utf-8", errors="replace").replace("▁", " ").strip()
    return {"text": text, "ids": ids, "eos": eos, "incremental": incremental, "wallMs": (time.perf_counter() - started) * 1000}


if __name__ == "__main__":
    print(json.dumps(transcribe(Path(sys.argv[1]), Path(sys.argv[2]), "--incremental" in sys.argv), ensure_ascii=False))
