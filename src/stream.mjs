import { errorBody } from './errors.mjs';
const encoder = new TextEncoder();
// The client must require transcription.done; EOF alone is not success.
export function eventStream(iterator, cleanup, controller) {
  let cancelled = false,
    finishPromise;
  const finish = () => {
    finishPromise ??= (async () => {
      try {
        await iterator.return?.();
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        cleanup();
      }
    })();
    return finishPromise;
  };
  const onAbort = () => {
    void finish().catch(() => {});
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });
  if (controller.signal.aborted) onAbort();
  return new ReadableStream(
    {
      async pull(target) {
        try {
          controller.signal.throwIfAborted();
          const next = await iterator.next();
          controller.signal.throwIfAborted();
          if (next.done) {
            await finish();
            target.close();
          } else {
            const final = next.value.type === 'transcription.done';
            if (final) await finish();
            target.enqueue(
              encoder.encode(`event: ${next.value.type}\ndata: ${JSON.stringify(next.value)}\n\n`),
            );
            if (final) target.close();
          }
        } catch (error) {
          if (!cancelled && !controller.signal.aborted)
            target.enqueue(
              encoder.encode(
                `event: error\ndata: ${JSON.stringify({ type: 'error', ...errorBody(error) })}\n\n`,
              ),
            );
          await finish();
          if (!cancelled) target.close();
        }
      },
      async cancel(reason) {
        cancelled = true;
        controller.abort(reason);
        await finish();
      },
    },
    { highWaterMark: 0 },
  );
}
