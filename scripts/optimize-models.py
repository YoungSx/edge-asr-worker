"""Convert verified Zipformer weights for the one-session WASM runtime.

The source manifest stays pinned. ORT serialization is not byte-deterministic;
cache and record the exact derived files used by each build instead of claiming
that their hashes are upstream model hashes.
"""

import hashlib
import json
import platform
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "research/upstream"
OUTPUT = ROOT / "research/optimized-models"
MANIFEST = ROOT / "config/model.json"


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    if (onnx.__version__, ort.__version__, np.__version__) != ("1.20.1", "1.23.2", "2.5.5"):
        raise RuntimeError("Install scripts/requirements-models.txt with the selected Python")
    source = json.loads(MANIFEST.read_text())
    OUTPUT.mkdir(parents=True, exist_ok=True)
    recipe = {
        "sourceManifestSha256": digest(MANIFEST),
        "converterSha256": digest(Path(__file__)),
        "onnx": onnx.__version__,
        "onnxruntime": ort.__version__,
        "numpy": np.__version__,
        "hostArchitecture": platform.machine(),
        "format": "ort",
        "batchSize": 1,
        "optimization": "extended",
    }
    cached_path = OUTPUT / "manifest.json"
    if cached_path.exists():
        cached = json.loads(cached_path.read_text())
        if cached.get("recipe") == recipe and set(cached.get("models", {})) == set(source["models"]) and all(
            (OUTPUT / entry["filename"]).exists()
            and (OUTPUT / entry["filename"]).stat().st_size == entry["bytes"]
            and digest(OUTPUT / entry["filename"]) == entry["sha256"]
            for entry in cached["models"].values()
        ):
            print("Reused verified derived ORT models")
            return
    derived = {"recipe": recipe, "models": {}}
    for role, entry in source["models"].items():
        original = SOURCE / entry["filename"]
        if original.stat().st_size != entry["bytes"] or digest(original) != entry["sha256"]:
            raise RuntimeError(f"Source model does not match pinned manifest: {role}")
        model = onnx.load(original)
        # Only batch N is specialized; acoustic sequence/cache geometry stays intact.
        for value in list(model.graph.input) + list(model.graph.output) + list(model.graph.value_info):
            for dim in value.type.tensor_type.shape.dim:
                if dim.dim_param == "N":
                    dim.dim_value = 1
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_EXTENDED
        destination = OUTPUT / f"{role}.ort"
        options.optimized_model_filepath = str(destination)
        options.add_session_config_entry("session.save_model_format", "ORT")
        # Extended optimizations avoid CPU-specific layout rewrites. Actual WASM
        # inference and the source-model reference are verified separately.
        session = ort.InferenceSession(model.SerializeToString(), options, providers=["CPUExecutionProvider"])
        del session
        derived["models"][role] = {
            "filename": destination.name,
            "format": "ort",
            "bytes": destination.stat().st_size,
            "sha256": digest(destination),
            "sourceSha256": entry["sha256"],
        }
    temporary = cached_path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(derived, indent=2) + "\n")
    temporary.replace(cached_path)
    print("Converted verified models to batch-1 ORT format")


if __name__ == "__main__":
    main()
