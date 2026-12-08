/**
 * Differential oracle test suite:
 * Generates thousands of random, boundary, and adversarial inputs with fast-check
 * and asserts that zod-opt compiled parsers produce IDENTICAL accept/reject decisions
 * and IDENTICAL parsed outputs to live Zod v4.
 */

import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { z } from "zod";
import { buildCompiledParser } from "./helpers.ts";

const adversarialArbitrary: fc.Arbitrary<unknown> = fc.oneof(
  fc.anything(),
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.constant(-0),
  fc.constant(0),
  fc.constant(-2147483649),
  fc.constant(-2147483648),
  fc.constant(2147483647),
  fc.constant(2147483648),
  fc.constant(Number.MAX_SAFE_INTEGER),
  fc.constant(Number.MAX_SAFE_INTEGER + 1),
  fc.constant(""),
  fc.constant("  hello  "),
  fc.constant("550e8400-e29b-41d4-a716-446655440000"),
  fc.constant("user@example.com"),
  fc.constant("https://example.com/a"),
  fc.constant([]),
  fc.constant({}),
  fc.constant({ toString: "x" }),
  fc.constant(new Date("2026-01-01T00:00:00Z")),
  fc.constant(new Date("invalid")),
);

async function assertOracleParity(
  schema: z.ZodType,
  gen: fc.Arbitrary<unknown>,
  numRuns = 300,
): Promise<void> {
  const { parser } = await buildCompiledParser(schema);
  fc.assert(
    fc.property(gen, (input) => {
      const expected = schema.safeParse(input);
      const actual = parser.safeParse(input);
      expect(actual.ok).toBe(expected.success);
      if (expected.success && actual.ok) {
        expect(actual.value).toEqual(expected.data);
      }
    }),
    { numRuns },
  );
}

describe("differential oracle vs live Zod v4", () => {
  test("strict DO WebSocket message discriminated union", async () => {
    const MsgSchema = z.discriminatedUnion("type", [
      z.strictObject({
        type: z.literal("join"),
        roomId: z.uuid(),
        name: z.string().min(1).max(32),
        spectator: z.boolean().optional(),
      }),
      z.strictObject({
        type: z.literal("cursor"),
        x: z.int32().min(0),
        y: z.int32().min(0),
      }),
      z.strictObject({
        type: z.literal("patch"),
        ops: z.array(z.tuple([z.enum(["set", "del"]), z.string().min(1)])).max(10),
      }),
    ]);

    const candidateGen = fc.oneof(
      adversarialArbitrary,
      fc.record({
        type: fc.constant("join"),
        roomId: fc.oneof(fc.uuid(), fc.string()),
        name: fc.string({ maxLength: 40 }),
        spectator: fc.oneof(fc.boolean(), fc.constant(undefined)),
      }),
      fc.record({
        type: fc.constant("cursor"),
        x: fc.oneof(fc.integer({ min: -10, max: 5000 }), fc.double(), fc.string()),
        y: fc.oneof(fc.integer({ min: -10, max: 5000 }), fc.double()),
      }),
      fc.record({
        type: fc.constant("cursor"),
        x: fc.integer({ min: 0, max: 100 }),
        y: fc.integer({ min: 0, max: 100 }),
        extra: fc.anything(),
      }),
      fc.record({
        type: fc.constant("patch"),
        ops: fc.array(
          fc.tuple(
            fc.constantFrom("set", "del", "bad"),
            fc.string({ maxLength: 5 }),
          ),
          { maxLength: 12 },
        ),
      }),
    );

    await assertOracleParity(MsgSchema, candidateGen, 400);
  });

  test("strip object with defaults, optionals, nullables, and string overwrites", async () => {
    const ConfigSchema = z.object({
      host: z.string().trim().toLowerCase().min(1),
      port: z.int32().min(1).max(65535).default(8080),
      tags: z.array(z.string()).default([]),
      note: z.string().nullable().optional(),
    });

    const gen = fc.oneof(
      adversarialArbitrary,
      fc.record(
        {
          host: fc.oneof(fc.string({ maxLength: 20 }), fc.integer()),
          port: fc.oneof(fc.integer({ min: -5, max: 70000 }), fc.constant(undefined)),
          tags: fc.oneof(fc.array(fc.string()), fc.constant(undefined)),
          note: fc.oneof(fc.string(), fc.constant(null), fc.constant(undefined), fc.integer()),
          unknownKey: fc.anything(),
        },
        { requiredKeys: [] },
      ),
    );

    await assertOracleParity(ConfigSchema, gen, 400);
  });

  test("records (string keys, exhaustive enum keys, partial enum keys)", async () => {
    const StrRec = z.record(z.string().min(1), z.number().min(0));
    const EnumRec = z.record(z.enum(["a", "b"]), z.int32());
    const PartialEnumRec = z.partialRecord(z.enum(["a", "b"]), z.int32());

    const dictGen = fc.oneof(
      adversarialArbitrary,
      fc.dictionary(fc.constantFrom("a", "b", "c", ""), fc.oneof(fc.integer(), fc.double(), fc.string())),
    );

    await assertOracleParity(StrRec, dictGen, 250);
    await assertOracleParity(EnumRec, dictGen, 250);
    await assertOracleParity(PartialEnumRec, dictGen, 250);
  });

  test("unions, intersections, tuples with rest, and multipleOf", async () => {
    const NumStep = z.number().multipleOf(0.25).min(-10).max(10);
    await assertOracleParity(
      NumStep,
      fc.oneof(
        adversarialArbitrary,
        fc.integer({ min: -50, max: 50 }).map((n) => n * 0.25),
        fc.double({ min: -12, max: 12 }),
      ),
      300,
    );

    const Tup = z.tuple([z.string(), z.int()], z.boolean());
    await assertOracleParity(
      Tup,
      fc.oneof(
        adversarialArbitrary,
        fc.array(fc.oneof(fc.string(), fc.integer(), fc.boolean()), { maxLength: 5 }),
      ),
      300,
    );

    const Union = z.union([z.string().min(2), z.int32(), z.boolean(), z.null()]);
    await assertOracleParity(Union, adversarialArbitrary, 300);

    const Inter = z.intersection(
      z.object({ a: z.string(), shared: z.number() }),
      z.object({ b: z.boolean(), shared: z.int() }),
    );
    await assertOracleParity(
      Inter,
      fc.oneof(
        adversarialArbitrary,
        fc.record({
          a: fc.oneof(fc.string(), fc.integer()),
          b: fc.oneof(fc.boolean(), fc.string()),
          shared: fc.oneof(fc.integer(), fc.double()),
          extra: fc.boolean(),
        }),
      ),
      250,
    );
  });
});
