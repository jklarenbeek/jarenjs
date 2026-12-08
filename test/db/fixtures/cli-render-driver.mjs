// A --driver module for `jaren-db render`: the dialect is all render reads,
// so the source refuses a connection it is never asked for.
import { postgresDriver } from '@jarenjs/db/postgres';

export default postgresDriver({ connect() { throw new Error('render opens no connection'); } }, { schema: 'jaren_earlier_release' });
