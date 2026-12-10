//@ts-check
/** One worker owns one SQLite handle. Only bounded credit frames carry rows. */
import { nodeDriver } from './node.js';
import { DbRuntimeError, cloneDriverError } from '../errors.js';
import { validRequest, generationFailure, rowBytes } from './worker-protocol.js';

/** @param {any} parentPort @param {any} configuration */
export async function serveSqliteEndpoint(parentPort, configuration) {
  const { generation, path, options, limits } = configuration;
  let connection;
  let sequence = 0;
  const statements = new Map();
  const cursors = new Map();
  const frame = (kind, id, value) => ({ v: 1, generation, kind, id, ...value });
  const transaction = () => {
    try { return connection.transactionState(); }
    catch { return null; }
  };
  const bound = (reason) => new DbRuntimeError('JD2092', reason);
  /**
   * The busy wait of the `run`, `get` or transaction start (`BEGIN`) being
   * served, where the host asked
   * for it to be given back (`giveBackMs`): when it began, and how long it
   * may run — the period, or what is left of the caller's busy timeout
   * (`waitMs`), whichever is shorter. `null` for every other request.
   * @type {{ since: number | null, limit: number, back: boolean } | null}
   */
  let waiting = null;
  const giveBackMs = options.giveBackMs;
  /** Before each retry of the binding's busy wait: once the wait ran its
   * limit, the statement is refused busy, nothing run — given back where
   * the caller's timeout leaves more to wait, so the host asks and sends it
   * again; at the timeout's end, as the busy refusal it is. */
  const beforeBusyRetry = () => {
    if (waiting === null) return;
    const now = Date.now();
    waiting.since ??= now;
    if (now - waiting.since < waiting.limit) return;
    // the busy refusal's own sentence, which the classifier reads as busy without a result code
    throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', givenBack: waiting.back });
  };
  const release = (id) => {
    const cursor = cursors.get(id);
    if (cursor === undefined) return;
    cursors.delete(id);
    cursor.iterator.return?.();
    if (cursor.ephemeral) statements.delete(cursor.statement);
  };
  const statementOf = (id) => {
    const statement = statements.get(id);
    if (statement === undefined) throw generationFailure(generation);
    return statement;
  };
  const dispatch = (request) => {
    switch (request.op) {
      case 'exec': return connection.exec(request.sql);
      case 'prepare': {
        if (statements.size >= limits.statements) throw bound(`worker statement capacity ${limits.statements} exceeded`);
        const id = ++sequence;
        statements.set(id, { statement: connection.prepare(request.sql), ephemeral: request.ephemeral === true });
        return id;
      }
      // one row, whatever its size: the store reads every row it wrote
      case 'get': return statementOf(request.statement).statement.get(request.params);
      case 'run': return statementOf(request.statement).statement.run(request.params);
      case 'iterate': {
        try {
          if (cursors.size >= limits.cursors) throw bound(`worker cursor capacity ${limits.cursors} exceeded`);
          const record = statementOf(request.statement);
          const id = ++sequence;
          cursors.set(id, { iterator: record.statement.iterate(request.params),
            statement: request.statement, ephemeral: record.ephemeral, buffered: null });
          return id;
        }
        catch (error) {
          // No new cursor owns a refused preparation. Preserve a retained
          // statement, or an ephemeral one an earlier cursor still owns.
          if (statements.get(request.statement)?.ephemeral) {
            let owned = false;
            for (const cursor of cursors.values()) if (cursor.statement === request.statement) owned = true;
            if (!owned) statements.delete(request.statement);
          }
          throw error;
        }
      }
      case 'next': {
        const cursor = cursors.get(request.cursor);
        if (cursor === undefined) throw generationFailure(generation);
        if (request.rows > limits.rows || request.bytes > limits.bytes) throw bound('worker cursor credit exceeds the negotiated window');
        const rows = [];
        let bytes = 0;
        try {
          while (rows.length < request.rows) {
            const step = cursor.buffered ?? cursor.iterator.next();
            cursor.buffered = null;
            if (step.done) { release(request.cursor); return { rows, bytes, done: true }; }
            const size = rowBytes(step.value);
            // a row past the window travels in a frame of its own; every
            // other frame stays within it
            if (bytes + size > request.bytes && rows.length > 0) { cursor.buffered = step; break; }
            rows.push(step.value);
            bytes += size;
          }
          return { rows, bytes, done: false };
        }
        catch (error) { release(request.cursor); throw error; }
      }
      case 'return': release(request.cursor); return undefined;
      case 'finalize': {
        for (const [id, cursor] of cursors) if (cursor.statement === request.statement) release(id);
        statements.delete(request.statement);
        return undefined;
      }
      case 'close': {
        for (const id of cursors.keys()) release(id);
        statements.clear();
        return connection.close();
      }
    }
  };
  try {
    connection = await nodeDriver().open(path, { timeout: options.timeout, readOnly: options.readOnly,
      ...(giveBackMs === undefined ? {} : { beforeBusyRetry }) });
    // Functions cannot cross structured clone. Capture uses the existing
    // journal path; a live query requires a synchronous connection.
    parentPort.postMessage(frame('ready', 0, { capabilities: { ...connection.capabilities,
      sessions: false, userFunctions: false, deterministicIndexableFunctions: false,
      aggregateFunctions: false, backup: false, worker: true, pooling: false } }));
    parentPort.on('message', (request) => {
      try {
        if (!validRequest(request)) throw new DbRuntimeError('JD2093', 'invalid worker protocol request');
        if (request.generation !== generation) throw generationFailure(request.generation);
        const left = typeof request.waitMs === 'number' ? request.waitMs : Infinity;
        waiting = giveBackMs !== undefined && (request.op === 'run' || request.op === 'get'
          || (request.op === 'exec' && /^BEGIN\b/.test(request.sql)))
          ? { since: null, limit: Math.min(giveBackMs, left), back: left > giveBackMs } : null;
        const value = dispatch(request);
        // every answer carries the statements this endpoint holds right
        // now: the count `maxStatements` bounds, read as the client's
        // `metrics().statements`
        parentPort.postMessage(frame('result', request.id, { value,
          transaction: request.op === 'close' ? null : transaction(), statements: statements.size }));
        if (request.op === 'close') parentPort.close();
      }
      catch (error) { parentPort.postMessage(frame('failure', request?.id ?? 0, {
        error: cloneDriverError(error), transaction: transaction(), statements: statements.size,
        ...(error?.givenBack === true ? { givenBack: true } : {}) })); }
    });
  }
  catch (error) {
    parentPort.postMessage(frame('failure', 0, { error: cloneDriverError(error) }));
    parentPort.close();
  }
}
