/**
 * Deep differential fuzzing runner (`bun run fuzz`).
 *
 * Usage:
 *   bun run fuzz [--schemas=500] [--inputs=80] [--depth=3] [--seed=12345] [--zod-only|--valibot-only|--effect-only|--typia-only|--arktype-only|--yup-only]
 */

import { runArkTypeAutoBundleFuzzCampaign, runArkTypeFuzzCampaign } from "./arktype.ts";
import { runEffectFuzzCampaign } from "./effect.ts";
import { runFuzzCampaign, type FuzzFailure } from "./lib.ts";
import { runTypiaFuzzCampaign } from "./typia.ts";
import { runValibotFuzzCampaign } from "./valibot.ts";
import { runYupBundledAutoFuzzCampaign, runYupFuzzCampaign } from "./yup.ts";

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
const effectOnly = process.argv.includes("--effect-only");
const typiaOnly = process.argv.includes("--typia-only");
const arktypeOnly = process.argv.includes("--arktype-only");
const yupOnly = process.argv.includes("--yup-only");
const runAll = !zodOnly && !valibotOnly && !effectOnly && !typiaOnly && !arktypeOnly && !yupOnly;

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

if (runAll || zodOnly) {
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

if (runAll || valibotOnly) {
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

if (runAll || effectOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random Effect v3 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const effectFailures = await runEffectFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (effectFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (Effect v3): ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += effectFailures.length;
    reportFailures("Effect v3", effectFailures);
  }
}

if (runAll || typiaOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random @turboschema/typia TS types (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const typiaFailures = await runTypiaFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (typiaFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (@turboschema/typia): ${schemaCount} TS types verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += typiaFailures.length;
    reportFailures("@turboschema/typia", typiaFailures);
  }
}

if (runAll || arktypeOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random ArkType v3 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const arkFailures = await runArkTypeFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (arkFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (ArkType v3): ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += arkFailures.length;
    reportFailures("ArkType v3", arkFailures);
  }

  const autoT0 = performance.now();
  const autoFailures = await runArkTypeAutoBundleFuzzCampaign();
  const autoMs = (performance.now() - autoT0).toFixed(0);
  if (autoFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (ArkType v3 esbuild auto-mode bundle): 0 failures in ${autoMs}ms.`,
    );
  } else {
    totalFailures += autoFailures.length;
    console.error(`[turboschema fuzz] FAIL (ArkType v3 auto-mode bundle): ${autoFailures.length} failures:`);
    for (const f of autoFailures) {
      console.error(`  ${f.caseName}: ${f.detail}`);
    }
  }
}

if (runAll || yupOnly) {
  console.log(
    `[turboschema fuzz] running ${schemaCount} random Yup v1 schemas (depth<=${maxDepth}) x ${inputsPerSchema} sampled + adversarial inputs (seed=${seed})...`,
  );
  const t0 = performance.now();
  const yupFailures = await runYupFuzzCampaign({
    schemaCount,
    inputsPerSchema,
    maxDepth,
    seed,
  });
  const elapsedMs = (performance.now() - t0).toFixed(0);
  if (yupFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (Yup v1): ${schemaCount} schemas verified with 0 failures in ${elapsedMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += yupFailures.length;
    reportFailures("Yup v1", yupFailures);
  }

  const tAuto = performance.now();
  const autoFailures = await runYupBundledAutoFuzzCampaign({ seed, caseCount: 12 });
  const autoMs = (performance.now() - tAuto).toFixed(0);
  if (autoFailures.length === 0) {
    console.log(
      `[turboschema fuzz] PASS (Yup v1 bundled auto-mode): verified with 0 failures in ${autoMs}ms (seed=${seed}).`,
    );
  } else {
    totalFailures += autoFailures.length;
    reportFailures("Yup v1 bundled auto-mode", autoFailures);
  }
}

process.exit(totalFailures === 0 ? 0 : 1);
