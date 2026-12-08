/**
 * Deep differential fuzzing runner (`bun run fuzz`).
 *
 * Usage:
 *   bun run fuzz [--schemas=500] [--inputs=80] [--depth=3] [--seed=12345] [--zod-only|--valibot-only]
 */

import { runFuzzCampaign, type FuzzFailure } from "./fuzz-lib.ts";
import { runValibotFuzzCampaign } from "./fuzz-valibot.ts";

function readNumArg(prefix: string, fallback: number): number {
  const arg = process.argv.find((a) => a.startsWith(prefix));
  if (!arg) return fallback;
  const parsed = Number(arg.slice(prefix.length));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const schemaCount = readNumArg("--schemas=", 500);
const inputsPerSchema = readNumArg("--inputs=", 80);
const maxDepth = readNumArg("--depth=", 3);
const seed = readNumArg("--seed=", Date.now() % 1_000_000);
const zodOnly = process.argv.includes("--zod-only");
const valibotOnly = process.argv.includes("--valibot-only");

function reportFailures(label: string, failures: ReadonlyArray<FuzzFailure>): void {
  console.error(`[turboschema fuzz] FAIL (${label}): ${failures.length} / ${schemaCount} schemas failed (seed=${seed}):`);
  for (const f of failures.slice(0, 25)) {
    console.error(`  [${f.phase}] ${f.schemaDesc}`);
    console.error(`    detail: ${f.detail}`);
    if (f.inputPreview !== undefined) {
      console.error(`    input:  ${f.inputPreview}`);
    }
  }
}

let totalFailures = 0;

if (!valibotOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random Zod v4 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const zodFailures = await runFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (zodFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (Zod v4): ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += zodFailures.length;
    reportFailures("Zod v4", zodFailures);
  }
}

if (!zodOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random Valibot v1 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const valibotFailures = await runValibotFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (valibotFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (Valibot v1): ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += valibotFailures.length;
    reportFailures("Valibot v1", valibotFailures);
  }
}

process.exit(totalFailures === 0 ? 0 : 1);
