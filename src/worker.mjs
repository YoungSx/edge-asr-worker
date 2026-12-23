import { DurableObject } from 'cloudflare:workers';
import { parseTranscription, readBounded, MAX_BODY_BYTES } from './audio.mjs';
import { decodeAudio } from './codecs.mjs';
import { ApiError, errorResponse } from './errors.mjs';
import { getEngine, transcribe, StreamingTranscriber } from './engine.mjs';
import { quotaSchema, consumeQuota } from './quota.mjs';
import { formatTranscript, enrichTranscript } from './text.mjs';
import { eventStream, openAiTranscriptEvents } from './stream.mjs';
import { openRealtime } from './realtime.mjs';
import { models, unsupportedCapability, WHISPER_ID } from './capabilities.mjs';
import {
  openOpenAiRealtime,
  secretSchema,
  createClientSecret,
  resolveClientSecret,
} from './openai-realtime.mjs';

// One model and active request/session per isolate, including shared DO heaps.
let busy = false;
export class AsrEngine extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    quotaSchema(ctx.storage.sql);
    secretSchema(ctx.storage.sql);
    this.tickets = new Map();
  }
  async fetch(request) {
    let held = false;
    try {
      const url = new URL(request.url);
      if (url.pathname === '/v1/realtime/client_secrets') {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') ?? ''))
          throw new ApiError(400, 'Use application/json.', 'invalid_content_type');
        let body;
        try {
          body = JSON.parse(new TextDecoder().decode(await readBounded(request, 10000, 16384)));
        } catch (error) {
          if (error instanceof ApiError) throw error;
          throw new ApiError(400, 'Use a JSON object.', 'invalid_json');
        }
        return Response.json(
          await createClientSecret(this.ctx, body, () => consumeQuota(this.ctx, this.env)),
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }
      let openAiSession;
      if (
        url.pathname === '/v1/realtime' &&
        request.headers.get('Authorization') !== 'Bearer ' + this.env.ASR_API_KEY
      )
        openAiSession = await resolveClientSecret(
          this.ctx,
          (request.headers.get('Authorization') ?? '').slice(7),
        );
      if (url.pathname === '/v1/audio/realtime/sessions') {
        for (const [ticket, expiry] of this.tickets)
          if (expiry < Date.now()) this.tickets.delete(ticket);
        if (this.tickets.size >= 8)
          throw new ApiError(429, 'Too many pending realtime tickets.', 'engine_busy');
        consumeQuota(this.ctx, this.env);
        const ticket = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('');
        this.tickets.set(ticket, Date.now() + 30000);
        return Response.json(
          { ticket, expires_in: 30 },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      }
      if (url.searchParams.has('ticket')) {
        const ticket = url.searchParams.get('ticket'),
          expiry = this.tickets.get(ticket);
        this.tickets.delete(ticket);
        if (!expiry || expiry < Date.now())
          throw new ApiError(401, 'Expired or invalid realtime ticket.', 'invalid_api_key');
      }
      const attempt = consumeQuota(this.ctx, this.env);
      if (busy) throw new ApiError(429, 'Engine is busy.', 'engine_busy');
      busy = true;
      held = true;
      if (url.pathname === '/v1/audio/realtime' || url.pathname === '/v1/realtime') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket')
          throw new ApiError(426, 'Use a WebSocket upgrade.', 'upgrade_required');
        const [client, server] = Object.values(new WebSocketPair());
        const open = url.pathname === '/v1/realtime' ? openOpenAiRealtime : openRealtime;
        open(server, {
          ...(openAiSession ? { session: openAiSession } : {}),
          createTranscriber: async (options, signal) =>
            new StreamingTranscriber(await getEngine(this.env, options.model), options, signal),
          reserve: () => consumeQuota(this.ctx, this.env),
          release: () => {
            busy = false;
          },
        });
        held = false;
        return new Response(null, { status: 101, webSocket: client });
      }
      const { samples, options, codecBytes } = await parseTranscription(
        request,
        decodeAudio,
        !!this.env.WHISPER,
      );
      request.signal.throwIfAborted();
      if (options.stream && !['json', 'verbose_json'].includes(options.format))
        throw new ApiError(
          400,
          'stream requires json or verbose_json.',
          'invalid_parameter',
          'stream',
        );
      const whisper = options.model === WHISPER_ID;
      const engine = whisper ? undefined : await getEngine(this.env, options.model);
      const headers = {
        'Cache-Control': 'no-store, no-transform',
        'X-Audio-Duration': String(samples.length / 16000),
        'X-Daily-Attempt': String(attempt),
        'X-Codec-Memory-Bytes': String(codecBytes),
        'X-ASR-Model': options.model,
      };
      if (options.stream) {
        const controller = new AbortController();
        const abort = () => controller.abort(request.signal.reason);
        request.signal.addEventListener('abort', abort, { once: true });
        if (request.signal.aborted) abort();
        const stream = new StreamingTranscriber(engine, options, controller.signal);
        async function* events() {
          yield { type: 'transcription.started', duration: samples.length / 16000 };
          for (let at = 0; at < samples.length; at += 3200)
            for (const event of await stream.push(samples.subarray(at, at + 3200))) {
              yield event;
              // Yield to transport I/O; ORT promises alone only yield microtasks.
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
          for (const event of await stream.push(new Float32Array(), true)) yield event;
        }
        const iterator =
          options.streamFormat === 'openai' ? openAiTranscriptEvents(events(), options) : events();
        const body = eventStream(
          iterator,
          () => {
            stream.dispose();
            request.signal.removeEventListener('abort', abort);
            busy = false;
          },
          controller,
        );
        held = false;
        return new Response(body, {
          headers: {
            ...headers,
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Content-Encoding': 'identity',
          },
        });
      }
      let result;
      if (whisper) {
        // Keep the existing request guard and quota across the private service call.
        const response = await this.env.WHISPER.fetch('https://whisper.internal/transcribe', {
          method: 'POST',
          body: samples,
          signal: request.signal,
        });
        if (!response.ok) {
          const { error } = await response.json();
          throw new ApiError(response.status, error.message, error.code, error.param);
        }
        result = await response.json();
      } else result = await transcribe(engine, samples, request.signal, options);
      if (options.format === 'verbose_json') await enrichTranscript(result);
      const formatted = formatTranscript(result, options.format, options.timestampGranularities);
      return new Response(formatted.body, {
        headers: {
          ...headers,
          'Content-Type': formatted.contentType,
          'X-Wasm-Memory-Bytes': String(result.wasmBytes),
          'X-Model-Load-Max-Chunk-Bytes': String(result.maxAssetChunkBytes),
          'X-Inference-Chunks': String(result.chunks),
        },
      });
    } catch (error) {
      return errorResponse(error);
    } finally {
      if (held) busy = false;
    }
  }
}
async function route(request, env) {
  const url = new URL(request.url);
  const available = env.WHISPER ? models : models.filter((entry) => entry.id !== WHISPER_ID);
  if (url.pathname === '/health' && request.method === 'GET')
    return Response.json({
      status: 'ok',
      experimental: true,
      model: 'zipformer-zh',
      models: available.map((entry) => entry.id),
      max_audio_seconds: 60,
      realtime: true,
      max_realtime_audio_seconds: 600,
      openai_realtime: true,
    });
  if (!env.ASR_API_KEY)
    return errorResponse(new ApiError(503, 'API key is not configured.', 'configuration_error'));
  const ticketAuth =
    url.pathname === '/v1/audio/realtime' &&
    request.method === 'GET' &&
    url.searchParams.has('ticket');
  const secretAuth =
    url.pathname === '/v1/realtime' &&
    request.method === 'GET' &&
    /^Bearer [a-f0-9]{64}$/.test(request.headers.get('Authorization') ?? '');
  if (!ticketAuth && !secretAuth) {
    const auth = request.headers.get('Authorization') ?? '',
      expected = 'Bearer ' + env.ASR_API_KEY;
    let different = auth.length ^ expected.length;
    for (let i = 0; i < expected.length; i++)
      different |= (auth.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
    if (different) return errorResponse(new ApiError(401, 'Invalid API key.', 'invalid_api_key'));
  }
  const modelRoute = url.pathname === '/v1/models' || url.pathname.startsWith('/v1/models/');
  if (
    !modelRoute &&
    ![
      '/v1/audio/transcriptions',
      '/v1/audio/translations',
      '/v1/realtime/translations',
      '/v1/audio/realtime',
      '/v1/audio/realtime/sessions',
      '/v1/realtime',
      '/v1/realtime/client_secrets',
    ].includes(url.pathname)
  )
    return errorResponse(new ApiError(404, 'Unknown endpoint.', 'not_found'));
  const method =
    modelRoute || ['/v1/audio/realtime', '/v1/realtime'].includes(url.pathname) ? 'GET' : 'POST';
  if (request.method !== method)
    return errorResponse(new ApiError(405, 'Method not allowed.', 'method_not_allowed'), {
      Allow: method,
    });
  if (['/v1/audio/translations', '/v1/realtime/translations'].includes(url.pathname))
    return errorResponse(
      unsupportedCapability('Translation is unavailable for the supported models.', 'model'),
    );
  if (
    url.pathname === '/v1/realtime'
      ? [...url.searchParams.keys()].some((key) => key !== 'intent') ||
        url.searchParams.get('intent') !== 'transcription'
      : [...url.searchParams.keys()].some((k) => k !== 'ticket') ||
        (url.searchParams.has('ticket') && !ticketAuth)
  )
    return errorResponse(new ApiError(400, 'Unknown query parameter.', 'invalid_parameter'));
  if (modelRoute) {
    if (url.pathname === '/v1/models')
      return Response.json(
        { object: 'list', data: available },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    const found = available.find((entry) => url.pathname === '/v1/models/' + entry.id);
    if (found) return Response.json(found, { headers: { 'Cache-Control': 'no-store' } });
    return errorResponse(new ApiError(404, 'Unknown model.', 'model_not_found', 'model'));
  }
  const length = request.headers.get('Content-Length');
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES))
    return errorResponse(new ApiError(413, 'Request is too large.', 'audio_too_large', 'file'));
  return env.ASR.getByName('zipformer-zh-v1').fetch(request);
}
export default {
  async fetch(request, env) {
    const requestId = crypto.randomUUID();
    const clientRequestId = request.headers.get('X-Client-Request-Id');
    const origin = request.headers.get('Origin'),
      allowed = (env.CORS_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .includes(origin);
    let response;
    if (
      clientRequestId !== null &&
      (clientRequestId.length > 512 || /[^\x00-\x7f]/.test(clientRequestId))
    )
      response = errorResponse(
        new ApiError(
          400,
          'X-Client-Request-Id must be ASCII and at most 512 characters.',
          'invalid_parameter',
          'X-Client-Request-Id',
        ),
      );
    else if (request.method === 'OPTIONS' && !allowed)
      response = errorResponse(new ApiError(403, 'Origin is not allowed.', 'origin_not_allowed'));
    else if (request.method === 'OPTIONS')
      response = new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Client-Request-Id',
          'Access-Control-Max-Age': '600',
        },
      });
    else {
      try {
        response = await route(request, env);
      } catch (error) {
        response = errorResponse(error);
      }
    }
    const headers = new Headers(response.headers);
    headers.set('X-Request-Id', requestId);
    if (allowed) {
      headers.set('Access-Control-Allow-Origin', origin);
      headers.set('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
      headers.append('Vary', 'Origin');
    }
    if (response.status === 101)
      return new Response(null, { status: 101, webSocket: response.webSocket, headers });
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
