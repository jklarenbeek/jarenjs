//@ts-check
/**
 * @file The SQLite owner lease outside a secure context: a page served
 * over plain http at a network address has `crypto.getRandomValues` but
 * no `crypto.randomUUID`. The lease's holder token is still the
 * platform's own version-4 UUID — never the injected runtime record's
 * identifier, which a deterministic run may repeat across processes.
 */
import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { tempDbPath } from './helpers.js';

const MODEL = {
  $model: '0.1',
  collections: {
    docs: {
      schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      key: '/id',
      indexes: [],
    },
  },
};
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PLATFORM = /** @type {PropertyDescriptor} */ (Object.getOwnPropertyDescriptor(globalThis, 'crypto'));

describe('owner lease without crypto.randomUUID', () => {
  it('takes the lease with a platform version-4 holder token, not the runtime record\'s id', async () => {
    const { dbPath, cleanup } = tempDbPath();
    Object.defineProperty(globalThis, 'crypto', { configurable: true, enumerable: true, writable: true,
      value: { getRandomValues: (/** @type {Uint8Array} */ view) => webcrypto.getRandomValues(view) } });
    try {
      const store = await openStore(MODEL, { driver: nodeDriver(), path: dbPath,
        owner: { id: 'worker', leaseMs: 60_000 }, runtime: { uuid: () => 'fixed-id' } });
      try {
        assert.strictEqual(store.capabilities.owner, 'lease');
        await store.collection('docs').put({ id: 'a' }, 'a');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = db.prepare('SELECT owner, holder FROM _jaren_owner').all();
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0].owner, 'worker');
          assert.match(String(rows[0].holder), UUID_V4);
        }
        finally { db.close(); }
      }
      finally { await store.close(); }
    }
    finally {
      Object.defineProperty(globalThis, 'crypto', PLATFORM);
      cleanup();
    }
  });
});
