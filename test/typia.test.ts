/**
 * Comprehensive tests for @turboschema/typia — Typia-compatible TypeScript-type
 * frontend compiling TS types + typia.tags.* straight into @turboschema/ir -> codegen
 * with zero ts-patch and zero typia runtime in production bundles.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import * as fc from "fast-check";
import { build as viteBuild } from "vite";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import { transformSource } from "@turboschema/transform";
import {
  extractTypeFromSource,
  type ExtractTypeIROptions,
} from "@turboschema/typia/extractor";
import type { IValidation } from "@turboschema/typia";
import { turboschema } from "@turboschema/vite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const TYPIA_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-typia/dist/index.js");

let seq = 0;

interface CompiledTypiaValidator<T = unknown> {
  parse(input: unknown): T;
  safeParse(input: unknown): IValidation<T>;
  is(input: unknown): boolean;
}

interface CompiledTypiaJsonValidator<T = unknown> {
  parse(json: string): T;
  safeParse(json: string): IValidation<T>;
  isParse(json: string): T | null;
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

function isStringifier(v: unknown): v is (input: unknown) => string {
  return typeof v === "function";
}

async function loadDefaultExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `typia-opt-test-${process.pid}-${++seq}-${hash}.mjs`);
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

async function compileTypeValidator(
  source: string,
  typeName: string,
  options: ExtractTypeIROptions = {},
): Promise<{ validator: CompiledTypiaValidator; code: string }> {
  const ir = extractTypeFromSource(source, typeName, options);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
    resultStyle: "typia",
  });
  const exported = await loadDefaultExport(code);
  if (!isTypiaValidator(exported)) {
    throw new Error("emitted module is not a CompiledTypiaValidator");
  }
  return { validator: exported, code };
}

async function compileTypeJson(
  source: string,
  typeName: string,
): Promise<{ jsonParser: CompiledTypiaJsonValidator; code: string }> {
  const ir = extractTypeFromSource(source, typeName, { objectMode: "loose" });
  const { code } = compileIRToCode(ir, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
    resultStyle: "typia",
  });
  const exported = await loadDefaultExport(code);
  if (!isTypiaJsonValidator(exported)) {
    throw new Error("emitted module is not a CompiledTypiaJsonValidator");
  }
  return { jsonParser: exported, code };
}

async function compileTypeStringify(
  source: string,
  typeName: string,
): Promise<{ stringify: (v: unknown) => string; code: string }> {
  const ir = extractTypeFromSource(source, typeName, { objectMode: "strict" });
  const { code } = compileIRToCode(ir, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadDefaultExport(code);
  if (!isStringifier(exported)) {
    throw new Error("emitted module is not a stringifier");
  }
  return { stringify: exported, code };
}

async function loadBundle(code: string, dir: string, name: string): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) out[k] = v;
  return out;
}

describe("@turboschema/typia — primitives, literals, enums", () => {
  test("validates all primitive TS types accurately", async () => {
    const src = `
      export interface Primitives {
        s: string;
        n: number;
        b: boolean;
        bi: bigint;
        nu: null;
        u: undefined;
        unk: unknown;
        anyVal: any;
      }
      export type NeverType = never;
      export type LitUnion = "a" | "b" | 42 | true;
      export type Tpl = \`usr_\${string}\`;
      export enum Role { Admin = "admin", Member = "member" }
      export enum Direction { Up, Down, Left }
    `;

    const { validator: prim } = await compileTypeValidator(src, "Primitives");
    const valid = {
      s: "hello",
      n: 3.14,
      b: true,
      bi: 123n,
      nu: null,
      u: undefined,
      unk: { anything: [1, 2] },
      anyVal: "anything",
    };
    expect(prim.is(valid)).toBe(true);
    expect(prim.parse(valid)).toBe(valid);
    expect(prim.is({ ...valid, n: Number.NaN })).toBe(false);
    expect(prim.is({ ...valid, n: Number.POSITIVE_INFINITY })).toBe(false);
    expect(prim.is({ ...valid, bi: 123 })).toBe(false);
    expect(prim.is({ ...valid, nu: undefined })).toBe(false);
    expect(prim.is({ ...valid, b: "true" })).toBe(false);

    const { validator: nev } = await compileTypeValidator(src, "NeverType");
    expect(nev.is(null)).toBe(false);
    expect(nev.is(undefined)).toBe(false);
    expect(nev.is("x")).toBe(false);

    const { validator: lit } = await compileTypeValidator(src, "LitUnion");
    expect(lit.is("a")).toBe(true);
    expect(lit.is("b")).toBe(true);
    expect(lit.is(42)).toBe(true);
    expect(lit.is(true)).toBe(true);
    expect(lit.is(false)).toBe(false);
    expect(lit.is("c")).toBe(false);

    const { validator: tpl } = await compileTypeValidator(src, "Tpl");
    expect(tpl.is("usr_123")).toBe(true);
    expect(tpl.is("usr_")).toBe(true);
    expect(tpl.is("admin_123")).toBe(false);

    const { validator: role } = await compileTypeValidator(src, "Role");
    expect(role.is("admin")).toBe(true);
    expect(role.is("member")).toBe(true);
    expect(role.is("guest")).toBe(false);

    const { validator: dir } = await compileTypeValidator(src, "Direction");
    expect(dir.is(0)).toBe(true);
    expect(dir.is(1)).toBe(true);
    expect(dir.is(2)).toBe(true);
    expect(dir.is(3)).toBe(false);
    expect(dir.is("Up")).toBe(false);
  });
});

describe("@turboschema/typia — objects, utility types, intersections, records", () => {
  test("handles required/optional properties, nested objects, intersections, and TS utility types", async () => {
    const src = `
      interface Base {
        id: string;
        name: string;
        age?: number;
        active: boolean;
      }
      interface Meta {
        createdAt: number;
      }
      export type Combined = Base & Meta;
      export type RoBase = Readonly<Base>;
      export type PartialBase = Partial<Base>;
      export type RequiredBase = Required<Base>;
      export type Picked = Pick<Base, "id" | "age">;
      export type Omitted = Omit<Base, "active">;
      export type FiniteRec = Record<"x" | "y", number>;
      export type OpenRec = Record<string, number>;
      export type IndexAndKnown = { id: string; [key: string]: string | number };
    `;

    const { validator: combined } = await compileTypeValidator(src, "Combined");
    const okObj = { id: "u1", name: "Leo", active: true, createdAt: 100 };
    expect(combined.is(okObj)).toBe(true);
    expect(combined.parse(okObj)).toBe(okObj);
    // Loose mode (Typia assert/is default) allows extra properties and stays zero-copy
    const withExtra = { ...okObj, extra: "allowed" };
    expect(combined.is(withExtra)).toBe(true);
    expect(combined.parse(withExtra)).toBe(withExtra);
    expect(combined.is({ ...okObj, age: 30 })).toBe(true);
    expect(combined.is({ ...okObj, age: undefined })).toBe(true);
    expect(combined.is({ ...okObj, age: "30" })).toBe(false);

    // Strict mode (Typia assertEquals/equals) rejects extra properties
    const { validator: combinedStrict } = await compileTypeValidator(src, "Combined", {
      objectMode: "strict",
    });
    expect(combinedStrict.is(okObj)).toBe(true);
    expect(combinedStrict.is(withExtra)).toBe(false);

    const { validator: ro } = await compileTypeValidator(src, "RoBase");
    expect(ro.is({ id: "1", name: "a", active: false })).toBe(true);

    const { validator: partial } = await compileTypeValidator(src, "PartialBase");
    expect(partial.is({})).toBe(true);
    expect(partial.is({ id: "1" })).toBe(true);
    expect(partial.is({ id: 123 })).toBe(false);

    const { validator: req } = await compileTypeValidator(src, "RequiredBase");
    expect(req.is({ id: "1", name: "a", active: true })).toBe(false);
    expect(req.is({ id: "1", name: "a", age: 25, active: true })).toBe(true);

    const { validator: picked } = await compileTypeValidator(src, "Picked");
    expect(picked.is({ id: "1" })).toBe(true);
    expect(picked.is({ id: "1", age: 5 })).toBe(true);
    expect(picked.is({ age: 5 })).toBe(false);

    const { validator: omitted } = await compileTypeValidator(src, "Omitted", {
      objectMode: "strict",
    });
    expect(omitted.is({ id: "1", name: "a" })).toBe(true);
    expect(omitted.is({ id: "1", name: "a", active: true })).toBe(false);

    const { validator: finRec } = await compileTypeValidator(src, "FiniteRec");
    expect(finRec.is({ x: 1, y: 2 })).toBe(true);
    expect(finRec.is({ x: 1 })).toBe(false);

    const { validator: openRec } = await compileTypeValidator(src, "OpenRec");
    expect(openRec.is({})).toBe(true);
    expect(openRec.is({ a: 1, b: 2 })).toBe(true);
    expect(openRec.is({ a: "nope" })).toBe(false);

    const { validator: idxKnown } = await compileTypeValidator(src, "IndexAndKnown");
    expect(idxKnown.is({ id: "k1", extraNum: 42, extraStr: "ok" })).toBe(true);
    expect(idxKnown.is({ id: "k1", bad: true })).toBe(false);
    expect(idxKnown.is({ extraNum: 42 })).toBe(false);
  });
});

describe("@turboschema/typia — arrays, tuples, Set, Map, Date", () => {
  test("validates arrays, readonly arrays, tuples with optional/rest, Set, Map, Date", async () => {
    const src = `
      export type StrArr = string[];
      export type RoNumArr = readonly number[];
      export type FixedTup = [string, number];
      export type OptTup = [string, number?];
      export type RestTup = [string, number, ...boolean[]];
      export type RoTup = readonly [string, boolean];
      export type MySet = Set<string>;
      export type MyMap = Map<string, number>;
      export type MyDate = Date;
    `;

    const { validator: strArr } = await compileTypeValidator(src, "StrArr");
    expect(strArr.is(["a", "b"])).toBe(true);
    expect(strArr.is([1])).toBe(false);

    const { validator: roArr } = await compileTypeValidator(src, "RoNumArr");
    expect(roArr.is([1, 2, 3])).toBe(true);
    expect(roArr.is(["1"])).toBe(false);

    const { validator: fixedTup } = await compileTypeValidator(src, "FixedTup");
    expect(fixedTup.is(["hi", 1])).toBe(true);
    expect(fixedTup.is(["hi"])).toBe(false);
    expect(fixedTup.is(["hi", 1, 2])).toBe(false);

    const { validator: optTup } = await compileTypeValidator(src, "OptTup");
    expect(optTup.is(["hi"])).toBe(true);
    expect(optTup.is(["hi", 2])).toBe(true);
    expect(optTup.is(["hi", undefined])).toBe(true);
    expect(optTup.is(["hi", "bad"])).toBe(false);

    const { validator: restTup } = await compileTypeValidator(src, "RestTup");
    expect(restTup.is(["a", 1])).toBe(true);
    expect(restTup.is(["a", 1, true, false])).toBe(true);
    expect(restTup.is(["a", 1, "nope"])).toBe(false);

    const { validator: roTup } = await compileTypeValidator(src, "RoTup");
    expect(roTup.is(["x", true])).toBe(true);

    const { validator: mySet } = await compileTypeValidator(src, "MySet");
    expect(mySet.is(new Set(["a", "b"]))).toBe(true);
    expect(mySet.is(new Set([1]))).toBe(false);
    expect(mySet.is(["a"])).toBe(false);

    const { validator: myMap } = await compileTypeValidator(src, "MyMap");
    expect(myMap.is(new Map([["a", 1]]))).toBe(true);
    expect(myMap.is(new Map([["a", "bad"]]))).toBe(false);
    expect(myMap.is({ a: 1 })).toBe(false);

    const { validator: myDate } = await compileTypeValidator(src, "MyDate");
    expect(myDate.is(new Date())).toBe(true);
    expect(myDate.is(new Date("invalid"))).toBe(false);
    expect(myDate.is("2025-01-01")).toBe(false);
  });
});

describe("@turboschema/typia — unions, O(1) discriminated unions & recursive types", () => {
  test("auto-detects discriminated unions and emits O(1) switch in both parser and stringifier", async () => {
    const src = `
      interface ClickEvent {
        type: "click";
        x: number;
        y: number;
      }
      interface KeyEvent {
        type: "key";
        code: string;
        shift?: boolean;
      }
      interface CloseEvent {
        type: "close";
      }
      export type UiEvent = ClickEvent | KeyEvent | CloseEvent;
      export type BoolOrStr = boolean | string;
      export type NullableNum = number | null;
    `;

    const { validator, code } = await compileTypeValidator(src, "UiEvent");
    expect(code).toContain("switch (v.type)");

    expect(validator.is({ type: "click", x: 10, y: 20 })).toBe(true);
    expect(validator.is({ type: "key", code: "Enter" })).toBe(true);
    expect(validator.is({ type: "key", code: "Enter", shift: true })).toBe(true);
    expect(validator.is({ type: "close" })).toBe(true);
    expect(validator.is({ type: "click", x: "bad", y: 20 })).toBe(false);
    expect(validator.is({ type: "unknown" })).toBe(false);

    const err = validator.safeParse({ type: "click", x: "bad", y: 20 });
    expect(err.success).toBe(false);
    if (!err.success) {
      expect(err.errors[0]?.path).toBe("$input.x");
      expect(err.errors[0]?.value).toBe("bad");
    }

    const { stringify, code: strCode } = await compileTypeStringify(src, "UiEvent");
    expect(strCode).toContain("switch (v.type)");
    expect(stringify({ type: "click", x: 1, y: 2 })).toBe('{"type":"click","x":1,"y":2}');
    expect(stringify({ type: "key", code: "A" })).toBe('{"type":"key","code":"A"}');
    expect(stringify({ type: "close" })).toBe('{"type":"close"}');

    const { validator: boolOrStr } = await compileTypeValidator(src, "BoolOrStr");
    expect(boolOrStr.is(true)).toBe(true);
    expect(boolOrStr.is(false)).toBe(true);
    expect(boolOrStr.is("ok")).toBe(true);
    expect(boolOrStr.is(123)).toBe(false);

    const { validator: nullNum } = await compileTypeValidator(src, "NullableNum");
    expect(nullNum.is(42)).toBe(true);
    expect(nullNum.is(null)).toBe(true);
    expect(nullNum.is(undefined)).toBe(false);
  });

  test("handles recursive interfaces, recursive discriminated AST unions, and recursive JSON values", async () => {
    const src = `
      export interface TreeNode {
        value: number;
        label?: string;
        children: TreeNode[];
      }
      export type Expr =
        | { kind: "lit"; value: number }
        | { kind: "add"; left: Expr; right: Expr }
        | { kind: "neg"; inner: Expr };
      export type JsonValue =
        | string
        | number
        | boolean
        | null
        | JsonValue[]
        | { [key: string]: JsonValue };
    `;

    const { validator: treeVal } = await compileTypeValidator(src, "TreeNode");
    const tree = {
      value: 1,
      label: "root",
      children: [
        { value: 2, children: [] },
        { value: 3, children: [{ value: 4, children: [] }] },
      ],
    };
    expect(treeVal.is(tree)).toBe(true);
    expect(treeVal.parse(tree)).toBe(tree);

    const badTree = {
      value: 1,
      children: [{ value: 2, children: [{ value: "not-a-num", children: [] }] }],
    };
    const res = treeVal.safeParse(badTree);
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.errors[0]?.path).toBe("$input.children[0].children[0].value");
      expect(res.errors[0]?.value).toBe("not-a-num");
    }

    const { stringify: treeStr } = await compileTypeStringify(src, "TreeNode");
    expect(treeStr(tree)).toBe(JSON.stringify(tree));

    const { validator: exprVal, code: exprCode } = await compileTypeValidator(src, "Expr");
    expect(exprCode).toContain("switch (v.kind)");
    const ast = {
      kind: "add",
      left: { kind: "lit", value: 1 },
      right: { kind: "neg", inner: { kind: "lit", value: 2 } },
    };
    expect(exprVal.is(ast)).toBe(true);
    expect(exprVal.is({ kind: "neg", inner: { kind: "lit", value: "oops" } })).toBe(false);

    const { validator: jsonVal } = await compileTypeValidator(src, "JsonValue");
    expect(jsonVal.is({ a: [1, true, null, "hi", { nested: [] }] })).toBe(true);
    expect(jsonVal.is({ a: [undefined] })).toBe(false);
  });
});

describe("@turboschema/typia — typia.tags.* constraints", () => {
  test("enforces string, number, bigint, and array tags from real 'typia' package", async () => {
    const src = `
      import type { tags } from "typia";

      export interface TaggedUser {
        username: string & tags.MinLength<2> & tags.MaxLength<16> & tags.Pattern<"^[a-z0-9_]+$">;
        email: string & tags.Format<"email">;
        id: string & tags.Format<"uuid">;
        website: string & tags.Format<"url">;
        ip: string & tags.Format<"ipv4">;
        ip6: string & tags.Format<"ipv6">;
        born: string & tags.Format<"date">;
        createdAt: string & tags.Format<"date-time">;
        pwd: string & tags.Format<"password">;
        bio: string & tags.MaxLength<4> & tags.Example<"hi">;
        age: number & tags.Type<"uint8"> & tags.Minimum<18> & tags.Maximum<120>;
        port: number & tags.Type<"uint16">;
        delta: number & tags.Type<"int32">;
        score: number & tags.ExclusiveMinimum<0> & tags.ExclusiveMaximum<100> & tags.MultipleOf<0.5>;
        ratio: number & tags.Type<"float">;
        exact: number & tags.Type<"double">;
        roles: string[] & tags.MinItems<1> & tags.MaxItems<3>;
      }

      export interface BigIntTagged {
        signed: bigint & tags.Type<"int64"> & tags.Minimum<-100n> & tags.Maximum<100n>;
        unsigned: bigint & tags.Type<"uint64"> & tags.MultipleOf<5n>;
      }

      export type ConstStatus =
        | tags.Constant<"active", { title: "Active" }>
        | tags.Constant<"archived", { title: "Archived" }>;
    `;

    const { validator } = await compileTypeValidator(src, "TaggedUser");
    const valid = {
      username: "leo_1",
      email: "leo@example.com",
      id: "550e8400-e29b-41d4-a716-446655440000",
      website: "https://example.com/path",
      ip: "192.168.1.1",
      ip6: "2001:db8::1",
      born: "2024-02-29",
      createdAt: "2024-02-29T12:30:00Z",
      pwd: "anything-goes-for-password-format",
      bio: "😀😀😀😀",
      age: 30,
      port: 8080,
      delta: -42,
      score: 12.5,
      ratio: 1.5,
      exact: 3.14159,
      roles: ["admin"],
    };

    expect(validator.is(valid)).toBe(true);
    // Code-point counting: 4 emoji = 4 code points (passes MaxLength<4>); 5 emoji fails
    expect(validator.is({ ...valid, bio: "😀😀😀😀😀" })).toBe(false);
    // Pattern & MinLength
    expect(validator.is({ ...valid, username: "a" })).toBe(false);
    expect(validator.is({ ...valid, username: "BAD_UPPER" })).toBe(false);
    // Formats
    expect(validator.is({ ...valid, email: "not-an-email" })).toBe(false);
    expect(validator.is({ ...valid, id: "not-a-uuid" })).toBe(false);
    expect(validator.is({ ...valid, website: "not-a-url" })).toBe(false);
    expect(validator.is({ ...valid, ip: "999.1.1.1" })).toBe(false);
    expect(validator.is({ ...valid, ip6: "not-ipv6" })).toBe(false);
    // Non-leap-year Feb 29 rejected by Gregorian regex
    expect(validator.is({ ...valid, born: "2023-02-29" })).toBe(false);
    expect(validator.is({ ...valid, createdAt: "2024-02-29 12:30:00" })).toBe(false);
    // Numeric tags
    expect(validator.is({ ...valid, age: 17 })).toBe(false);
    expect(validator.is({ ...valid, age: 30.5 })).toBe(false);
    expect(validator.is({ ...valid, port: 70000 })).toBe(false);
    expect(validator.is({ ...valid, delta: 2147483648 })).toBe(false);
    expect(validator.is({ ...valid, score: 0 })).toBe(false);
    expect(validator.is({ ...valid, score: 100 })).toBe(false);
    expect(validator.is({ ...valid, score: 12.3 })).toBe(false);
    expect(validator.is({ ...valid, ratio: 1e39 })).toBe(false);
    // Array tags
    expect(validator.is({ ...valid, roles: [] })).toBe(false);
    expect(validator.is({ ...valid, roles: ["a", "b", "c", "d"] })).toBe(false);

    const { validator: bigVal } = await compileTypeValidator(src, "BigIntTagged");
    expect(bigVal.is({ signed: 0n, unsigned: 25n })).toBe(true);
    expect(bigVal.is({ signed: 101n, unsigned: 25n })).toBe(false);
    expect(bigVal.is({ signed: 0n, unsigned: -5n })).toBe(false);
    expect(bigVal.is({ signed: 0n, unsigned: 7n })).toBe(false);

    const { validator: constVal } = await compileTypeValidator(src, "ConstStatus");
    expect(constVal.is("active")).toBe(true);
    expect(constVal.is("archived")).toBe(true);
    expect(constVal.is("other")).toBe(false);
  });
});

describe("@turboschema/typia — strict fail-fast on unsupported types", () => {
  const unsupportedCases: Array<[string, string, RegExp]> = [
    ["function type", "export type T = (x: number) => string;", /function/i],
    ["object with method", "export interface T { id: string; run(): void; }", /method/i],
    [
      "class with method",
      "export class T { x = 1; greet() { return 'hi'; } }",
      /method/i,
    ],
    [
      "class with private field",
      "export class T { private secret = 'x'; x = 1; }",
      /private/i,
    ],
    ["symbol type", "export type T = symbol;", /symbol/i],
    ["RegExp built-in", "export type T = RegExp;", /RegExp/i],
    ["Promise built-in", "export type T = Promise<string>;", /Promise/i],
    [
      "unsupported custom TagBase",
      `import type { tags } from "typia";
       type Custom = tags.TagBase<{ target: "string"; kind: "mySecret"; value: true; validate: "$input.startsWith('s_')" }>;
       export type T = string & Custom;`,
      /unsupported string tag 'mySecret'/i,
    ],
    [
      "UniqueItems<true>",
      `import type { tags } from "typia";
       export type T = string[] & tags.UniqueItems<true>;`,
      /UniqueItems/i,
    ],
    [
      "invalid regex in Pattern",
      `import type { tags } from "typia";
       export type T = string & tags.Pattern<"[unclosed">;`,
      /invalid regex/i,
    ],
    ["non-trailing tuple rest", "export type T = [...string[], number];", /non-trailing/i],
    ["bare object keyword", "export type T = object;", /bare 'object'/i],
  ];

  for (const [label, src, pattern] of unsupportedCases) {
    test(`hard-fails with TurboSchemaCompileError on ${label}`, () => {
      expect(() => extractTypeFromSource(src, "T")).toThrow(TurboSchemaCompileError);
      expect(() => extractTypeFromSource(src, "T")).toThrow(pattern);
    });
  }
});

describe("@turboschema/typia — fast-check property tests", () => {
  test("agrees with reference oracle on arbitrary objects & round-trips JSON stringify/parse", async () => {
    const src = `
      import type { tags } from "typia";
      export interface Item {
        id: number & tags.Type<"int32"> & tags.Minimum<0>;
        name: string & tags.MinLength<1> & tags.MaxLength<20>;
        tag?: "a" | "b";
        scores: (number & tags.Minimum<0> & tags.Maximum<100>)[];
      }
      export type Packet =
        | { kind: "item"; item: Item }
        | { kind: "ping"; seq: number & tags.Type<"uint32"> };
    `;

    const { validator } = await compileTypeValidator(src, "Packet");
    const { jsonParser } = await compileTypeJson(src, "Packet");
    const { stringify } = await compileTypeStringify(src, "Packet");

    function oracleItem(v: unknown): boolean {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
      const id: unknown = Reflect.get(v, "id");
      const name: unknown = Reflect.get(v, "name");
      const scores: unknown = Reflect.get(v, "scores");
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > 2147483647) return false;
      if (typeof name !== "string") return false;
      const cpLen = Array.from(name).length;
      if (cpLen < 1 || cpLen > 20) return false;
      if ("tag" in v) {
        const tag: unknown = Reflect.get(v, "tag");
        if (tag !== undefined && tag !== "a" && tag !== "b") return false;
      }
      if (!Array.isArray(scores)) return false;
      for (const s of scores) {
        if (typeof s !== "number" || !Number.isFinite(s) || s < 0 || s > 100) return false;
      }
      return true;
    }

    function oraclePacket(v: unknown): boolean {
      if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
      const kind: unknown = Reflect.get(v, "kind");
      if (kind === "item") return oracleItem(Reflect.get(v, "item"));
      if (kind === "ping") {
        const seqVal: unknown = Reflect.get(v, "seq");
        return (
          typeof seqVal === "number" &&
          Number.isInteger(seqVal) &&
          seqVal >= 0 &&
          seqVal <= 4294967295
        );
      }
      return false;
    }

    const validItemArb = fc.record(
      {
        id: fc.integer({ min: 0, max: 1_000_000 }),
        name: fc.string({ minLength: 1, maxLength: 12 }),
        tag: fc.constantFrom("a" as const, "b" as const),
        scores: fc.array(fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }), {
          maxLength: 5,
        }),
      },
      { requiredKeys: ["id", "name", "scores"] },
    );

    const validPacketArb = fc.oneof(
      validItemArb.map((item) => ({ kind: "item" as const, item })),
      fc.integer({ min: 0, max: 1_000_000 }).map((seqVal) => ({ kind: "ping" as const, seq: seqVal })),
    );

    // 1. Valid packets pass validation and round-trip identically through stringify -> assertParse
    fc.assert(
      fc.property(validPacketArb, (pkt) => {
        expect(validator.is(pkt)).toBe(true);
        const valRes = validator.safeParse(pkt);
        expect(valRes).toEqual({ success: true, data: pkt });

        const serialized = stringify(pkt);
        expect(serialized).toBe(JSON.stringify(pkt));
        const parsed = jsonParser.parse(serialized);
        expect(parsed).toEqual(JSON.parse(serialized));
      }),
      { numRuns: 150 },
    );

    // 2. Arbitrary/mutated inputs match oracle 100% and produce well-formed Typia error records
    const messyArb = fc.oneof(
      fc.anything(),
      fc.record({
        kind: fc.oneof(fc.constant("item"), fc.constant("ping"), fc.string()),
        seq: fc.oneof(fc.integer({ min: -5, max: 5 }), fc.double(), fc.string()),
        item: fc.oneof(
          fc.constant(null),
          fc.record({
            id: fc.oneof(fc.integer({ min: -5, max: 5 }), fc.double(), fc.string()),
            name: fc.oneof(fc.string({ maxLength: 25 }), fc.integer()),
            tag: fc.oneof(fc.constant("a"), fc.constant("bad"), fc.constant(undefined)),
            scores: fc.oneof(fc.array(fc.oneof(fc.integer({ min: -10, max: 110 }), fc.string())), fc.constant("bad")),
          }),
        ),
      }),
    );

    fc.assert(
      fc.property(messyArb, (val) => {
        const expected = oraclePacket(val);
        expect(validator.is(val)).toBe(expected);
        const res = validator.safeParse(val);
        expect(res.success).toBe(expected);
        if (!res.success) {
          expect(res.errors.length).toBeGreaterThanOrEqual(1);
          const first = res.errors[0];
          expect(first?.path.startsWith("$input")).toBe(true);
          expect(typeof first?.expected).toBe("string");
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("@turboschema/typia — end-to-end esbuild & Vite bundling (zero typia runtime, zero eval)", () => {
  test("compiles native 'typia' call sites (assert, is, validate, create*, json.*) in esbuild & Vite with ZERO typia runtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-typia-e2e-"));
    try {
      await writeFile(
        join(dir, "types.ts"),
        `
import type { tags } from "typia";

export interface User {
  id: number & tags.Type<"uint32">;
  email: string & tags.Format<"email">;
  name: string & tags.MinLength<1> & tags.MaxLength<32>;
  role?: "admin" | "member";
}

export type Msg =
  | { type: "join"; user: User }
  | { type: "leave"; id: number & tags.Type<"uint32"> };
`,
        "utf8",
      );

      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import typia, { tags } from "typia";
import type { Msg, User } from "./types";

interface Ping {
  seq: number & tags.Type<"int32"> & tags.Minimum<0>;
}

export function assertMsg(x: unknown) {
  return typia.assert<Msg>(x);
}

export function isMsg(x: unknown) {
  return typia.is<Msg>(x);
}

export function validateMsg(x: unknown) {
  return typia.validate<Msg>(x);
}

export const checkUser = typia.createAssert<User>();
export const isUser = typia.createIs<User>();
export const validateUser = typia.createValidate<User>();
export const assertExactPing = typia.createAssertEquals<Ping>();
export const parseMsgJson = (s: string) => typia.json.assertParse<Msg>(s);
export const tryParseMsgJson = (s: string) => typia.json.isParse<Msg>(s);
export const validateMsgJson = (s: string) => typia.json.validateParse<Msg>(s);
export const stringifyMsg = (m: Msg) => typia.json.stringify<Msg>(m);
export const fastStringifyUser = typia.json.createStringify<User>();

export function shadowedTypia(typia: { is: (v: unknown) => string }, x: unknown) {
  return typia.is(x);
}
`,
        "utf8",
      );

      // 1. esbuild bundle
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
      const code = esb.outputFiles[0]?.text ?? "";

      // Zero typia runtime and zero eval/new Function
      expect(code).not.toContain("node_modules/typia");
      expect(code).not.toContain("TypeGuardError");
      expect(code).not.toContain("@typia/");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
      // Discriminated union O(1) switch present
      expect(code).toContain("switch (v.type)");

      const mod = await loadBundle(code, dir, "esbuild-bundle.mjs");
      const assertMsg = mod.assertMsg;
      const isMsg = mod.isMsg;
      const validateMsg = mod.validateMsg;
      const checkUser = mod.checkUser;
      const isUser = mod.isUser;
      const validateUser = mod.validateUser;
      const assertExactPing = mod.assertExactPing;
      const parseMsgJson = mod.parseMsgJson;
      const tryParseMsgJson = mod.tryParseMsgJson;
      const validateMsgJson = mod.validateMsgJson;
      const stringifyMsg = mod.stringifyMsg;
      const fastStringifyUser = mod.fastStringifyUser;
      const shadowedTypia = mod.shadowedTypia;

      if (
        typeof assertMsg !== "function" ||
        typeof isMsg !== "function" ||
        typeof validateMsg !== "function" ||
        typeof checkUser !== "function" ||
        typeof isUser !== "function" ||
        typeof validateUser !== "function" ||
        typeof assertExactPing !== "function" ||
        typeof parseMsgJson !== "function" ||
        typeof tryParseMsgJson !== "function" ||
        typeof validateMsgJson !== "function" ||
        typeof stringifyMsg !== "function" ||
        typeof fastStringifyUser !== "function" ||
        typeof shadowedTypia !== "function"
      ) {
        throw new Error("missing expected bundle exports");
      }

      const goodUser = { id: 7, email: "leo@example.com", name: "Leo", role: "admin" };
      const goodMsg = { type: "join", user: goodUser };

      expect(assertMsg(goodMsg)).toBe(goodMsg);
      expect(() => assertMsg({ type: "join", user: { ...goodUser, email: "bad" } })).toThrow(
        /\$input\.user\.email/,
      );
      expect(isMsg(goodMsg)).toBe(true);
      expect(isMsg({ type: "leave", id: -1 })).toBe(false);

      expect(validateMsg(goodMsg)).toEqual({ success: true, data: goodMsg });
      expect(validateMsg({ type: "leave", id: -5 })).toEqual({
        success: false,
        data: { type: "leave", id: -5 },
        errors: [
          {
            path: "$input.id",
            expected: "expected uint32",
            value: -5,
          },
        ],
      });

      expect(checkUser(goodUser)).toBe(goodUser);
      expect(isUser(goodUser)).toBe(true);
      expect(validateUser({ ...goodUser, name: "" })).toMatchObject({
        success: false,
        errors: [{ path: "$input.name", value: "" }],
      });

      // Strict equals rejects extra properties
      expect(assertExactPing({ seq: 0 })).toEqual({ seq: 0 });
      expect(() => assertExactPing({ seq: 0, extra: 1 })).toThrow(/unrecognized keys/);

      // JSON parse & stringify
      const rawJson = stringifyMsg(goodMsg);
      expect(rawJson).toBe(JSON.stringify(goodMsg));
      expect(parseMsgJson(rawJson)).toEqual(goodMsg);
      expect(() => parseMsgJson("{bad json")).toThrow(/invalid JSON/);
      expect(tryParseMsgJson(rawJson)).toEqual(goodMsg);
      expect(tryParseMsgJson('{"type":"leave","id":-1}')).toBeNull();
      expect(tryParseMsgJson("{bad")).toBeNull();
      expect(validateMsgJson(rawJson)).toEqual({ success: true, data: goodMsg });
      expect(validateMsgJson('{"type":"leave","id":-1}')).toMatchObject({
        success: false,
        errors: [{ path: "$input.id", value: -1 }],
      });
      expect(fastStringifyUser(goodUser)).toBe(JSON.stringify(goodUser));

      // Lexical shadowing untouched
      expect(shadowedTypia({ is: (v: unknown) => `shadow:${String(v)}` }, 42)).toBe("shadow:42");

      // 2. Vite bundle
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: { alias: { "@turboschema/runtime": RUNTIME_ENTRY } },
        plugins: [turboschema({ runtimeSpecifier: RUNTIME_ENTRY })],
        build: {
          outDir: join(dir, "dist"),
          minify: false,
          lib: { entry, formats: ["es"], fileName: "worker" },
        },
      });
      const first = Array.isArray(viteOut) ? viteOut[0] : viteOut;
      if (!first || !("output" in first)) throw new Error("missing vite output");
      const chunk = first.output.find((o) => o.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("missing chunk");
      expect(chunk.code).not.toContain("node_modules/typia");
      expect(chunk.code).not.toContain("TypeGuardError");
      expect(chunk.code).not.toContain("@typia/");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
      expect(chunk.code).toContain("switch (v.type)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("supports direct '@turboschema/typia' named imports & hard-fails build on unsupported types", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-typia-pkg-"));
    try {
      const entry = join(dir, "app.ts");
      await writeFile(
        entry,
        `
import { assert, is, validate, json, type tags } from "@turboschema/typia";

interface Metric {
  name: string & tags.MinLength<1>;
  value: number & tags.Minimum<0>;
}

export const check = (x: unknown) => assert<Metric>(x);
export const guard = (x: unknown) => is<Metric>(x);
export const verify = (x: unknown) => validate<Metric>(x);
export const toJson = (m: Metric) => json.stringify<Metric>(m);
`,
        "utf8",
      );

      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        write: false,
        alias: {
          "@turboschema/runtime": RUNTIME_ENTRY,
          "@turboschema/typia": TYPIA_PKG_ENTRY,
        },
        plugins: [
          turboschemaEsbuild({
            runtimeSpecifier: RUNTIME_ENTRY,
            alias: { "@turboschema/typia": TYPIA_PKG_ENTRY },
          }),
        ],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("requires a @turboschema/* build plugin");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadBundle(code, dir, "app.mjs");
      if (
        typeof mod.check !== "function" ||
        typeof mod.guard !== "function" ||
        typeof mod.verify !== "function" ||
        typeof mod.toJson !== "function"
      ) {
        throw new Error("missing exports");
      }

      const m = { name: "cpu", value: 42 };
      expect(mod.check(m)).toBe(m);
      expect(mod.guard(m)).toBe(true);
      expect(mod.verify({ name: "", value: 1 })).toMatchObject({
        success: false,
        errors: [{ path: "$input.name", value: "" }],
      });
      expect(mod.toJson(m)).toBe('{"name":"cpu","value":42}');

      // Unsupported type inside typia.assert<T>() always fails transform loudly
      const badFile = join(dir, "bad.ts");
      const badSrc = `
import typia from "typia";
class Bad { x = 1; run() {} }
export const f = (x: unknown) => typia.assert<Bad>(x);
`;
      await writeFile(badFile, badSrc, "utf8");
      await expect(
        transformSource(badSrc, badFile, { runtimeSpecifier: RUNTIME_ENTRY }),
      ).rejects.toThrow(TurboSchemaCompileError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("@turboschema/typia — regression tests for fuzz-discovered parity bugs", () => {
  test("tags.MultipleOf uses exact BigInt decimal divisibility (rejects subnormals & non-positive divisors)", async () => {
    const src = `
      import type { tags } from "typia";
      export type MultTenth = number & tags.MultipleOf<0.1>;
      export type MultHalf = number & tags.MultipleOf<0.5>;
      export type MultNeg = number & tags.MultipleOf<-2>;
    `;
    const { validator: tenth } = await compileTypeValidator(src, "MultTenth");
    expect(tenth.is(0)).toBe(true);
    expect(tenth.is(0.3)).toBe(true);
    expect(tenth.is(-0.7)).toBe(true);
    expect(tenth.is(0.35)).toBe(false);
    expect(tenth.is(6.4e-323)).toBe(false);
    expect(tenth.is(1.0485571550985959e-194)).toBe(false);

    const { validator: half } = await compileTypeValidator(src, "MultHalf");
    expect(half.is(1.5)).toBe(true);
    expect(half.is(6.4e-323)).toBe(false);
    expect(half.is(5.947591396269329e-71)).toBe(false);

    const { validator: neg } = await compileTypeValidator(src, "MultNeg");
    expect(neg.is(4)).toBe(false);
    expect(neg.is(0)).toBe(false);
  });

  test("tags.Format<'date-time'>, 'time', and 'regex' match official typia leap-second & RegExp rules", async () => {
    const src = `
      import type { tags } from "typia";
      export type Dt = string & tags.Format<"date-time">;
      export type Tm = string & tags.Format<"time">;
      export type Re = string & tags.Format<"regex">;
    `;
    const { validator: dt } = await compileTypeValidator(src, "Dt");
    expect(dt.is("2016-12-31T23:59:60Z")).toBe(true);
    expect(dt.is("2016-06-30T23:59:60Z")).toBe(true);
    expect(dt.is("2017-01-01T00:59:60+01:00")).toBe(true);
    expect(dt.is("2024-03-15T12:00:60Z")).toBe(false);
    expect(dt.is("2024-01-01T23:59:60Z")).toBe(false);

    const { validator: tm } = await compileTypeValidator(src, "Tm");
    expect(tm.is("23:59:60Z")).toBe(true);
    expect(tm.is("00:59:60+01:00")).toBe(true);
    expect(tm.is("22:59:60-01:00")).toBe(true);
    expect(tm.is("12:00:60Z")).toBe(false);

    const { validator: re } = await compileTypeValidator(src, "Re");
    expect(re.is("^[a-z]+$")).toBe(true);
    expect(re.is("")).toBe(true);
    expect(re.is("[unclosed")).toBe(false);
  });

  test("tags.Type<'float'> matches official typia _isTypeFloat bounds (±34028235e31)", async () => {
    const src = `
      import type { tags } from "typia";
      export type F = number & tags.Type<"float">;
    `;
    const { validator } = await compileTypeValidator(src, "F");
    expect(validator.is(3.4028235e38)).toBe(true);
    expect(validator.is(-3.4028235e38)).toBe(true);
    expect(validator.is(3.5e38)).toBe(false);
    expect(validator.is(-3.5e38)).toBe(false);
  });

  test("Record<number|string, T> validates own __proto__ keys & preserves zero-copy references", async () => {
    const src = `
      export type NumRec = Record<number, number>;
      export type StrRec = Record<string, number>;
      export type OptTuple = [string, number?];
      export type MapWithOptTuple = Map<string, [string, number?]>;
      export interface ReqUndef { a: undefined; b: string | undefined; }
    `;
    const protoPolluted = Object.defineProperty({}, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoValidNum = Object.defineProperty({}, "__proto__", {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const { validator: numRec } = await compileTypeValidator(src, "NumRec");
    expect(numRec.is(protoPolluted)).toBe(false);
    const okNum = { "0": 1, "2": 3 };
    expect(numRec.parse(okNum)).toBe(okNum);

    const { validator: strRec } = await compileTypeValidator(src, "StrRec");
    expect(strRec.is(protoPolluted)).toBe(false);
    expect(strRec.is(protoValidNum)).toBe(true);
    expect(strRec.parse(protoValidNum)).toBe(protoValidNum);

    const { validator: optTup } = await compileTypeValidator(src, "OptTuple");
    const shortTup = ["a"];
    expect(optTup.parse(shortTup)).toBe(shortTup);

    const { validator: mapTup } = await compileTypeValidator(src, "MapWithOptTuple");
    const m = new Map<string, [string, number?]>([["k", ["a"]]]);
    expect(mapTup.parse(m)).toBe(m);

    const { validator: reqUndef } = await compileTypeValidator(src, "ReqUndef");
    const empty = {};
    expect(reqUndef.is(empty)).toBe(true);
    expect(reqUndef.parse(empty)).toBe(empty);
  });

  test("validate<T> _valueAt recovers values for Map numeric keys & dotted object keys; stringify orders array-index keys & preserves declared __proto__", async () => {
    const src = `
      export type NumMap = Map<number, string>;
      export interface Dotted { "a.b": number; }
      export interface IndexOrder { id: number; "0": number; "2": number; }
      export interface DeclaredProto { ["__proto__"]: number; a: string; }
    `;

    const { validator: numMap } = await compileTypeValidator(src, "NumMap");
    const mapRes = numMap.safeParse(new Map<unknown, unknown>([[42, 999]]));
    expect(mapRes.success).toBe(false);
    if (!mapRes.success) {
      expect(mapRes.errors[0]?.path).toBe("$input[42]");
      expect(mapRes.errors[0]?.value).toBe(999);
    }

    const { validator: dotted } = await compileTypeValidator(src, "Dotted");
    const dotRes = dotted.safeParse({ "a.b": "bad" });
    expect(dotRes.success).toBe(false);
    if (!dotRes.success) {
      expect(dotRes.errors[0]?.path).toBe("$input.a.b");
      expect(dotRes.errors[0]?.value).toBe("bad");
    }

    const { stringify: idxStr } = await compileTypeStringify(src, "IndexOrder");
    const idxObj = { id: 1, "0": 2, "2": 3 };
    expect(idxStr(idxObj)).toBe(JSON.stringify(idxObj));

    const { stringify: protoStr } = await compileTypeStringify(src, "DeclaredProto");
    const protoObj = Object.defineProperty({}, "__proto__", {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    Reflect.set(protoObj, "a", "hi");
    expect(protoStr(protoObj)).toBe(JSON.stringify(protoObj));
  });
});
