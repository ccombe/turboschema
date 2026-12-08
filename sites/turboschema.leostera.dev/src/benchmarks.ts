import libraries from "./libraries.json";

export type MetricKey = "bundle" | "speed" | "memory";
export type LibraryId = keyof typeof libraries;

export interface ComparisonPair {
  readonly label: string;
  readonly native: number;
  readonly turbo: number;
  readonly unit: "kb" | "ns";
  readonly verb: "smaller" | "less" | "faster";
}

export interface LibraryRow {
  readonly id: LibraryId;
  readonly name: string;
  readonly url: string;
  readonly note?: string;
  readonly pairs: readonly ComparisonPair[];
}

export interface MetricView {
  readonly key: MetricKey;
  readonly label: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly rows: readonly LibraryRow[];
}

function row(
  id: LibraryId,
  pairs: readonly ComparisonPair[],
  note?: string,
): LibraryRow {
  const lib = libraries[id];
  return { id, name: lib.name, url: lib.url, note, pairs };
}

/**
 * Measured in native Cloudflare workerd V8 on a 12-schema Worker + Durable Object
 * app (exact same TypeScript source before & after turboschemaEsbuild() in zero-code-change
 * auto mode, 16 mixed valid & 16 mixed invalid payloads; `bun run bench:workerd`).
 */
export const METRIC_VIEWS: Record<MetricKey, MetricView> = {
  bundle: {
    key: "bundle",
    label: "Bundle Size",
    heading: "Bundle Size",
    subtitle: "12-schema Worker + DO app · gzipped bundle · workerd V8",
    rows: [
      row("zod", [{ label: "gzip", native: 94.43, turbo: 7.26, unit: "kb", verb: "smaller" }]),
      row("valibot", [{ label: "gzip", native: 4.96, turbo: 6.85, unit: "kb", verb: "smaller" }]),
      row("arktype", [{ label: "gzip", native: 123.53, turbo: 6.39, unit: "kb", verb: "smaller" }]),
      row("effect", [{ label: "gzip", native: 58.50, turbo: 7.00, unit: "kb", verb: "smaller" }]),
      row("yup", [{ label: "gzip", native: 15.96, turbo: 7.25, unit: "kb", verb: "smaller" }]),
    ],
  },
  speed: {
    key: "speed",
    label: "Speed",
    heading: "Speed",
    subtitle: "16 mixed payloads across 12 schemas · JSON.parse+validate & validate · lower is faster",
    rows: [
      row("zod", [
        { label: "JSON+val", native: 2226.8, turbo: 798.3, unit: "ns", verb: "faster" },
        { label: "validate", native: 1698.5, turbo: 186.1, unit: "ns", verb: "faster" },
      ]),
      row("valibot", [
        { label: "JSON+val", native: 1467.6, turbo: 687.7, unit: "ns", verb: "faster" },
        { label: "validate", native: 925.8, turbo: 172.4, unit: "ns", verb: "faster" },
      ]),
      row("arktype", [
        { label: "JSON+val", native: 1577.5, turbo: 786.0, unit: "ns", verb: "faster" },
        { label: "validate", native: 976.5, turbo: 209.8, unit: "ns", verb: "faster" },
      ]),
      row("effect", [
        { label: "JSON+val", native: 5054.8, turbo: 869.5, unit: "ns", verb: "faster" },
        { label: "validate", native: 4108.4, turbo: 211.1, unit: "ns", verb: "faster" },
      ]),
      row("yup", [
        { label: "JSON+val", native: 10981.0, turbo: 921.5, unit: "ns", verb: "faster" },
        { label: "validate", native: 9479.5, turbo: 215.5, unit: "ns", verb: "faster" },
      ]),
    ],
  },
  memory: {
    key: "memory",
    label: "Memory Use",
    heading: "Memory Use",
    subtitle: "12-schema app · cold V8 heap Δ & 16-isolate OS RSS Δ vs empty Worker",
    rows: [
      row("zod", [
        { label: "V8 heap", native: 2302.8, turbo: 107.5, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 7259, turbo: 142, unit: "kb", verb: "less" },
      ]),
      row("valibot", [
        { label: "V8 heap", native: 254.5, turbo: 105.6, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 374, turbo: 149, unit: "kb", verb: "less" },
      ]),
      row("arktype", [
        { label: "V8 heap", native: 1444.2, turbo: 114.6, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 5685, turbo: 343, unit: "kb", verb: "less" },
      ]),
      row("effect", [
        { label: "V8 heap", native: 2067.8, turbo: 109.6, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 5880, turbo: 151, unit: "kb", verb: "less" },
      ]),
      row("yup", [
        { label: "V8 heap", native: 479.6, turbo: 140.3, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 3002, turbo: 193, unit: "kb", verb: "less" },
      ]),
    ],
  },
};

export const METRIC_ORDER: readonly MetricKey[] = ["bundle", "speed", "memory"];

export function formatValue(value: number, unit: "kb" | "ns"): string {
  if (unit === "kb") {
    if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} KB`;
    if (value >= 100) return `${Math.round(value)} KB`;
    return `${value.toFixed(value < 10 ? 2 : 1)} KB`;
  }
  if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} ns`;
  return `${value.toFixed(1)} ns`;
}

export function formatMultiplier(native: number, turbo: number): string {
  const ratio = native / turbo;
  const formatted = ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio.toFixed(1);
  return `${formatted}×`;
}

export function formatRatio(native: number, turbo: number, verb: ComparisonPair["verb"]): string {
  if (turbo > native) {
    const ratio = turbo / native;
    const opposite = verb === "smaller" ? "larger" : verb === "less" ? "more" : "slower";
    return `${ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio.toFixed(1)}× ${opposite}`;
  }
  return `${formatMultiplier(native, turbo)} ${verb}`;
}
