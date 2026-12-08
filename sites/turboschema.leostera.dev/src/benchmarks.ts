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
 * Measured in native Cloudflare workerd V8 on a 3-variant WebSocket union
 * (`bun run bench:workerd`). Yup v1 has no discriminated union and is measured
 * on the nested strict patch[3] object (`isValidSync`).
 */
export const METRIC_VIEWS: Record<MetricKey, MetricView> = {
  bundle: {
    key: "bundle",
    label: "Bundle Size",
    heading: "Bundle Size",
    subtitle: "gzipped production bundle · native = 100% · workerd V8",
    rows: [
      row("zod", [{ label: "gzip", native: 92.36, turbo: 2.24, unit: "kb", verb: "smaller" }]),
      row("valibot", [{ label: "gzip", native: 2.86, turbo: 2.15, unit: "kb", verb: "smaller" }]),
      row("arktype", [{ label: "gzip", native: 121.53, turbo: 2.22, unit: "kb", verb: "smaller" }], "drops eval"),
      row("effect", [{ label: "gzip", native: 56.34, turbo: 1.82, unit: "kb", verb: "smaller" }], "drops eval"),
      row("yup", [{ label: "gzip", native: 13.64, turbo: 1.56, unit: "kb", verb: "smaller" }], "patch[3]"),
    ],
  },
  speed: {
    key: "speed",
    label: "Speed",
    heading: "Speed",
    subtitle: "valid safeParse & invalid rejection · lower is faster",
    rows: [
      row("zod", [
        { label: "valid", native: 475.6, turbo: 19.9, unit: "ns", verb: "faster" },
        { label: "invalid", native: 1291.1, turbo: 9.6, unit: "ns", verb: "faster" },
      ]),
      row("valibot", [
        { label: "valid", native: 403.7, turbo: 20.7, unit: "ns", verb: "faster" },
        { label: "invalid", native: 517.5, turbo: 9.5, unit: "ns", verb: "faster" },
      ]),
      row("arktype", [
        { label: "valid", native: 291.1, turbo: 27.1, unit: "ns", verb: "faster" },
        { label: "invalid", native: 156.5, turbo: 9.4, unit: "ns", verb: "faster" },
      ]),
      row("effect", [
        { label: "valid", native: 687.8, turbo: 10.3, unit: "ns", verb: "faster" },
        { label: "invalid", native: 3124.7, turbo: 12.4, unit: "ns", verb: "faster" },
      ]),
      row("yup", [
        { label: "valid", native: 12826.3, turbo: 63.6, unit: "ns", verb: "faster" },
        { label: "invalid", native: 12738.7, turbo: 12.2, unit: "ns", verb: "faster" },
      ], "patch[3]"),
    ],
  },
  memory: {
    key: "memory",
    label: "Memory Use",
    heading: "Memory Use",
    subtitle: "cold V8 heap Δ & 16-isolate OS RSS Δ vs empty Worker",
    rows: [
      row("zod", [
        { label: "V8 heap", native: 1786.0, turbo: 16.5, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 6698, turbo: 12, unit: "kb", verb: "less" },
      ]),
      row("valibot", [
        { label: "V8 heap", native: 88.8, turbo: 16.1, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 107, turbo: 61, unit: "kb", verb: "less" },
      ]),
      row("arktype", [
        { label: "V8 heap", native: 1533.5, turbo: 16.7, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 4488, turbo: 8, unit: "kb", verb: "less" },
      ]),
      row("effect", [
        { label: "V8 heap", native: 1462.2, turbo: 14.1, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 4605, turbo: 8, unit: "kb", verb: "less" },
      ]),
      row("yup", [
        { label: "V8 heap", native: 324.6, turbo: 13.0, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 503, turbo: 7, unit: "kb", verb: "less" },
      ], "patch[3]"),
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
  return `${formatMultiplier(native, turbo)} ${verb}`;
}
