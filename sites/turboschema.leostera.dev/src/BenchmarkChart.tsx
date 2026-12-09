import {
  BUNDLER_META,
  formatConfigSnippet,
  formatRatio,
  formatValue,
  METRIC_GROUPS,
  type BundlerId,
  type LibraryBenchmark,
  type OptimizeKey,
} from "./benchmarks";

export function BenchmarkChart({
  bundler,
  lib,
  optimize,
  onCopyConfig,
}: {
  bundler: BundlerId;
  lib: LibraryBenchmark;
  optimize: OptimizeKey;
  onCopyConfig: (snippet: string) => void;
}) {
  const native = lib.native;
  const turbo = lib.turbo[optimize];
  const bundlerMeta = BUNDLER_META[bundler];
  const snippet = formatConfigSnippet(bundler, optimize);

  return (
    <figure className="bench-chart">
      <figcaption>
        <h2>
          <a href={lib.url}>{lib.name}</a>
          <span className="arrow" aria-hidden="true">→</span>
          <span>turboschema</span>
        </h2>
        <span>workerd V8 · 12 schemas</span>
      </figcaption>

      {METRIC_GROUPS.map((group) => (
        <section className="metric-group" key={group.title}>
          <h3 className="group-title">{group.title}</h3>
          {group.rows.map((row) => {
            const turboVal = turbo[row.field];
            if (native === null) {
              return (
                <div className="metric-row single-row" key={row.field}>
                  <span className="row-label">{row.label}</span>
                  <div className="bar-track">
                    <div className="bar turbo" style={{ width: "32%" }} />
                  </div>
                  <span className="row-val">{formatValue(turboVal, row.unit)}</span>
                </div>
              );
            }
            const nativeVal = native[row.field];
            const max = Math.max(nativeVal, turboVal);
            const nativePct = Math.max(1.5, (nativeVal / max) * 100);
            const turboPct = Math.max(1.5, (turboVal / max) * 100);
            const isBetter = turboVal <= nativeVal;

            return (
              <div className="metric-block" key={row.field}>
                <div className="metric-heading">
                  <span className="row-label">{row.label}</span>
                  <span className={isBetter ? "better" : "tradeoff"}>
                    {formatRatio(nativeVal, turboVal, row.verb)}
                  </span>
                </div>
                <div className="bar-row">
                  <code>native</code>
                  <div className="bar-track">
                    <div className="bar native" style={{ width: `${nativePct}%` }} />
                  </div>
                  <span>{formatValue(nativeVal, row.unit)}</span>
                </div>
                <div className="bar-row bar-row-turbo">
                  <code>turbo</code>
                  <div className="bar-track">
                    <div className="bar turbo" style={{ width: `${turboPct}%` }} />
                  </div>
                  <span>{formatValue(turboVal, row.unit)}</span>
                </div>
              </div>
            );
          })}
        </section>
      ))}

      {native === null && (
        <p className="typia-note">
          Compiles plain TypeScript types directly at bundle time — zero <code>ts-patch</code>, zero{" "}
          <code>eval</code>.
        </p>
      )}

      <div className="config-bar">
        <span className="config-label">{bundlerMeta.configFile}</span>
        <button
          type="button"
          className="config-snippet"
          title="Copy plugin config"
          onClick={() => onCopyConfig(snippet)}
        >
          <code>{snippet}</code>
        </button>
      </div>
    </figure>
  );
}
