import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { build as viteBuild } from "vite";
import { zodDoEsbuild } from "../src/plugins/esbuild.ts";
import { zodDo } from "../src/plugins/vite.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "src/runtime.ts");
const PACKAGE_ENTRY = resolve(REPO_ROOT, "src/index.ts");

async function createDoFixture(): Promise<{ dir: string; entry: string }> {
  const dir = await mkdtemp(join(tmpdir(), "zod-do-fixture-"));

  const schemasTs = `
import { z } from "zod";

export const BaseEnvelope = z.strictObject({
  v: z.literal(1),
  roomId: z.uuid(),
  internalOnly: z.string(),
});

export const JoinMessage = BaseEnvelope.omit({ internalOnly: true }).extend({
  type: z.literal("join"),
  user: z.string().min(1).max(32),
});

export const CursorMessage = z.strictObject({
  type: z.literal("cursor"),
  x: z.int32().min(0),
  y: z.int32().min(0),
});

export const ClientMessage = z.discriminatedUnion("type", [JoinMessage, CursorMessage]);
`;

  // Simulates a real Cloudflare Durable Object file importing `cloudflare:workers`!
  const workerTs = `
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { compile, compileJson, compileStringify } from "zod-do";
import { ClientMessage } from "./schemas.ts";

const LocalPing = z.strictObject({
  type: z.literal("ping"),
  seq: z.int32().min(0),
});

export const parseClient = compile(ClientMessage);
export const parsePingJson = compileJson(LocalPing);
export const stringifyClient = compileStringify(ClientMessage);

export class RoomDO extends DurableObject {
  handle(raw: unknown) {
    return parseClient.safeParse(raw);
  }
}
`;

  await writeFile(join(dir, "schemas.ts"), schemasTs, "utf8");
  await writeFile(join(dir, "worker.ts"), workerTs, "utf8");
  return { dir, entry: join(dir, "worker.ts") };
}

function assertCleanProdBundle(bundleCode: string): void {
  // Zero runtime Zod in bundle
  expect(bundleCode).not.toContain("$ZodType");
  expect(bundleCode).not.toContain("$ZodObject");
  expect(bundleCode).not.toContain("ZodError");
  // Zero runtime eval / new Function (required by Cloudflare workerd)
  expect(bundleCode).not.toMatch(/\bnew\s+Function\b/);
  expect(bundleCode).not.toMatch(/\beval\s*\(/);
}

describe("zod-do build plugins — end-to-end Durable Object bundling", () => {
  test("esbuild plugin compiles schemas, strips zod completely, and works with cloudflare:workers", async () => {
    const { dir, entry } = await createDoFixture();
    try {
      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        external: ["cloudflare:workers"],
        write: false,
        minify: false,
        alias: {
          "zod-do": PACKAGE_ENTRY,
          "zod-do/runtime": RUNTIME_ENTRY,
        },
        plugins: [
          zodDoEsbuild({
            runtimeSpecifier: RUNTIME_ENTRY,
          }),
        ],
      });

      const bundleCode = result.outputFiles[0]!.text;
      assertCleanProdBundle(bundleCode);

      // Stub cloudflare:workers only to execute the bundled exports in Bun test
      const runnable = bundleCode.replace(
        /import\s*\{\s*DurableObject\s*\}\s*from\s*["']cloudflare:workers["'];?/,
        "class DurableObject {}",
      );
      const outPath = join(dir, "bundle-esbuild.mjs");
      await writeFile(outPath, runnable, "utf8");
      const mod = (await import(pathToFileURL(outPath).href)) as {
        parseClient: {
          parse(x: unknown): unknown;
          safeParse(x: unknown): { ok: boolean; value?: unknown; path?: string };
          is(x: unknown): boolean;
        };
        parsePingJson: {
          parse(s: string): unknown;
          safeParse(s: string): { ok: boolean; value?: unknown; path?: string };
        };
        stringifyClient: (v: unknown) => string;
      };

      const validJoin = {
        v: 1,
        type: "join",
        roomId: "550e8400-e29b-41d4-a716-446655440000",
        user: "leo",
      };
      expect(mod.parseClient.parse(validJoin)).toBe(validJoin); // zero-copy!
      expect(mod.parseClient.safeParse({ ...validJoin, internalOnly: "leak" })).toMatchObject({
        ok: false,
        path: "$",
      });
      expect(mod.parseClient.is({ type: "cursor", x: 10, y: 20 })).toBe(true);
      expect(mod.parseClient.is({ type: "cursor", x: -1, y: 20 })).toBe(false);

      expect(mod.parsePingJson.parse('{"type":"ping","seq":4}')).toEqual({ type: "ping", seq: 4 });
      expect(mod.parsePingJson.safeParse("{bad")).toMatchObject({ ok: false, path: "$" });

      expect(JSON.parse(mod.stringifyClient(validJoin))).toEqual(validJoin);
      expect(mod.stringifyClient(validJoin)).toBe(
        '{"v":1,"roomId":"550e8400-e29b-41d4-a716-446655440000","type":"join","user":"leo"}',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Vite 8 plugin compiles schemas on build, drops zod, and leaves dev on Zod v4", async () => {
    const plugin = zodDo();
    expect(plugin.apply).toBe("build"); // dev stays on Zod v4 by default!

    const { dir, entry } = await createDoFixture();
    try {
      const outDir = join(dir, "dist");
      const output = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: {
          alias: {
            "zod-do/runtime": RUNTIME_ENTRY,
            "zod-do": PACKAGE_ENTRY,
          },
        },
        plugins: [
          zodDo({
            runtimeSpecifier: RUNTIME_ENTRY,
          }),
        ],
        build: {
          outDir,
          minify: false,
          lib: {
            entry,
            formats: ["es"],
            fileName: "worker",
          },
          rollupOptions: {
            external: ["cloudflare:workers"],
          },
        },
      });

      const chunks = Array.isArray(output) ? output : [output];
      const first = chunks[0];
      if (!first || !("output" in first)) {
        throw new Error("expected RollupOutput from vite build");
      }
      const chunk = first.output.find((item) => item.type === "chunk");
      if (!chunk || chunk.type !== "chunk") {
        throw new Error("expected JS chunk in Vite output");
      }

      assertCleanProdBundle(chunk.code);

      const runnable = chunk.code.replace(
        /import\s*\{\s*DurableObject\s*\}\s*from\s*["']cloudflare:workers["'];?/,
        "class DurableObject {}",
      );
      const outPath = join(dir, "bundle-vite.mjs");
      await writeFile(outPath, runnable, "utf8");
      const mod = (await import(pathToFileURL(outPath).href)) as {
        parseClient: { parse(x: unknown): unknown; is(x: unknown): boolean };
        parsePingJson: { parse(s: string): unknown };
        stringifyClient: (v: unknown) => string;
      };

      const msg = { type: "cursor", x: 5, y: 9 };
      expect(mod.parseClient.parse(msg)).toBe(msg);
      expect(mod.parseClient.is({ type: "cursor", x: 5, y: "bad" })).toBe(false);
      expect(mod.parsePingJson.parse('{"type":"ping","seq":0}')).toEqual({ type: "ping", seq: 0 });
      expect(mod.stringifyClient(msg)).toBe('{"type":"cursor","x":5,"y":9}');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
