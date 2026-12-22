import { errorBody } from './errors.mjs';
const encoder = new TextEncoder();
// Project events contain cumulative text; OpenAI deltas contain append-only text.
export async function* openAiTranscriptEvents(
  events,
  { punctuation = false, includeLogprobs = false, language = 'zh' } = {},
) {
  let text = '';
  let emitted = 0;
  const scores = (event) => {
    if (!includeLogprobs) return {};
    const logprobs = (event.logprobs ?? []).slice(emitted);
    emitted += logprobs.length;
    return { logprobs };
  };
  for await (const event of events) {
    if (event.type === 'transcription.partial' && !punctuation) {
      if (!event.text.startsWith(text)) throw new Error('Transcript revised an emitted prefix.');
      const delta = event.text.slice(text.length);
      text = event.text;
      if (delta || (includeLogprobs && (event.logprobs?.length ?? 0) > emitted))
        yield { type: 'transcript.text.delta', delta, ...scores(event) };
    } else if (event.type === 'transcription.segment' && punctuation) {
      // Rule punctuation can insert commas into a partial. Commit formatted utterances.
      const delta = (text && language === 'en' ? ' ' : '') + event.text;
      text += delta;
      if (event.text) {
        if (includeLogprobs) emitted += (event.logprobs ?? []).length;
        yield {
          type: 'transcript.text.delta',
          delta,
          ...(includeLogprobs ? { logprobs: event.logprobs ?? [] } : {}),
        };
      }
    } else if (event.type === 'transcription.done') {
      if (!event.text.startsWith(text)) throw new Error('Transcript revised an emitted prefix.');
      const delta = event.text.slice(text.length);
      if (delta || (includeLogprobs && (event.logprobs?.length ?? 0) > emitted))
        yield { type: 'transcript.text.delta', delta, ...scores(event) };
      yield {
        type: 'transcript.text.done',
        text: event.text,
        ...(includeLogprobs ? { logprobs: event.logprobs ?? [] } : {}),
      };
    }
  }
}

// The client must require its protocol's done event; EOF alone is not success.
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
            const final = ['transcription.done', 'transcript.text.done'].includes(next.value.type);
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
