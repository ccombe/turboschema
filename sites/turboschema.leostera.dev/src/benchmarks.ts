import libraries from "./libraries.json";

export type MetricKey = "bundle" | "heap" | "rss" | "parse" | "invalid";
export type LibraryId = keyof typeof libraries;

export interface LibraryRow {
  readonly id: LibraryId;
  readonly name: string;
  readonly url: string;
  readonly native: number;
  readonly turbo: number;
  readonly note?: string;
}

export interface MetricView {
  readonly key: MetricKey;
  readonly label: string;
  readonly heading: string;
  readonly subtitle: string;
  readonly verb: "smaller" | "less" | "faster";
  readonly unit: "kb" | "ns";
  readonly rows: readonly LibraryRow[];
}

function row(id: LibraryId, native: number, turbo: number, note?: string): LibraryRow {
  const lib = libraries[id];
  return { id, name: lib.name, url: lib.url, native, turbo, note };
}

/**
 * Measured in native Cloudflare workerd V8 on a 3-variant WebSocket union
 * (`bun run bench:workerd`). Yup v1 has no discriminated union and is measured
 * on the nested strict patch[3] object (`isValidSync`).
 */
export const METRIC_VIEWS: Record<MetricKey, MetricView> = {
  bundle: {
    key: "bundle",
    label: "Bundle",
    heading: "Gzipped bundle",
    subtitle: "native = 100% · workerd V8",
    verb: "smaller",
    unit: "kb",
    rows: [
      row("zod", 92.36, 2.24),
      row("valibot", 2.86, 2.15),
      row("arktype", 121.53, 2.22, "drops eval"),
      row("effect", 56.34, 1.82, "drops eval"),
      row("yup", 13.64, 1.56, "patch[3]"),
    ],
  },
  heap: {
    key: "heap",
    label: "V8 heap",
    heading: "Cold V8 heap Δ",
    subtitle: "CDP Runtime.getHeapUsage vs empty Worker",
    verb: "less",
    unit: "kb",
    rows: [
      row("zod", 1786.0, 16.5),
      row("valibot", 88.8, 16.1),
      row("arktype", 1533.5, 16.7),
      row("effect", 1462.2, 14.1),
      row("yup", 324.6, 13.0, "patch[3]"),
    ],
  },
  rss: {
    key: "rss",
    label: "OS RSS",
    heading: "OS RSS Δ / isolate",
    subtitle: "16-isolate cold boot median vs empty Worker",
    verb: "less",
    unit: "kb",
    rows: [
      row("zod", 6698, 12),
      row("valibot", 107, 61),
      row("arktype", 4488, 8),
      row("effect", 4605, 8),
      row("yup", 503, 7, "patch[3]"),
    ],
  },
  parse: {
    key: "parse",
    label: "Parse",
    heading: "safeParse latency",
    subtitle: "valid cursor (patch[3] for Yup) · lower is faster",
    verb: "faster",
    unit: "ns",
    rows: [
      row("zod", 475.6, 19.9),
      row("valibot", 403.7, 20.7),
      row("arktype", 291.1, 27.1),
      row("effect", 687.8, 10.3),
      row("yup", 12826.3, 63.6, "patch[3]"),
    ],
  },
  invalid: {
    key: "invalid",
    label: "Invalid",
    heading: "Invalid rejection",
    subtitle: "fail-fast rejection path · lower is faster",
    verb: "faster",
    unit: "ns",
    rows: [
      row("zod", 1291.1, 9.6),
      row("valibot", 517.5, 9.5),
      row("arktype", 156.5, 9.4),
      row("effect", 3124.7, 12.4),
      row("yup", 12738.7, 12.2, "patch[3]"),
    ],
  },
};

export const METRIC_ORDER: readonly MetricKey[] = ["bundle", "heap", "rss", "parse", "invalid"];

export function formatValue(value: number, unit: "kb" | "ns"): string {
  if (unit === "kb") {
    if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} KB`;
    if (value >= 100) return `${Math.round(value)} KB`;
    return `${value.toFixed(value < 10 ? 2 : 1)} KB`;
  }
  if (value >= 1000) return `${Math.round(value).toLocaleString("en-US")} ns`;
  return `${value.toFixed(1)} ns`;
}

export function formatRatio(native: number, turbo: number, verb: MetricView["verb"]): string {
  const ratio = native / turbo;
  const formatted = ratio >= 10 ? Math.round(ratio).toLocaleString("en-US") : ratio.toFixed(1);
  return `${formatted}× ${verb}`;
}
