/**
 * Aggressive randomized differential fuzzer for @turboschema/typia:
 *  - Random TypeScript type generator (depth <= 3) covering primitives, literals,
 *    enums, template literals, typia.tags.* (Type, Format, Pattern, MinLength,
 *    MaxLength, Minimum, Maximum, ExclusiveMinimum, ExclusiveMaximum, MultipleOf,
 *    MinItems, MaxItems, metadata tags), interfaces/object types (required/optional,
 *    readonly, intersections, Pick/Omit/Partial/Required/Record, index signatures),
 *    arrays, tuples (fixed/optional/rest/readonly), unions & discriminated unions,
 *    Date, Set, Map, and recursive types.
 *  - Independent reference semantic oracle wired directly to official `typia@15.5.0`
 *    runtime predicates (`_isFormat*`, `_isType*`, `_isMultipleOf`, `_stringLengthGte`,
 *    `_stringLengthLte`) — zero shared code with turboschema.
 *  - Differential verification across is<T>, assert<T>, validate<T>, equals<T>,
 *    assertEquals<T>, validateEquals<T>, json.assertParse<T>, json.isParse<T>,
 *    json.validateParse<T>, json.stringify<T> vs JSON.stringify, plus real
 *    esbuild bundling (`turboschemaEsbuild()`) asserting 0 typia runtime bytes and
 *    0 eval / new Function.
 */

import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import fc from "fast-check";
import ts from "typescript";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import type { IValidation, IValidationError } from "@turboschema/typia";
import {
  createTypiaProgram,
  extractTypeFromSource,
  extractTypeIR,
} from "@turboschema/typia/extractor";
import {
  WEIRD_STRINGS,
  cloneInput,
  compareOutputs,
  createAdversarialInputs,
  mutateDeep,
  previewInput,
  tryJsonStringify,
  type FuzzFailure,
} from "./lib.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;

/* Load official typia@15.5.0 internal runtime predicates dynamically from package root */

const requireFromHere = createRequire(import.meta.url);
const TYPIA_ROOT = dirname(requireFromHere.resolve("typia/package.json"));

function loadStringPred(name: string): (s: string) => boolean {
  const mod: unknown = requireFromHere(join(TYPIA_ROOT, "lib", "internal", `${name}.js`));
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : null;
  if (typeof fn !== "function") throw new Error(`missing official typia predicate ${name}`);
  return (s: string): boolean => Boolean(fn(s));
}

function loadNumberPred(name: string): (n: number) => boolean {
  const mod: unknown = requireFromHere(join(TYPIA_ROOT, "lib", "internal", `${name}.js`));
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : null;
  if (typeof fn !== "function") throw new Error(`missing official typia predicate ${name}`);
  return (n: number): boolean => Boolean(fn(n));
}

function loadBigIntPred(name: string): (b: bigint) => boolean {
  const mod: unknown = requireFromHere(join(TYPIA_ROOT, "lib", "internal", `${name}.js`));
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : null;
  if (typeof fn !== "function") throw new Error(`missing official typia predicate ${name}`);
  return (b: bigint): boolean => Boolean(fn(b));
}

function loadStrLenPred(name: string): (s: string, len: number) => boolean {
  const mod: unknown = requireFromHere(join(TYPIA_ROOT, "lib", "internal", `${name}.js`));
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : null;
  if (typeof fn !== "function") throw new Error(`missing official typia predicate ${name}`);
  return (s: string, len: number): boolean => Boolean(fn(s, len));
}

function loadMultipleOfPred(): (val: number, mult: number) => boolean {
  const mod: unknown = requireFromHere(join(TYPIA_ROOT, "lib", "internal", "_isMultipleOf.js"));
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "_isMultipleOf") : null;
  if (typeof fn !== "function") throw new Error("missing official typia _isMultipleOf");
  return (val: number, mult: number): boolean => Boolean(fn(val, mult));
}

const _stringLengthGte = loadStrLenPred("_stringLengthGte");
const _stringLengthLte = loadStrLenPred("_stringLengthLte");
const _isMultipleOf = loadMultipleOfPred();
const _isTypeInt64Bigint = loadBigIntPred("_isTypeInt64Bigint");
const _isTypeUint64Bigint = loadBigIntPred("_isTypeUint64Bigint");

type FormatName =
  | "uuid"
  | "email"
  | "url"
  | "ipv4"
  | "ipv6"
  | "date"
  | "date-time"
  | "time"
  | "byte"
  | "hostname"
  | "duration"
  | "uri"
  | "uri-reference"
  | "uri-template"
  | "iri"
  | "iri-reference"
  | "idn-email"
  | "idn-hostname"
  | "json-pointer"
  | "relative-json-pointer"
  | "password"
  | "regex";

const OFFICIAL_FORMAT_PREDICATES: Record<FormatName, (s: string) => boolean> = {
  uuid: loadStringPred("_isFormatUuid"),
  email: loadStringPred("_isFormatEmail"),
  url: loadStringPred("_isFormatUrl"),
  ipv4: loadStringPred("_isFormatIpv4"),
  ipv6: loadStringPred("_isFormatIpv6"),
  date: loadStringPred("_isFormatDate"),
  "date-time": loadStringPred("_isFormatDateTime"),
  time: loadStringPred("_isFormatTime"),
  byte: loadStringPred("_isFormatByte"),
  hostname: loadStringPred("_isFormatHostname"),
  duration: loadStringPred("_isFormatDuration"),
  uri: loadStringPred("_isFormatUri"),
  "uri-reference": loadStringPred("_isFormatUriReference"),
  "uri-template": loadStringPred("_isFormatUriTemplate"),
  iri: loadStringPred("_isFormatIri"),
  "iri-reference": loadStringPred("_isFormatIriReference"),
  "idn-email": loadStringPred("_isFormatIdnEmail"),
  "idn-hostname": loadStringPred("_isFormatIdnHostname"),
  "json-pointer": loadStringPred("_isFormatJsonPointer"),
  "relative-json-pointer": loadStringPred("_isFormatRelativeJsonPointer"),
  password: loadStringPred("_isFormatPassword"),
  regex: loadStringPred("_isFormatRegex"),
};

type NumberTypeTag =
  | "int8"
  | "uint8"
  | "int16"
  | "uint16"
  | "int32"
  | "uint32"
  | "int64"
  | "uint64"
  | "float"
  | "double";

const OFFICIAL_NUMBER_TYPE_PREDICATES: Record<NumberTypeTag, (n: number) => boolean> = {
  int8: loadNumberPred("_isTypeInt8"),
  uint8: loadNumberPred("_isTypeUint8"),
  int16: loadNumberPred("_isTypeInt16"),
  uint16: loadNumberPred("_isTypeUint16"),
  int32: loadNumberPred("_isTypeInt32"),
  uint32: loadNumberPred("_isTypeUint32"),
  int64: loadNumberPred("_isTypeInt64"),
  uint64: loadNumberPred("_isTypeUint64"),
  float: loadNumberPred("_isTypeFloat"),
  double: (n: number) => Number.isFinite(n),
};

const FORMAT_SAMPLES: Record<FormatName, ReadonlyArray<string>> = {
  uuid: ["550e8400-e29b-41d4-a716-446655440000", "urn:uuid:550e8400-e29b-41d4-a716-446655440000", "550e8400-e29b-41d4-a716-44665544000g", "not-a-uuid", ""],
  email: ["user@example.com", "a.b+c@sub.example.co.uk", "USER@EXAMPLE.COM", "bad@", "@bad.com", "user@localhost", ""],
  url: ["https://example.com", "http://example.com:8080/a/b?c=1#d", "ftp://files.example.org/pub", "https://8.8.8.8/dns", "http://127.0.0.1/local", "http://192.168.1.1/priv", "http://localhost:3000", "mailto:a@b.com", ""],
  ipv4: ["0.0.0.0", "127.0.0.1", "255.255.255.255", "192.168.01.1", "256.0.0.1", "1.2.3", "::1", ""],
  ipv6: ["::1", "2001:db8::1", "fe80::1ff:fe23:4567:890a", "::ffff:192.0.2.128", "2001:db8:::1", "2001:db8::1%eth0", "127.0.0.1", ""],
  date: ["2024-02-29", "2000-02-29", "0000-02-29", "1900-02-29", "2023-02-29", "2024-04-31", "2024-12-31", "2024-13-01", ""],
  "date-time": ["2024-02-29T12:30:45Z", "2024-02-29t12:30:45.123+09:00", "2016-12-31T23:59:60Z", "2016-06-30T23:59:60Z", "2017-01-01T00:59:60+01:00", "2024-03-15T12:00:60Z", "2023-02-29T12:00:00Z", "2024-02-29T12:30:45", ""],
  time: ["00:00:00Z", "23:59:59.999+05:30", "12:30:00-04:00", "23:59:60Z", "00:59:60+01:00", "22:59:60-01:00", "12:00:60Z", "24:00:00Z", ""],
  byte: ["", "dGVzdA==", "YWJj", "YQ==", "YWI=", "abc", "dGVzdA=", "dGVz\ndA==", "not!base64"],
  hostname: ["example.com", "localhost", "a-b.c.d.", "-bad.com", "bad_.com", "a..b", ""],
  duration: ["P1Y2M3DT4H5M6S", "PT30M", "P2W", "P", "PT", "P1.5D", "-P1D", ""],
  uri: ["https://example.com/a?b=1#c", "urn:isbn:0451450523", "urn:", "/relative/path", "not a uri", ""],
  "uri-reference": ["https://example.com/a", "/relative/path", "a/b?c=1", "", "bad uri with space"],
  "uri-template": ["https://example.com/{id}", "/users/{+path}{?x,y}", "/bad/{123}", "/bad/{unclosed", ""],
  iri: ["https://bücher.example/straße", "http://example.com/a%20b", "http://example.com/a%ZZ", "/rel", ""],
  "iri-reference": ["https://bücher.example/straße", "./a:b", "a:b", "bad path", "1bad:x", ""],
  "idn-email": ["user@example.com", "üser@bücher.example", '"quoted"@example.com', "bad@x", ""],
  "idn-hostname": ["bücher.example", "example.com", "-bad.example", "a..b", ""],
  "json-pointer": ["", "/foo/0", "/a~1b/c~0d", "/bad~2", "no-leading-slash"],
  "relative-json-pointer": ["0", "0#", "1/foo/0", "01/a", "-1/a", "#"],
  password: ["", "secret123", "😀", "anything"],
  regex: ["^[a-z]+$", "\\d{2,4}", "", "[unclosed", "(bad"],
};

const CORE_FORMATS: ReadonlyArray<FormatName> = [
  "uuid",
  "email",
  "url",
  "ipv4",
  "ipv6",
  "date",
  "date-time",
  "time",
  "byte",
];

const EXTRA_FORMATS: ReadonlyArray<FormatName> = [
  "hostname",
  "duration",
  "uri",
  "uri-reference",
  "uri-template",
  "iri",
  "iri-reference",
  "idn-email",
  "idn-hostname",
  "json-pointer",
  "relative-json-pointer",
  "password",
  "regex",
];

let typiaSeq = 0;
let declIdSeq = 0;

function nextId(prefix: string): string {
  return `${prefix}_${++declIdSeq}`;
}

export interface TypiaTypeCase {
  readonly description: string;
  readonly declarations: string;
  readonly typeExpr: string;
  readonly oracle: (input: unknown, strict: boolean, rejectDateAsObj?: boolean) => boolean;
  readonly sampleArb: fc.Arbitrary<unknown>;
}

interface CompiledTypiaValidator {
  parse(input: unknown): unknown;
  safeParse(input: unknown): IValidation<unknown>;
  is(input: unknown): boolean;
}

interface CompiledTypiaJsonValidator {
  parse(json: string): unknown;
  safeParse(json: string): IValidation<unknown>;
  isParse(json: string): unknown;
}

function isTypiaValidator(v: unknown): v is CompiledTypiaValidator {
  return (
    typeof v === "object" &&
    v !== null &&
    "parse" in v &&
    typeof v.parse === "function" &&
    "safeParse" in v &&
    typeof v.safeParse === "function" &&
    "is" in v &&
    typeof v.is === "function"
  );
}

function isTypiaJsonValidator(v: unknown): v is CompiledTypiaJsonValidator {
  return (
    typeof v === "object" &&
    v !== null &&
    "parse" in v &&
    typeof v.parse === "function" &&
    "safeParse" in v &&
    typeof v.safeParse === "function" &&
    "isParse" in v &&
    typeof v.isParse === "function"
  );
}

function toValidationResult(res: unknown): IValidation<unknown> {
  if (typeof res !== "object" || res === null || !("success" in res) || !("data" in res)) {
    throw new Error("invalid IValidation result shape");
  }
  const successVal: unknown = Reflect.get(res, "success");
  const dataVal: unknown = Reflect.get(res, "data");
  if (successVal === true) {
    return { success: true, data: dataVal };
  }
  if (successVal === false) {
    const rawErrs: unknown = Reflect.get(res, "errors");
    if (!Array.isArray(rawErrs)) throw new Error("IValidation failure missing errors array");
    const errors: IValidationError[] = [];
    for (const item of rawErrs) {
      if (typeof item !== "object" || item === null) {
        throw new Error("IValidation error entry is not an object");
      }
      const p: unknown = Reflect.get(item, "path");
      const e: unknown = Reflect.get(item, "expected");
      const val: unknown = Reflect.get(item, "value");
      if (typeof p !== "string" || typeof e !== "string") {
        throw new Error("IValidation error entry missing path/expected strings");
      }
      errors.push({ path: p, expected: e, value: val });
    }
    return { success: false, data: dataVal, errors };
  }
  throw new Error("IValidation.success must be boolean");
}

async function loadTypiaModuleExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `typia-fuzz-${process.pid}-${++typiaSeq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    return mod.default;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

function isPlainObj(v: unknown, forStringify = false): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  if (forStringify) {
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) return false;
  }
  return true;
}

function escapePropKey(k: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
}

/* Leaf type generators (biased toward satisfiable tag ranges so stringify gets heavy coverage) */

function makeStringTypeArb(): fc.Arbitrary<TypiaTypeCase> {
  const plainString = fc
    .record({
      minLen: fc.option(fc.constantFrom(0, 1, 2, 3), { nil: undefined }),
      maxLen: fc.option(fc.constantFrom(2, 4, 8, 12), { nil: undefined }),
      pattern: fc.option(
        fc.constantFrom("^[a-z]+$", "^[a-z0-9_]{2,8}$", "foo|bar", "^[A-Z].*\\d$", "^[^\\s]+$"),
        { nil: undefined },
      ),
      withMetadata: fc.boolean(),
    })
    .map(({ minLen, maxLen, pattern, withMetadata }): TypiaTypeCase => {
      const parts: string[] = ["string"];
      if (minLen !== undefined) parts.push(`tags.MinLength<${minLen}>`);
      if (maxLen !== undefined) parts.push(`tags.MaxLength<${maxLen}>`);
      if (pattern !== undefined) parts.push(`tags.Pattern<${JSON.stringify(pattern)}>`);
      if (withMetadata) parts.push(`tags.Example<"abc">`);
      const typeExpr = parts.join(" & ");
      const compiledRe = pattern !== undefined ? new RegExp(pattern) : null;

      return {
        description: typeExpr,
        declarations: "",
        typeExpr,
        oracle: (v: unknown) => {
          if (typeof v !== "string") return false;
          if (minLen !== undefined && !_stringLengthGte(v, minLen)) return false;
          if (maxLen !== undefined && !_stringLengthLte(v, maxLen)) return false;
          if (compiledRe !== null && !compiledRe.test(v)) return false;
          return true;
        },
        sampleArb: fc.oneof(
          fc.string({ maxLength: 10 }),
          fc.constantFrom(
            "", "a", "ab", "abc", "foo", "bar", "A1", "a_1", "hello world",
            "🚀", "🚀🚀", "a🚀b", "🚀🚀🚀🚀", "🚀🚀🚀🚀🚀", "\ud800", "\ud800\ud800",
            ...WEIRD_STRINGS,
          ),
          fc.constantFrom<unknown>(123, null, undefined, true, []),
        ),
      };
    });

  const formattedString = fc
    .record({
      fmt: fc.oneof(
        { weight: 3, arbitrary: fc.constantFrom(...CORE_FORMATS) },
        { weight: 1, arbitrary: fc.constantFrom(...EXTRA_FORMATS) },
      ),
      minLen: fc.option(fc.constantFrom(1, 4), { nil: undefined }),
      maxLen: fc.option(fc.constantFrom(32, 64), { nil: undefined }),
    })
    .map(({ fmt, minLen, maxLen }): TypiaTypeCase => {
      const parts = ["string", `tags.Format<${JSON.stringify(fmt)}>`];
      if (minLen !== undefined) parts.push(`tags.MinLength<${minLen}>`);
      if (maxLen !== undefined) parts.push(`tags.MaxLength<${maxLen}>`);
      const typeExpr = parts.join(" & ");
      const fmtPred = OFFICIAL_FORMAT_PREDICATES[fmt];
      const samples = FORMAT_SAMPLES[fmt];

      return {
        description: typeExpr,
        declarations: "",
        typeExpr,
        oracle: (v: unknown) => {
          if (typeof v !== "string") return false;
          if (!fmtPred(v)) return false;
          if (minLen !== undefined && !_stringLengthGte(v, minLen)) return false;
          if (maxLen !== undefined && !_stringLengthLte(v, maxLen)) return false;
          return true;
        },
        sampleArb: fc.oneof(
          fc.constantFrom(...samples),
          fc.string({ maxLength: 20 }),
          fc.constantFrom<unknown>(null, undefined, 42),
        ),
      };
    });

  const templateLit = fc
    .constantFrom<{ expr: string; re: RegExp; samples: ReadonlyArray<string> }>(
      { expr: "`usr_${string}`", re: /^usr_[\s\S]*$/, samples: ["usr_", "usr_123", "usr_a\nb", "admin_1", ""] },
      { expr: "`id_${number}`", re: /^id_-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/, samples: ["id_0", "id_42", "id_-3.14", "id_1e5", "id_abc", ""] },
      { expr: "`${\"a\" | \"b\"}_${boolean}`", re: /^(?:a|b)_(?:true|false)$/, samples: ["a_true", "b_false", "a_false", "c_true", ""] },
    )
    .map(({ expr, re, samples }): TypiaTypeCase => ({
      description: expr,
      declarations: "",
      typeExpr: expr,
      oracle: (v: unknown) => typeof v === "string" && re.test(v),
      sampleArb: fc.oneof(fc.constantFrom(...samples), fc.constantFrom<unknown>(1, null, undefined)),
    }));

  return fc.oneof(
    { weight: 4, arbitrary: plainString },
    { weight: 4, arbitrary: formattedString },
    { weight: 1, arbitrary: templateLit },
  );
}

function makeNumberTypeArb(): fc.Arbitrary<TypiaTypeCase> {
  return fc
    .record({
      numType: fc.option(
        fc.constantFrom<NumberTypeTag>(
          "int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "float", "double",
        ),
        { nil: undefined },
      ),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10.5), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(10, 100, 1000.5), fc.boolean()), { nil: undefined }),
      mult: fc.option(fc.constantFrom(1, 2, 5, 0.5, 0.25, 0.1, -2), { nil: undefined }),
    })
    .map(({ numType, min, max, mult }): TypiaTypeCase => {
      const parts: string[] = ["number"];
      if (numType !== undefined) parts.push(`tags.Type<${JSON.stringify(numType)}>`);
      if (min !== undefined) parts.push(min[1] ? `tags.Minimum<${min[0]}>` : `tags.ExclusiveMinimum<${min[0]}>`);
      if (max !== undefined) parts.push(max[1] ? `tags.Maximum<${max[0]}>` : `tags.ExclusiveMaximum<${max[0]}>`);
      if (mult !== undefined) parts.push(`tags.MultipleOf<${mult}>`);
      const typeExpr = parts.join(" & ");

      return {
        description: typeExpr,
        declarations: "",
        typeExpr,
        oracle: (v: unknown) => {
          if (typeof v !== "number" || !Number.isFinite(v)) return false;
          if (numType !== undefined && !OFFICIAL_NUMBER_TYPE_PREDICATES[numType](v)) return false;
          if (min !== undefined && (min[1] ? v < min[0] : v <= min[0])) return false;
          if (max !== undefined && (max[1] ? v > max[0] : v >= max[0])) return false;
          if (mult !== undefined && !_isMultipleOf(v, mult)) return false;
          return true;
        },
        sampleArb: fc.oneof(
          fc.integer({ min: -130, max: 260 }),
          fc.double({ min: -130, max: 260, noNaN: false, noDefaultInfinity: false }),
          fc.constantFrom<unknown>(
            -0, 0, 0.1, 0.2, 0.25, 0.3, 0.5, 2, 5, 10, 10.5, 20, 100, 1000.5,
            -129, -128, 127, 128, 255, 256, -32769, 32768, 65536,
            -2147483649, -2147483648, 2147483647, 2147483648, 4294967295, 4294967296,
            -(2 ** 63), 2 ** 63, 2 ** 64,
            3.4028234663852886e38, 3.4028235e38, -3.4028235e38, 3.5e38, 6.4e-323, 1e-100,
            Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "42", null, undefined, true, 0n,
          ),
        ),
      };
    });
}

function makeBigIntTypeArb(): fc.Arbitrary<TypiaTypeCase> {
  return fc
    .record({
      biType: fc.option(fc.constantFrom<"int64" | "uint64">("int64", "uint64"), { nil: undefined }),
      min: fc.option(fc.tuple(fc.constantFrom(-10n, 0n, 5n), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(10n, 100n), fc.boolean()), { nil: undefined }),
      mult: fc.option(fc.constantFrom(2n, 5n), { nil: undefined }),
    })
    .map(({ biType, min, max, mult }): TypiaTypeCase => {
      const parts: string[] = ["bigint"];
      if (biType !== undefined) parts.push(`tags.Type<${JSON.stringify(biType)}>`);
      if (min !== undefined) parts.push(min[1] ? `tags.Minimum<${min[0]}n>` : `tags.ExclusiveMinimum<${min[0]}n>`);
      if (max !== undefined) parts.push(max[1] ? `tags.Maximum<${max[0]}n>` : `tags.ExclusiveMaximum<${max[0]}n>`);
      if (mult !== undefined) parts.push(`tags.MultipleOf<${mult}n>`);
      const typeExpr = parts.join(" & ");

      return {
        description: typeExpr,
        declarations: "",
        typeExpr,
        oracle: (v: unknown) => {
          if (typeof v !== "bigint") return false;
          if (biType === "int64" && !_isTypeInt64Bigint(v)) return false;
          if (biType === "uint64" && !_isTypeUint64Bigint(v)) return false;
          if (min !== undefined && (min[1] ? v < min[0] : v <= min[0])) return false;
          if (max !== undefined && (max[1] ? v > max[0] : v >= max[0])) return false;
          if (mult !== undefined && v % mult !== 0n) return false;
          return true;
        },
        sampleArb: fc.oneof(
          fc.bigInt({ min: -20n, max: 120n }),
          fc.constantFrom<unknown>(
            -9223372036854775809n, -9223372036854775808n, 9223372036854775807n,
            9223372036854775808n, 18446744073709551615n, 18446744073709551616n, 0, "0", null, undefined,
          ),
        ),
      };
    });
}

function makeLeafTypeArb(): fc.Arbitrary<TypiaTypeCase> {
  const simpleLeaves: ReadonlyArray<TypiaTypeCase> = [
    {
      description: "boolean",
      declarations: "",
      typeExpr: "boolean",
      oracle: (v) => typeof v === "boolean",
      sampleArb: fc.constantFrom<unknown>(true, false, 0, 1, "true", null, undefined),
    },
    {
      description: "null",
      declarations: "",
      typeExpr: "null",
      oracle: (v) => v === null,
      sampleArb: fc.constantFrom<unknown>(null, undefined, false, 0, ""),
    },
    {
      description: "undefined",
      declarations: "",
      typeExpr: "undefined",
      oracle: (v) => v === undefined,
      sampleArb: fc.constantFrom<unknown>(undefined, null, false, 0, ""),
    },
    {
      description: "Date",
      declarations: "",
      typeExpr: "Date",
      oracle: (v) => v instanceof Date && !Number.isNaN(v.getTime()),
      sampleArb: fc.constantFrom<unknown>(
        new Date("2024-02-29T12:00:00.000Z"), new Date(0), new Date("invalid"),
        "2024-02-29T12:00:00.000Z", 0, null, {},
      ),
    },
    {
      description: '"hello" | 42 | true',
      declarations: "",
      typeExpr: '"hello" | 42 | true',
      oracle: (v) => v === "hello" || v === 42 || v === true,
      sampleArb: fc.constantFrom<unknown>("hello", "world", 42, 43, true, false, null, undefined),
    },
    {
      description: "0 | 1.5 | -7",
      declarations: "",
      typeExpr: "0 | 1.5 | -7",
      oracle: (v) => v === 0 || v === 1.5 || v === -7,
      sampleArb: fc.constantFrom<unknown>(0, -0, 1.5, -7, 7, "0", null, Number.NaN),
    },
    {
      description: "0n | 42n | -3n",
      declarations: "",
      typeExpr: "0n | 42n | -3n",
      oracle: (v) => v === 0n || v === 42n || v === -3n,
      sampleArb: fc.constantFrom<unknown>(0n, 42n, -3n, 1n, 0, 42, null),
    },
  ];

  const enumArb: fc.Arbitrary<TypiaTypeCase> = fc
    .constantFrom<"str" | "num">("str", "num")
    .map((kind): TypiaTypeCase => {
      const name = nextId("Enum");
      if (kind === "str") {
        return {
          description: `enum ${name} (string)`,
          declarations: `enum ${name} { Alpha = "alpha", Beta = "beta", Gamma = "gamma" }`,
          typeExpr: name,
          oracle: (v) => v === "alpha" || v === "beta" || v === "gamma",
          sampleArb: fc.constantFrom<unknown>("alpha", "beta", "gamma", "Alpha", "other", 0, null),
        };
      }
      return {
        description: `enum ${name} (numeric)`,
        declarations: `enum ${name} { Zero = 0, One = 1, Ten = 10 }`,
        typeExpr: name,
        oracle: (v) => v === 0 || v === 1 || v === 10,
        sampleArb: fc.constantFrom<unknown>(0, -0, 1, 10, 2, "Zero", "0", null),
      };
    });

  return fc.oneof(
    { weight: 5, arbitrary: makeStringTypeArb() },
    { weight: 5, arbitrary: makeNumberTypeArb() },
    { weight: 2, arbitrary: makeBigIntTypeArb() },
    { weight: 3, arbitrary: fc.constantFrom(...simpleLeaves) },
    { weight: 2, arbitrary: enumArb },
  );
}

/* Composite & recursive type generator (depth <= 3) */

interface PropDef {
  readonly key: string;
  readonly optional: boolean;
  readonly readonlyProp: boolean;
  readonly child: TypiaTypeCase;
}

function makeObjectOracle(
  props: ReadonlyArray<PropDef>,
  indexValOracle: ((v: unknown, strict: boolean, rejectDate?: boolean) => boolean) | null,
): (input: unknown, strict: boolean, rejectDate?: boolean) => boolean {
  const knownKeys = new Set(props.map((p) => p.key));
  return (input: unknown, strict: boolean, rejectDate = false): boolean => {
    if (!isPlainObj(input, rejectDate)) return false;
    for (const p of props) {
      if (rejectDate && Object.hasOwn(input, p.key) && !Object.prototype.propertyIsEnumerable.call(input, p.key)) {
        return false;
      }
      const val = Reflect.get(input, p.key);
      if (p.optional) {
        if (val !== undefined && !p.child.oracle(val, strict, rejectDate)) return false;
      } else if (!p.child.oracle(val, strict, rejectDate)) {
        return false;
      }
    }
    if (indexValOracle !== null) {
      for (const k of Object.keys(input)) {
        if (knownKeys.has(k)) continue;
        if (!indexValOracle(Reflect.get(input, k), strict, rejectDate)) return false;
      }
      return true;
    }
    if (strict) {
      for (const k of Object.keys(input)) {
        if (!knownKeys.has(k)) return false;
      }
    }
    return true;
  };
}

function makeObjectSampleArb(
  props: ReadonlyArray<PropDef>,
  indexValArb: fc.Arbitrary<unknown> | null,
): fc.Arbitrary<unknown> {
  const recShape: Record<string, fc.Arbitrary<unknown>> = {};
  const requiredKeys: string[] = [];
  for (const p of props) {
    recShape[p.key] = p.optional ? fc.oneof(p.child.sampleArb, fc.constant(undefined)) : p.child.sampleArb;
    if (!p.optional) requiredKeys.push(p.key);
  }
  const baseObj =
    props.length === 0 ? fc.constant<Record<string, unknown>>({}) : fc.record(recShape, { requiredKeys });
  const withExtra = baseObj.map((o) => ({ ...o, __extra_fuzz: 123 }));
  const withUndefExtra = baseObj.map((o) => ({ ...o, __extra_undef: undefined }));
  const withIndexExtra =
    indexValArb !== null ? fc.tuple(baseObj, indexValArb).map(([o, ev]) => ({ ...o, dynKey: ev })) : withExtra;

  return fc.oneof(
    { weight: 5, arbitrary: baseObj },
    { weight: 2, arbitrary: withExtra },
    { weight: 1, arbitrary: withUndefExtra },
    { weight: 1, arbitrary: withIndexExtra },
    { weight: 1, arbitrary: fc.constantFrom<unknown>(null, undefined, [], "obj", 42) },
  );
}

const PROP_KEY_POOL: ReadonlyArray<string> = ["a", "b", "c", "d", "id", "name", "count", "k-dash", "0", "toString"];

function makeTypeArb(depth: number): fc.Arbitrary<TypiaTypeCase> {
  if (depth <= 0) return makeLeafTypeArb();
  const childArb = makeTypeArb(depth - 1);

  const objectArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({
      keys: fc.uniqueArray(fc.constantFrom(...PROP_KEY_POOL), { minLength: 1, maxLength: 4 }),
      variant: fc.constantFrom<
        "plain" | "readonly" | "partial" | "required" | "pick" | "omit" | "intersection" | "indexSig"
      >("plain", "readonly", "partial", "required", "pick", "omit", "intersection", "indexSig"),
    })
    .chain(({ keys, variant }) =>
      fc
        .tuple(
          ...keys.map((key) =>
            fc.record({
              key: fc.constant(key),
              optional: fc.boolean(),
              readonlyProp: fc.boolean(),
              child: childArb,
            }),
          ),
        )
        .map((props): TypiaTypeCase => {
          const decls = props.map((p) => p.child.declarations).filter(Boolean);
          const ifaceName = nextId("Obj");
          const members = props
            .map(
              (p) =>
                `  ${p.readonlyProp ? "readonly " : ""}${escapePropKey(p.key)}${p.optional ? "?" : ""}: ${p.child.typeExpr};`,
            )
            .join("\n");
          decls.push(`interface ${ifaceName} {\n${members}\n}`);

          if (variant === "readonly") {
            return {
              description: `Readonly<${ifaceName}>`,
              declarations: decls.join("\n"),
              typeExpr: `Readonly<${ifaceName}>`,
              oracle: makeObjectOracle(props, null),
              sampleArb: makeObjectSampleArb(props, null),
            };
          }
          if (variant === "partial") {
            const partialProps: PropDef[] = props.map((p) => ({ ...p, optional: true }));
            return {
              description: `Partial<${ifaceName}>`,
              declarations: decls.join("\n"),
              typeExpr: `Partial<${ifaceName}>`,
              oracle: makeObjectOracle(partialProps, null),
              sampleArb: makeObjectSampleArb(partialProps, null),
            };
          }
          if (variant === "required") {
            const reqProps: PropDef[] = props.map((p) =>
              !p.optional
                ? p
                : {
                    ...p,
                    optional: false,
                    child: {
                      ...p.child,
                      oracle: (v: unknown, strict: boolean, rejectDate?: boolean) =>
                        v !== undefined && p.child.oracle(v, strict, rejectDate),
                    },
                  },
            );
            return {
              description: `Required<${ifaceName}>`,
              declarations: decls.join("\n"),
              typeExpr: `Required<${ifaceName}>`,
              oracle: makeObjectOracle(reqProps, null),
              sampleArb: makeObjectSampleArb(reqProps, null),
            };
          }
          if (variant === "pick") {
            const picked = props.slice(0, Math.max(1, Math.ceil(props.length / 2)));
            const keyUnion = picked.map((p) => JSON.stringify(p.key)).join(" | ");
            return {
              description: `Pick<${ifaceName}, ${keyUnion}>`,
              declarations: decls.join("\n"),
              typeExpr: `Pick<${ifaceName}, ${keyUnion}>`,
              oracle: makeObjectOracle(picked, null),
              sampleArb: makeObjectSampleArb(picked, null),
            };
          }
          const lastProp = props[props.length - 1];
          if (variant === "omit" && props.length >= 2 && lastProp) {
            const kept = props.slice(0, props.length - 1);
            return {
              description: `Omit<${ifaceName}, ${JSON.stringify(lastProp.key)}>`,
              declarations: decls.join("\n"),
              typeExpr: `Omit<${ifaceName}, ${JSON.stringify(lastProp.key)}>`,
              oracle: makeObjectOracle(kept, null),
              sampleArb: makeObjectSampleArb(kept, null),
            };
          }
          if (variant === "intersection") {
            const extraName = nextId("Extra");
            decls.push(`interface ${extraName} { metaTag: string & tags.MinLength<1>; flag?: boolean; }`);
            const mergedProps: PropDef[] = [
              ...props,
              {
                key: "metaTag",
                optional: false,
                readonlyProp: false,
                child: {
                  description: "string & tags.MinLength<1>",
                  declarations: "",
                  typeExpr: "string & tags.MinLength<1>",
                  oracle: (v) => typeof v === "string" && _stringLengthGte(v, 1),
                  sampleArb: fc.constantFrom<unknown>("ok", "a", "", "🚀", 123),
                },
              },
              {
                key: "flag",
                optional: true,
                readonlyProp: false,
                child: {
                  description: "boolean",
                  declarations: "",
                  typeExpr: "boolean",
                  oracle: (v) => typeof v === "boolean",
                  sampleArb: fc.constantFrom<unknown>(true, false, "yes"),
                },
              },
            ];
            return {
              description: `${ifaceName} & ${extraName}`,
              declarations: decls.join("\n"),
              typeExpr: `${ifaceName} & ${extraName}`,
              oracle: makeObjectOracle(mergedProps, null),
              sampleArb: makeObjectSampleArb(mergedProps, null),
            };
          }
          if (variant === "indexSig") {
            const idxName = nextId("IdxObj");
            decls.push(`interface ${idxName} { id: string; [key: string]: string | number; }`);
            const idxProps: PropDef[] = [
              {
                key: "id",
                optional: false,
                readonlyProp: false,
                child: {
                  description: "string",
                  declarations: "",
                  typeExpr: "string",
                  oracle: (v) => typeof v === "string",
                  sampleArb: fc.constantFrom<unknown>("id1", "", 42),
                },
              },
            ];
            const idxOracle = (v: unknown): boolean =>
              typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
            return {
              description: idxName,
              declarations: decls.join("\n"),
              typeExpr: idxName,
              oracle: makeObjectOracle(idxProps, idxOracle),
              sampleArb: makeObjectSampleArb(idxProps, fc.constantFrom<unknown>("ok", 42, Number.NaN, true, null)),
            };
          }
          return {
            description: ifaceName,
            declarations: decls.join("\n"),
            typeExpr: ifaceName,
            oracle: makeObjectOracle(props, null),
            sampleArb: makeObjectSampleArb(props, null),
          };
        }),
    );

  const recordArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({
      keyMode: fc.constantFrom<"string" | "finite" | "number">("string", "finite", "number"),
      val: childArb,
    })
    .map(({ keyMode, val }): TypiaTypeCase => {
      if (keyMode === "finite") {
        const props: PropDef[] = (["x", "y"] as const).map((k) => ({
          key: k,
          optional: false,
          readonlyProp: false,
          child: val,
        }));
        return {
          description: `Record<"x" | "y", ${val.description}>`,
          declarations: val.declarations,
          typeExpr: `Record<"x" | "y", ${val.typeExpr}>`,
          oracle: makeObjectOracle(props, null),
          sampleArb: makeObjectSampleArb(props, null),
        };
      }
      if (keyMode === "number") {
        const numKeyRe = /^-?\d+(?:\.\d+)?$/;
        return {
          description: `Record<number, ${val.description}>`,
          declarations: val.declarations,
          typeExpr: `Record<number, ${val.typeExpr}>`,
          oracle: (input: unknown, strict: boolean, rejectDate = false) => {
            if (!isPlainObj(input, rejectDate)) return false;
            for (const k of Object.keys(input)) {
              if (!numKeyRe.test(k)) return false;
              if (!val.oracle(Reflect.get(input, k), strict, rejectDate)) return false;
            }
            return true;
          },
          sampleArb: fc.oneof(
            fc.dictionary(fc.constantFrom("0", "1", "-2", "3.5", "bad", ""), val.sampleArb, { maxKeys: 3 }),
            fc.constantFrom<unknown>({}, [], null),
          ),
        };
      }
      return {
        description: `Record<string, ${val.description}>`,
        declarations: val.declarations,
        typeExpr: `Record<string, ${val.typeExpr}>`,
        oracle: (input: unknown, strict: boolean, rejectDate = false) => {
          if (!isPlainObj(input, rejectDate)) return false;
          for (const k of Object.keys(input)) {
            if (!val.oracle(Reflect.get(input, k), strict, rejectDate)) return false;
          }
          return true;
        },
        sampleArb: fc.oneof(
          fc.dictionary(fc.constantFrom("a", "b", "", "k-1", "toString"), val.sampleArb, { maxKeys: 4 }),
          fc.constantFrom<unknown>({}, [], null, new Date()),
        ),
      };
    });

  const arrayArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({
      el: childArb,
      isReadonly: fc.boolean(),
      minItems: fc.option(fc.constantFrom(0, 1, 2), { nil: undefined }),
      maxItems: fc.option(fc.constantFrom(2, 4, 6), { nil: undefined }),
    })
    .map(({ el, isReadonly, minItems, maxItems }): TypiaTypeCase => {
      const base = isReadonly ? `(readonly (${el.typeExpr})[])` : `(${el.typeExpr})[]`;
      const parts = [base];
      if (minItems !== undefined) parts.push(`tags.MinItems<${minItems}>`);
      if (maxItems !== undefined) parts.push(`tags.MaxItems<${maxItems}>`);
      const typeExpr = parts.join(" & ");
      return {
        description: typeExpr,
        declarations: el.declarations,
        typeExpr,
        oracle: (input: unknown, strict: boolean, rejectDate = false) => {
          if (!Array.isArray(input)) return false;
          if (minItems !== undefined && input.length < minItems) return false;
          if (maxItems !== undefined && input.length > maxItems) return false;
          for (let i = 0; i < input.length; i++) {
            if (!el.oracle(input[i], strict, rejectDate)) return false;
          }
          return true;
        },
        sampleArb: fc.oneof(fc.array(el.sampleArb, { maxLength: 6 }), fc.constantFrom<unknown>([], {}, null, "arr")),
      };
    });

  const tupleArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({
      fixed: fc.array(childArb, { minLength: 0, maxLength: 2 }),
      opt: fc.array(childArb, { minLength: 0, maxLength: 2 }),
      rest: fc.option(childArb, { nil: undefined }),
      isReadonly: fc.boolean(),
    })
    .map(({ fixed, opt, rest, isReadonly }): TypiaTypeCase => {
      const allChildren = [...fixed, ...opt, ...(rest ? [rest] : [])];
      const decls = allChildren.map((c) => c.declarations).filter(Boolean);
      const slotExprs = [
        ...fixed.map((c) => `(${c.typeExpr})`),
        ...opt.map((c) => `(${c.typeExpr})?`),
        ...(rest ? [`...(${rest.typeExpr})[]`] : []),
      ];
      const typeExpr = `${isReadonly ? "readonly " : ""}[${slotExprs.join(", ")}]`;
      const minLen = fixed.length;
      const maxFixed = fixed.length + opt.length;

      const fixedArb: fc.Arbitrary<unknown[]> =
        fixed.length === 0 ? fc.constant<unknown[]>([]) : fc.tuple(...fixed.map((c) => c.sampleArb));
      const optArb: fc.Arbitrary<unknown[]> =
        opt.length === 0
          ? fc.constant<unknown[]>([])
          : fc.oneof(
              fc.constant<unknown[]>([]),
              fc.tuple(...opt.map((c) => fc.oneof(c.sampleArb, fc.constant(undefined)))),
            );
      const restArb: fc.Arbitrary<unknown[]> =
        rest === undefined ? fc.constant<unknown[]>([]) : fc.array(rest.sampleArb, { maxLength: 3 });

      return {
        description: typeExpr,
        declarations: decls.join("\n"),
        typeExpr,
        oracle: (input: unknown, strict: boolean, rejectDate = false) => {
          if (!Array.isArray(input) || input.length < minLen) return false;
          if (rest === undefined && input.length > maxFixed) return false;
          for (let i = 0; i < fixed.length; i++) {
            const spec = fixed[i];
            if (spec && !spec.oracle(input[i], strict, rejectDate)) return false;
          }
          for (let i = 0; i < opt.length; i++) {
            const idx = fixed.length + i;
            if (idx >= input.length) break;
            const elem = input[idx];
            const spec = opt[i];
            if (spec && elem !== undefined && !spec.oracle(elem, strict, rejectDate)) return false;
          }
          if (rest !== undefined) {
            for (let i = maxFixed; i < input.length; i++) {
              if (!rest.oracle(input[i], strict, rejectDate)) return false;
            }
          }
          return true;
        },
        sampleArb: fc.oneof(
          fc.tuple(fixedArb, optArb, restArb).map(([a, b, r]) => [...a, ...b, ...r]),
          fc.array(fc.anything(), { maxLength: 4 }),
          fc.constantFrom<unknown>([], {}, null),
        ),
      };
    });

  const unionArb: fc.Arbitrary<TypiaTypeCase> = fc
    .array(childArb, { minLength: 2, maxLength: 3 })
    .map((members): TypiaTypeCase => {
      const decls = members.map((m) => m.declarations).filter(Boolean).join("\n");
      const typeExpr = members.map((m) => `(${m.typeExpr})`).join(" | ");
      return {
        description: typeExpr,
        declarations: decls,
        typeExpr,
        oracle: (v: unknown, strict: boolean, rejectDate = false) =>
          members.some((m) => m.oracle(v, strict, rejectDate)),
        sampleArb: fc.oneof(...members.map((m) => m.sampleArb), fc.constantFrom<unknown>(null, undefined, {})),
      };
    });

  const discUnionArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({
      tagKey: fc.constantFrom("kind", "type"),
      tagKind: fc.constantFrom<"str" | "num" | "bool" | "null">("str", "num", "bool", "null"),
      p1: childArb,
      p2: childArb,
    })
    .map(({ tagKey, tagKind, p1, p2 }): TypiaTypeCase => {
      const decls = [p1.declarations, p2.declarations].filter(Boolean);
      const v1 = tagKind === "str" ? '"alpha"' : tagKind === "num" ? "1" : tagKind === "bool" ? "true" : "null";
      const v2 = tagKind === "str" ? '"beta"' : tagKind === "num" ? "2" : tagKind === "bool" ? "false" : '"other"';
      const lit1: unknown = tagKind === "str" ? "alpha" : tagKind === "num" ? 1 : tagKind === "bool" ? true : null;
      const lit2: unknown = tagKind === "str" ? "beta" : tagKind === "num" ? 2 : tagKind === "bool" ? false : "other";

      const uName = nextId("DiscU");
      const branch1Props: PropDef[] = [
        {
          key: tagKey,
          optional: false,
          readonlyProp: false,
          child: { description: v1, declarations: "", typeExpr: v1, oracle: (v) => v === lit1, sampleArb: fc.constant(lit1) },
        },
        { key: "payload", optional: false, readonlyProp: false, child: p1 },
      ];
      const branch2Props: PropDef[] = [
        {
          key: tagKey,
          optional: false,
          readonlyProp: false,
          child: { description: v2, declarations: "", typeExpr: v2, oracle: (v) => v === lit2, sampleArb: fc.constant(lit2) },
        },
        { key: "extra", optional: true, readonlyProp: false, child: p2 },
      ];

      decls.push(`type ${uName} = { ${tagKey}: ${v1}; payload: ${p1.typeExpr} } | { ${tagKey}: ${v2}; extra?: ${p2.typeExpr} };`);
      const o1 = makeObjectOracle(branch1Props, null);
      const o2 = makeObjectOracle(branch2Props, null);
      return {
        description: uName,
        declarations: decls.join("\n"),
        typeExpr: uName,
        oracle: (v: unknown, strict: boolean, rejectDate = false) =>
          o1(v, strict, rejectDate) || o2(v, strict, rejectDate),
        sampleArb: fc.oneof(
          makeObjectSampleArb(branch1Props, null),
          makeObjectSampleArb(branch2Props, null),
          fc.constantFrom<unknown>({ [tagKey]: "unknown" }, {}, null, []),
        ),
      };
    });

  const setArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({ el: makeLeafTypeArb(), isReadonly: fc.boolean() })
    .map(({ el, isReadonly }): TypiaTypeCase => {
      const typeExpr = `${isReadonly ? "ReadonlySet" : "Set"}<${el.typeExpr}>`;
      return {
        description: typeExpr,
        declarations: el.declarations,
        typeExpr,
        oracle: (input: unknown, strict: boolean, rejectDate = false) => {
          if (!(input instanceof Set)) return false;
          for (const item of input) if (!el.oracle(item, strict, rejectDate)) return false;
          return true;
        },
        sampleArb: fc.oneof(
          fc.array(el.sampleArb, { maxLength: 4 }).map((arr) => new Set(arr)),
          fc.constantFrom<unknown>(new Set(), [], {}, null),
        ),
      };
    });

  const mapArb: fc.Arbitrary<TypiaTypeCase> = fc
    .record({ k: makeLeafTypeArb(), v: childArb, isReadonly: fc.boolean() })
    .map(({ k, v, isReadonly }): TypiaTypeCase => {
      const typeExpr = `${isReadonly ? "ReadonlyMap" : "Map"}<${k.typeExpr}, ${v.typeExpr}>`;
      return {
        description: typeExpr,
        declarations: [k.declarations, v.declarations].filter(Boolean).join("\n"),
        typeExpr,
        oracle: (input: unknown, strict: boolean, rejectDate = false) => {
          if (!(input instanceof Map)) return false;
          for (const [mk, mv] of input) {
            if (!k.oracle(mk, strict, rejectDate) || !v.oracle(mv, strict, rejectDate)) return false;
          }
          return true;
        },
        sampleArb: fc.oneof(
          fc.array(fc.tuple(k.sampleArb, v.sampleArb), { maxLength: 3 }).map((es) => new Map(es)),
          fc.constantFrom<unknown>(new Map(), {}, [], null),
        ),
      };
    });

  const recursiveArb: fc.Arbitrary<TypiaTypeCase> = fc
    .constantFrom<"tree" | "list" | "expr" | "json">("tree", "list", "expr", "json")
    .map((kind): TypiaTypeCase => {
      if (kind === "tree") {
        const name = nextId("Tree");
        const check = (v: unknown, strict: boolean, rejectDate = false): boolean => {
          if (!isPlainObj(v, rejectDate)) return false;
          const val = Reflect.get(v, "val");
          if (typeof val !== "number" || !OFFICIAL_NUMBER_TYPE_PREDICATES.int32(val)) return false;
          const label = Reflect.get(v, "label");
          if (label !== undefined && typeof label !== "string") return false;
          const children = Reflect.get(v, "children");
          if (!Array.isArray(children)) return false;
          for (let i = 0; i < children.length; i++) if (!check(children[i], strict, rejectDate)) return false;
          if (strict && Object.keys(v).some((k) => k !== "val" && k !== "label" && k !== "children")) return false;
          return true;
        };
        return {
          description: `recursive ${name}`,
          declarations: `interface ${name} { val: number & tags.Type<"int32">; label?: string; children: ${name}[]; }`,
          typeExpr: name,
          oracle: check,
          sampleArb: fc.constantFrom<unknown>(
            { val: 1, children: [] },
            { val: 1, label: "root", children: [{ val: 2, children: [{ val: 3, children: [] }] }] },
            { val: 1, label: undefined, children: [] },
            { val: 1, children: [], extra: true },
            { val: 1.5, children: [] },
            { val: 1, children: [{ val: "bad", children: [] }] },
            null,
          ),
        };
      }
      if (kind === "list") {
        const name = nextId("Node");
        const check = (v: unknown, strict: boolean, rejectDate = false): boolean => {
          if (!isPlainObj(v, rejectDate)) return false;
          const id = Reflect.get(v, "id");
          if (typeof id !== "string" || !_stringLengthGte(id, 1)) return false;
          const next = Reflect.get(v, "next");
          if (next !== undefined && next !== null && !check(next, strict, rejectDate)) return false;
          if (strict && Object.keys(v).some((k) => k !== "id" && k !== "next")) return false;
          return true;
        };
        return {
          description: `recursive ${name}`,
          declarations: `interface ${name} { id: string & tags.MinLength<1>; next?: ${name} | null; }`,
          typeExpr: name,
          oracle: check,
          sampleArb: fc.constantFrom<unknown>(
            { id: "a" },
            { id: "a", next: null },
            { id: "a", next: { id: "b", next: { id: "c" } } },
            { id: "a", next: { id: "" } },
            { id: "a", extra: 1 },
            {},
          ),
        };
      }
      if (kind === "expr") {
        const name = nextId("Expr");
        const check = (v: unknown, strict: boolean, rejectDate = false): boolean => {
          if (!isPlainObj(v, rejectDate)) return false;
          const op = Reflect.get(v, "op");
          if (op === "lit") {
            const n = Reflect.get(v, "n");
            if (typeof n !== "number" || !Number.isFinite(n)) return false;
            return !strict || !Object.keys(v).some((k) => k !== "op" && k !== "n");
          }
          if (op === "neg") {
            if (!check(Reflect.get(v, "inner"), strict, rejectDate)) return false;
            return !strict || !Object.keys(v).some((k) => k !== "op" && k !== "inner");
          }
          if (op === "add") {
            if (!check(Reflect.get(v, "left"), strict, rejectDate) || !check(Reflect.get(v, "right"), strict, rejectDate)) return false;
            return !strict || !Object.keys(v).some((k) => k !== "op" && k !== "left" && k !== "right");
          }
          return false;
        };
        return {
          description: `recursive ${name}`,
          declarations: `type ${name} = { op: "lit"; n: number } | { op: "neg"; inner: ${name} } | { op: "add"; left: ${name}; right: ${name} };`,
          typeExpr: name,
          oracle: check,
          sampleArb: fc.constantFrom<unknown>(
            { op: "lit", n: 42 },
            { op: "neg", inner: { op: "lit", n: -1 } },
            { op: "add", left: { op: "lit", n: 1 }, right: { op: "neg", inner: { op: "lit", n: 2 } } },
            { op: "add", left: { op: "lit", n: 1 }, right: { op: "lit", n: Number.NaN } },
            { op: "lit", n: 1, extra: 2 },
            { op: "mul" },
          ),
        };
      }
      const name = nextId("JsonVal");
      const check = (v: unknown, strict: boolean, rejectDate = false): boolean => {
        if (v === null || typeof v === "string" || typeof v === "boolean") return true;
        if (typeof v === "number") return Number.isFinite(v);
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) if (!check(v[i], strict, rejectDate)) return false;
          return true;
        }
        if (isPlainObj(v, rejectDate)) return Object.keys(v).every((k) => check(Reflect.get(v, k), strict, rejectDate));
        return false;
      };
      return {
        description: `recursive ${name}`,
        declarations: `type ${name} = string | number | boolean | null | ${name}[] | { [key: string]: ${name} };`,
        typeExpr: name,
        oracle: check,
        sampleArb: fc.constantFrom<unknown>(
          null, "hi", 42, true, [1, "a", null, { b: [false] }], { a: { b: 1 } }, { bad: undefined }, [Number.NaN], undefined,
        ),
      };
    });

  return fc.oneof(
    { weight: 5, arbitrary: objectArb },
    { weight: 2, arbitrary: recordArb },
    { weight: 3, arbitrary: arrayArb },
    { weight: 3, arbitrary: tupleArb },
    { weight: 3, arbitrary: unionArb },
    { weight: 3, arbitrary: discUnionArb },
    { weight: 1, arbitrary: setArb },
    { weight: 1, arbitrary: mapArb },
    { weight: 2, arbitrary: recursiveArb },
    { weight: 2, arbitrary: makeLeafTypeArb() },
  );
}

/* Verification harness */

function buildSingleSource(tc: TypiaTypeCase): string {
  const parts = [`import type { tags } from "typia";`];
  if (tc.declarations) parts.push(tc.declarations);
  parts.push(`export type Target = ${tc.typeExpr};`);
  return parts.join("\n") + "\n";
}

interface CompiledCaseArtifacts {
  readonly loose: CompiledTypiaValidator;
  readonly strict: CompiledTypiaValidator;
  readonly json: CompiledTypiaJsonValidator;
  readonly stringify: (v: unknown) => string;
}

async function compileArtifactsFromIRs(
  looseIR: ReturnType<typeof extractTypeIR>,
  strictIR: ReturnType<typeof extractTypeIR>,
): Promise<CompiledCaseArtifacts> {
  const looseOut = compileIRToCode(looseIR, { target: "parser", runtimeSpecifier: RUNTIME_URL, resultStyle: "typia" });
  const strictOut = compileIRToCode(strictIR, { target: "parser", runtimeSpecifier: RUNTIME_URL, resultStyle: "typia" });
  const jsonOut = compileIRToCode(looseIR, { target: "json", runtimeSpecifier: RUNTIME_URL, resultStyle: "typia" });
  const stringifyOut = compileIRToCode(strictIR, { target: "stringify", runtimeSpecifier: RUNTIME_URL });

  for (const [label, code] of [
    ["loose", looseOut.code],
    ["strict", strictOut.code],
    ["json", jsonOut.code],
    ["stringify", stringifyOut.code],
  ] as const) {
    if (/\bnew\s+Function\b|\beval\s*\(/.test(code)) {
      throw new Error(`emitted ${label} code contains forbidden dynamic codegen`);
    }
  }

  const [looseExp, strictExp, jsonExp, stringifyExp] = await Promise.all([
    loadTypiaModuleExport(looseOut.code),
    loadTypiaModuleExport(strictOut.code),
    loadTypiaModuleExport(jsonOut.code),
    loadTypiaModuleExport(stringifyOut.code),
  ]);

  if (!isTypiaValidator(looseExp)) throw new Error("loose export is not a validator");
  if (!isTypiaValidator(strictExp)) throw new Error("strict export is not a validator");
  if (!isTypiaJsonValidator(jsonExp)) throw new Error("json export is not a json validator");
  if (typeof stringifyExp !== "function") throw new Error("stringify export is not a function");

  return {
    loose: looseExp,
    strict: strictExp,
    json: jsonExp,
    stringify: (v: unknown) => String(stringifyExp(v)),
  };
}

function verifyAgainstArtifacts(
  tc: TypiaTypeCase,
  inputs: ReadonlyArray<unknown>,
  artifacts: CompiledCaseArtifacts,
): FuzzFailure | null {
  for (const rawInput of inputs) {
    // 1. Loose mode: is<T>, assert<T>, validate<T>
    const expectedLoose = tc.oracle(rawInput, false);
    const inLoose = cloneInput(rawInput);
    const actualIs = artifacts.loose.is(inLoose);
    if (actualIs !== expectedLoose) {
      return {
        schemaDesc: tc.description,
        phase: "is_guard",
        detail: `is<T> mismatch: expected=${expectedLoose}, compiled=${actualIs}`,
        inputPreview: previewInput(rawInput),
      };
    }

    let assertThrew = false;
    let assertOut: unknown = undefined;
    try {
      assertOut = artifacts.loose.parse(inLoose);
    } catch {
      assertThrew = true;
    }
    if (assertThrew === expectedLoose) {
      return {
        schemaDesc: tc.description,
        phase: "accept_reject",
        detail: `assert<T> throw mismatch: expectedValid=${expectedLoose}, threw=${assertThrew}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (expectedLoose && !Object.is(assertOut, inLoose)) {
      return {
        schemaDesc: tc.description,
        phase: "output_mismatch",
        detail: `assert<T> must preserve input reference (zero-copy)`,
        inputPreview: previewInput(rawInput),
      };
    }

    const valRes = artifacts.loose.safeParse(inLoose);
    if (valRes.success !== expectedLoose) {
      return {
        schemaDesc: tc.description,
        phase: "accept_reject",
        detail: `validate<T> mismatch: expected=${expectedLoose}, compiled=${valRes.success}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (!valRes.success) {
      const first = valRes.errors[0];
      if (!first || !first.path.startsWith("$input") || typeof first.expected !== "string") {
        return {
          schemaDesc: tc.description,
          phase: "output_mismatch",
          detail: `malformed validate<T> error: ${JSON.stringify(valRes.errors)}`,
          inputPreview: previewInput(rawInput),
        };
      }
    }

    // 2. Strict mode: equals<T>, assertEquals<T>, validateEquals<T>
    const expectedStrict = tc.oracle(rawInput, true);
    const inStrict = cloneInput(rawInput);
    const actualEquals = artifacts.strict.is(inStrict);
    if (actualEquals !== expectedStrict) {
      return {
        schemaDesc: tc.description,
        phase: "is_guard",
        detail: `equals<T> mismatch: expected=${expectedStrict}, compiled=${actualEquals}`,
        inputPreview: previewInput(rawInput),
      };
    }

    let assertEqThrew = false;
    let assertEqOut: unknown = undefined;
    try {
      assertEqOut = artifacts.strict.parse(inStrict);
    } catch {
      assertEqThrew = true;
    }
    if (assertEqThrew === expectedStrict) {
      return {
        schemaDesc: tc.description,
        phase: "accept_reject",
        detail: `assertEquals<T> throw mismatch: expectedValid=${expectedStrict}, threw=${assertEqThrew}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (expectedStrict && !Object.is(assertEqOut, inStrict)) {
      return {
        schemaDesc: tc.description,
        phase: "output_mismatch",
        detail: `assertEquals<T> must preserve input reference (zero-copy)`,
        inputPreview: previewInput(rawInput),
      };
    }

    const valEqRes = artifacts.strict.safeParse(inStrict);
    if (valEqRes.success !== expectedStrict) {
      return {
        schemaDesc: tc.description,
        phase: "accept_reject",
        detail: `validateEquals<T> mismatch: expected=${expectedStrict}, compiled=${valEqRes.success}`,
        inputPreview: previewInput(rawInput),
      };
    }

    // 3. JSON parse: json.assertParse<T>, json.isParse<T>, json.validateParse<T>
    const rawJsonRes = tryJsonStringify(rawInput);
    if (rawJsonRes.ok && typeof rawJsonRes.json === "string") {
      const rawJson = rawJsonRes.json;
      const parsedVal: unknown = JSON.parse(rawJson);
      const expectedJsonValid = tc.oracle(parsedVal, false);

      const isParsed = artifacts.json.isParse(rawJson);
      if (expectedJsonValid) {
        const cmp = compareOutputs(parsedVal, isParsed);
        if (cmp !== null) {
          return {
            schemaDesc: tc.description,
            phase: "json_parser",
            detail: `json.isParse<T> value mismatch: ${cmp}`,
            inputPreview: rawJson.slice(0, 200),
          };
        }
      } else if (isParsed !== null) {
        return {
          schemaDesc: tc.description,
          phase: "json_parser",
          detail: `json.isParse<T> expected null on invalid JSON payload, got ${previewInput(isParsed)}`,
          inputPreview: rawJson.slice(0, 200),
        };
      }

      let jpThrew = false;
      let jpOut: unknown = undefined;
      try {
        jpOut = artifacts.json.parse(rawJson);
      } catch {
        jpThrew = true;
      }
      if (jpThrew === expectedJsonValid) {
        return {
          schemaDesc: tc.description,
          phase: "json_parser",
          detail: `json.assertParse<T> throw mismatch: expectedValid=${expectedJsonValid}, threw=${jpThrew}`,
          inputPreview: rawJson.slice(0, 200),
        };
      }
      if (expectedJsonValid) {
        const cmp = compareOutputs(parsedVal, jpOut);
        if (cmp !== null) {
          return {
            schemaDesc: tc.description,
            phase: "json_parser",
            detail: `json.assertParse<T> output mismatch: ${cmp}`,
            inputPreview: rawJson.slice(0, 200),
          };
        }
      }

      const vp = artifacts.json.safeParse(rawJson);
      if (vp.success !== expectedJsonValid) {
        return {
          schemaDesc: tc.description,
          phase: "json_parser",
          detail: `json.validateParse<T> mismatch: expected=${expectedJsonValid}, compiled=${vp.success}`,
          inputPreview: rawJson.slice(0, 200),
        };
      }
    }

    // 4. JSON stringify: compiled json.stringify<T> vs JSON.stringify on valid exact inputs
    //    (rejecting Date instances passed into non-Date object/record positions where Date.toJSON() differs)
    if (expectedStrict && rawInput !== undefined && tc.oracle(rawInput, true, true)) {
      const nativeJsonRes = tryJsonStringify(rawInput);
      if (nativeJsonRes.ok && typeof nativeJsonRes.json === "string") {
        const nativeJson = nativeJsonRes.json;
        let compiledStr: string;
        try {
          compiledStr = artifacts.stringify(cloneInput(rawInput));
        } catch (err) {
          return {
            schemaDesc: tc.description,
            phase: "stringify",
            detail: `json.stringify<T> threw: ${err instanceof Error ? err.message : String(err)}`,
            inputPreview: previewInput(rawInput),
          };
        }
        let compiledParsed: unknown;
        let nativeParsed: unknown;
        try {
          compiledParsed = JSON.parse(compiledStr);
          nativeParsed = JSON.parse(nativeJson);
        } catch (err) {
          return {
            schemaDesc: tc.description,
            phase: "stringify",
            detail: `json.stringify<T> emitted invalid JSON (${compiledStr.slice(0, 120)}): ${err instanceof Error ? err.message : String(err)}`,
            inputPreview: previewInput(rawInput),
          };
        }
        const strDiff = compareOutputs(compiledParsed, nativeParsed, "$", false);
        if (strDiff !== null) {
          return {
            schemaDesc: tc.description,
            phase: "stringify",
            detail: `json.stringify<T> mismatch (${strDiff}):\n  JSON.stringify: ${nativeJson.slice(0, 160)}\n  compiled:       ${compiledStr.slice(0, 160)}`,
            inputPreview: previewInput(rawInput),
          };
        }
      }
    }
  }

  for (const badJson of ["{bad", "", "undefined", "[1,2,"]) {
    if (artifacts.json.isParse(badJson) !== null) {
      return { schemaDesc: tc.description, phase: "json_parser", detail: "json.isParse<T> did not return null on malformed JSON", inputPreview: badJson };
    }
    let threw = false;
    try {
      artifacts.json.parse(badJson);
    } catch {
      threw = true;
    }
    if (!threw) {
      return { schemaDesc: tc.description, phase: "json_parser", detail: "json.assertParse<T> did not throw on malformed JSON", inputPreview: badJson };
    }
    if (artifacts.json.safeParse(badJson).success) {
      return { schemaDesc: tc.description, phase: "json_parser", detail: "json.validateParse<T> succeeded on malformed JSON", inputPreview: badJson };
    }
  }

  return null;
}

export async function verifyTypiaTypeCase(
  tc: TypiaTypeCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  const source = buildSingleSource(tc);
  let artifacts: CompiledCaseArtifacts;
  try {
    const looseIR = extractTypeFromSource(source, "Target", { objectMode: "loose" });
    const strictIR = extractTypeFromSource(source, "Target", { objectMode: "strict" });
    artifacts = await compileArtifactsFromIRs(looseIR, strictIR);
  } catch (err) {
    return {
      schemaDesc: tc.description,
      phase: "compile",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  return verifyAgainstArtifacts(tc, inputs, artifacts);
}

/* Real esbuild end-to-end differential verification */

export async function verifyBundledTypiaCases(
  cases: ReadonlyArray<{ readonly tc: TypiaTypeCase; readonly inputs: ReadonlyArray<unknown> }>,
): Promise<FuzzFailure | null> {
  const dir = await mkdtemp(join(tmpdir(), "typia-fuzz-bundle-"));
  try {
    const lines: string[] = [`import typia, { tags } from "typia";`];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      if (!c) continue;
      if (c.tc.declarations) lines.push(c.tc.declarations);
      lines.push(`type Bundled_${i} = ${c.tc.typeExpr};`);
      if (i % 2 === 0) {
        lines.push(`export const is_${i} = (x: unknown) => typia.is<Bundled_${i}>(x);`);
        lines.push(`export const assert_${i} = (x: unknown) => typia.assert<Bundled_${i}>(x);`);
        lines.push(`export const validate_${i} = (x: unknown) => typia.validate<Bundled_${i}>(x);`);
        lines.push(`export const equals_${i} = (x: unknown) => typia.equals<Bundled_${i}>(x);`);
        lines.push(`export const assertEquals_${i} = (x: unknown) => typia.assertEquals<Bundled_${i}>(x);`);
        lines.push(`export const validateEquals_${i} = (x: unknown) => typia.validateEquals<Bundled_${i}>(x);`);
        lines.push(`export const isParse_${i} = (s: string) => typia.json.isParse<Bundled_${i}>(s);`);
        lines.push(`export const assertParse_${i} = (s: string) => typia.json.assertParse<Bundled_${i}>(s);`);
        lines.push(`export const validateParse_${i} = (s: string) => typia.json.validateParse<Bundled_${i}>(s);`);
        lines.push(`export const stringify_${i} = (v: Bundled_${i}) => typia.json.stringify<Bundled_${i}>(v);`);
      } else {
        lines.push(`export const is_${i} = typia.createIs<Bundled_${i}>();`);
        lines.push(`export const assert_${i} = typia.createAssert<Bundled_${i}>();`);
        lines.push(`export const validate_${i} = typia.createValidate<Bundled_${i}>();`);
        lines.push(`export const equals_${i} = typia.createEquals<Bundled_${i}>();`);
        lines.push(`export const assertEquals_${i} = typia.createAssertEquals<Bundled_${i}>();`);
        lines.push(`export const validateEquals_${i} = typia.createValidateEquals<Bundled_${i}>();`);
        lines.push(`export const isParse_${i} = typia.json.createIsParse<Bundled_${i}>();`);
        lines.push(`export const assertParse_${i} = typia.json.createAssertParse<Bundled_${i}>();`);
        lines.push(`export const validateParse_${i} = typia.json.createValidateParse<Bundled_${i}>();`);
        lines.push(`export const stringify_${i} = typia.json.createStringify<Bundled_${i}>();`);
      }
    }

    const entry = join(dir, "entry.ts");
    await writeFile(entry, lines.join("\n") + "\n", "utf8");

    const esb = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      write: false,
      alias: { "@turboschema/runtime": RUNTIME_ENTRY },
      plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
    });

    const bundleCode = esb.outputFiles[0]?.text ?? "";
    if (
      bundleCode.includes("node_modules/typia") ||
      bundleCode.includes("TypeGuardError") ||
      bundleCode.includes("@typia/")
    ) {
      return { schemaDesc: "esbuild bundle", phase: "compile", detail: "esbuild bundle still references official typia runtime!" };
    }
    if (/\bnew\s+Function\b|\beval\s*\(/.test(bundleCode)) {
      return { schemaDesc: "esbuild bundle", phase: "compile", detail: "esbuild bundle contains forbidden eval/new Function!" };
    }

    const outPath = join(dir, "bundle.mjs");
    await writeFile(outPath, bundleCode, "utf8");
    const rawMod: unknown = await import(pathToFileURL(outPath).href);
    if (typeof rawMod !== "object" || rawMod === null) {
      return { schemaDesc: "esbuild bundle", phase: "compile", detail: "bundled module did not load as object" };
    }

    const getFn = (name: string): ((arg: unknown) => unknown) => {
      const fn: unknown = Reflect.get(rawMod, name);
      if (typeof fn !== "function") throw new Error(`missing bundled export ${name}`);
      return (arg: unknown) => fn(arg);
    };

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      if (!c) continue;
      const artifacts: CompiledCaseArtifacts = {
        loose: {
          is: (x) => Boolean(getFn(`is_${i}`)(x)),
          parse: (x) => getFn(`assert_${i}`)(x),
          safeParse: (x) => toValidationResult(getFn(`validate_${i}`)(x)),
        },
        strict: {
          is: (x) => Boolean(getFn(`equals_${i}`)(x)),
          parse: (x) => getFn(`assertEquals_${i}`)(x),
          safeParse: (x) => toValidationResult(getFn(`validateEquals_${i}`)(x)),
        },
        json: {
          isParse: (s) => getFn(`isParse_${i}`)(s),
          parse: (s) => getFn(`assertParse_${i}`)(s),
          safeParse: (s) => toValidationResult(getFn(`validateParse_${i}`)(s)),
        },
        stringify: (v) => String(getFn(`stringify_${i}`)(v)),
      };

      const fail = verifyAgainstArtifacts(c.tc, c.inputs, artifacts);
      if (fail !== null) return fail;
    }

    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/* Campaign runner (batched TS program extraction for high throughput) */

export interface TypiaFuzzCampaignOptions {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed: number;
  readonly maxDepth: number;
  readonly bundleSampleCount?: number;
}

const BATCH_SIZE = 25;

export async function runTypiaFuzzCampaign(
  options: TypiaFuzzCampaignOptions,
): Promise<FuzzFailure[]> {
  const typeCases = fc.sample(makeTypeArb(options.maxDepth), {
    numRuns: options.schemaCount,
    seed: options.seed,
  });

  const failures: FuzzFailure[] = [];
  const bundleBatch: Array<{ tc: TypiaTypeCase; inputs: unknown[] }> = [];
  const bundleLimit = options.bundleSampleCount ?? Math.min(8, options.schemaCount);
  const adversarial = createAdversarialInputs();

  for (let start = 0; start < typeCases.length; start += BATCH_SIZE) {
    const slice = typeCases.slice(start, start + BATCH_SIZE);
    const srcLines: string[] = [`import type { tags } from "typia";`];
    for (let i = 0; i < slice.length; i++) {
      const tc = slice[i];
      if (!tc) continue;
      if (tc.declarations) srcLines.push(tc.declarations);
      srcLines.push(`export type FuzzTarget_${i} = ${tc.typeExpr};`);
    }
    const batchSource = srcLines.join("\n") + "\n";
    const batchPath = join(process.cwd(), `__turboschema_typia_fuzz_${start}.ts`);
    const { sourceFile, checker } = createTypiaProgram(batchSource, batchPath);

    const declMap = new Map<string, ts.TypeAliasDeclaration>();
    for (const stmt of sourceFile.statements) {
      if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text.startsWith("FuzzTarget_")) {
        declMap.set(stmt.name.text, stmt);
      }
    }

    for (let i = 0; i < slice.length; i++) {
      const tc = slice[i];
      if (!tc) continue;
      const globalIdx = start + i;
      const stmt = declMap.get(`FuzzTarget_${i}`);
      if (!stmt) {
        failures.push({ schemaDesc: tc.description, phase: "compile", detail: `FuzzTarget_${i} missing from batch TS program` });
        continue;
      }

      const sampled = fc.sample(tc.sampleArb, {
        numRuns: options.inputsPerSchema,
        seed: options.seed + globalIdx * 97 + 13,
      });
      const mutated: unknown[] = [];
      for (const sample of sampled.slice(0, Math.min(12, sampled.length))) {
        const copy = cloneInput(sample);
        mutateDeep(copy);
        mutated.push(copy);
      }
      const allInputs: unknown[] = [...sampled, ...mutated, ...adversarial];

      if (bundleBatch.length < bundleLimit) {
        bundleBatch.push({ tc, inputs: allInputs.slice(0, 35) });
      }

      let artifacts: CompiledCaseArtifacts;
      try {
        const tsType = checker.getTypeAtLocation(stmt);
        const looseIR = extractTypeIR(checker, tsType, stmt, { objectMode: "loose" });
        const strictIR = extractTypeIR(checker, tsType, stmt, { objectMode: "strict" });
        artifacts = await compileArtifactsFromIRs(looseIR, strictIR);
      } catch (err) {
        failures.push({
          schemaDesc: tc.description,
          phase: "compile",
          detail: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const fail = verifyAgainstArtifacts(tc, allInputs, artifacts);
      if (fail !== null) failures.push(fail);
    }
  }

  if (bundleBatch.length > 0) {
    const bundleFail = await verifyBundledTypiaCases(bundleBatch);
    if (bundleFail !== null) failures.push(bundleFail);
  }

  return failures;
}
