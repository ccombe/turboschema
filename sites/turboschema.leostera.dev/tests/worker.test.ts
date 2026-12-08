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

  test("benchmark dataset covers Bundle Size, Speed, and Memory Use with valid multipliers", () => {
    expect(METRIC_ORDER).toEqual(["bundle", "speed", "memory"]);
    for (const key of METRIC_ORDER) {
      const view = METRIC_VIEWS[key];
      expect(view.rows.length).toBe(5);
      for (const row of view.rows) {
        expect(row.pairs.length).toBeGreaterThan(0);
        for (const pair of row.pairs) {
          expect(pair.native).toBeGreaterThan(0);
          expect(pair.turbo).toBeGreaterThan(0);
          expect(formatValue(pair.turbo, pair.unit)).toMatch(/(KB|ns)$/);
          const ratioText = formatRatio(pair.native, pair.turbo, pair.verb);
          if (pair.turbo <= pair.native) {
            expect(ratioText).toContain(pair.verb);
          } else {
            expect(ratioText).toMatch(/(larger|more|slower)$/);
          }
        }
      }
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
