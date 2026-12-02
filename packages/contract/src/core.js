//@ts-check
/**
 * @file `@jarenjs/contract` without the query vocabulary: the same
 * `compileContract`, whose schemas compile through `@jarenjs/validate/core`,
 * so a bundle that compiles contracts whose schemas spell no `$query` holds no
 * query engine. A `$query` in such a contract refuses where it is spelled
 * (`JK0018`); pass `options.validator`, a `JarenValidator` of
 * `@jarenjs/validate`, to compile one here. The error classes, the `JC` code
 * table and the messages are the bindings `@jarenjs/contract` exports;
 * `lintContract` stays there.
 */

export { compileContract } from './compile.js';
export { CONTRACT_GRAMMARS } from './grammars.js';
export {
  ContractCompileError, ContractRuntimeError, ContractHostError,
  ContractFailure, isContractFailure, CONTRACT_CODES,
} from './errors.js';
export { contractMessagesEn, contractCatalogEn } from './messages.js';

/**
 * @typedef {string} Continuation - Bounded wire string; authentication belongs to the optional Node host adapter.
 * @typedef {import('./compile.js').Contract} Contract
 * @typedef {import('./compile.js').CompiledOperation} CompiledOperation
 * @typedef {import('./compile.js').CompiledHttp} CompiledHttp
 * @typedef {import('./compile.js').CompiledPolicy} CompiledPolicy
 * @typedef {import('./compile.js').CompiledInput} CompiledInput
 * @typedef {import('./compile.js').CompiledOutput} CompiledOutput
 * @typedef {import('./compile.js').CompiledErrorDecl} CompiledErrorDecl
 * @typedef {import('./compile.js').InputTransport} InputTransport
 * @typedef {import('./compile.js').CompileContractOptions} CompileContractOptions
 * @typedef {import('./describe.js').ContractDescription} ContractDescription
 * @typedef {import('./describe.js').OperationDescription} OperationDescription
 * @typedef {import('./errors.js').ContractFailureValue} ContractFailureValue
 */
