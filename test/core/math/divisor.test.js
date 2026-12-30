//@ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gcd, lcm } from '@jarenjs/core/math';

describe('gcd and lcm', () => {
  it('answer in the kind of number they are given', () => {
    assert.equal(gcd(12, 18), 6);
    assert.equal(gcd(12n, 18n), 6n);
    assert.equal(lcm(4, 6), 12);
    assert.equal(lcm(4n, 6n), 12n);
  });

  it('take zero, either order and a negative operand', () => {
    assert.equal(gcd(0, 5), 5);
    assert.equal(gcd(5, 0), 5);
    assert.equal(gcd(0, 0), 0);
    assert.equal(gcd(18, 12), gcd(12, 18));
    assert.equal(gcd(-12, 18), 6);
    assert.equal(gcd(12, -18), 6);
    assert.equal(gcd(-12n, 18n), 6n);
  });

  it('divide before they multiply, so an exact answer stays exact', () => {
    const large = 2 ** 52;
    assert.equal(lcm(large, large), large);
    assert.equal(lcm(400 * 86400000, 7 * 86400000), 2800 * 86400000);
  });

  it('hold what defines them over a range of pairs', () => {
    for (let a = 1; a <= 40; a++) {
      for (let b = 1; b <= 40; b++) {
        const divisor = gcd(a, b);
        assert.equal(a % divisor, 0);
        assert.equal(b % divisor, 0);
        assert.equal(gcd(a / divisor, b / divisor), 1);
        assert.equal(divisor * lcm(a, b), a * b);
        assert.equal(gcd(BigInt(a), BigInt(b)), BigInt(divisor));
      }
    }
  });
});
