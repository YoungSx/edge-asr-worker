"""Fetch only the pinned FLEURS archive prefix needed by this benchmark."""
import csv
import hashlib
import io
import json
import pathlib
import tarfile
import urllib.request

root = pathlib.Path("research/benchmark")
root.mkdir(parents=True, exist_ok=True)
for manifest_path in ["config/benchmark.json", "config/benchmark-en.json"]:
    manifest = json.loads(pathlib.Path(manifest_path).read_text())
    entry = manifest[0]
    base = f"https://huggingface.co/datasets/{entry['dataset']}/resolve/{entry['revision']}/"
    tsv = urllib.request.urlopen(base + f"data/{entry['config']}/test.tsv", timeout=30).read()
    if hashlib.sha256(tsv).hexdigest() != entry["tsvSha256"]:
        raise RuntimeError("Pinned FLEURS transcript metadata changed")
    rows = {pathlib.PurePosixPath(row[1]).name: row for row in csv.reader(io.StringIO(tsv.decode()), delimiter="\t")}
    missing = {}
    for fixture in manifest:
        if rows[fixture["filename"]][3] != fixture["reference"]:
            raise RuntimeError("Pinned reference transcription changed")
        path = root / (fixture["id"] + ".wav")
        if not path.exists() or hashlib.sha256(path.read_bytes()).hexdigest() != fixture["sha256"]:
            missing[fixture["member"]] = fixture
    if missing:
        with urllib.request.urlopen(base + f"data/{entry['config']}/audio/test.tar.gz", timeout=30) as response:
            with tarfile.open(fileobj=response, mode="r|gz") as archive:
                for member in archive:
                    if member.name not in missing:
                        continue
                    fixture = missing.pop(member.name)
                    if member.size > 4 * 1024 * 1024:
                        raise RuntimeError("Benchmark WAV exceeds its preparation bound")
                    audio = archive.extractfile(member).read()
                    if hashlib.sha256(audio).hexdigest() != fixture["sha256"]:
                        raise RuntimeError("Pinned benchmark audio changed")
                    (root / (fixture["id"] + ".wav")).write_bytes(audio)
                    if not missing:
                        break
        if missing:
            raise RuntimeError("Pinned benchmark members are missing")
    print(f"Prepared {len(manifest)} annotated FLEURS {entry['config']} clips; audio SHA256 verified.")
