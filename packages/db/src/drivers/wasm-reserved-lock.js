//@ts-check
/**
 * @file The reserved-lock answer for the SAH-pool OPFS VFS of the
 * official SQLite wasm build. SQLite rolls back a leftover rollback
 * journal (a "hot" journal) on the next read only when the VFS reports
 * that no connection holds a RESERVED lock on the database. The pool
 * VFS takes no real locks (each worker holds every file's access handle
 * exclusively) and always reports one held, so a journal left by a
 * worker terminated mid-transaction is never rolled back and the pages
 * that transaction had already written stay in the database file.
 *
 * The correction wraps the pool's io-methods struct once per struct
 * (every pool shares it): `xLock`/`xUnlock` record each file's lock
 * level, `xClose` forgets the file, and `xCheckReservedLock` answers
 * for every main database file this module registered from what the
 * worker's own connections hold: a lock at RESERVED or above by another
 * connection to the same file (same VFS, same resolved path), or by any
 * connection whose file was not registered (its path is unknown, so it
 * may be the same file). Unregistered files keep the pool's own answer,
 * and so does a read-only connection, which is never registered: it
 * cannot roll a journal back, and SQLite would refuse its read.
 * In a worker, the pool's exclusive handles mean those connections are
 * the only ones that can hold a lock, so the answer is exact for them.
 *
 * The pool is recognised by its observed shape, never by its
 * user-chosen name: a VFS whose file object is the bare `sqlite3_file`
 * (a JavaScript VFS) whose `xCheckReservedLock` reports a RESERVED lock
 * on a file just opened, before any statement ran. The in-memory
 * database has no file methods, the C VFSes carry their own file state,
 * and the other OPFS and key-value VFSes answer 0, so none of them is
 * touched. A VFS with real locks that matched would stay safe: before
 * rolling a journal back SQLite takes an EXCLUSIVE lock, which such a
 * VFS refuses while another connection holds one.
 */

const LOCK_RESERVED = 2;

/**
 * Per loaded module: io-methods struct pointer -> its correction state,
 * or null for a struct that is not the pool's.
 * @type {WeakMap<object, Map<any, Correction | null>>}
 */
const corrections = new WeakMap();

/**
 * @typedef {object} Correction
 * @property {Map<any, number>} levels - sqlite3_file pointer -> lock level
 * @property {Map<any, string>} files - registered sqlite3_file pointer ->
 *   VFS-qualified full path
 */

/**
 * Register a just-opened oo1 database's main file with the reserved-lock
 * correction, installing the correction on its io-methods struct the
 * first time that struct is seen. Must run before the database runs any
 * statement: the hot-journal decision happens on the first read. A
 * read-only database, and any database that is not on the SAH-pool VFS,
 * is left untouched.
 * @param {any} sqlite3 - the loaded sqlite3 module
 * @param {any} db - an open `sqlite3.oo1.DB` (or subclass) instance
 * @returns {boolean} whether the database's main file is registered
 */
export function correctReservedLockHint(sqlite3, db) {
  const { capi, wasm } = sqlite3;
  if (typeof capi?.sqlite3_file_control !== 'function'
    || typeof wasm?.installFunction !== 'function') return false;
  const pDb = db.pointer;
  // a read-only connection keeps the pool's answer: it could not roll a
  // hot journal back, and SQLite would refuse the read where the pool
  // reads the file as it stands
  if (capi.sqlite3_db_readonly(pDb, 'main') === 1) return false;
  const pFile = wasm.pstack.call(() => {
    const out = wasm.pstack.allocPtr();
    wasm.pokePtr(out, 0);
    return capi.sqlite3_file_control(pDb, 'main', capi.SQLITE_FCNTL_FILE_POINTER, out) === 0
      ? wasm.peekPtr(out) : 0;
  });
  const pMethods = pFile ? wasm.peekPtr(pFile) : 0;
  if (!pMethods) return false;
  let structs = corrections.get(sqlite3);
  if (structs === undefined) corrections.set(sqlite3, structs = new Map());
  let correction = structs.get(pMethods);
  if (correction === undefined) {
    correction = isPoolShape(sqlite3, pDb, pFile, pMethods) ? install(sqlite3, pMethods) : null;
    structs.set(pMethods, correction);
  }
  if (correction === null) return false;
  correction.files.set(pFile, `${capi.sqlite3_js_db_vfs(pDb)}:${poolPath(capi.sqlite3_db_filename(pDb, 'main'))}`);
  return true;
}

/**
 * The file a pool name denotes: the pool resolves every name as a URL
 * path (`a.db`, `/a.db` and `/./a.db` are one file), so two connections
 * are compared on the resolved path. Resolving more names to one file
 * than the pool does only ever answers "held", never a wrong rollback.
 * @param {string} name
 * @returns {string}
 */
const poolPath = (name) => new URL(name, 'file://localhost/').pathname;

/**
 * The pool's observed shape: a bare `sqlite3_file` and a reserved lock
 * reported on a file nothing has locked yet.
 * @param {any} sqlite3
 * @param {any} pDb
 * @param {any} pFile
 * @param {any} pMethods
 * @returns {boolean}
 */
function isPoolShape(sqlite3, pDb, pFile, pMethods) {
  const { capi, wasm } = sqlite3;
  const pVfs = capi.sqlite3_js_db_vfs(pDb);
  const vfsInfo = capi.sqlite3_vfs.structInfo.members;
  if (!pVfs || wasm.peek32(pVfs + vfsInfo.szOsFile.offset) !== capi.sqlite3_file.structInfo.sizeof) {
    return false;
  }
  const original = wasm.functionEntry(wasm.peekPtr(pMethods + memberOffset(capi, 'xCheckReservedLock')));
  if (typeof original !== 'function') return false;
  return wasm.pstack.call(() => {
    const out = wasm.pstack.alloc(4);
    wasm.poke32(out, 0);
    return original(pFile, out) === 0 && wasm.peek32(out) !== 0;
  });
}

/**
 * @param {any} capi
 * @param {string} name
 * @returns {number}
 */
const memberOffset = (capi, name) => capi.sqlite3_io_methods.structInfo.members[name].offset;

/**
 * Wrap xLock, xUnlock, xClose and xCheckReservedLock of one io-methods
 * struct, each calling the original through.
 * @param {any} sqlite3
 * @param {any} pMethods
 * @returns {Correction}
 */
function install(sqlite3, pMethods) {
  const { capi, wasm } = sqlite3;
  /** @type {Correction} */
  const correction = { levels: new Map(), files: new Map() };
  const { levels, files } = correction;
  /**
   * @param {string} name
   * @param {string} signature
   * @param {(original: Function) => Function} wrap
   */
  const replace = (name, signature, wrap) => {
    const at = pMethods + memberOffset(capi, name);
    const original = wasm.functionEntry(wasm.peekPtr(at));
    wasm.pokePtr(at, wasm.installFunction(signature, wrap(original)));
  };
  /** @param {Function} original */
  const tracking = (original) => (pFile, level) => {
    const rc = original(pFile, level);
    if (rc === 0) levels.set(pFile, level);
    return rc;
  };
  replace('xLock', 'i(pi)', tracking);
  replace('xUnlock', 'i(pi)', tracking);
  replace('xClose', 'i(p)', (original) => (pFile) => {
    levels.delete(pFile);
    files.delete(pFile);
    return original(pFile);
  });
  replace('xCheckReservedLock', 'i(pp)', (original) => (pFile, pOut) => {
    const rc = original(pFile, pOut);
    const file = files.get(pFile);
    if (rc !== 0 || file === undefined) return rc;
    let held = false;
    for (const [other, level] of levels) {
      if (other !== pFile && level >= LOCK_RESERVED) {
        const otherFile = files.get(other);
        if (otherFile === undefined || otherFile === file) { held = true; break; }
      }
    }
    wasm.poke32(pOut, held ? 1 : 0);
    return 0;
  });
  return correction;
}
