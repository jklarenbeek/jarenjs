//@ts-check
/**
 * A Node double of the SQLite wasm SAH-pool OPFS VFS, faithful in the
 * parts the reserved-lock correction reads: one io-methods struct shared
 * by every pool, a bare `sqlite3_file`, no-op locks and an
 * `xCheckReservedLock` that always reports a lock held. Files live in a
 * plain Map of path -> bytes, so a test can copy a pool's files into a
 * fresh pool exactly as a terminated worker leaves them.
 */

const SECTOR = 4096;
/** The pool resolves every file name as a URL path. */
const resolve = (name) => new URL(name, 'file://localhost/').pathname;
/** @type {WeakMap<object, Map<number, { struct: any, files: Map<any, any> }>>} */
const shared = new WeakMap();

/**
 * One io-methods struct per loaded module and reserved-lock answer, as
 * the pool has one for every pool.
 * @param {any} sqlite3
 * @param {number} reports - what xCheckReservedLock always answers
 */
function ioFor(sqlite3, reports) {
  let structs = shared.get(sqlite3);
  if (!structs) shared.set(sqlite3, structs = new Map());
  const known = structs.get(reports);
  if (known) return known;
  const { capi, wasm } = sqlite3;
  /** @type {Map<any, { path: string, flags: number, disk: Map<string, Uint8Array>, beforeWrite?: (path: string) => void }>} */
  const files = new Map();
  const struct = new capi.sqlite3_io_methods();
  struct.$iVersion = 1;
  const heap = () => wasm.heap8u();
  sqlite3.vfs.installVfs({ io: { struct, methods: {
    xCheckReservedLock: (pFile, pOut) => { wasm.poke32(pOut, reports); return 0; },
    xClose: (pFile) => {
      const file = files.get(pFile);
      files.delete(pFile);
      if (file && (file.flags & capi.SQLITE_OPEN_DELETEONCLOSE)) file.disk.delete(file.path);
      return 0;
    },
    xDeviceCharacteristics: () => capi.SQLITE_IOCAP_UNDELETABLE_WHEN_OPEN,
    xFileControl: () => capi.SQLITE_NOTFOUND,
    xFileSize: (pFile, pSize) => {
      const file = /** @type {any} */ (files.get(pFile));
      wasm.poke64(pSize, BigInt(file.disk.get(file.path).length));
      return 0;
    },
    xLock: () => 0,
    xRead: (pFile, pDest, n, offset) => {
      const file = /** @type {any} */ (files.get(pFile));
      const bytes = file.disk.get(file.path);
      const at = Number(offset);
      const got = bytes.subarray(at, at + n);
      heap().set(got, Number(pDest));
      if (got.length < n) {
        heap().fill(0, Number(pDest) + got.length, Number(pDest) + n);
        return capi.SQLITE_IOERR_SHORT_READ;
      }
      return 0;
    },
    xSectorSize: () => SECTOR,
    xSync: () => 0,
    xTruncate: (pFile, size) => {
      const file = /** @type {any} */ (files.get(pFile));
      file.disk.set(file.path, file.disk.get(file.path).slice(0, Number(size)));
      return 0;
    },
    xUnlock: () => 0,
    xWrite: (pFile, pSrc, n, offset) => {
      const file = /** @type {any} */ (files.get(pFile));
      file.beforeWrite?.(file.path);
      const at = Number(offset);
      let bytes = file.disk.get(file.path);
      if (at + n > bytes.length) {
        const grown = new Uint8Array(at + n);
        grown.set(bytes);
        bytes = grown;
        file.disk.set(file.path, bytes);
      }
      bytes.set(heap().subarray(Number(pSrc), Number(pSrc) + n), at);
      return 0;
    },
  } } });
  const io = { struct, files };
  structs.set(reports, io);
  return io;
}

/**
 * Register a pool-shaped VFS named `name` over `disk` (path -> bytes).
 * @param {any} sqlite3
 * @param {string} name
 * @param {Map<string, Uint8Array>} [disk]
 * @param {{ reports?: number, beforeWrite?: (path: string) => void }} [options] -
 *   `reports: 0` builds a VFS whose xCheckReservedLock already answers no
 *   lock held; `beforeWrite` runs before every write, with the file's path
 * @returns {{ name: string, disk: Map<string, Uint8Array>, ioMethods: any, DbClass: any }}
 */
export function installPoolDouble(sqlite3, name, disk = new Map(), options = {}) {
  const { capi, wasm } = sqlite3;
  const io = ioFor(sqlite3, options.reports ?? 1);
  const vfs = new capi.sqlite3_vfs();
  vfs.$iVersion = 2;
  vfs.$szOsFile = capi.sqlite3_file.structInfo.sizeof;
  vfs.$mxPathname = 512;
  let temp = 0;
  sqlite3.vfs.installVfs({ vfs: { struct: vfs, name, methods: {
    xAccess: (pVfs, zName, flags, pOut) => { wasm.poke32(pOut, disk.has(resolve(wasm.cstrToJs(zName))) ? 1 : 0); return 0; },
    xCurrentTime: (pVfs, pOut) => { wasm.poke(pOut, 2440587.5 + Date.now() / 864e5, 'double'); return 0; },
    xCurrentTimeInt64: (pVfs, pOut) => { wasm.poke(pOut, 2440587.5 * 864e5 + Date.now(), 'i64'); return 0; },
    xDelete: (pVfs, zName) => { disk.delete(resolve(wasm.cstrToJs(zName))); return 0; },
    xFullPathname: (pVfs, zName, nOut, pOut) => (wasm.cstrncpy(pOut, zName, nOut) < nOut ? 0 : capi.SQLITE_CANTOPEN),
    xGetLastError: () => 0,
    xOpen: (pVfs, zName, pFile, flags, pOutFlags) => {
      const path = zName && wasm.peek8(zName) ? resolve(wasm.cstrToJs(zName)) : `temp-${++temp}`;
      if (!disk.has(path)) {
        if (!(flags & capi.SQLITE_OPEN_CREATE)) return capi.SQLITE_CANTOPEN;
        disk.set(path, new Uint8Array(0));
      }
      io.files.set(pFile, { path, flags, disk, beforeWrite: options.beforeWrite });
      wasm.pokePtr(pFile, io.struct.pointer);
      wasm.poke32(pOutFlags, flags);
      return 0;
    },
    xRandomness: (pVfs, n, pOut) => { wasm.heap8u().fill(7, Number(pOut), Number(pOut) + n); return n; },
    xSleep: () => 0,
  } } });
  const DbClass = function (filename, mode) {
    sqlite3.oo1.DB.dbCtorHelper.call(this, { filename, flags: mode ?? 'c', vfs: name });
  };
  DbClass.prototype = Object.create(sqlite3.oo1.DB.prototype);
  return { name, disk, ioMethods: io.struct.pointer, DbClass };
}
