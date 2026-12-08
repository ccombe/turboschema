import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { ZodOptCompileError, compileSchemaToCode } from "@turboschema/zod/extractor";
import { ZodOptError, compile, compileJson, compileStringify } from "@turboschema/zod";
import { buildCompiledJsonParser, buildCompiledParser } from "./helpers.ts";

describe("zod-opt compiler — primitives & formats", () => {
  test("string checks & formats", async () => {
    const S = z.strictObject({
      id: z.uuid(),
      email: z.email(),
      url: z.url({ protocol: /^https$/ }),
      ts: z.iso.datetime(),
      slug: z.string().min(2).max(16).regex(/^[a-z0-9-]+$/),
      prefixed: z.string().startsWith("do_").endsWith("_v1").includes("room"),
      trimmed: z.string().trim().toLowerCase(),
    });
    const { parser } = await buildCompiledParser(S);

    const valid = {
      id: "550e8400-e29b-41d4-a716-446655440000",
      email: "leo@example.com",
      url: "https://example.com/rooms/1",
      ts: "2026-01-15T12:30:00Z",
      slug: "room-42",
      prefixed: "do_room_v1",
      trimmed: "  HeLLo  ",
    };

    expect(parser.parse(valid)).toEqual({ ...valid, trimmed: "hello" });
    expect(parser.safeParse({ ...valid, id: "not-a-uuid" })).toMatchObject({
      ok: false,
      path: "$.id",
    });
    expect(parser.safeParse({ ...valid, url: "http://insecure.com" })).toMatchObject({
      ok: false,
      path: "$.url",
    });
    expect(parser.safeParse({ ...valid, prefixed: "do_other_v1" })).toMatchObject({
      ok: false,
      path: "$.prefixed",
    });
  });

  test("number formats, bounds, multipleOf, finite checks", async () => {
    const S = z.strictObject({
      fin: z.number(),
      i32: z.int32(),
      u32: z.uint32(),
      safe: z.int().gt(0).lt(100),
      step: z.number().multipleOf(0.07),
    });
    const { parser } = await buildCompiledParser(S);

    const ok = { fin: 3.14, i32: -42, u32: 100, safe: 50, step: 2.03 };
    expect(parser.parse(ok)).toBe(ok); // zero-copy!

    expect(parser.is({ ...ok, fin: Number.NaN })).toBe(false);
    expect(parser.is({ ...ok, fin: Number.POSITIVE_INFINITY })).toBe(false);
    expect(parser.is({ ...ok, i32: 2147483648 })).toBe(false);
    expect(parser.is({ ...ok, u32: -1 })).toBe(false);
    expect(parser.is({ ...ok, safe: 0 })).toBe(false);
    expect(parser.is({ ...ok, safe: 100 })).toBe(false);
    expect(parser.is({ ...ok, step: 2.04 })).toBe(false);
  });

  test("bigint, boolean, date, literal, enum (string + numeric TS enum)", async () => {
    enum NumericStatus {
      Idle = 0,
      Running = 1,
      Done = 2,
    }

    const S = z.strictObject({
      big: z.int64().min(0n),
      ok: z.boolean(),
      at: z.date().min(new Date("2025-01-01T00:00:00Z")),
      ver: z.literal([1, 2]),
      role: z.enum(["admin", "member", "guest"]),
      status: z.enum(NumericStatus),
    });
    const { parser } = await buildCompiledParser(S);

    const val: z.infer<typeof S> = {
      big: 42n,
      ok: true,
      at: new Date("2026-05-01T00:00:00Z"),
      ver: 2,
      role: "admin",
      status: NumericStatus.Running,
    };
    expect(parser.parse(val)).toBe(val); // zero-copy!
    expect(parser.is({ ...val, status: "Running" })).toBe(false); // reverse mapping rejected!
    expect(parser.is({ ...val, big: -1n })).toBe(false);
    expect(parser.is({ ...val, at: new Date("invalid") })).toBe(false);
    expect(parser.is({ ...val, at: new Date("2024-01-01T00:00:00Z") })).toBe(false);
  });

  test("coercion primitives", async () => {
    const S = z.strictObject({
      n: z.coerce.number().int(),
      b: z.coerce.boolean(),
      s: z.coerce.string(),
      d: z.coerce.date(),
    });
    const { parser } = await buildCompiledParser(S);
    const out = parser.parse({ n: "42", b: 1, s: 123, d: "2026-01-01T00:00:00Z" });
    expect(out.n).toBe(42);
    expect(out.b).toBe(true);
    expect(out.s).toBe("123");
    expect(out.d).toEqual(new Date("2026-01-01T00:00:00Z"));
  });
});

describe("zod-opt compiler — objects, containers, combinators", () => {
  test("object modes: strip, strict (zero-copy), loose, catchall", async () => {
    const Strip = z.object({ a: z.string(), b: z.number().optional() });
    const Strict = z.strictObject({ a: z.string(), b: z.number().optional() });
    const Loose = z.looseObject({ a: z.string() });
    const Catchall = z.object({ a: z.string() }).catchall(z.number());

    const [pStrip, pStrict, pLoose, pCatch] = await Promise.all([
      buildCompiledParser(Strip),
      buildCompiledParser(Strict),
      buildCompiledParser(Loose),
      buildCompiledParser(Catchall),
    ]);

    expect(pStrip.parser.parse({ a: "x", extra: 99 })).toEqual({ a: "x" });
    expect("b" in pStrip.parser.parse({ a: "x" })).toBe(false);
    expect("b" in pStrip.parser.parse({ a: "x", b: undefined })).toBe(true);

    const strictIn = { a: "x" };
    expect(pStrict.parser.parse(strictIn)).toBe(strictIn); // zero-copy!
    expect(pStrict.parser.is({ a: "x", extra: undefined })).toBe(false);

    const looseIn = { a: "x", extra: "keep" };
    expect(pLoose.parser.parse(looseIn)).toBe(looseIn); // zero-copy!

    const catchOut: unknown = pCatch.parser.parse({ a: "x", c: 1, d: 2 });
    expect(catchOut).toEqual({ a: "x", c: 1, d: 2 });
    expect(pCatch.parser.is({ a: "x", c: "bad" })).toBe(false);
  });

  test("prototype pollution & Object.prototype property names do not bypass validation", async () => {
    const S = z.strictObject({
      toString: z.string(),
      constructor: z.number(),
    });
    const { parser } = await buildCompiledParser(S);

    expect(parser.is({})).toBe(false);
    expect(parser.is({ toString: "ok" })).toBe(false);
    expect(parser.is({ toString: "ok", constructor: 1 })).toBe(true);
  });

  test("discriminatedUnion compiles to O(1) switch (explicit and auto-detected)", async () => {
    const Explicit = z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("ping"), seq: z.int32() }),
      z.strictObject({ type: z.literal("pong"), seq: z.int32(), rtt: z.number() }),
    ]);
    const Auto = z.union([
      z.strictObject({ kind: z.literal("a"), v: z.string() }),
      z.strictObject({ kind: z.literal("b"), n: z.number() }),
    ]);

    const [pExp, pAuto] = await Promise.all([
      buildCompiledParser(Explicit),
      buildCompiledParser(Auto),
    ]);

    expect(pExp.code).toContain("switch (v.type)");
    expect(pAuto.code).toContain("switch (v.kind)");

    expect(pExp.parser.parse({ type: "ping", seq: 1 })).toEqual({ type: "ping", seq: 1 });
    expect(pExp.parser.safeParse({ type: "unknown", seq: 1 })).toMatchObject({
      ok: false,
      path: "$.type",
    });
    expect(pAuto.parser.parse({ kind: "b", n: 9 })).toEqual({ kind: "b", n: 9 });
  });

  test("arrays, tuples, records (exhaustive & partial), sets, maps", async () => {
    const S = z.strictObject({
      tags: z.array(z.string().min(1)).min(1).max(3),
      pair: z.tuple([z.string(), z.number()], z.boolean()),
      scores: z.record(z.enum(["a", "b"]), z.number()),
      partial: z.partialRecord(z.enum(["x", "y"]), z.number()),
      ids: z.set(z.int()).min(1),
      lookup: z.map(z.string(), z.boolean()).max(2),
    });
    const { parser } = await buildCompiledParser(S);

    const good: z.infer<typeof S> = {
      tags: ["do"],
      pair: ["k", 1, true, false],
      scores: { a: 1, b: 2 },
      partial: { x: 10 },
      ids: new Set([1, 2]),
      lookup: new Map([["a", true]]),
    };
    expect(parser.parse(good)).toBe(good); // zero-copy across all containers!
    expect(parser.is({ ...good, scores: { a: 1 } })).toBe(false); // missing 'b'
    expect(parser.is({ ...good, partial: { x: 10, z: 1 } })).toBe(false); // unknown 'z'
    expect(parser.is({ ...good, pair: ["k"] })).toBe(false);
    expect(parser.is({ ...good, ids: new Set() })).toBe(false);
  });

  test("defaults return fresh mutable instances, prefault, catch, readonly, intersection, pipe", async () => {
    const Defaults = z.strictObject({
      items: z.array(z.string()).default([]),
      name: z.string().trim().prefault("  anon  "),
      safeNum: z.number().catch(0),
      ro: z.strictObject({ x: z.number() }).readonly(),
    });
    const { parser } = await buildCompiledParser(Defaults);

    const a = parser.parse({ safeNum: "not-a-num", ro: { x: 1 } });
    const b = parser.parse({ safeNum: 7, ro: { x: 2 } });

    expect(a.items).toEqual([]);
    expect(a.items).not.toBe(b.items); // fresh array per parse!
    expect(a.name).toBe("anon");
    expect(a.safeNum).toBe(0);
    expect(b.safeNum).toBe(7);
    expect(Object.isFrozen(a.ro)).toBe(true);

    const Inter = z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() }));
    const { parser: pInter } = await buildCompiledParser(Inter);
    expect(pInter.parse({ a: "hi", b: 3, extra: true })).toEqual({ a: "hi", b: 3 });

    const Piped = z.string().trim().pipe(z.string().min(2));
    const { parser: pPipe } = await buildCompiledParser(Piped);
    expect(pPipe.parse("  hi  ")).toBe("hi");
    expect(pPipe.is("  a  ")).toBe(false);
  });

  test("recursive z.lazy() tree schema", async () => {
    type Tree = { value: number; children: Tree[] };
    const TreeSchema: z.ZodType<Tree> = z.lazy(() =>
      z.strictObject({
        value: z.number(),
        children: z.array(TreeSchema),
      }),
    );

    const { parser } = await buildCompiledParser(TreeSchema);
    const tree: Tree = { value: 1, children: [{ value: 2, children: [] }] };
    expect(parser.parse(tree)).toEqual(tree);
    expect(parser.safeParse({ value: 1, children: [{ value: "bad", children: [] }] })).toMatchObject({
      ok: false,
      path: "$.children[0].value",
    });
  });

  test("compiles pure identity branding .transform((v) => v) and .brand() cleanly", async () => {
    const ArrowId = z
      .string()
      .regex(/^[a-z0-9]{4}$/)
      .transform((value) => value);
    const BlockId = z.number().int().positive().transform((v) => {
      return v;
    });
    const FnId = z.string().min(1).transform(function (v) {
      return v;
    });
    const Branded = z.string().min(2).brand<"AccountId">();

    const Combined = z.strictObject({
      a: ArrowId,
      b: BlockId,
      c: FnId,
      d: Branded,
    });

    const { parser } = await buildCompiledParser(Combined);
    const valid = { a: "ab12", b: 7, c: "ok", d: "hi" };
    // Zero-copy preserved through identity branding
    const parsed = parser.parse(valid);
    expect(Object.is(parsed, valid)).toBe(true);
    expect(parser.safeParse({ ...valid, a: "BAD!" })).toMatchObject({ ok: false, path: "$.a" });
    expect(parser.safeParse({ ...valid, b: 0 })).toMatchObject({ ok: false, path: "$.b" });
  });

  test("compileJson parses valid JSON and reports invalid JSON cleanly", async () => {
    const S = z.strictObject({ op: z.literal("inc"), by: z.int32() });
    const { parser } = await buildCompiledJsonParser(S);

    expect(parser.parse('{"op":"inc","by":5}')).toEqual({ op: "inc", by: 5 });
    expect(parser.safeParse("{bad json")).toMatchObject({ ok: false, path: "$" });
    expect(() => parser.parse('{"op":"inc","by":"nope"}')).toThrow(ZodOptError);
  });
});

describe("zod-opt compiler — strict fail-fast build-time errors", () => {
  test("rejects .refine(), .transform(), z.custom(), dynamic defaults/catch, custom overwrite, stateful regex", () => {
    expect(() => compileSchemaToCode(z.string().refine((s) => s.length > 0), { target: "parser" })).toThrow(
      ZodOptCompileError,
    );
    expect(() => compileSchemaToCode(z.string().transform((s) => s.length), { target: "parser" })).toThrow(
      ZodOptCompileError,
    );
    expect(() =>
      compileSchemaToCode(
        z.string().transform((v) => v).refine((v) => v.length > 0),
        { target: "parser" },
      ),
    ).toThrow(ZodOptCompileError);
    expect(() =>
      compileSchemaToCode(
        z.string().transform(async (v) => v),
        { target: "parser" },
      ),
    ).toThrow(ZodOptCompileError);
    expect(() => compileSchemaToCode(z.custom<string>((v) => typeof v === "string"), { target: "parser" })).toThrow(
      ZodOptCompileError,
    );
    expect(() =>
      compileSchemaToCode(z.number().default(() => Math.random()), { target: "parser" }),
    ).toThrow(ZodOptCompileError);
    expect(() =>
      compileSchemaToCode(
        z.string().catch((ctx) => String(ctx.issues.length)),
        { target: "parser" },
      ),
    ).toThrow(ZodOptCompileError);
    expect(() =>
      compileSchemaToCode(z.string().overwrite((s) => `${s}!`), { target: "parser" }),
    ).toThrow(ZodOptCompileError);
    expect(() =>
      compileSchemaToCode(z.string().regex(/abc/g), { target: "parser" }),
    ).toThrow(ZodOptCompileError);
  });
});

describe("zod-opt dev-mode runtime wrapper (src/index.ts)", () => {
  test("delegates cleanly to Zod v4 in dev/test mode", () => {
    const S = z.strictObject({ name: z.string().min(2), count: z.int32() });
    const p = compile(S);
    const pj = compileJson(S);
    const s = compileStringify(S);

    expect(p.parse({ name: "leo", count: 3 })).toEqual({ name: "leo", count: 3 });
    const bad = p.safeParse({ name: "a", count: 3 });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.path).toBe("$.name");
      expect(bad.zodError).toBeDefined();
    }
    expect(pj.parse('{"name":"leo","count":3}')).toEqual({ name: "leo", count: 3 });
    expect(s({ name: "leo", count: 3 })).toBe('{"name":"leo","count":3}');
  });
});
