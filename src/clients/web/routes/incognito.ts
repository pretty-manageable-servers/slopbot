import { Hono } from 'hono';
import { logError } from '../../../errors.js';
import { INCOGNITO_SERVER } from '../../../personal.js';
import { IncognitoError, IncognitoSendBody, type IncognitoChatService } from '../incognito-types.js';
import { streamCursor } from '../web-transcripts.js';
import { check, looseBody, readJson } from '../body.js';
import { failure, json, userOf, type WebEnv } from '../env.js';

/** The private chat routes, mounted at /api/incognito. The console checks the session, the Origin and the CSRF token before them. */
export type IncognitoRoutes = Hono<WebEnv>;

const JSON_MAX_BYTES = 4 * 1024 * 1024;
const empty = (status: number) => new Response(null, { status });

export function incognitoRoutes(service: IncognitoChatService): IncognitoRoutes {
  const app = new Hono<WebEnv>();
  // Nothing about the request is logged: the error may hold message text.
  app.onError((error, c) => failure(c, () => {
    if (error instanceof IncognitoError) return json(error.status, { error: error.message, ...(error.resetAt !== undefined ? { resetAt: error.resetAt } : {}) });
    logError('incognito_failed', error, { server: INCOGNITO_SERVER });
    return json(502, { error: 'Could not complete this private chat request.' });
  }));

  app.post('/', async c => json(201, await service.create(userOf(c))));
  app.post('/:id/messages', async c => {
    const body = await readJson(c, JSON_MAX_BYTES, true);
    if ('error' in body) return body.error;
    const input = check(IncognitoSendBody, looseBody(body.value));
    if ('error' in input) return input.error;
    await service.send(userOf(c), c.req.param('id'), input.value);
    return empty(202);
  });
  app.get('/:id/events', async c => {
    const cursor = streamCursor(c.req.header('last-event-id'), c.req.query('after') ?? null) ?? 0;
    const stream = await service.events(userOf(c), c.req.param('id'), cursor, c.req.raw.signal);
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' } });
  });
  app.post('/:id/stop', async c => { await service.stop(userOf(c), c.req.param('id')); return empty(204); });
  app.delete('/:id', async c => { await service.end(userOf(c), c.req.param('id')); return empty(204); });

  app.all('*', () => json(404, { error: 'Not found.' }));
  return app;
}
