import type {IncomingMessage, ServerResponse} from 'node:http';
import type {RemoteScope} from '../remote-auth.js';
import {sendJson} from '../http-compression.js';
import {MAX_PAGE, MAX_WAIT_MS, type EventLog} from './log.js';

export const MAX_LONG_POLLS = 32;
const READ: RemoteScope = 'projects:read';
const integer = (value: string | null, fallback: number, min: number, max: number): number | undefined => {
  if (value === null) return fallback;
  if (!/^(0|[1-9][0-9]{0,15})$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : undefined;
};

/** `GET /v1/events?after=&wait=&limit=`: the phone's long poll. */
export function createEventRoutes(log: EventLog) {
  let polls = 0;
  return {
    async handle(request: IncomingMessage, response: ServerResponse, authorize: (scope: RemoteScope) => Promise<void>): Promise<void> {
      const send = (res: ServerResponse, status: number, value: unknown) => sendJson(request, res, status, value);
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname !== '/v1/events') return await send(response, 404, {error: {code: 'not-found', message: 'not-found'}});
      if (request.method !== 'GET') return await send(response, 405, {error: {code: 'method-not-allowed', message: 'method-not-allowed'}});
      await authorize(READ);
      const after = integer(url.searchParams.get('after'), 0, 0, Number.MAX_SAFE_INTEGER);
      const wait = integer(url.searchParams.get('wait'), 0, 0, MAX_WAIT_MS / 1000);
      const limit = integer(url.searchParams.get('limit'), 100, 0, MAX_PAGE);
      if (after === undefined || wait === undefined || limit === undefined || [...url.searchParams.keys()].some(key => !['after', 'wait', 'limit'].includes(key)))
        return await send(response, 400, {error: {code: 'invalid-request', message: 'invalid-request'}});
      const holding = wait > 0 && log.page(after, limit).events.length === 0;
      if (holding && polls >= MAX_LONG_POLLS) {
        response.setHeader('retry-after', '1');
        return await send(response, 503, {error: {code: 'busy', message: 'Too many waiting requests. Try again in a second.'}});
      }
      const gone = new AbortController();
      const hangUp = () => gone.abort();
      response.once('close', hangUp);
      if (holding) polls++;
      try {
        const page = await log.wait(after, {waitMs: wait * 1000, limit, signal: gone.signal});
        if (gone.signal.aborted) return;
        // The pairing may have been revoked while the request waited.
        await authorize(READ);
        await send(response, 200, page);
      } finally {
        if (holding) polls--;
        response.off('close', hangUp);
      }
    },
  };
}
