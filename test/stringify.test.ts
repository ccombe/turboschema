import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { buildCompiledStringifier } from "./helpers.ts";

describe("zod-opt compiled stringifier parity vs JSON.stringify", () => {
  test("fixed-shape object, optional keys, arrays, tuples, records, escaped strings", async () => {
    const Schema = z.strictObject({
      id: z.string(),
      count: z.int32(),
      ratio: z.number(),
      active: z.boolean(),
      note: z.string().nullable(),
      opt: z.string().optional(),
      tags: z.array(z.string()),
      pair: z.tuple([z.string(), z.number()]),
      meta: z.record(z.string(), z.number()),
    });

    const { stringify, code } = await buildCompiledStringifier(Schema);
    expect(code).not.toContain("new Function");

    fc.assert(
      fc.property(
        fc.record({
          id: fc.string(),
          count: fc.integer({ min: -1000, max: 1000 }),
          ratio: fc.double({ noNaN: true, noDefaultInfinity: true }),
          active: fc.boolean(),
          note: fc.oneof(fc.string(), fc.constant(null)),
          opt: fc.oneof(fc.string(), fc.constant(undefined)),
          tags: fc.array(fc.string(), { maxLength: 6 }),
          pair: fc.tuple(fc.string(), fc.integer({ min: -100, max: 100 })),
          meta: fc.dictionary(fc.string({ maxLength: 8 }), fc.integer({ min: -50, max: 50 }), {
            maxKeys: 5,
          }),
        }),
        (val) => {
          expect(stringify(val)).toBe(JSON.stringify(val));
        },
      ),
      { numRuns: 200 },
    );
  });

  test("discriminated union compiles to O(1) switch stringifier", async () => {
    const Msg = z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("cursor"), x: z.int32(), y: z.int32() }),
      z.strictObject({
        type: z.literal("chat"),
        from: z.string(),
        text: z.string(),
        edited: z.boolean().optional(),
      }),
    ]);

    const { stringify, code } = await buildCompiledStringifier(Msg);
    expect(code).toContain("switch (v.type)");

    const samples: Array<z.infer<typeof Msg>> = [
      { type: "cursor", x: 10, y: 20 },
      { type: "chat", from: 'a"b\\c', text: "line1\nline2" },
      { type: "chat", from: "leo", text: "hi", edited: true },
    ];
    for (const sample of samples) {
      expect(stringify(sample)).toBe(JSON.stringify(sample));
    }
  });
});
