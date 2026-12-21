"""Save live official limits without relying on remembered pricing."""

import concurrent.futures
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
URLS = {
    "do-limits": "https://developers.cloudflare.com/durable-objects/platform/limits/index.md",
    "do-pricing": "https://developers.cloudflare.com/durable-objects/platform/pricing/index.md",
    "worker-limits": "https://developers.cloudflare.com/workers/platform/limits/index.md",
    "wasm": "https://developers.cloudflare.com/workers/runtime-apis/webassembly/index.md",
}


def fetch(item):
    name, url = item
    data = urllib.request.urlopen(url, timeout=30).read()
    out = ROOT / "research/docs"
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{name}.md").write_bytes(data)
    return {
        "name": name,
        "url": url,
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


if __name__ == "__main__":
    records = list(concurrent.futures.ThreadPoolExecutor(4).map(fetch, URLS.items()))
    (ROOT / "test/output").mkdir(parents=True, exist_ok=True)
    (ROOT / "test/output/platform-sources.json").write_text(
        json.dumps(
            {
                "checked_utc_date": datetime.now(timezone.utc).date().isoformat(),
                "sources": records,
            },
            indent=2,
        )
        + "\n"
    )
    print(json.dumps(records))
