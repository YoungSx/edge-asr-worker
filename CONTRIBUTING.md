# Contributing

Use Node.js 24 and install dependencies with `npm ci`. Run `npm test` for offline audio, feature extraction, request validation, and SQLite quota tests. Checked-in fixtures are original project audio with independent Kaldi reference features.

For model-backed changes, run:

```bash
npm run prepare:models
npm run build
npm run test:local
```

The model and real speech examples are pinned in `config/model.json`. Do not change model revisions or expected transcripts to make a failing test pass. Two complete Chinese recordings must match the frozen native sherpa-onnx reference; the 15-second clipped fixture must preserve its two complete utterances. Differences in the clipped final utterance are recorded separately.

## Optional native reference tools

Native reference regeneration is performed on the host, not inside a Worker:

```bash
python3 -m venv .venv
.venv/bin/pip install -r scripts/requirements.txt
.venv/bin/python scripts/reference.py
```

New native results and feature files go to ignored `test/output/reference/`. Regenerate the small checked-in test fixtures with `scripts/generate-test-fixtures.py` only when deliberately updating the independent Kaldi baseline.

The platform research tool saves official documentation under ignored `research/docs/` and new source metadata under `test/output/`. Historical public evidence under `docs/evidence/` is retained as a dated snapshot.

## Cloud verification

Cloud tests require your own configured deployment. Run the local model-backed test first, then provide the HTTPS origin and secret through the environment:

```bash
ASR_BASE_URL="$ASR_BASE_URL" ASR_API_KEY="$ASR_API_KEY" npm run test:cloud
```

Alternatively set `ASR_API_KEY_FILE` to a private key file. Cloud checks use only the pinned public test recordings and generated silence; new results go to ignored `test/output/`. Do not add credentials, raw tail logs, account identifiers, or personal deployment hostnames to Git.

For an existing personal deployment, a root `wrangler.local.jsonc` can override the Worker name. That file is ignored. The public build and checked-in configuration remain independent of it.

## Before submitting

```bash
npm run format
git add .
npm run check
npm test
```

Keep source changes focused. Include model-backed verification when runtime, loading, inference, or model parameters change. Do not describe WASM memory measurements as total isolate memory, native transcript agreement as CER, or successful deployment as confirmed Free-plan account validation.
