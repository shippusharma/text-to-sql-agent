import type { StreamEvent } from '../types';
import { logServerError, safeAgentError } from './error';

const KEEP_ALIVE_MS = 15_000;

/**
 * Streams newline-delimited JSON events. Work is cancelled when the client disconnects, and events
 * emitted after that are dropped instead of throwing on a closed stream.
 */
export function ndjsonResponse(
  request: Request,
  run: (emit: (event: StreamEvent) => void, signal: AbortSignal) => Promise<void>,
) {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  const onClientAbort = () => abort.abort();
  request.signal.addEventListener('abort', onClientAbort, { once: true });

  const stream = new ReadableStream({
    async start(controller) {
      let open = true;
      let currentStage: string | undefined;
      const emit = (event: StreamEvent) => {
        if (!open || abort.signal.aborted) return;
        if (event.type === 'stage.started') currentStage = event.stage;
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      };
      // A blank line (ignored by the client) keeps proxies and load balancers from closing the
      // connection as idle while a long query or model call is still working.
      const keepAlive = setInterval(() => {
        if (open && !abort.signal.aborted) controller.enqueue(encoder.encode('\n'));
      }, KEEP_ALIVE_MS);
      try {
        await run(emit, abort.signal);
      } catch (error) {
        logServerError(new URL(request.url).pathname, error);
        emit({ type: 'run.error', message: safeAgentError(error, currentStage) });
      } finally {
        clearInterval(keepAlive);
        request.signal.removeEventListener('abort', onClientAbort);
        open = false;
        try {
          controller.close();
        } catch {
          // The stream was already cancelled by the client.
        }
      }
    },
    cancel() {
      abort.abort();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
