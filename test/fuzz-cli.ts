/**
 * Deep differential fuzzing runner (`bun run fuzz`).
 *
 * Usage:
 *   bun run fuzz [--schemas=300] [--inputs=80] [--depth=3] [--seed=12345]
 */

import { runFuzzCampaign } from "./fuzz-lib.ts";

function readNumArg(prefix: string, fallback: number): number {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return fallback;
  const parsed = Number(arg.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const schemaCount = readNumArg("--schemas=", 300);
const inputsPerSchema = readNumArg("--inputs=", 80);
const maxDepth = readNumArg("--depth=", 3);
const seed = readNumArg("--seed=", Date.now() % 1_000_000);

console.log(
  `[zod-opt fuzz] running ${schemaCount} random Zod v4 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
);

const t0 = performance.now();
const failures = await runFuzzCampaign({
  schemaCount,
  inputsPerSchema,
  maxDepth,
  seed,
});
const elapsedMs = (performance.now() - t0).toFixed(0);

if (failures.length === 0) {
  console.log(
    `[zod-opt fuzz] PASS: ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
  );
  process.exit(0);
}

console.error(`[zod-opt fuzz] FAIL: ${failures.length} / ${schemaCount} schemas failed (seed=${seed}):`);
for (const f of failures.slice(0, 20)) {
  console.error(`  [${f.phase}] ${f.schemaDesc}`);
  console.error(`    detail: ${f.detail}`);
  if (f.inputPreview !== undefined) {
    console.error(`    input:  ${f.inputPreview}`);
  }
}
process.exit(1);
