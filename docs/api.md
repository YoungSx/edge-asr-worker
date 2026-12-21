# API

The service implements a subset of the OpenAI audio transcription request format. Its model identifier, audio restrictions, and supported response formats are explicit service constraints.

## `POST /v1/audio/transcriptions`

Send `multipart/form-data` with `Authorization: Bearer <ASR_API_KEY>`.

| Field             | Accepted values                                                               |
| ----------------- | ----------------------------------------------------------------------------- |
| `file`            | Required; 16 kHz mono PCM16 WAV or little-endian PCM16 with a `.pcm` filename |
| `model`           | Required; `zipformer-zh`                                                      |
| `language`        | Optional; `zh`                                                                |
| `response_format` | Optional; `json` (default) or `text`                                          |
| `temperature`     | Optional; `0`                                                                 |

Unknown fields, repeated fields, and unsupported values are rejected. The audio limit is 15 seconds; the complete multipart body is limited to 496,384 bytes, including form overhead. Upload reading is bounded to 10 seconds.

JSON success:

```json
{ "text": "识别出的中文" }
```

Text success uses `Content-Type: text/plain; charset=utf-8`. Text has no punctuation restoration. Diagnostic response headers report WASM allocation bytes, model-load stream chunk size, input duration, inference chunk count, and the current attempt number.

Errors use this structure:

```json
{
  "error": {
    "message": "model must be zipformer-zh.",
    "type": "invalid_request_error",
    "param": "model",
    "code": "invalid_model"
  }
}
```

| HTTP status | Meaning                                                 |
| ----------- | ------------------------------------------------------- |
| 400         | Invalid parameters or audio                             |
| 401         | Missing or incorrect API key                            |
| 404         | Unknown endpoint; model assets are not exposed directly |
| 405         | Incorrect HTTP method                                   |
| 408         | Audio upload deadline exceeded                          |
| 413         | Complete request exceeds the size limit                 |
| 429         | Engine busy or UTC daily budget exhausted               |
| 500 / 503   | Inference or configuration failure                      |

Busy responses include a short `Retry-After`; exhausted daily quotas indicate the seconds remaining until the next UTC day. DO attempts are counted before parsing audio, including failures. Default limits are 100 attempts and 6,000 reserved seconds per UTC day. These are application budgets, not a reading of account-wide Cloudflare usage.

## `GET /health`

Public liveness response:

```json
{ "status": "ok", "experimental": true, "model": "zipformer-zh", "max_audio_seconds": 15 }
```

This endpoint does not load the model or prove that inference is ready.

## Unsupported capabilities

No automatic MP3/M4A/OGG decoding, resampling, `prompt`, language detection, timestamps, SRT/VTT, translation endpoint, or real-time streaming is implemented. The HTTP response contains the completed transcript. Long recordings should be split by the client.
