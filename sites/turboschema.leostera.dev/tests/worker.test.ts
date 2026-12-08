import { describe, expect, test } from "bun:test";
import { formatRatio, formatValue, METRIC_ORDER, METRIC_VIEWS } from "../src/benchmarks.ts";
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
    expect(body).toContain("bun add -D turboschema");
    expect(body).toContain("turboschema/vite");
  });

  test("falls through to ASSETS for non-/llms.txt paths", async () => {
    const res = await app.request("https://turboschema.leostera.dev/", undefined, {
      ASSETS: { fetch: async () => new Response("<html>ok</html>", { status: 200 }) },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<html>ok</html>");
  });

  test("benchmark dataset covers all 5 metrics with valid multipliers", () => {
    expect(METRIC_ORDER).toEqual(["bundle", "heap", "rss", "parse", "invalid"]);
    for (const key of METRIC_ORDER) {
      const view = METRIC_VIEWS[key];
      expect(view.rows.length).toBe(5);
      for (const row of view.rows) {
        expect(row.native).toBeGreaterThan(row.turbo);
        expect(formatValue(row.turbo, view.unit)).toMatch(/(KB|ns)$/);
        expect(formatRatio(row.native, row.turbo, view.verb)).toContain(view.verb);
      }
    }
  });

  test("golden bolt animation settles exactly on STILL and cycles through charge -> grin -> happy", () => {
    const settled = entrance(SETTLED_MS);
    expect(settled).toEqual({ dropY: 0, scaleX: 1, scaleY: 1, alpha: 1, eyes: 1, glint: 1 });
    expect(blink(0)).toBe(0);
    expect(blink(BLINK_MS / 2)).toBeCloseTo(1, 5);
    expect(blink(BLINK_MS)).toBeCloseTo(0, 5);
    expect(zap(0)).toEqual(STILL);
    expect(zap(ZAP_MS * 0.15).mood).toBe("charge");
    expect(zap(ZAP_MS * 0.42).mood).toBe("grin");
    expect(zap(ZAP_MS * 0.42).sheen).toBeGreaterThan(0);
    expect(zap(ZAP_MS)).toEqual(STILL);
  });
});
