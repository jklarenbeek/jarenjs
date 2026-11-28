// A host's --driver module for jaren-db: the host's own pg pool, injected
// into postgresDriver, over the schema the environment names. The pool is
// created here and never ended, and its idle clients never time out: the
// command ends without it, or never.
import pg from 'pg';
import { postgresDriver } from '@jarenjs/db/postgres';

export default postgresDriver(new pg.Pool({ connectionString: process.env.JAREN_PG_URL, max: 2, idleTimeoutMillis: 0 }),
  { schema: process.env.JAREN_CLI_SCHEMA });
