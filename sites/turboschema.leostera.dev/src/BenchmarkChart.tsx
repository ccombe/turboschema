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
              <span className="better">{summary}</span>
            </div>
            <div className={single ? "bars" : "bars multi"}>
              {row.pairs.map((pair) => {
                const turboPct = Math.max(1.5, (pair.turbo / pair.native) * 100);
                const prefix = single ? "" : `${pair.label} · `;
                return (
                  <div className="pair-block" key={pair.label}>
                    <div className="bar-row">
                      <code>{`${prefix}native`}</code>
                      <div className="bar-track">
                        <div className="bar native" style={{ width: "100%" }} />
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
        Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> — 2.44 KB gz, +16.1 KB heap, 21.6 ns validate, zero <code>eval</code>.
      </p>
    </figure>
  );
}
