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
      row("valibot", [{ label: "gzip", native: 2.86, turbo: 2.18, unit: "kb", verb: "smaller" }]),
      row("arktype", [{ label: "gzip", native: 121.53, turbo: 2.10, unit: "kb", verb: "smaller" }]),
      row("effect", [{ label: "gzip", native: 56.34, turbo: 1.82, unit: "kb", verb: "smaller" }]),
      row("yup", [{ label: "gzip", native: 13.64, turbo: 1.70, unit: "kb", verb: "smaller" }], "patch[3]"),
    ],
  },
  speed: {
    key: "speed",
    label: "Speed",
    heading: "Speed",
    subtitle: "valid safeParse & invalid rejection · lower is faster",
    rows: [
      row("zod", [
        { label: "valid", native: 477.4, turbo: 20.1, unit: "ns", verb: "faster" },
        { label: "invalid", native: 1327.2, turbo: 9.8, unit: "ns", verb: "faster" },
      ]),
      row("valibot", [
        { label: "valid", native: 406.9, turbo: 20.7, unit: "ns", verb: "faster" },
        { label: "invalid", native: 522.6, turbo: 9.3, unit: "ns", verb: "faster" },
      ]),
      row("arktype", [
        { label: "valid", native: 293.2, turbo: 16.2, unit: "ns", verb: "faster" },
        { label: "invalid", native: 163.7, turbo: 9.7, unit: "ns", verb: "faster" },
      ]),
      row("effect", [
        { label: "valid", native: 687.3, turbo: 10.3, unit: "ns", verb: "faster" },
        { label: "invalid", native: 3154.7, turbo: 12.7, unit: "ns", verb: "faster" },
      ]),
      row("yup", [
        { label: "valid", native: 13120.4, turbo: 156.8, unit: "ns", verb: "faster" },
        { label: "invalid", native: 13095.4, turbo: 27.0, unit: "ns", verb: "faster" },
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
        { label: "OS RSS", native: 6749, turbo: 12, unit: "kb", verb: "less" },
      ]),
      row("valibot", [
        { label: "V8 heap", native: 88.8, turbo: 16.1, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 111, turbo: 13, unit: "kb", verb: "less" },
      ]),
      row("arktype", [
        { label: "V8 heap", native: 1533.5, turbo: 17.5, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 4457, turbo: 33, unit: "kb", verb: "less" },
      ]),
      row("effect", [
        { label: "V8 heap", native: 1462.2, turbo: 14.1, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 4621, turbo: 12, unit: "kb", verb: "less" },
      ]),
      row("yup", [
        { label: "V8 heap", native: 324.6, turbo: 14.9, unit: "kb", verb: "less" },
        { label: "OS RSS", native: 566, turbo: 6, unit: "kb", verb: "less" },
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
