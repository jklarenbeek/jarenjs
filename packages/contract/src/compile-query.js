//@ts-check
/**
 * @file `compileContract` with the validator that compiles `$query`: the
 * compiler of `./compile.js`, whose schemas compile through the core
 * validator, handed `@jarenjs/validate`'s `JarenValidator` as the class it
 * builds its validator and its default checks from. This is the compiler
 * `@jarenjs/contract` exports; `@jarenjs/contract/core` exports the core one,
 * so a bundle whose contracts spell no `$query` holds no query engine. This
 * one also builds each operation's HTTP coercion as it compiles, which the
 * core one leaves to the HTTP server, so a bundle that never serves HTTP
 * holds no normalizer.
 */
import { JarenValidator } from '@jarenjs/validate';
import { compileNormalizer } from '@jarenjs/validate/normalize/core';
import { compileContract as compileWithCore } from './compile.js';

/**
 * Compile a `$contract` document, its schemas through a validator that also
 * compiles `$query` unless `options.validator` names another.
 * @param {unknown} doc - the contract document
 * @param {import('./compile.js').CompileContractOptions} [options]
 * @returns {import('./compile.js').Contract}
 * @throws {import('./errors.js').ContractCompileError} when the document violates the format
 */
export function compileContract(doc, options = {}) {
  return compileWithCore(doc, options, JarenValidator, compileNormalizer);
}
