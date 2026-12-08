import { formatRatio, formatValue, type MetricView } from "./benchmarks";

export function BenchmarkChart({ view }: { view: MetricView }) {
  return (
    <figure className="bench-chart">
      <figcaption>
        <h2>{view.heading}</h2>
        <span>{view.subtitle}</span>
      </figcaption>
      {view.rows.map((row) => {
        const turboPct = Math.max(1.5, (row.turbo / row.native) * 100);
        const bars = [
          { label: "native", value: row.native, pct: 100, kind: "native" },
          { label: "turboschema", value: row.turbo, pct: turboPct, kind: "turbo" },
        ];
        return (
          <section className="lib-group" key={row.id}>
            <div className="lib-heading">
              <h3>
                <a href={row.url}>{row.name}</a>
                {row.note && <small className="lib-note">{row.note}</small>}
              </h3>
              <span className="better">{formatRatio(row.native, row.turbo, view.verb)}</span>
            </div>
            <div className="bars">
              {bars.map((bar) => (
                <div className="bar-row" key={bar.label}>
                  <code>{bar.label}</code>
                  <div className="bar-track">
                    <div className={`bar ${bar.kind}`} style={{ width: `${bar.pct}%` }} />
                  </div>
                  <span>{formatValue(bar.value, view.unit)}</span>
                </div>
              ))}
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
