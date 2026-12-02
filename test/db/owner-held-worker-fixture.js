//@ts-check
/**
 * @file A worker thread that opens namespace `b` of the file it is given
 * under a host-held owner, writes one document and one job, reads them
 * back, closes, and posts what it read (or the refusal's code and message).
 */
import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';

const model = { $model: '0.1', collections: { notes: { schema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } }, key: '/id' } } };

try {
  const store = await openStore(model, { driver: nodeDriver(), path: workerData.path, namespace: 'b', jobs: true,
    owner: { held: true, id: workerData.id } });
  try {
    await store.collection('notes').insert({ id: 'from-worker' });
    await store.jobs.enqueue('mail', null, { id: 'worker-job' });
    parentPort?.postMessage({ owner: store.capabilities.owner, rows: await store.collection('notes').execute([{ $for: { it: '$[*]' }, $return: '$it.id' }]),
      job: (await store.jobs.get('worker-job'))?.id ?? null });
  }
  finally { await store.close(); }
}
catch (error) {
  parentPort?.postMessage({ code: /** @type {any} */ (error).code ?? null, message: String(/** @type {any} */ (error).message) });
}
