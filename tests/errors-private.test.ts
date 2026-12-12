import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logError, RequestError } from '../src/errors.js';
import { runPrivate } from '../src/private-logs.js';
import { INCOGNITO_SERVER } from '../src/personal.js';

const messageMarker = 'message-marker-chat-words';
const causeMarker = 'cause-marker-db-detail';

function failure() {
  const cause = Object.assign(new Error(`${causeMarker} at the postgres host`), { code: 'ECONNRESET' });
  return new RequestError('CHAT_FAILED', `${messageMarker} from the model`, 'Retry later.', {}, { cause });
}

test('private error log has no message', t => {
  const output: string[] = [];
  t.mock.method(console, 'error', (line: string) => output.push(line));
  t.mock.method(console, 'warn', (line: string) => output.push(line));
  runPrivate(() => logError('chat_failed', failure(), { stage: 'reply' }));
  logError('chat_failed', failure(), { server: INCOGNITO_SERVER, stage: 'reply' }, true);
  assert.equal(output.length, 2);
  for (const line of output) {
    assert.ok(!line.includes(messageMarker));
    assert.ok(!line.includes(causeMarker));
    const entry = JSON.parse(line);
    assert.equal(entry.message, undefined);
    assert.equal(entry.code, 'CHAT_FAILED');
    assert.equal(entry.context.stage, 'reply');
  }
});

test('normal error log keeps message', t => {
  const output: string[] = [];
  t.mock.method(console, 'error', (line: string) => output.push(line));
  logError('chat_failed', failure(), { server: 'discord', stage: 'reply' });
  assert.equal(output.length, 1);
  const [line = ''] = output;
  const entry = JSON.parse(line);
  assert.equal(entry.message, `${messageMarker} from the model`);
  assert.ok(entry.causes[0].includes(causeMarker));
});
