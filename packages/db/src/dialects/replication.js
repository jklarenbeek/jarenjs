//@ts-check
/** One metadata declaration for the managed replication engine and its catalog checks. */
import { DEFAULT_ENGINE_NAMES } from '../engine-metadata.js';

/** The replication tables `names` gives (the default namespace's when absent).
 * @param {any} dialect @param {import('../engine-metadata.js').EngineNames} [names] @returns {any} */
export function replicationSchema(dialect, names = DEFAULT_ENGINE_NAMES) {
  const replicaTables = names.replication;
  const strategy = dialect.replication ?? {};
  const numeric = strategy.numericType ?? 'INTEGER';
  const text = strategy.textType ?? 'TEXT', required = 'NOT NULL';
  const tables = [
    { name: replicaTables.state, keys: ['id'], columns: [
      ['id', numeric, 'PRIMARY KEY'], ['value', text, required],
    ] },
    { name: replicaTables.rows, keys: ['name', 'key'], columns: [
      ['name', text, required], ['key', text, required], ['value', text, required], ['frontier', text, required],
    ] },
    ...['receipts', 'outbox', 'conflicts', 'claims'].map((name) => ({
      name: replicaTables[name], keys: [name === 'outbox' ? 'seq' : 'id'], columns: [
        [name === 'outbox' ? 'seq' : 'id', name === 'outbox' ? numeric : text, 'PRIMARY KEY'],
        [name === 'conflicts' ? 'evidence' : 'payload', text, required],
      ],
    })),
  ];
  return { tables, create: tables.map((table) => `CREATE TABLE IF NOT EXISTS ${table.name} (`
    + table.columns.map((column) => column.join(' ')).join(', ')
    + (table.keys.length > 1 ? `, PRIMARY KEY(${table.keys.join(', ')})` : '') + ')') };
}
