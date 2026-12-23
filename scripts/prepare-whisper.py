"""Prepare the pinned Whisper Tiny.en INT8 graphs for the Worker runtime."""

import hashlib
import json
import pathlib
import platform
import urllib.request
import urllib.error
import time

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT / "research/whisper-source"
OUTPUT = ROOT / "research/whisper-optimized"
CONFIG = ROOT / "config/whisper.json"
BASE = "model.decoder.embed_tokens.weight_merged_0"
TRANSPOSED = "model.decoder.embed_tokens.weight_transposed"
PART = 16 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def download(model, name, entry):
    destination = SOURCE / name
    expected = entry["sha256"]
    size = entry["bytes"]
    if destination.exists():
        data = destination.read_bytes()
        if len(data) == size and digest(data) == expected:
            return destination
    destination.parent.mkdir(parents=True, exist_ok=True)
    source_path = entry.get("path", name)
    url = (
        f"https://huggingface.co/{model['repository']}/resolve/"
        f"{model['revision']}/{source_path}"
    )
    temporary = destination.with_suffix(destination.suffix + ".download")
    try:
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, timeout=180) as response, temporary.open("wb") as out:
                    total = 0
                    hasher = hashlib.sha256()
                    while block := response.read(1024 * 1024):
                        total += len(block)
                        if total > size:
                            raise ValueError(f"Model source exceeds pinned size: {name}")
                        hasher.update(block)
                        out.write(block)
                if total != size or hasher.hexdigest() != expected:
                    raise ValueError(f"Model source differs from pinned SHA256: {name}")
                temporary.replace(destination)
                break
            except (TimeoutError, OSError, urllib.error.URLError):
                temporary.unlink(missing_ok=True)
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)
    finally:
        temporary.unlink(missing_ok=True)
    return destination


def convert_convinteger(model):
    initializers = {tensor.name: tensor for tensor in model.graph.initializer}
    converted = set()
    for node in model.graph.node:
        if node.op_type != "ConvInteger":
            continue
        for name in node.input[1:4:2]:
            if name in converted:
                continue
            if name not in initializers:
                raise ValueError(f"ConvInteger initializer is absent: {name}")
            tensor = initializers[name]
            values = numpy_helper.to_array(tensor)
            if values.dtype != np.int8:
                raise ValueError(f"Expected int8 ConvInteger parameter: {name}")
            shifted = (values.astype(np.int16) + 128).astype(np.uint8)
            tensor.CopyFrom(numpy_helper.from_array(shifted, name))
            converted.add(name)
    return model


def tile_encoder_attention(model, tile=150):
    consumers = {}
    nodes = list(model.graph.node)
    for node in nodes:
        for name in node.input:
            consumers.setdefault(name, []).append(node)
    skipped, replacements = set(), {}
    count = 0
    for qk in nodes:
        if qk.op_type != "MatMul" or not qk.name.endswith("/self_attn/MatMul"):
            continue
        softmax, = consumers[qk.output[0]]
        product, = consumers[softmax.output[0]]
        if softmax.op_type != "Softmax" or product.op_type != "MatMul":
            raise ValueError("Unexpected Whisper self-attention graph")
        prefix = qk.name + "_edge_tile"
        replacement, outputs = [], []
        for start in range(0, 1500, tile):
            tag = f"{prefix}_{start}"
            end = min(start + tile, 1500)
            for key, value in (("start", start), ("end", end), ("axis", -2)):
                model.graph.initializer.append(
                    numpy_helper.from_array(np.array([value], dtype=np.int64), tag + key)
                )
            replacement.extend(
                [
                    helper.make_node(
                        "Slice",
                        [qk.input[0], tag + "start", tag + "end", tag + "axis"],
                        [tag + "q"],
                        name=tag + "Slice",
                    ),
                    helper.make_node("MatMul", [tag + "q", qk.input[1]], [tag + "scores"], name=tag + "Scores"),
                    helper.make_node("Softmax", [tag + "scores"], [tag + "prob"], axis=-1, name=tag + "Softmax"),
                    helper.make_node("MatMul", [tag + "prob", product.input[1]], [tag + "out"], name=tag + "Values"),
                ]
            )
            outputs.append(tag + "out")
        replacement.append(
            helper.make_node("Concat", outputs, list(product.output), axis=-2, name=prefix + "Concat")
        )
        replacements[product.name] = replacement
        skipped.update((qk.name, softmax.name))
        count += 1
    if count != 4:
        raise ValueError(f"Expected four Whisper self-attention blocks, found {count}")
    del model.graph.node[:]
    for node in nodes:
        if node.name not in skipped:
            model.graph.node.extend(replacements.get(node.name, [node]))


def split_decoder(model):
    initializers = {tensor.name: tensor for tensor in model.graph.initializer}
    quantized = initializers[BASE + "_quantized"]
    weights = numpy_helper.to_array(quantized)
    scale = float(numpy_helper.to_array(initializers[BASE + "_scale"]))
    zero = int(numpy_helper.to_array(initializers[BASE + "_zero_point"]))
    if weights.dtype != np.uint8 or weights.ndim != 2:
        raise ValueError("Expected a two-dimensional uint8 Whisper token projection")
    width = weights.shape[1]
    model.graph.input.append(
        helper.make_tensor_value_info("input_embeddings", TensorProto.FLOAT, [1, 1, width])
    )
    condition, = [node for node in model.graph.node if node.op_type == "If"]
    branches = [attribute.g for attribute in condition.attribute if attribute.type == onnx.AttributeProto.GRAPH]
    if len(branches) != 2:
        raise ValueError("Expected both branches of the merged Whisper decoder")
    for graph in branches:
        updated, removed = [], []
        for node in graph.node:
            if node.name == "/model/decoder/embed_tokens/Gather":
                if node.input[0] != BASE + "_quantized":
                    raise ValueError("Unexpected Whisper decoder embedding input")
                updated.append(
                    helper.make_node("Identity", ["input_embeddings"], ["/model/decoder/embed_tokens/Gather_output_0"])
                )
                removed.append("gather")
            elif node.name == "/model/decoder/embed_tokens/Gather_output_0_DequantizeLinear" or any(
                output.startswith(TRANSPOSED) for output in node.output
            ):
                removed.append(node.op_type)
            elif node.name == "/proj_out/MatMul":
                if node.input[1] != TRANSPOSED or list(node.output) != ["logits"]:
                    raise ValueError("Unexpected Whisper projection node")
                updated.append(helper.make_node("Identity", [node.input[0]], ["logits"]))
                removed.append("projection")
            else:
                updated.append(node)
        if sorted(removed) != ["DequantizeLinear", "DequantizeLinear", "Transpose", "gather", "projection"]:
            raise ValueError("Whisper embedding/projection graph did not match the pinned layout")
        del graph.node[:]
        graph.node.extend(updated)
    for graph in [model.graph, *branches]:
        for value in [*graph.output, *graph.value_info]:
            if value.name == "logits":
                value.type.tensor_type.shape.dim[-1].dim_value = width
    kept = [tensor for tensor in model.graph.initializer if not tensor.name.startswith(BASE)]
    del model.graph.initializer[:]
    model.graph.initializer.extend(kept)
    return weights, scale, zero


def save_ort(model, path):
    onnx.checker.check_model(model)
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.log_severity_level = 3
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_DISABLE_ALL
    options.optimized_model_filepath = str(path)
    options.add_session_config_entry("session.save_model_format", "ORT")
    session = ort.InferenceSession(model.SerializeToString(), options, providers=["CPUExecutionProvider"])
    del session


def add_parts(directory, name, data):
    parts = []
    for index, start in enumerate(range(0, len(data), PART)):
        chunk = data[start : start + PART]
        filename = f"whisper-{name}.part{index}"
        (directory / filename).write_bytes(chunk)
        parts.append({"path": "/" + filename, "bytes": len(chunk), "sha256": digest(chunk)})
    return {"bytes": len(data), "sha256": digest(data), "parts": parts}


def compact_tokens(directory, count):
    tokenizer = json.loads((directory / "tokenizer.json").read_text())
    vocab = [""] * count
    for token, index in tokenizer["model"]["vocab"].items():
        vocab[index] = token
    for token in tokenizer["added_tokens"]:
        vocab[token["id"]] = "" if token["special"] else token["content"]
    return {"kind": tokenizer["decoder"]["type"], "vocab": vocab}


def main():
    if (onnx.__version__, ort.__version__, np.__version__) != ("1.20.1", "1.23.2", "2.5.5"):
        raise RuntimeError("Install scripts/requirements-models.txt with the selected Python")
    spec = json.loads(CONFIG.read_text())
    model = spec["source"]
    SOURCE.mkdir(parents=True, exist_ok=True)
    source_files = {name: download(model, name, entry) for name, entry in model["files"].items()}
    encoder = convert_convinteger(onnx.load(source_files["encoder_model_int8.onnx"], load_external_data=False))
    decoder = convert_convinteger(onnx.load(source_files["decoder_model_merged_int8.onnx"], load_external_data=False))
    tile_encoder_attention(encoder)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    encoder_path, decoder_path = OUTPUT / "encoder.ort", OUTPUT / "decoder.ort"
    save_ort(encoder, encoder_path)
    weights, scale, zero = split_decoder(decoder)
    save_ort(decoder, decoder_path)
    source_config = json.loads((SOURCE / "config.json").read_text())
    generation_config = json.loads((SOURCE / "generation_config.json").read_text())
    source_config.update(generation_config)
    generation = {
        key: source_config[key]
        for key in (
            "decoder_start_token_id",
            "max_length",
            "eos_token_id",
            "forced_decoder_ids",
            "suppress_tokens",
            "begin_suppress_tokens",
            "no_timestamps_token_id",
        )
        if key in source_config
    }
    assets = {
        "encoder": {"format": "ort", **add_parts(OUTPUT, "encoder", encoder_path.read_bytes())},
        "decoder": {"format": "ort", **add_parts(OUTPUT, "decoder", decoder_path.read_bytes())},
        "projection": {
            "shape": list(weights.shape),
            "scale": scale,
            "zero": zero,
            "startTokenEmbedding": weights[generation["decoder_start_token_id"]].tolist(),
            **add_parts(OUTPUT, "projection", weights.tobytes()),
        },
        "tokens": compact_tokens(SOURCE, weights.shape[0]),
        "generation": generation,
    }
    (OUTPUT / "manifest.json").write_text(
        json.dumps(
            {
                "id": spec["id"],
                "language": spec["language"],
                "source": model,
                "sourceFiles": {name: {"bytes": path.stat().st_size, "sha256": digest(path.read_bytes())} for name, path in source_files.items()},
                "recipe": {
                    "converterSha256": digest(pathlib.Path(__file__).read_bytes()),
                    "onnx": onnx.__version__,
                    "onnxruntime": ort.__version__,
                    "numpy": np.__version__,
                    "architecture": platform.machine(),
                    "attentionQueryTile": 150,
                    "optimization": "disabled",
                },
                **assets,
            },
            indent=2,
        )
        + "\n"
    )
    print("Prepared pinned Whisper Tiny.en INT8 encoder, decoder and tokenizer assets.", flush=True)


if __name__ == "__main__":
    main()
