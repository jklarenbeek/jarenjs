//@ts-check
/**
 * @file The collection contract's table example runs as written: its first code block under
 * "Tables" is executed with each `expression; // value` line asserted as an exact value.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as collection from '@jarenjs/collection';
import * as range from '@jarenjs/core/range';

it('the table example in COLLECTION.md answers what its comments say', async () => {
  const text = readFileSync(new URL('../../components/collection/docs/COLLECTION.md', import.meta.url), 'utf8');
  const section = text.slice(text.indexOf('## Tables'));
  const fence = section.slice(section.indexOf('```js\n') + 6, section.indexOf('\n```', section.indexOf('```js\n')));
  let asserted = 0;
  const body = fence.split('\n').filter((line) => !line.startsWith('import ')).map((line) => {
    const match = /^(.*?);\s*\/\/ (.+)$/.exec(line);
    if (!match) return line;
    asserted++;
    return `assert.deepEqual(JSON.parse(JSON.stringify(${match[1]})), ${match[2]});`;
  }).join('\n');
  const run = new (Object.getPrototypeOf(async () => {}).constructor)('assert', 'createCollection', 'createArrayRangeProvider', 'arrangementSpec', body);
  await run(assert, collection.createCollection, range.createArrayRangeProvider, range.arrangementSpec);
  assert.equal(asserted, 4);
});
