//@ts-check
/** Logical row access through the store's validation and physical column plans. */
import { chain, inOrder, useStatementOnce } from './driver.js';
import { keyToken } from './capture.js';
import { DbRuntimeError } from './errors.js';

/** `captureCascade` and `recordCascade` are journal capture's foreign-key
 * closure, handed only to the writer replication applies through.
 * @param {any} options */
export function createLogicalRows({ connection, shapes, collectionCore, entityCore, capture, captureCascade, recordCascade }) {
  const dialect = connection.dialect;
  const q = dialect.quoteIdentifier;
  const p = (i) => dialect.parameterRef(i, 'row');
  const statement = (sql, method, params = []) => useStatementOnce(connection, sql, (s) => s[method](params));
  const shapeOf = (table) => {
    const shape = shapes.get(table);
    if (!shape) throw new DbRuntimeError('JD2104', `replication names undeclared table '${table}'`);
    return shape;
  };
  const keyColumns = (shape) => shape.keyIndexes.map((i) => shape.columns[i].name);
  const partsOf = (shape, key) => {
    if (shape.keyIndexes.length === 1) return [key];
    let parts;
    try { parts = JSON.parse(key); } catch { parts = null; }
    if (!Array.isArray(parts) || parts.length !== shape.keyIndexes.length
      || parts.some((part) => typeof part !== 'string' && !(typeof part === 'number' && Number.isFinite(part))))
      throw new DbRuntimeError('JD2104', 'replication contains an invalid composite key');
    return parts;
  };
  const where = (keys, offset = 0) => keys.map((key, i) => `${q(key)} = ${p(offset + i + 1)}`).join(' AND ');
  /** The parameters a statement names a row by: an entity's key as its
   * columns hold it (an instant kept as an epoch column binds its epoch), a
   * membership row's as written. @param {any} shape @param {string} table @param {any} key */
  const boundKey = (shape, table, key) => (shape.kind === 'entity'
    ? entityCore(table).plan.storedKey(partsOf(shape, key)) : partsOf(shape, key));
  const entityKey = (shape, key) => Object.fromEntries(keyColumns(shape).map((name, i) => [name, partsOf(shape, key)[i]]));
  const read = (table, key) => {
    const shape = shapeOf(table);
    if (shape.kind === 'collection') return collectionCore(table).get(key);
    if (shape.kind === 'entity') return entityCore(table).get(entityKey(shape, key));
    return chain(statement(`SELECT ${keyColumns(shape).map(q).join(', ')} FROM ${q(shape.table ?? table)} WHERE ${where(keyColumns(shape))}`, 'get', partsOf(shape, key)),
      (row) => row === undefined ? undefined : { ...row });
  };
  const write = (operation) => {
    const { table, key, before, after } = operation;
    const shape = shapeOf(table);
    if (shape.kind === 'collection') {
      const core = collectionCore(table);
      return after === null ? core.delete(key) : core.put(after, key);
    }
    const keys = keyColumns(shape);
    let names;
    let params;
    let expressions;
    if (after !== null) {
      if (keyToken(keys.map((name) => after[name])) !== key)
        throw new DbRuntimeError('JD2104', 'replication cannot change a row identity');
      if (shape.kind === 'entity') {
        const core = entityCore(table);
        core.validateOnly(after);
        const { values, rest } = core.plan.split(after);
        names = [...values.map((value) => value.name), 'doc'];
        params = [...values.map((value) => value.value), JSON.stringify(rest)];
        expressions = names.map((name, i) => name === 'doc' ? dialect.jsonEncode(p(i + 1)) : p(i + 1));
      }
      else {
        if (Object.keys(after).length !== keys.length)
          throw new DbRuntimeError('JD2104', 'a membership row contains only its two keys');
        names = keys;
        params = keys.map((name) => after[name]);
        expressions = keys.map((_, i) => p(i + 1));
      }
    }
    // the table the shape's rows live in (a namespace's, where the store is one's)
    const tableSql = q(shape.table ?? table);
    const sql = after === null ? `DELETE FROM ${tableSql} WHERE ${where(keys)}`
      : before === null ? `INSERT INTO ${tableSql} (${names.map(q).join(', ')}) VALUES (${expressions.join(', ')})`
        : `UPDATE ${tableSql} SET ${names.map((name, i) => `${q(name)} = ${expressions[i]}`).join(', ')} WHERE ${where(keys, params.length)}`;
    return chain(after === null && shape.kind === 'entity' ? captureCascade?.(table, partsOf(shape, key)) : null,
      (closure) => chain(statement(sql, 'run', after === null ? boundKey(shape, table, key)
      : before === null ? params : [...params, ...boundKey(shape, table, key)]), (result) => {
      if (capture.mode !== 'journal') return;
      capture.record(table, partsOf(shape, key), before, after);
      // the rows the database's foreign-key actions changed, once the delete removed its row
      if (closure && Number(result?.changes ?? 0) > 0) recordCascade(closure.entries);
      }));
  };
  return { read, write, tables: [...shapes.keys()],
    // a member of an entity row as its column stores it: what a unique index compares
    columnValue: (table, column, value) => entityCore(table).plan.encodeColumn(column, value),
    // a calendar member of an entity row as its key columns hold it: what its unique index compares
    temporalKey: (table, property, value) => entityCore(table).plan.temporalKeyValues(property, value),
    position: (table, key) => {
      const shape = shapeOf(table);
      // the identity no column of the table shadows, as the statements that order the table's rows read it
      const identity = dialect.rowIdentity(shape.columns.map((column) => column.name)) ?? dialect.rowIdentity();
      return chain(statement(`SELECT ${identity} AS position FROM ${q(shape.table ?? table)} WHERE ${where(keyColumns(shape))}`, 'get', partsOf(shape, key)),
        (row) => row?.position);
    },
    empty: () => {
      let result = true;
      const entries = [...shapes.keys()];
      return chain(inOrder(entries.length, (i) => chain(
        statement(`SELECT 1 AS present FROM ${q(shapes.get(entries[i]).table ?? entries[i])} LIMIT 1`, 'get'),
        (row) => { result &&= row === undefined; })), () => result);
    },
  };
}
