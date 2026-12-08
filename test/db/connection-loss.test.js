//@ts-check
/**
 * @file A lost connection is one coded failure, and it never crashes the
 * process. Before: terminating an idle PostgreSQL Store's backend raised
 * two UNCAUGHT exceptions (`57P01` and "Connection terminated
 * unexpectedly" — Node exits without a handler) and the next call failed
 * uncoded; a COMMIT that lost its connection reported `retryable: true`;
 * `ECONNRESET` classified as JD2005 class `error`; and `close()` under a
 * live transaction handed the holder a `TransactionFailure` carrying a
 * raw `ERR_INVALID_STATE` from a ROLLBACK the closed connection could not
 * run. Now one rule (`errors.js`) makes every loss `JD2087`, class
 * `connection`, retryable only when no transaction outcome is at stake.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openStore, classifyDriverError, wrapDriverError } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';

const MODEL = {
  $model: '0.1',
  collections: {
    docs: { schema: { type: 'object', properties: { id: { type: 'string' } } }, key: '/id', indexes: [] },
  },
};

describe('one connection-loss rule', () => {
  it('every loss shape classifies JD2087, class connection — SQLSTATE, errno and node-postgres\'s uncoded sentence', () => {
    for (const error of [
      Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }),
      Object.assign(new Error('the server is shutting down'), { code: '57P02' }),
      Object.assign(new Error('connection failure'), { code: '08006' }),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      new Error('Connection terminated unexpectedly'),
      new Error('Client has encountered a connection error and is not queryable'),
    ]) {
      const classified = classifyDriverError(error);
      assert.deepEqual([classified.code, classified.class], ['JD2087', 'connection'], error.message);
      const wrapped = /** @type {any} */ (wrapDriverError(error));
      assert.equal(wrapped.code, 'JD2087', `${error.message} is wrapped, never raw`);
      assert.equal(wrapped.class, 'connection');
    }
    // a busy failure and an unrelated error keep their own classes
    assert.equal(classifyDriverError(Object.assign(new Error('serialization failure'), { code: '40001' })).class, 'busy');
    assert.equal(wrapDriverError(new Error('Connection is fine, thanks')).code, undefined);
  });

  it('close() under a live transaction hands the holder JD2063 — no TransactionFailure, no raw state error', async () => {
    const store = await openStore(MODEL, { driver: nodeDriver() });
    /** @type {(v?: any) => void} */
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    const running = store.transaction(async (tx) => {
      await tx.collection('docs').put({ id: 'a' });
      await gate;
      await tx.collection('docs').put({ id: 'b' });
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const closing = store.close();
    release();
    await assert.rejects(running, (/** @type {any} */ error) => {
      assert.equal(error instanceof AggregateError, false, 'not a TransactionFailure');
      assert.equal(error.code, 'JD2063');
      return true;
    });
    await closing;
  });
});

const url = process.env.JAREN_PG_URL;
describe('a lost PostgreSQL session', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let pg;
  /** @type {any} */
  let admin;
  const schema = `jaren_loss_${process.pid}`;
  before(async () => {
    pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${schema}"`);
  });
  after(async () => {
    if (admin) {
      try { await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await admin.end(); }
    }
  });

  /** Terminate every backend of this pool but the admin's own. */
  const terminate = async (/** @type {string} */ application) => {
    const { rows } = await admin.query(
      'SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND pid <> pg_backend_pid()', [application]);
    for (const row of rows) await admin.query('SELECT pg_terminate_backend($1)', [row.pid]);
    return rows.length;
  };

  /** The store's session as the server sees it. @param {any} store */
  const backend = (store) => store.transaction(async (/** @type {any} */ tx) => /** @type {any} */ (await tx.sql.prepare(
    "SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS timeout, current_setting('search_path') AS path, "
    + "current_setting('default_transaction_read_only') AS ro", { access: 'read' }).get([])));

  /** Run `fn` with uncaught exceptions recorded instead of fatal. */
  const recordingUncaught = async (/** @type {(uncaught: unknown[]) => Promise<void>} */ fn) => {
    /** @type {unknown[]} */
    const uncaught = [];
    const listener = (/** @type {unknown} */ error) => { uncaught.push(error); };
    process.on('uncaughtException', listener);
    try { await fn(uncaught); }
    finally { process.off('uncaughtException', listener); }
  };

  it('terminating an idle Store\'s backend raises nothing uncaught; the next call runs on a fresh session, set up as the first', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-idle-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 1, application_name: application });
      // one session at a time: the dead one goes back before a fresh one is taken
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema, maxConnections: 1, statementTimeoutMs: 4321 }) });
      try {
        await store.collection('docs').put({ id: 'a' });
        const before = await backend(store);
        assert.ok(await terminate(application) >= 1);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(await store.collection('docs').get('a'), { id: 'a' });
        await store.collection('docs').put({ id: 'b' });
        const after = await backend(store);
        assert.notEqual(after.pid, before.pid, 'a fresh session');
        assert.deepEqual([after.timeout, after.path], ['4321ms', `"${schema}", pg_temp`]);
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });

  it('a transaction whose session is lost before COMMIT rejects JD2087 with retryable: false', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-tx-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 2, application_name: application });
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      try {
        await assert.rejects(store.transaction(async (tx) => {
          await tx.collection('docs').put({ id: 'in-flight' });
          await terminate(application);
          await new Promise((resolve) => setTimeout(resolve, 200));
        }), (/** @type {any} */ error) => {
          const primary = error instanceof AggregateError ? error.errors[0] : error;
          assert.equal(primary.code, 'JD2087');
          assert.equal(primary.retryable, false, 'the transaction outcome was at stake');
          return true;
        });
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });

  it('a transaction body that goes on after its session is lost keeps refusing JD2087: nothing it writes later runs on a fresh session', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-body-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 2, application_name: application });
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      try {
        /** @type {string[]} */
        const seen = [];
        await assert.rejects(store.transaction(async (tx) => {
          await tx.collection('docs').put({ id: 'body-1' });
          await terminate(application);
          await new Promise((resolve) => setTimeout(resolve, 200));
          // a read first, through a cursor of its own, then writes
          await Promise.resolve(tx.collection('docs').get('body-1')).then(() => seen.push('ok'), (error) => seen.push(error.code));
          for (const id of ['body-2', 'body-3'])
            await Promise.resolve(tx.collection('docs').put({ id })).then(() => seen.push('ok'), (error) => seen.push(error.code));
          await Promise.resolve(tx.collection('docs').get('body-1')).then(() => seen.push('ok'), (error) => seen.push(error.code));
        }), (/** @type {any} */ error) => (error instanceof AggregateError ? error.errors[0] : error).code === 'JD2087');
        assert.deepEqual(seen, ['JD2087', 'JD2087', 'JD2087', 'JD2087']);
        // the call after the transaction runs on a fresh session, and finds none of it
        assert.deepEqual(await Promise.all(['body-1', 'body-2', 'body-3'].map((id) => store.collection('docs').get(id))),
          [undefined, undefined, undefined]);
        await store.collection('docs').put({ id: 'body-after' });
        assert.deepEqual(await store.collection('docs').get('body-after'), { id: 'body-after' });
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });

  it('a read-only store takes its fresh session read-only', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-ro-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 2, application_name: application });
      const writer = await openStore(MODEL, { driver: postgresDriver(pool, { schema }) });
      await writer.collection('docs').put({ id: 'ro' });
      await writer.close();
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }), readOnly: true });
      try {
        const before = await backend(store);
        await terminate(application);
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual(await store.collection('docs').get('ro'), { id: 'ro' });
        const after = await backend(store);
        assert.notEqual(after.pid, before.pid);
        assert.equal(after.ro, 'on');
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });

  it('a store with an owner tells its host when its session ends, before any call, and stays refused: its lock went with it', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-owner-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 2, application_name: application });
      /** @type {any[]} */
      const told = [];
      /** @type {(value?: unknown) => void} */
      let heard = () => {};
      const hearing = new Promise((resolve) => { heard = resolve; });
      const store = await openStore(MODEL, { driver: postgresDriver(pool, { schema }),
        owner: { id: 'loss', onLost: (/** @type {any} */ holder) => { told.push(holder); heard(); } } });
      try {
        await store.collection('docs').put({ id: 'owned' });
        await terminate(application);
        // no call made: the driver heard the session end
        await Promise.race([hearing, new Promise((resolve) => setTimeout(resolve, 2000))]);
        assert.deepEqual(told, [{ owner: null, expiresAt: null }]);
        for (let i = 0; i < 2; i++) {
          await assert.rejects(Promise.resolve().then(() => store.collection('docs').get('owned')),
            (/** @type {any} */ error) => error.code === 'JD2061' && error.retryable === false);
        }
        assert.equal(told.length, 1, 'told once');
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });

  it('a fresh session the source cannot give answers JD2087, retryable and naming no address, and the next call tries again', async () => {
    await recordingUncaught(async (uncaught) => {
      const application = `jaren-loss-down-${process.pid}`;
      const pool = new pg.Pool({ connectionString: url, max: 2, application_name: application });
      /** @type {'up' | 'down' | 'late' | 'faulty'} */
      let state = 'up';
      let connects = 0;
      const source = { connect: async () => {
        connects++;
        if (state === 'down') throw Object.assign(new Error('connect ECONNREFUSED 10.9.8.7:5499'),
          { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '10.9.8.7', port: 5499 });
        if (state === 'late') await new Promise((resolve) => setTimeout(resolve, 600));
        const client = await pool.connect();
        // a session whose socket fails while it is set up: the pool no longer listens on it
        if (state === 'faulty') setImmediate(() => client.emit('error', new Error('Connection terminated unexpectedly')));
        return client;
      } };
      const store = await openStore(MODEL, { driver: postgresDriver(source, { schema, acquisitionTimeoutMs: 300 }) });
      try {
        await store.collection('docs').put({ id: 'down' });
        await terminate(application);
        await new Promise((resolve) => setTimeout(resolve, 200));
        state = 'down';
        const opened = connects;
        const outcomes = await Promise.allSettled([0, 1, 2].map(() => Promise.resolve().then(() => store.collection('docs').get('down'))));
        assert.ok(connects > opened && connects - opened <= 3, 'a refused call asks the source, callers arriving together once');
        for (const outcome of outcomes) {
          assert.equal(outcome.status, 'rejected');
          const error = /** @type {any} */ (outcome).reason;
          assert.deepEqual([error.code, error.class, error.retryable], ['JD2087', 'connection', true]);
          assert.doesNotMatch(`${error.message} ${error.cause?.message}`, /10\.9\.8\.7|5499/);
        }
        // a session that arrives past the acquisition deadline is refused, and given back
        state = 'late';
        await assert.rejects(Promise.resolve().then(() => store.collection('docs').get('down')),
          (/** @type {any} */ error) => error.code === 'JD2087' && error.retryable === true && error.cause?.code === 'JD2091');
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(pool.totalCount, 0, 'the dead session and the late one went back destroyed');
        state = 'faulty';
        await assert.rejects(Promise.resolve().then(() => store.collection('docs').get('down')),
          (/** @type {any} */ error) => error.code === 'JD2087' && error.retryable === true);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(pool.totalCount, 0, 'the faulty session went back destroyed');
        state = 'up';
        assert.deepEqual(await store.collection('docs').get('down'), { id: 'down' });
        assert.deepEqual(uncaught, []);
      }
      finally {
        await store.close().catch(() => {});
        await pool.end().catch(() => {});
      }
    });
  });
});
