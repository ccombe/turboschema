/**
 * Public entry point for @turboschema/typia.
 *
 * Provides Typia-compatible TypeScript type tags and validation/stringify stubs.
 * At build time, @turboschema/vite, @turboschema/esbuild, @turboschema/bun,
 * or @turboschema/rollup compiles every call site (whether imported from "typia",
 * "@turboschema/typia", or "turboschema/typia") straight from TypeScript types into
 * zero-eval, zero-dependency JS.
 */

import { TurboSchemaError, TypiaOptError } from "@turboschema/runtime";

export { TurboSchemaError, TypiaOptError };

export interface IValidationError {
  readonly path: string;
  readonly expected: string;
  readonly value: unknown;
}

export type IValidation<T = unknown> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly data: unknown; readonly errors: IValidationError[] };

export namespace tags {
  export type TagBase<Props extends { target: string; kind: string; value: unknown }> = {
    "typia.tag"?: Props;
  };

  export type Type<
    Value extends
      | "int8"
      | "uint8"
      | "int16"
      | "uint16"
      | "int32"
      | "uint32"
      | "int64"
      | "uint64"
      | "float"
      | "double",
  > = TagBase<{
    target: Value extends "int64" | "uint64" ? "bigint" | "number" : "number";
    kind: "type";
    value: Value;
    validate: string;
  }>;

  export type Format<
    Value extends
      | "byte"
      | "password"
      | "regex"
      | "uuid"
      | "email"
      | "hostname"
      | "idn-email"
      | "idn-hostname"
      | "iri"
      | "iri-reference"
      | "ipv4"
      | "ipv6"
      | "uri"
      | "uri-reference"
      | "uri-template"
      | "url"
      | "date-time"
      | "date"
      | "time"
      | "duration"
      | "json-pointer"
      | "relative-json-pointer",
  > = TagBase<{
    target: "string";
    kind: "format";
    value: Value;
    validate: string;
  }>;

  export type Pattern<Value extends string> = TagBase<{
    target: "string";
    kind: "pattern";
    value: Value;
    validate: string;
  }>;

  export type MinLength<Value extends number> = TagBase<{
    target: "string";
    kind: "minLength";
    value: Value;
    validate: string;
  }>;

  export type MaxLength<Value extends number> = TagBase<{
    target: "string";
    kind: "maxLength";
    value: Value;
    validate: string;
  }>;

  export type Minimum<Value extends number | bigint> = TagBase<{
    target: Value extends bigint ? "bigint" : "number";
    kind: "minimum";
    value: Value;
    validate: string;
  }>;

  export type Maximum<Value extends number | bigint> = TagBase<{
    target: Value extends bigint ? "bigint" : "number";
    kind: "maximum";
    value: Value;
    validate: string;
  }>;

  export type ExclusiveMinimum<Value extends number | bigint> = TagBase<{
    target: Value extends bigint ? "bigint" : "number";
    kind: "exclusiveMinimum";
    value: Value;
    validate: string;
  }>;

  export type ExclusiveMaximum<Value extends number | bigint> = TagBase<{
    target: Value extends bigint ? "bigint" : "number";
    kind: "exclusiveMaximum";
    value: Value;
    validate: string;
  }>;

  export type MultipleOf<Value extends number | bigint> = TagBase<{
    target: Value extends bigint ? "bigint" : "number";
    kind: "multipleOf";
    value: Value;
    validate: string;
  }>;

  export type MinItems<Value extends number> = TagBase<{
    target: "array";
    kind: "minItems";
    value: Value;
    validate: string;
  }>;

  export type MaxItems<Value extends number> = TagBase<{
    target: "array";
    kind: "maxItems";
    value: Value;
    validate: string;
  }>;

  export type Default<Value extends boolean | bigint | number | string | readonly unknown[]> =
    TagBase<{
      target: "boolean" | "bigint" | "number" | "string" | "array";
      kind: "default";
      value: Value;
    }>;

  export type Example<Value extends unknown> = TagBase<{
    target: "boolean" | "bigint" | "number" | "string" | "array" | "object";
    kind: "example";
    value: Value;
  }>;
}

function uncompiled(fnName: string): never {
  throw new TurboSchemaError(
    "$",
    `@turboschema/typia.${fnName}() requires a @turboschema/* build plugin (vite, esbuild, bun, or rollup)`,
  );
}

export function assert<T>(_input: unknown): T {
  return uncompiled("assert");
}

function isTypeGuard<T>(_input: unknown): _input is T {
  return uncompiled("is");
}

function isEqualsGuard<T>(_input: unknown): _input is T {
  return uncompiled("equals");
}

export const is: <T>(input: unknown) => input is T = isTypeGuard;

export function validate<T>(_input: unknown): IValidation<T> {
  return uncompiled("validate");
}

export function assertEquals<T>(_input: unknown): T {
  return uncompiled("assertEquals");
}

export const equals: <T>(input: unknown) => input is T = isEqualsGuard;

export function validateEquals<T>(_input: unknown): IValidation<T> {
  return uncompiled("validateEquals");
}

export function createAssert<T>(): (input: unknown) => T {
  return uncompiled("createAssert");
}

export function createIs<T>(): (input: unknown) => input is T {
  return uncompiled("createIs");
}

export function createValidate<T>(): (input: unknown) => IValidation<T> {
  return uncompiled("createValidate");
}

export function createAssertEquals<T>(): (input: unknown) => T {
  return uncompiled("createAssertEquals");
}

export function createEquals<T>(): (input: unknown) => input is T {
  return uncompiled("createEquals");
}

export function createValidateEquals<T>(): (input: unknown) => IValidation<T> {
  return uncompiled("createValidateEquals");
}

export const json = {
  assertParse<T>(_input: string): T {
    return uncompiled("json.assertParse");
  },
  isParse<T>(_input: string): T | null {
    return uncompiled("json.isParse");
  },
  validateParse<T>(_input: string): IValidation<T> {
    return uncompiled("json.validateParse");
  },
  stringify<T>(_input: T): string {
    return uncompiled("json.stringify");
  },
  createAssertParse<T>(): (input: string) => T {
    return uncompiled("json.createAssertParse");
  },
  createIsParse<T>(): (input: string) => T | null {
    return uncompiled("json.createIsParse");
  },
  createValidateParse<T>(): (input: string) => IValidation<T> {
    return uncompiled("json.createValidateParse");
  },
  createStringify<T>(): (input: T) => string {
    return uncompiled("json.createStringify");
  },
} as const;

const typiaOpt = {
  assert,
  is,
  validate,
  assertEquals,
  equals,
  validateEquals,
  createAssert,
  createIs,
  createValidate,
  createAssertEquals,
  createEquals,
  createValidateEquals,
  json,
} as const;

export default typiaOpt;
