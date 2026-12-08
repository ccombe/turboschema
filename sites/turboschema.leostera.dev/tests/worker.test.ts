import { describe, expect, test } from "bun:test";
import { formatRatio, formatValue, METRIC_ORDER, METRIC_VIEWS } from "../src/benchmarks.ts";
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
});
