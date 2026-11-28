// A host's --shadow-driver module for jaren-db apply: a disposable schema the
// host provisions empty, apart from the store's, given as the module's named
// `driver` export (which is taken before its default one).
import pg from 'pg';
import { postgresDriver } from '@jarenjs/db/postgres';

export const driver = postgresDriver(new pg.Pool({ connectionString: process.env.JAREN_PG_URL, max: 1, idleTimeoutMillis: 0 }),
  { schema: process.env.JAREN_CLI_SHADOW_SCHEMA });
export default null;
