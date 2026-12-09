/**
 * End-to-end tests for turboschema's zero-code-change auto-optimization mode:
 * drop `turboschema()` into esbuild or Vite with ZERO changes to Zod or Valibot app code.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import { transformSource } from "@turboschema/transform";
import { turboschema } from "@turboschema/vite";
import { turboschema as umbrellaEsbuild } from "turboschema/esbuild";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");

async function loadModule(code: string, dir: string, name: string): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) out[k] = v;
  return out;
}

describe("turboschema zero-code-change auto mode", () => {
  test("Zod single-file: compiles .parse() and .safeParse() with native return shapes and strips zod 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-auto-zod-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import * as z from "zod";

const Base = z.strictObject({
  type: z.literal("cursor"),
  x: z.int32().min(0),
});
const Cursor = Base.extend({ y: z.int32().min(0) });

const Message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  Cursor,
]);

export function parseRaw(raw: string) {
  return Message.parse(JSON.parse(raw));
}

export function safeParseVal(val: unknown) {
  return Message.safeParse(val);
}

export function inlineCheck(val: unknown) {
  return z.strictObject({ ok: z.boolean() }).parse(val);
}
`,
        "utf8",
      );

      // 1. esbuild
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
      expect(code).not.toContain("ZodError");
      expect(code).not.toContain("node_modules/zod");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadModule(code, dir, "bundle.mjs");
      const parseRaw = mod.parseRaw;
      const safeParseVal = mod.safeParseVal;
      const inlineCheck = mod.inlineCheck;
      if (
        typeof parseRaw !== "function" ||
        typeof safeParseVal !== "function" ||
        typeof inlineCheck !== "function"
      ) {
        throw new Error("missing exports");
      }

      expect(parseRaw('{"type":"cursor","x":10,"y":20}')).toEqual({
        type: "cursor",
        x: 10,
        y: 20,
      });
      expect(() => parseRaw('{"type":"cursor","x":-1,"y":20}')).toThrow(/expected number >= 0/);

      const okRes = safeParseVal({ type: "join", user: "leo" });
      expect(okRes).toEqual({ success: true, data: { type: "join", user: "leo" } });

      const errRes: unknown = safeParseVal({ type: "join", user: "" });
      expect(errRes).toMatchObject({
        success: false,
        error: {
          name: "TurboSchemaError",
          path: "$.user",
          issues: [{ path: "$.user" }],
        },
      });

      expect(inlineCheck({ ok: true })).toEqual({ ok: true });

      // 2. Vite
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
      expect(chunk.code).not.toContain("ZodError");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Zod cross-file schema import: tree-shakes schemas.ts and zod to 0 bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-auto-xfile-"));
    try {
      await writeFile(
        join(dir, "schemas.ts"),
        `
import * as z from "zod";
export const UserSchema = z.strictObject({
  id: z.string().min(1),
  role: z.enum(["admin", "member"]),
});
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { UserSchema } from "./schemas";

export function validateUser(raw: unknown) {
  return UserSchema.safeParse(raw);
}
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
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ZodError");
      expect(code).not.toContain("node_modules/zod");

      const mod = await loadModule(code, dir, "handler.mjs");
      if (typeof mod.validateUser !== "function") throw new Error("missing export");
      expect(mod.validateUser({ id: "u1", role: "admin" })).toEqual({
        success: true,
        data: { id: "u1", role: "admin" },
      });
      expect(mod.validateUser({ id: "u1", role: "guest" })).toMatchObject({
        success: false,
        error: { path: "$.role" },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Valibot zero-code-change (namespace & named imports): compiles v.parse/safeParse/is and strips valibot 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-auto-vb-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import * as v from "valibot";

const Payload = v.variant("kind", [
  v.strictObject({ kind: v.literal("ping"), seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
  v.strictObject({ kind: v.literal("msg"), text: v.pipe(v.string(), v.minLength(1)) }),
]);

export const parsePayload = (x: unknown) => v.parse(Payload, x);
export const safeParsePayload = (x: unknown) => v.safeParse(Payload, x);
export const isPayload = (x: unknown) => v.is(Payload, x);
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
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("node_modules/valibot");
      expect(code).not.toContain("ValiError");

      const mod = await loadModule(code, dir, "vb.mjs");
      if (
        typeof mod.parsePayload !== "function" ||
        typeof mod.safeParsePayload !== "function" ||
        typeof mod.isPayload !== "function"
      ) {
        throw new Error("missing exports");
      }

      const ping = { kind: "ping", seq: 3 };
      expect(mod.parsePayload(ping)).toBe(ping);
      expect(mod.safeParsePayload(ping)).toEqual({ success: true, output: ping });
      expect(mod.safeParsePayload({ kind: "ping", seq: -1 })).toMatchObject({
        success: false,
        issues: [{ path: "$.seq" }],
      });
      expect(mod.isPayload(ping)).toBe(true);
      expect(mod.isPayload({ kind: "nope" })).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("graceful fallback for .refine() / non-schemas, strict error with onUnsupported: 'error', and shadowing safety", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-auto-fb-"));
    try {
      const entry = join(dir, "mixed.ts");
      const source = `
import * as z from "zod";

const Fast = z.strictObject({ n: z.int32() });
const Custom = z.string().superRefine((s, ctx) => { if (!s.startsWith("ok_")) ctx.addIssue({ code: "custom", message: "bad" }); });

export const runFast = (x: unknown) => Fast.parse(x);
export const runCustom = (x: unknown) => Custom.parse(x);
export const runShadowed = (Fast: { parse(v: string): string }, s: string) => Fast.parse(s);
`;
      await writeFile(entry, source, "utf8");

      // Default: compiles Fast, falls back to Zod for Custom, never touches shadowed parameter
      const res = await transformSource(source, entry, { runtimeSpecifier: RUNTIME_ENTRY });
      expect(res).not.toBeNull();
      expect(res?.virtualModules.filter((m) => !m.id.includes("/sub-")).length).toBe(1);
      expect(res?.code).toContain("__turboschema_0.parse(x)");
      expect(res?.code).toContain("Custom.parse(x)");
      expect(res?.code).toContain("Fast.parse(s)");

      // Strict mode: fails build loudly on unsupported .refine()
      await expect(
        transformSource(source, entry, {
          runtimeSpecifier: RUNTIME_ENTRY,
          onUnsupported: "error",
        }),
      ).rejects.toThrow(TurboSchemaCompileError);

      // auto: false disables zero-code-change rewriting
      const disabled = await transformSource(source, entry, {
        runtimeSpecifier: RUNTIME_ENTRY,
        auto: false,
      });
      expect(disabled).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("all-in-one turboschema umbrella package (turboschema/esbuild + turboschema/zod)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-umbrella-"));
    try {
      const entry = join(dir, "app.ts");
      await writeFile(
        entry,
        `
import * as z from "zod";
import * as v from "valibot";
import { compileStringify } from "turboschema/zod";

const ZodEvent = z.strictObject({ kind: z.literal("a"), n: z.int32() });
const ValibotEvent = v.strictObject({ kind: v.literal("b"), s: v.string() });

export const parseZod = (x: unknown) => ZodEvent.safeParse(x);
export const parseValibot = (x: unknown) => v.safeParse(ValibotEvent, x);
export const stringifyZod = compileStringify(ZodEvent);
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
          "turboschema/runtime": RUNTIME_ENTRY,
          "@turboschema/runtime": RUNTIME_ENTRY,
        },
        plugins: [umbrellaEsbuild()],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ZodError");
      expect(code).not.toContain("ValiError");
      expect(code).not.toMatch(/node_modules\/(?:zod|valibot)/);

      const mod = await loadModule(code, dir, "app.mjs");
      if (
        typeof mod.parseZod !== "function" ||
        typeof mod.parseValibot !== "function" ||
        typeof mod.stringifyZod !== "function"
      ) {
        throw new Error("missing exports");
      }
      expect(mod.parseZod({ kind: "a", n: 42 })).toEqual({
        success: true,
        data: { kind: "a", n: 42 },
      });
      expect(mod.parseValibot({ kind: "b", s: "hi" })).toEqual({
        success: true,
        output: { kind: "b", s: "hi" },
      });
      expect(mod.stringifyZod({ kind: "a", n: 42 })).toBe('{"kind":"a","n":42}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stubs cloudflare:* imports during schema slicing and accepts frontends string shorthand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-cf-stub-"));
    try {
      const sibling = join(dir, "durable.ts");
      const entry = join(dir, "worker.ts");
      await writeFile(
        sibling,
        `
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as v from "valibot";

export class MyDO extends DurableObject {
  hello() { return "world"; }
}
export class MyEntry extends WorkerEntrypoint {}

export const StepMsg = v.strictObject({
  step: v.string(),
  attempt: v.nullish(v.number(), 0),
});
`,
        "utf8",
      );
      await writeFile(
        entry,
        `
import * as v from "valibot";
import { StepMsg } from "./durable.ts";

export function check(raw: unknown) {
  return v.safeParse(StepMsg, raw);
}
`,
        "utf8",
      );

      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        external: ["cloudflare:workers"],
        write: false,
        alias: {
          "turboschema/runtime": RUNTIME_ENTRY,
          "@turboschema/runtime": RUNTIME_ENTRY,
        },
        plugins: [umbrellaEsbuild({ frontends: ["valibot"], onUnsupported: "error" })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ValiError");
      expect(code).not.toMatch(/node_modules\/valibot/);

      const mod = await loadModule(code, dir, "worker.mjs");
      if (typeof mod.check !== "function") throw new Error("missing check");
      expect(mod.check({ step: "init" })).toEqual({
        success: true,
        output: { step: "init", attempt: 0 },
      });
      expect(mod.check({ step: "init", attempt: null })).toEqual({
        success: true,
        output: { step: "init", attempt: 0 },
      });
      expect(mod.check({ step: "init", extra: 1 }).success).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("optimize presets ('size', 'balanced', 'speed') & LTO deduplication preserve exact parity & Spock invariants", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-lto-opt-"));
    try {
      const entry = join(dir, "app.ts");
      await writeFile(
        entry,
        `
import * as v from "valibot";

const Id = v.pipe(v.string(), v.uuid());
const Role = v.picklist(["owner", "admin", "member", "viewer"]);
const Tag = v.pipe(v.string(), v.minLength(1), v.maxLength(32));

const A = v.strictObject({
  id: Id,
  role: Role,
  tags: v.array(Tag),
  note: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(80))),
  retries: v.optional(v.number(), 0),
});
const B = v.strictObject({
  id: Id,
  ownerId: Id,
  role: Role,
  tags: v.array(Tag),
  active: v.boolean(),
});
const C = v.strictObject({
  id: Id,
  actorId: Id,
  role: Role,
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  summary: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(500))),
  priority: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(10)),
  tags: v.array(Tag),
});
const D = v.strictObject({
  id: Id,
  targetId: Id,
  role: Role,
  region: v.pipe(v.string(), v.minLength(2), v.maxLength(16)),
  quota: v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(10000)),
  enabled: v.boolean(),
});
const E = v.strictObject({
  id: Id,
  orgId: Id,
  role: Role,
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  labels: v.array(Tag),
  count: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(999)),
});

export const parseA = (x: unknown) => v.safeParse(A, x);
export const parseB = (x: unknown) => v.safeParse(B, x);
export const parseC = (x: unknown) => v.safeParse(C, x);
export const parseD = (x: unknown) => v.safeParse(D, x);
export const parseE = (x: unknown) => v.safeParse(E, x);
`,
        "utf8",
      );

      const sizes: Record<string, number> = {};
      for (const opt of ["size", "balanced", "speed"] as const) {
        const esb = await esbuild.build({
          entryPoints: [entry],
          bundle: true,
          minify: true,
          format: "esm",
          platform: "neutral",
          mainFields: ["module", "main"],
          write: false,
          alias: {
            "turboschema/runtime": RUNTIME_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [umbrellaEsbuild({ frontends: ["valibot"], optimize: opt })],
        });
        const code = esb.outputFiles[0]?.text ?? "";
        sizes[opt] = code.length;
        expect(code).not.toContain("ValiError");

        const mod = await loadModule(code, dir, `app-${opt}.mjs`);
        if (typeof mod.parseA !== "function" || typeof mod.parseB !== "function") {
          throw new Error("missing exports");
        }
        const uuid = "550e8400-e29b-41d4-a716-446655440000";
        const validA = { id: uuid, role: "admin", tags: ["prod"], retries: 2 };
        const resA = mod.parseA(validA);
        expect(resA).toEqual({ success: true, output: validA });

        const validB = { id: uuid, ownerId: uuid, role: "admin", tags: ["prod"], active: true };
        const resB = mod.parseB(validB);
        expect(resB).toEqual({ success: true, output: validB });
        // Zero-copy on pure non-mutating strictObject across all presets
        expect(resB.output).toBe(validB);

        // Missing defaulted field materializes without mutating caller input
        const defInput = { id: uuid, role: "owner", tags: [] };
        const defRes = mod.parseA(defInput);
        expect(defRes).toEqual({
          success: true,
          output: { id: uuid, role: "owner", tags: [], retries: 0 },
        });
        expect(defRes.output).not.toBe(defInput);
        expect("retries" in defInput).toBe(false);

        // Spock soundness: non-enumerable own required key + extra enumerable key rejected
        const nonEnumExtra: Record<string, unknown> = {
          ownerId: uuid,
          role: "member",
          tags: ["a"],
          active: true,
          extra: 1,
        };
        Object.defineProperty(nonEnumExtra, "id", { value: uuid, enumerable: false });
        expect(mod.parseB(nonEnumExtra).success).toBe(false);

        // Spock soundness: non-plain prototype clones to plain object
        const customProto = Object.assign(Object.create({ inherited: 1 }), {
          id: uuid,
          ownerId: uuid,
          role: "viewer",
          tags: [],
          active: false,
        });
        expect(mod.parseB(customProto).success).toBe(false); // inherited enumerable key rejected

        const cleanProto = Object.assign(Object.create(Object.defineProperty({}, "hidden", { value: 1, enumerable: false })), {
          id: uuid,
          ownerId: uuid,
          role: "viewer",
          tags: [],
          active: false,
        });
        const cleanRes = mod.parseB(cleanProto);
        expect(cleanRes.success).toBe(true);
        expect(cleanRes.output).not.toBe(cleanProto);
        expect(Object.getPrototypeOf(cleanRes.output)).toBe(Object.prototype);
      }

      const sz = sizes.size ?? 0;
      const bal = sizes.balanced ?? 0;
      const spd = sizes.speed ?? 0;
      expect(sz).toBeGreaterThan(0);
      expect(sz).toBeLessThan(bal);
      expect(bal).toBeLessThan(spd);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
