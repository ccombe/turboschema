import { describe, expect, test } from "bun:test";
import {
  BUNDLER_META,
  BUNDLER_ORDER,
  formatConfigSnippet,
  formatInstallCommand,
  formatRatio,
  formatValue,
  LIBRARY_BENCHMARKS,
  LIBRARY_ORDER,
  METRIC_GROUPS,
  OPTIMIZE_ORDER,
} from "../src/benchmarks.ts";
import { BLINK_MS, SETTLED_MS, STILL, ZAP_MS, blink, entrance, zap } from "../src/bolt.ts";
import app, { onboarding } from "../src/worker.ts";

describe("turboschema.leostera.dev worker", () => {
  test("serves /llms.txt with onboarding instructions and cache headers", async () => {
    const res = await app.request("https://turboschema.leostera.dev/llms.txt", undefined, {
      ASSETS: { fetch: async () => new Response("asset", { status: 200 }) },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await res.text();
    expect(body).toBe(onboarding);
    expect(body).toContain("bun add -D @turboschema/vite");
    expect(body).toContain("@turboschema/vite");
    expect(body).toContain('optimize: "balanced"');
  });

  test("falls through to ASSETS for non-/llms.txt paths", async () => {
    const res = await app.request("https://turboschema.leostera.dev/", undefined, {
      ASSETS: { fetch: async () => new Response("<html>ok</html>", { status: 200 }) },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>ok</html>");
  });

  test("benchmark dataset covers all 6 libraries × 3 optimize presets with valid formatting", () => {
    expect(LIBRARY_ORDER).toEqual(["zod", "valibot", "arktype", "effect", "yup", "typia"]);
    expect(OPTIMIZE_ORDER).toEqual(["balanced", "size", "speed"]);

    for (const libId of LIBRARY_ORDER) {
      const lib = LIBRARY_BENCHMARKS[libId];
      for (const opt of OPTIMIZE_ORDER) {
        const sample = lib.turbo[opt];
        for (const group of METRIC_GROUPS) {
          for (const row of group.rows) {
            const val = sample[row.field];
            expect(val).toBeGreaterThan(0);
            expect(formatValue(val, row.unit)).toMatch(/(KB|ns|ms)$/);
            if (lib.native) {
              const nat = lib.native[row.field];
              expect(nat).toBeGreaterThan(0);
              const ratioText = formatRatio(nat, val, row.verb);
              if (val <= nat) {
                expect(ratioText).toContain(row.verb);
              } else {
                expect(ratioText).toMatch(/(larger|more|slower)$/);
              }
            }
          }
        }
      }
    }

    for (const bundler of BUNDLER_ORDER) {
      expect(formatInstallCommand(bundler)).toBe(`bun add -D ${BUNDLER_META[bundler].pkg}`);
      expect(formatConfigSnippet(bundler, "balanced")).toBe(`${BUNDLER_META[bundler].fnName}()`);
      expect(formatConfigSnippet(bundler, "size")).toBe(
        `${BUNDLER_META[bundler].fnName}({ optimize: "size" })`,
      );
      expect(formatConfigSnippet(bundler, "speed")).toBe(
        `${BUNDLER_META[bundler].fnName}({ optimize: "speed" })`,
      );
    }

    const valibot = LIBRARY_BENCHMARKS.valibot;
    const valNative = valibot.native;
    expect(valNative).not.toBeNull();
    if (valNative) {
      expect(valibot.turbo.size.bundleGzipKb).toBeLessThan(valNative.bundleGzipKb);
      expect(valibot.turbo.size.bundleMinKb).toBeLessThan(valNative.bundleMinKb);
    }
  });

  test("golden bolt ZAAP landing flashes leader, bursts sparks, settles cleanly, and cycles zap", () => {
    expect(entrance(60).leader).toBeGreaterThan(0);
    expect(entrance(130).flash).toBeGreaterThan(0);
    expect(entrance(160).burst).toBeGreaterThan(0);
    expect(entrance(SETTLED_MS)).toEqual({
      leader: 0,
      alpha: 1,
      flash: 0,
      burst: 0,
      dx: 0,
      dy: 0,
      scaleX: 1,
      scaleY: 1,
      eyes: 1,
      glint: 1,
    });
    expect(blink(0)).toBe(0);
    expect(blink(BLINK_MS / 2)).toBeCloseTo(1, 5);
    expect(blink(BLINK_MS)).toBeCloseTo(0, 5);
    expect(zap(0)).toEqual(STILL);
    expect(zap(ZAP_MS * 0.14).mood).toBe("charge");
    expect(zap(ZAP_MS * 0.14).crackle).toBeGreaterThan(0);
    expect(zap(ZAP_MS * 0.34).mood).toBe("grin");
    expect(zap(ZAP_MS * 0.34).flash).toBeGreaterThan(0);
    expect(zap(ZAP_MS * 0.34).burst).toBeGreaterThan(0);
    expect(zap(ZAP_MS)).toEqual(STILL);
  });
});
