import libraries from "./libraries.json";

export type LibraryId = keyof typeof libraries;
export type OptimizeKey = "balanced" | "size" | "speed";
export type BundlerId = "vite" | "esbuild" | "bun" | "rollup";

export interface BundlerMeta {
  readonly id: BundlerId;
  readonly label: string;
  readonly pkg: string;
  readonly configFile: string;
  readonly fnName: string;
}

export const BUNDLER_ORDER: readonly BundlerId[] = ["vite", "esbuild", "bun", "rollup"];

export const BUNDLER_META: Readonly<Record<BundlerId, BundlerMeta>> = {
  vite: {
    id: "vite",
    label: "Vite",
    pkg: "@turboschema/vite",
    configFile: "vite.config.ts",
    fnName: "turboschema",
  },
  esbuild: {
    id: "esbuild",
    label: "esbuild",
    pkg: "@turboschema/esbuild",
    configFile: "esbuild.config.ts",
    fnName: "turboschemaEsbuild",
  },
  bun: {
    id: "bun",
    label: "Bun",
    pkg: "@turboschema/bun",
    configFile: "build.ts",
    fnName: "turboschemaBun",
  },
  rollup: {
    id: "rollup",
    label: "Rollup",
    pkg: "@turboschema/rollup",
    configFile: "rollup.config.ts",
    fnName: "turboschemaRollup",
  },
};
export type MetricUnit = "kb" | "ns" | "ms";
export type MetricVerb = "smaller" | "faster" | "less";

export interface BenchmarkSample {
  readonly bundleGzipKb: number;
  readonly bundleMinKb: number;
  readonly jsonValidNs: number;
  readonly validateValidNs: number;
  readonly validateInvalidNs: number;
  readonly coldHeapKb: number;
  readonly rssKb: number;
  readonly bootMs: number;
}

export interface LibraryBenchmark {
  readonly id: LibraryId;
  readonly name: string;
  readonly short: string;
  readonly url: string;
  readonly native: BenchmarkSample | null;
  readonly turbo: Readonly<Record<OptimizeKey, BenchmarkSample>>;
}

export interface OptimizeMeta {
  readonly key: OptimizeKey;
  readonly label: string;
  readonly hint: string;
}

export const LIBRARY_ORDER: readonly LibraryId[] = [
  "zod",
  "valibot",
  "arktype",
  "effect",
  "yup",
  "typia",
];

export const OPTIMIZE_ORDER: readonly OptimizeKey[] = ["balanced", "size", "speed"];

export const OPTIMIZE_META: Readonly<Record<OptimizeKey, OptimizeMeta>> = {
  balanced: {
    key: "balanced",
    label: "Balanced",
    hint: "Default — LTO sharing + fast inlined hot path",
  },
  size: {
    key: "size",
    label: "Size",
    hint: "Compact runtime helpers + LTO for smallest bundles",
  },
  speed: {
    key: "speed",
    label: "Speed",
    hint: "Aggressive per-schema inlining for peak throughput",
  },
};

function makeLib(
  id: LibraryId,
  native: BenchmarkSample | null,
  turbo: Readonly<Record<OptimizeKey, BenchmarkSample>>,
): LibraryBenchmark {
  const meta = libraries[id];
  return { id, name: meta.name, short: meta.short, url: meta.url, native, turbo };
}

/**
 * Measured in native Cloudflare workerd V8 on a 12-schema Worker + Durable Object
 * app (exact same TypeScript source before & after turboschemaEsbuild() in zero-code-change
 * auto mode, 16 mixed valid & 16 mixed invalid payloads; `bun run bench:workerd`).
 */
export const LIBRARY_BENCHMARKS: Readonly<Record<LibraryId, LibraryBenchmark>> = {
  zod: makeLib(
    "zod",
    {
      bundleGzipKb: 94.43,
      bundleMinKb: 451.83,
      jsonValidNs: 1929.6,
      validateValidNs: 1347.8,
      validateInvalidNs: 2311.9,
      coldHeapKb: 2302.8,
      rssKb: 7281,
      bootMs: 16.18,
    },
    {
      balanced: {
        bundleGzipKb: 7.19,
        bundleMinKb: 31.34,
        jsonValidNs: 628.2,
        validateValidNs: 144.8,
        validateInvalidNs: 166.1,
        coldHeapKb: 107.1,
        rssKb: 239,
        bootMs: 0.56,
      },
      size: {
        bundleGzipKb: 4.97,
        bundleMinKb: 15.18,
        jsonValidNs: 830.4,
        validateValidNs: 331.1,
        validateInvalidNs: 255.5,
        coldHeapKb: 84.9,
        rssKb: 195,
        bootMs: 0.49,
      },
      speed: {
        bundleGzipKb: 7.29,
        bundleMinKb: 34.97,
        jsonValidNs: 627.8,
        validateValidNs: 150.4,
        validateInvalidNs: 162.9,
        coldHeapKb: 106.5,
        rssKb: 139,
        bootMs: 0.68,
      },
    },
  ),
  valibot: makeLib(
    "valibot",
    {
      bundleGzipKb: 4.96,
      bundleMinKb: 14.88,
      jsonValidNs: 1243.9,
      validateValidNs: 716.1,
      validateInvalidNs: 750.0,
      coldHeapKb: 254.5,
      rssKb: 367,
      bootMs: 1.03,
    },
    {
      balanced: {
        bundleGzipKb: 6.81,
        bundleMinKb: 30.62,
        jsonValidNs: 575.8,
        validateValidNs: 129.7,
        validateInvalidNs: 87.9,
        coldHeapKb: 105.8,
        rssKb: 226,
        bootMs: 0.6,
      },
      size: {
        bundleGzipKb: 4.78,
        bundleMinKb: 14.35,
        jsonValidNs: 813.3,
        validateValidNs: 307.2,
        validateInvalidNs: 184.3,
        coldHeapKb: 85.4,
        rssKb: 216,
        bootMs: 0.54,
      },
      speed: {
        bundleGzipKb: 6.9,
        bundleMinKb: 34.16,
        jsonValidNs: 591.4,
        validateValidNs: 118.3,
        validateInvalidNs: 87.8,
        coldHeapKb: 104.9,
        rssKb: 144,
        bootMs: 0.68,
      },
    },
  ),
  arktype: makeLib(
    "arktype",
    {
      bundleGzipKb: 123.53,
      bundleMinKb: 368.3,
      jsonValidNs: 1412.5,
      validateValidNs: 769.8,
      validateInvalidNs: 399.3,
      coldHeapKb: 1444.2,
      rssKb: 5672,
      bootMs: 15.42,
    },
    {
      balanced: {
        bundleGzipKb: 6.12,
        bundleMinKb: 28.56,
        jsonValidNs: 650.3,
        validateValidNs: 123.8,
        validateInvalidNs: 105.4,
        coldHeapKb: 111.9,
        rssKb: 226,
        bootMs: 0.57,
      },
      size: {
        bundleGzipKb: 5.73,
        bundleMinKb: 27.53,
        jsonValidNs: 666.5,
        validateValidNs: 131.2,
        validateInvalidNs: 109.6,
        coldHeapKb: 116.8,
        rssKb: 256,
        bootMs: 0.54,
      },
      speed: {
        bundleGzipKb: 6.4,
        bundleMinKb: 33.08,
        jsonValidNs: 646.6,
        validateValidNs: 133.2,
        validateInvalidNs: 103.9,
        coldHeapKb: 114.2,
        rssKb: 173,
        bootMs: 0.65,
      },
    },
  ),
  effect: makeLib(
    "effect",
    {
      bundleGzipKb: 58.5,
      bundleMinKb: 182.63,
      jsonValidNs: 3879.7,
      validateValidNs: 3307.1,
      validateInvalidNs: 6301.4,
      coldHeapKb: 2068.8,
      rssKb: 6024,
      bootMs: 23.05,
    },
    {
      balanced: {
        bundleGzipKb: 6.71,
        bundleMinKb: 31.94,
        jsonValidNs: 690.5,
        validateValidNs: 161.7,
        validateInvalidNs: 2849.0,
        coldHeapKb: 106.0,
        rssKb: 215,
        bootMs: 0.88,
      },
      size: {
        bundleGzipKb: 6.78,
        bundleMinKb: 34.43,
        jsonValidNs: 679.5,
        validateValidNs: 170.0,
        validateInvalidNs: 2902.7,
        coldHeapKb: 123.2,
        rssKb: 278,
        bootMs: 1.07,
      },
      speed: {
        bundleGzipKb: 7.0,
        bundleMinKb: 35.91,
        jsonValidNs: 681.7,
        validateValidNs: 167.1,
        validateInvalidNs: 2857.4,
        coldHeapKb: 109.2,
        rssKb: 148,
        bootMs: 1.41,
      },
    },
  ),
  yup: makeLib(
    "yup",
    {
      bundleGzipKb: 15.96,
      bundleMinKb: 50.36,
      jsonValidNs: 8310.1,
      validateValidNs: 7513.7,
      validateInvalidNs: 14796.4,
      coldHeapKb: 479.6,
      rssKb: 2825,
      bootMs: 6.43,
    },
    {
      balanced: {
        bundleGzipKb: 6.76,
        bundleMinKb: 33.65,
        jsonValidNs: 727.9,
        validateValidNs: 171.1,
        validateInvalidNs: 117.7,
        coldHeapKb: 134.1,
        rssKb: 267,
        bootMs: 0.77,
      },
      size: {
        bundleGzipKb: 6.5,
        bundleMinKb: 35.14,
        jsonValidNs: 719.3,
        validateValidNs: 169.3,
        validateInvalidNs: 112.0,
        coldHeapKb: 140.1,
        rssKb: 498,
        bootMs: 0.92,
      },
      speed: {
        bundleGzipKb: 7.24,
        bundleMinKb: 40.79,
        jsonValidNs: 722.7,
        validateValidNs: 165.3,
        validateInvalidNs: 119.3,
        coldHeapKb: 139.8,
        rssKb: 325,
        bootMs: 1.17,
      },
    },
  ),
  typia: makeLib("typia", null, {
    balanced: {
      bundleGzipKb: 6.31,
      bundleMinKb: 28.3,
      jsonValidNs: 677.6,
      validateValidNs: 152.7,
      validateInvalidNs: 226.7,
      coldHeapKb: 104.2,
      rssKb: 218,
      bootMs: 0.74,
    },
    size: {
      bundleGzipKb: 6.12,
      bundleMinKb: 26.34,
      jsonValidNs: 691.5,
      validateValidNs: 154.1,
      validateInvalidNs: 220.2,
      coldHeapKb: 110.7,
      rssKb: 218,
      bootMs: 0.69,
    },
    speed: {
      bundleGzipKb: 6.41,
      bundleMinKb: 31.88,
      jsonValidNs: 679.5,
      validateValidNs: 152.7,
      validateInvalidNs: 221.5,
      coldHeapKb: 103.5,
      rssKb: 143,
      bootMs: 0.73,
    },
  }),
};

export interface MetricRowSpec {
  readonly label: string;
  readonly field: keyof BenchmarkSample;
  readonly unit: MetricUnit;
  readonly verb: MetricVerb;
}

export interface MetricGroupSpec {
  readonly title: string;
  readonly rows: readonly MetricRowSpec[];
}

export const METRIC_GROUPS: readonly MetricGroupSpec[] = [
  {
    title: "Bundle Size",
    rows: [
      { label: "Gzipped", field: "bundleGzipKb", unit: "kb", verb: "smaller" },
      { label: "Minified", field: "bundleMinKb", unit: "kb", verb: "smaller" },
    ],
  },
  {
    title: "Validation Speed",
    rows: [
      { label: "JSON + validate", field: "jsonValidNs", unit: "ns", verb: "faster" },
      { label: "Validate", field: "validateValidNs", unit: "ns", verb: "faster" },
      { label: "Reject invalid", field: "validateInvalidNs", unit: "ns", verb: "faster" },
    ],
  },
  {
    title: "Memory & Startup",
    rows: [
      { label: "Cold V8 heap", field: "coldHeapKb", unit: "kb", verb: "less" },
      { label: "Isolate RSS", field: "rssKb", unit: "kb", verb: "less" },
      { label: "Cold boot", field: "bootMs", unit: "ms", verb: "faster" },
    ],
  },
];

export function formatInstallCommand(bundler: BundlerId): string {
  return `bun add -D ${BUNDLER_META[bundler].pkg}`;
}

export function formatConfigSnippet(bundler: BundlerId, opt: OptimizeKey): string {
  const fn = BUNDLER_META[bundler].fnName;
  if (opt === "balanced") return `${fn}()`;
  return `${fn}({ optimize: "${opt}" })`;
}

export function formatValue(value: number, unit: MetricUnit): string {
  if (unit === "kb") {
    if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} KB`;
    if (value >= 100) return `${Math.round(value)} KB`;
    return `${value.toFixed(value < 10 ? 2 : 1)} KB`;
  }
  if (unit === "ms") {
    return `${value.toFixed(2)} ms`;
  }
  if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} ns`;
  return `${Math.round(value)} ns`;
}

export function formatMultiplier(native: number, turbo: number): string {
  const ratio = native / turbo;
  const formatted =
    ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio >= 1.1 ? ratio.toFixed(1) : ratio.toFixed(2);
  return `${formatted}×`;
}

export function formatRatio(native: number, turbo: number, verb: MetricVerb): string {
  if (turbo > native) {
    const ratio = turbo / native;
    const opposite = verb === "smaller" ? "larger" : verb === "less" ? "more" : "slower";
    const formatted = ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio.toFixed(1);
    return `${formatted}× ${opposite}`;
  }
  return `${formatMultiplier(native, turbo)} ${verb}`;
}
