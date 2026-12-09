// A product's held store of the one file in a process of its own, checking
// the lease row before each call (`owner: { held: true, id, check: 'lease' }`).
// The parent drives it over IPC: each message is one call, answered with
// { ok, value } or the refusal's { code, retryable, owner }.
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { nodeWorkerPoolDriver } from '@jarenjs/db/node-pool';

const [path, id, host] = process.argv.slice(2);
/** `pool`: parallel reads on a pool's readers, each read and each cursor pull checked there. */
const opened = host === 'pool' ? { driver: nodeWorkerPoolDriver(), reads: 'parallel' } : { driver: nodeDriver() };
const PRODUCT = { $model: '0.1', collections: {
  items: { key: '/id', schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } } } };
/** @param {any} error */
const said = (error) => ({ ok: false, code: error?.code ?? null, retryable: error?.retryable ?? null,
  owner: error?.owner ?? null, message: String(error?.message ?? error) });

let store = null;
/** The transaction the parent holds open between `begin` and `commit`. @type {null | ((value?: unknown) => void)} */
let commit = null;
const calls = {
  open: async () => { store = await openStore(PRODUCT, { ...opened, path, namespace: 'product',
    owner: { held: true, id, check: 'lease' } }); },
  insert: async (key) => { await store.collection('items').insert({ id: key }); },
  get: async (key) => store.collection('items').get(key),
  // a cursor over the collection, pulled to its end
  list: async () => { let n = 0; for await (const doc of store.collection('items').query('$[*]')) n += doc ? 1 : 0; return n; },
  syncInsert: async (key) => { store.sync.collection('items').insert({ id: key }); },
  // a write transaction that inserts, then waits for the parent before it commits;
  // immediate, so it holds the write lock from its begin: a deferred one reads the
  // lease first, and a renewal committed before its insert refuses that insert busy
  begin: async (key) => {
    let began;
    const started = new Promise((resolve) => { began = resolve; });
    const done = store.transaction(async (tx) => {
      await tx.collection('items').insert({ id: key });
      began();
      await new Promise((resolve) => { commit = resolve; });
    }, { mode: 'immediate' });
    calls.ended = () => done;
    await Promise.race([started, done]);
  },
  commit: async () => { commit?.(); await calls.ended(); },
  close: async () => { await store?.close(); },
};
process.on('message', async ({ seq, op, arg }) => {
  try { process.send({ seq, ok: true, value: (await calls[op](arg)) ?? null }); }
  catch (error) { process.send({ seq, ...said(error) }); }
  if (op === 'close') process.disconnect();
});
process.send({ ready: true });
