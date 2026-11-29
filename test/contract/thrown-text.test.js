import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileContract } from '@jarenjs/contract';
import { openPortClient } from '@jarenjs/contract/port';
import { thrownText } from '../../packages/contract/src/runtime.js';

const contract = compileContract(JSON.parse(readFileSync(new URL('./fixtures/shop.contract.json', import.meta.url), 'utf8')));

test('a thrown value reads as its message, its string form, or its type', () => {
  assert.equal(thrownText(new Error('boom')), 'boom');
  assert.equal(thrownText('plain'), 'plain');
  assert.equal(thrownText(Object.create(null)), 'object');
});

test('a runtime uuid that throws a null-prototype object is still refused as JC1008', () => {
  const { port1 } = new MessageChannel();
  try {
    assert.throws(() => openPortClient(contract, { channel: port1, runtime: { uuid() { throw Object.create(null); } } }),
      (error) => error.code === 'JC1008' && error.message.includes('uuid() threw (object)'));
  }
  finally { port1.close(); }
});
