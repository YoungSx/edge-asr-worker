import { DurableObject } from 'cloudflare:workers';
import { parseTranscription, MAX_BODY_BYTES } from './audio.mjs';
import { ApiError, errorResponse } from './errors.mjs';
import { getEngine, transcribe } from './engine.mjs';
import { quotaSchema, consumeQuota } from './quota.mjs';

// One model and one in-flight inference per isolate; other DOs may share this heap.
let busy = false;
export class AsrEngine extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    quotaSchema(ctx.storage.sql);
  }
  async fetch(request) {
    let held = false;
    try {
      const attempt = consumeQuota(this.ctx, this.env);
      if (busy) throw new ApiError(429, 'Engine is busy.', 'engine_busy');
      busy = true;
      held = true;
      const { samples, format } = await parseTranscription(request);
      request.signal.throwIfAborted();
      const engine = await getEngine(this.env);
      const result = await transcribe(engine, samples, request.signal);
      const headers = {
        'Cache-Control': 'no-store',
        'X-Wasm-Memory-Bytes': String(result.wasmBytes),
        'X-Model-Load-Max-Chunk-Bytes': String(result.maxAssetChunkBytes),
        'X-Audio-Duration': String(samples.length / 16000),
        'X-Inference-Chunks': String(result.chunks),
        'X-Daily-Attempt': String(attempt),
      };
      return format === 'text'
        ? new Response(result.text, {
            headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
          })
        : Response.json({ text: result.text }, { headers });
    } catch (error) {
      return errorResponse(error);
    } finally {
      if (held) busy = false;
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/health' && request.method === 'GET')
      return Response.json({
        status: 'ok',
        experimental: true,
        model: 'zipformer-zh',
        max_audio_seconds: 15,
      });
    if (!env.ASR_API_KEY)
      return errorResponse(new ApiError(503, 'API key is not configured.', 'configuration_error'));
    const auth = request.headers.get('Authorization') ?? '',
      expected = 'Bearer ' + env.ASR_API_KEY;
    let different = auth.length ^ expected.length;
    for (let i = 0; i < expected.length; i++)
      different |= (auth.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
    if (different) return errorResponse(new ApiError(401, 'Invalid API key.', 'invalid_api_key'));
    if (url.pathname !== '/v1/audio/transcriptions')
      return errorResponse(new ApiError(404, 'Unknown endpoint.', 'not_found'));
    if (request.method !== 'POST')
      return errorResponse(new ApiError(405, 'Method not allowed.', 'method_not_allowed'), {
        Allow: 'POST',
      });
    const length = request.headers.get('Content-Length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
      return errorResponse(new ApiError(413, 'Request is too large.', 'audio_too_large', 'file'));
    return env.ASR.getByName('zipformer-zh-v1').fetch(request);
  },
};
