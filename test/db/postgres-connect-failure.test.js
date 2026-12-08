//@ts-check
/**
 * @file A failure to take a PostgreSQL connection names no part of the
 * server's address: a store opened over a source that cannot connect answers
 * the failure it always has, classified as before by the bare code
 * (a socket errno, a SQLSTATE) or node-postgres's own sentence, and neither
 * its message nor anything it keeps — its `reason`, its cause, their fields —
 * holds the host, the port, the database or the role. A pool past its
 * acquisition deadline is still told apart by its sentence.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { openStore, connectFailure, migrate, migrationStatus } from '@jarenjs/db';
import { postgresDriver, postgresNotifications } from '@jarenjs/db/postgres';

const MODEL = { $model: '0.1', collections: { notes: { key: '/id', schema: { type: 'object', properties: { id: { type: 'string' } } } } } };
/** Every part of an address the failures below carry. */
const SECRETS = ['10.77.1.9', '59997', 'secret_db_x', 'secret_role_x'];

/** The whole failure as a log prints it: message, fields and causes. @param {any} error */
const printed = (error) => `${inspect(error, { depth: 12, showHidden: true })} ${JSON.stringify(error)} ${error?.reason ?? ''}`;
/** Whether a printed failure holds no part of an address. @param {any} error */
const named = (error) => SECRETS.filter((secret) => printed(error).includes(secret));

/** The failures node-postgres and a socket raise where a connection is taken, as they carry the address. */
const socketRefused = () => Object.assign(new Error('connect ECONNREFUSED 10.77.1.9:59997'),
  { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '10.77.1.9', port: 59997 });
const FAILURES = {
  'a refused socket': socketRefused,
  'an unknown database': () => Object.assign(new Error('database "secret_db_x" does not exist'), { code: '3D000', severity: 'FATAL' }),
  'a refused password': () => Object.assign(new Error('password authentication failed for user "secret_role_x"'), { code: '28P01', severity: 'FATAL' }),
  'a connection timeout': () => Object.assign(new Error('Connection terminated due to connection timeout'), { cause: socketRefused() }),
  'an uncoded failure': () => new Error('could not reach 10.77.1.9:59997 as secret_role_x on secret_db_x'),
  'a fixed sentence with an address beside it': () => Object.assign(new Error('Connection terminated unexpectedly'), { address: '10.77.1.9', port: 59997 }),
};

/** The failure opening a store over a source whose connect() rejects with `make()`. @param {() => any} make */
async function openFailure(make) {
  const source = { connect: async () => { throw make(); } };
  return openStore(MODEL, { driver: postgresDriver(source, { schema: 'notes_schema' }) }).then(
    async (/** @type {any} */ store) => { await store.close(); assert.fail('the store opened'); }, (/** @type {any} */ error) => error);
}

describe('a failure to take a PostgreSQL connection', () => {
  it('keeps the code and the sentence the store classifies by, and nothing that names the server', () => {
    const kept = Object.fromEntries(Object.entries(FAILURES).map(([name, make]) => {
      const error = connectFailure(make());
      assert.deepEqual(named(error), [], name);
      return [name, { message: error.message, code: error.code, cause: error.cause }];
    }));
    assert.deepEqual(kept, {
      'a refused socket': { message: 'connect ECONNREFUSED', code: 'ECONNREFUSED', cause: undefined },
      'an unknown database': { message: 'the PostgreSQL server refused the connection (SQLSTATE 3D000)', code: '3D000', cause: undefined },
      'a refused password': { message: 'the PostgreSQL server refused the connection (SQLSTATE 28P01)', code: '28P01', cause: undefined },
      'a connection timeout': { message: 'Connection terminated due to connection timeout', code: undefined, cause: undefined },
      'an uncoded failure': { message: 'the PostgreSQL source failed to connect', code: undefined, cause: undefined },
      'a fixed sentence with an address beside it': { message: 'Connection terminated unexpectedly', code: undefined, cause: undefined },
    });
    // a fixed sentence with nothing beside or under it passes as it is
    const full = new Error('timeout exceeded when trying to connect');
    assert.equal(connectFailure(full), full);
    assert.deepEqual([connectFailure(socketRefused()).errno, connectFailure(socketRefused()).syscall], [-111, 'connect']);
  });

  it('opens no store, answers the coded failure it always has, and prints no part of the address', async () => {
    for (const [name, make] of Object.entries(FAILURES)) {
      const error = await openFailure(make);
      // a failure no driver codes stays uncoded, as it always has: only its words change
      if (name === 'an uncoded failure') assert.deepEqual([error.code, error.message], [undefined, 'the PostgreSQL source failed to connect']);
      else assert.match(String(error.code), /^JD\d{4}$/, `${name}: ${error.message}`);
      assert.deepEqual(named(error), [], `${name}: ${printed(error)}`);
    }
    // a lost connection is still a lost one, and may be tried again
    for (const name of ['a refused socket', 'a connection timeout', 'a fixed sentence with an address beside it']) {
      const error = await openFailure(/** @type {any} */ (FAILURES)[name]);
      assert.deepEqual([error.class, error.retryable], ['connection', true], name);
    }
    // a pool past its deadline is still told apart by its sentence
    const full = await openFailure(() => new Error('timeout exceeded when trying to connect'));
    assert.deepEqual([full.code, full.class], ['JD2091', 'queue']);
  });

  it('runs no migration and reads no history, and names nothing doing so', async () => {
    for (const [name, make] of Object.entries(FAILURES)) {
      const driver = () => postgresDriver({ connect: async () => { throw make(); } }, { schema: 'notes_schema' });
      for (const [what, failure] of /** @type {[string, any][]} */ ([
        ['migrate', await migrate({ driver: driver() }, [], { baseline: MODEL }).then(() => assert.fail('migrated'), (error) => error)],
        ['migrationStatus', await migrationStatus({ driver: driver() }, [], { model: MODEL }).then(() => assert.fail('read'), (error) => error)]])) {
        // a failure no driver codes stays uncoded, as it always has
        assert.equal(failure.code, name === 'an uncoded failure' ? undefined : 'JD0023', `${what}, ${name}: ${failure.message}`);
        assert.deepEqual(named(failure), [], `${what}, ${name}: ${printed(failure)}`);
      }
    }
  });

  it('lets a listener that cannot connect fail its readiness, naming nothing, after every attempt', async () => {
    for (const [name, make] of Object.entries(FAILURES)) {
      let attempts = 0;
      const listener = postgresNotifications({ connect: async () => { attempts++; throw make(); } },
        { channel: 'notes', maxReconnects: 1, retryBaseMs: 1, retryMaxMs: 1 });
      try {
        const failure = await listener.ready.then(() => assert.fail('the listener connected'), (/** @type {any} */ error) => error);
        assert.deepEqual(named(failure), [], `${name}: ${printed(failure)}`);
        assert.equal(attempts, 2, name);
      }
      finally { await listener.close().catch(() => {}); }
    }
  });

  it('prints no part of the address of a server nothing listens at', async () => {
    const pg = (await import('pg')).default;
    const pool = new pg.Pool({ host: '127.0.0.1', port: 59997, user: 'secret_role_x', database: 'secret_db_x', password: 'x', max: 1 });
    try {
      const error = await openStore(MODEL, { driver: postgresDriver(pool, { schema: 'notes_schema' }) })
        .then(async (/** @type {any} */ store) => { await store.close(); assert.fail('the store opened'); }, (/** @type {any} */ failure) => failure);
      assert.deepEqual([error.class, error.retryable], ['connection', true], error.message);
      assert.deepEqual(named(error), [], printed(error));
      // the migration history a store cannot reach is read no further, and names nothing either
      const history = await migrationStatus({ driver: postgresDriver(pool, { schema: 'notes_schema' }) }, [], { model: MODEL })
        .then(() => assert.fail('the history was read'), (/** @type {any} */ failure) => failure);
      assert.equal(history.code, 'JD0023', history.message);
      assert.deepEqual(named(history), [], printed(history));
    }
    finally { await pool.end(); }
  });

  it('prints neither the role nor the database a server refuses', { skip: !process.env.JAREN_PG_URL && 'JAREN_PG_URL is not set' }, async () => {
    const pg = (await import('pg')).default;
    const url = new URL(/** @type {string} */ (process.env.JAREN_PG_URL));
    for (const [what, options] of /** @type {[string, any][]} */ ([['a role the server refuses', { user: 'secret_role_x', password: 'wrong' }],
      ['a database the server does not hold', { database: 'secret_db_x' }]])) {
      const pool = new pg.Pool({ host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password), database: url.pathname.slice(1), max: 1, ...options });
      try {
        const error = await openStore(MODEL, { driver: postgresDriver(pool, { schema: 'notes_schema' }) })
          .then(async (/** @type {any} */ store) => { await store.close(); assert.fail('the store opened'); }, (/** @type {any} */ failure) => failure);
        assert.match(String(error.code), /^JD\d{4}$/, what);
        assert.deepEqual(named(error), [], `${what}: ${printed(error)}`);
      }
      finally { await pool.end(); }
    }
  });
});
