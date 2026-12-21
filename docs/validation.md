# Validation

## Public-source preparation

The organized source was verified on 2026-12-21 using a clean source copy with Cloudflare credentials removed from its environment. The complete seven-command CI sequence passed: dependency installation, repository checks, offline tests, model preparation, build, model-backed workerd tests, and an unchanged tracked-file check.

The organized build was also deployed to the existing experimental Worker. All 13 cloud checks passed, all three speech fixtures matched the local WASM build, and WASM allocation remained 75,890,688 bytes. Current source and build hashes, individual checks, and evidence boundaries are recorded in [cleanup-validation.json](evidence/cleanup-validation.json). Personal deployment metadata is omitted.

## Historical baseline

The retained evidence is from the original experiment on 2026-12-21. It is not an assertion that every later revision has identical timings. Ordinary builds and tests write new outputs under ignored `build/` and `test/output/` rather than rewriting historical evidence.

## Original cloud experiment

- 13 HTTP checks passed, covering two original Chinese recordings, 15-second clipped speech, 15-second silence, repeated requests, WAV/raw PCM, text responses, and invalid requests.
- All three speech fixtures matched the same WASM build running locally in workerd.
- The two complete original recordings matched the independent native sherpa-onnx transcript.
- The clipped third utterance in the 15-second pressure fixture differed from the native reference by two character edits. Both complete preceding utterances matched. This is backend agreement evidence, not a CER measurement.
- Successful inference held WASM allocation at **75,890,688 bytes / 72.375 MiB**, and the largest model-load stream chunk was **4,096 bytes**.

| Original fixture                            | Audio seconds | Client wall seconds | DO CPU seconds |
| ------------------------------------------- | ------------- | ------------------- | -------------- |
| First Chinese request, including model load | 5.612         | 4.753               | 3.699          |
| Second Chinese request                      | 5.153         | 1.804               | 1.480          |
| Clipped speech pressure fixture             | 15.000        | 3.671               | 3.175          |
| Silence                                     | 15.000        | 2.736               | 2.388          |

Client timings include network and loading. DO CPU comes from tail traces, correlated to outer Worker requests using hashed request identifiers; DO timestamps alone can assign adjacent events incorrectly. Successful trace outcomes were `ok`.

See [summary](evidence/summary.json), [cloud responses](evidence/cloud-results.json), [local results](evidence/local-results.json), [native results](evidence/native-results.json), and [platform sources](evidence/platform-sources.json). Historical build/source hashes are retained in [provenance](evidence/provenance.json).

## Evidence boundaries

The account subscription endpoint could not be independently queried with the available permissions. A successful deployment does not establish an explicitly verified Workers Free account. The service uses SQLite DOs and stays within the documented Free resource boundaries tested, without Workers AI or an increased CPU configuration.

WASM allocation is not total isolate peak memory. There is no independently sampled total-memory peak or load test. Native transcripts are not human ground truth; no Chinese CER, dialect, noise, or proper-name benchmark has been completed. The native reference itself produced wording such as “金融动量” in the second fixture.

One successful silence input does not establish an absence of hallucinations. The service remains experimental and does not implement punctuation recovery, VAD, or long-audio stitching.

## Reproduction

`npm test` uses original checked-in tone audio and independently generated Kaldi feature values, and exercises request validation and persisted SQLite quotas. It runs offline.

`npm run prepare:models && npm run build && npm run test:local` verifies real model loading and transcription in workerd, using downloaded pinned examples and frozen native results. Independent native regeneration is optional and documented in [CONTRIBUTING.md](../CONTRIBUTING.md).

`npm run test:cloud` explicitly targets a configured HTTPS deployment and requires a secret supplied outside source control. CI does not deploy or require Cloudflare credentials.
