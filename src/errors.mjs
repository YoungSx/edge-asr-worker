export class ApiError extends Error {
  constructor(status, message, code = 'invalid_request', param = null) {
    super(message);
    Object.assign(this, { status, code, param });
  }
}

export function errorResponse(error, extraHeaders = {}) {
  const known = error instanceof ApiError;
  if (!known) console.error('ASR failure:', String(error));
  const status = known ? error.status : 500;
  const headers = { 'Cache-Control': 'no-store', ...extraHeaders };
  if (status === 429) {
    const now = new Date();
    const tomorrow = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    headers['Retry-After'] =
      error.code === 'rate_limit_exceeded'
        ? String(Math.max(1, Math.ceil((tomorrow - now.getTime()) / 1000)))
        : '1';
  }
  return Response.json(errorBody(error), { status, headers });
}
export function errorBody(error) {
  const known = error instanceof ApiError;
  const status = known ? error.status : 500;
  return {
    error: {
      message: known ? error.message : 'Inference failed.',
      type:
        status === 429
          ? 'rate_limit_error'
          : status >= 500
            ? 'server_error'
            : 'invalid_request_error',
      param: known ? error.param : null,
      code: known ? error.code : 'inference_error',
    },
  };
}
