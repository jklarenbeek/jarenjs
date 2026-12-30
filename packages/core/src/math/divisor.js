//@ts-check
/**
 * @file The greatest common divisor and the least common multiple of whole
 * numbers, over doubles or over bigints: the operands decide, and both are of
 * one kind.
 */

/**
 * The greatest common divisor of two whole numbers, never negative;
 * `gcd(0, 0)` is 0. A fraction or a number past 2^53 has no exact answer
 * here: give bigints for those sizes.
 * @template {number | bigint} T
 * @param {T} a
 * @param {T} b - the same kind as `a`
 * @returns {T extends bigint ? bigint : number}
 * @example
 * gcd(12, 18);     // 6
 * gcd(-12n, 18n);  // 6n
 */
export function gcd(a, b) {
  let x = /** @type {any} */ (a);
  let y = /** @type {any} */ (b);
  while (y) [x, y] = [y, x % y];
  return x < 0 ? /** @type {any} */ (-x) : x;
}

/**
 * The least common multiple of two whole numbers other than 0. It divides
 * before it multiplies, so a product of doubles stays exact as long as the
 * answer is.
 * @template {number | bigint} T
 * @param {T} a
 * @param {T} b - the same kind as `a`
 * @returns {T extends bigint ? bigint : number}
 * @example
 * lcm(4, 6);  // 12
 */
export function lcm(a, b) {
  return /** @type {any} */ ((/** @type {any} */ (a) / /** @type {any} */ (gcd(a, b))) * /** @type {any} */ (b));
}
