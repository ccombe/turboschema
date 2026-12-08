import { formatMultiplier, formatRatio, formatValue, type MetricView } from "./benchmarks";

export function BenchmarkChart({ view }: { view: MetricView }) {
  return (
    <figure className="bench-chart">
      <figcaption>
        <h2>{view.heading}</h2>
        <span>{view.subtitle}</span>
      </figcaption>
      {view.rows.map((row) => {
        const single = row.pairs.length === 1;
        const isBetter = row.pairs.every((p) => p.turbo <= p.native);
        const summary = single
          ? formatRatio(row.pairs[0].native, row.pairs[0].turbo, row.pairs[0].verb)
          : row.pairs
              .map((p) => `${formatMultiplier(p.native, p.turbo)} ${p.label}`)
              .join(" · ");

        return (
          <section className="lib-group" key={row.id}>
            <div className="lib-heading">
              <h3>
                <a href={row.url}>{row.name}</a>
                {row.note && <small className="lib-note">{row.note}</small>}
              </h3>
              <span className={isBetter ? "better" : "tradeoff"}>{summary}</span>
            </div>
            <div className={single ? "bars" : "bars multi"}>
              {row.pairs.map((pair) => {
                const max = Math.max(pair.native, pair.turbo);
                const nativePct = Math.max(1.5, (pair.native / max) * 100);
                const turboPct = Math.max(1.5, (pair.turbo / max) * 100);
                const prefix = single ? "" : `${pair.label} · `;
                return (
                  <div className="pair-block" key={pair.label}>
                    <div className="bar-row">
                      <code>{`${prefix}native`}</code>
                      <div className="bar-track">
                        <div className="bar native" style={{ width: `${nativePct}%` }} />
                      </div>
                      <span>{formatValue(pair.native, pair.unit)}</span>
                    </div>
                    <div className="bar-row">
                      <code>{`${prefix}turbo`}</code>
                      <div className="bar-track">
                        <div className="bar turbo" style={{ width: `${turboPct}%` }} />
                      </div>
                      <span>{formatValue(pair.turbo, pair.unit)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
      <p className="typia-note">
        Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> on the same 12 schemas — 6.42 KB gz, +104 KB heap, 196 ns validate (854 ns with JSON.parse).
      </p>
    </figure>
  );
}
