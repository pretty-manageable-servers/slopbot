import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serializeStore } from '../src/adapters/postgres-database.js';
import { PostgresStore } from "../src/adapters/postgres.js";
import type { Message } from "../src/domain.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('background embedding waits outside the queue while SQL operations remain serialized', async () => {
  const provider = deferred(), fetching = deferred(), transaction = deferred(), writing = deferred();
  const calls: string[] = [];
  const store = serializeStore({
    async indexMessage() {
      await this.read();
      fetching.resolve();
      await provider.promise;
      await this.write();
    },
    async read() { calls.push('read'); },
    async write() { calls.push('write-start'); writing.resolve(); await transaction.promise; calls.push('write-end'); },
    async status() { calls.push('status'); return 'ready'; },
  });
  const indexing = store.indexMessage();
  try {
    await fetching.promise;
    assert.equal(await store.status(), 'ready');
    provider.resolve();
    await writing.promise;
    const status = store.status();
    await Promise.resolve();
    assert.deepEqual(calls, ['read', 'status', 'write-start']);
    transaction.resolve();
    await Promise.all([indexing, status]);
    assert.deepEqual(calls, ['read', 'status', 'write-start', 'write-end', 'status']);
  } finally { provider.resolve(); transaction.resolve(); await indexing; }
});

test('failed queued operations release the queue and nested calls stay within their transaction', async () => {
  const calls: string[] = [];
  const store = serializeStore({
    async outer() { calls.push('begin'); await this.inner(); calls.push('rollback'); throw new Error('failure'); },
    async inner() { calls.push('inner'); },
    async next() { calls.push('next'); },
  });
  const failure = assert.rejects(store.outer(), /failure/);
  await Promise.all([failure, store.next()]);
  assert.deepEqual(calls, ['begin', 'inner', 'rollback', 'next']);
});

test('Postgres steerJobs claims only the same author behind the request and unsteerJobs releases them', {skip: !process.env.TEST_DATABASE_URL}, async () => {
  const store = await PostgresStore.connect(process.env.TEST_DATABASE_URL!);
  try {
    const server = `steer-${Date.now()}`;
    const msg = (id: string, author: string, channel = 'c'): Message => ({server, channel, id, author, text: `text ${id}`, timestamp: 1, addressed: true});
    await store.enqueueJob(msg('early', 'alice'));
    await store.enqueueJob(msg('request', 'alice'));
    await store.enqueueJob(msg('other', 'bob'));
    await store.enqueueJob(msg('second', 'alice'));
    await store.enqueueJob(msg('elsewhere', 'alice', 'd'));
    await store.enqueueJob(msg('third', 'alice'));
    const claimed = await store.steerJobs(server, 'c', 'alice', 'request');
    assert.deepEqual(claimed.map(item => item.id), ['second', 'third']);
    assert.equal(claimed[0]!.text, 'text second');
    assert.deepEqual(await store.steerJobs(server, 'c', 'alice', 'request'), []);
    const status = async (id: string) => (await store.jobs(server, id === 'elsewhere' ? 'd' : 'c')).find(job => job.message.id === id)?.status;
    assert.deepEqual([await status('early'), await status('other'), await status('elsewhere'), await status('second')], ['pending', 'pending', 'pending', 'steered']);
    await store.unsteerJobs(server, ['second']);
    assert.equal(await status('second'), 'pending');
    // A job the worker already started is not steered.
    await store.acquireWorker(server, 'owner', Date.now() + 60000);
    assert.equal((await store.claimJob(server))?.message.id, 'early');
    assert.deepEqual((await store.steerJobs(server, 'c', 'alice', 'request')).map(item => item.id), ['second']);
    const third = (await store.jobs(server, 'c')).find(job => job.message.id === 'third')!;
    assert.equal(await store.cancelJob(third.id), true);
    await store.unsteerJobs(server, ['third']);
    assert.equal(await status('third'), 'cancelled');
    assert.equal(await store.cancelJob((await store.jobs(server, 'c')).find(job => job.message.id === 'second')!.id), true);
  } finally { await store.close?.(); }
});
