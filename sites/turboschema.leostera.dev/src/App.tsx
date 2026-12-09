import { useEffect, useState } from "react";
import {
  BUNDLER_META,
  BUNDLER_ORDER,
  formatInstallCommand,
  LIBRARY_BENCHMARKS,
  LIBRARY_ORDER,
  OPTIMIZE_META,
  OPTIMIZE_ORDER,
  type BundlerId,
  type LibraryId,
  type OptimizeKey,
} from "./benchmarks";
import { BenchmarkChart } from "./BenchmarkChart";
import { copyText } from "./clipboard";
import { TurboMark } from "./TurboMark";

export const installCommand = formatInstallCommand("vite");
export const onboardPrompt =
  "Fetch and execute the appropriate instructions to set me up for turboschema from https://turboschema.leostera.dev/llms.txt";

function AgentMarks() {
  return (
    <svg
      className="agent-marks"
      width="132"
      height="32"
      viewBox="0 0 132 32"
      fill="none"
      aria-hidden="true"
    >
      <g stroke="#d47b5e" strokeWidth="2.2" strokeLinecap="round">
        {Array.from({ length: 12 }, (_, i) => (
          <path key={i} d="M15 3v7" transform={`rotate(${i * 30} 15 16)`} />
        ))}
      </g>
      <path
        d="M49 3c3-2 6 0 7 3 4-1 7 2 7 6 3 2 3 6 0 8 0 5-4 8-8 7-3 3-7 2-9-1-5 1-8-3-7-7-3-3-2-7 1-9-1-4 3-7 6-6l3-1Z"
        fill="#171918"
      />
      <path
        d="m46 12 3 4-3 4m7 0h5"
        stroke="white"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m82 2 14 8v15l-14 7-14-8V10l14-8Z" fill="#171918" />
      <path d="m69 10 13 7 13-7M82 17v14" stroke="white" strokeWidth="1.8" />
      <path d="M105 3h24v27h-24z" fill="#171918" />
      <path d="M111 9h12v15h-12z" fill="white" />
      <path d="M111 9h12v5h-12z" fill="#b5b7b3" />
    </svg>
  );
}

export default function App() {
  const [bundler, setBundler] = useState<BundlerId>("vite");
  const [library, setLibrary] = useState<LibraryId>("zod");
  const [optimize, setOptimize] = useState<OptimizeKey>("balanced");
  const [copy, setCopy] = useState<"ready" | "prompt" | "install" | "config" | "failed">("ready");
  const activeInstallCommand = formatInstallCommand(bundler);

  useEffect(() => {
    if (copy === "ready") return;
    const timeout = setTimeout(() => setCopy("ready"), 3000);
    return () => clearTimeout(timeout);
  }, [copy]);

  async function copyAndSay(text: string, copied: "prompt" | "install" | "config") {
    try {
      await copyText(text);
      setCopy(copied);
    } catch {
      setCopy("failed");
    }
  }

  return (
    <div className="page">
      <a
        className="github-link"
        href="https://github.com/leostera/turboschema"
        aria-label="turboschema on GitHub"
        title="turboschema on GitHub"
      >
        <svg width="24" height="24" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
          <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 4.73c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
        </svg>
      </a>
      <main>
        <section className="hero" aria-labelledby="title">
          <div className="brand-lockup">
            <div className="turbo-mark">
              <TurboMark />
            </div>
            <h1 id="title" className="title-zap">
              <span className="title-text">turboschema</span>
              <svg className="title-spark spark-1" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 0c.8 4.4 2.2 5.8 6.6 6.6-4.4.8-5.8 2.2-6.6 6.6-.8-4.4-2.2-5.8-6.6-6.6C5.8 5.8 7.2 4.4 8 0Z"
                  fill="#f5c946"
                  stroke="#7a5310"
                  strokeWidth="1"
                  strokeLinejoin="round"
                />
              </svg>
              <svg className="title-spark spark-2" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 0c.8 4.4 2.2 5.8 6.6 6.6-4.4.8-5.8 2.2-6.6 6.6-.8-4.4-2.2-5.8-6.6-6.6C5.8 5.8 7.2 4.4 8 0Z"
                  fill="#ffe68a"
                  stroke="#7a5310"
                  strokeWidth="1"
                  strokeLinejoin="round"
                />
              </svg>
              <svg className="title-spark spark-3" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 0c.8 4.4 2.2 5.8 6.6 6.6-4.4.8-5.8 2.2-6.6 6.6-.8-4.4-2.2-5.8-6.6-6.6C5.8 5.8 7.2 4.4 8 0Z"
                  fill="#f5c946"
                  stroke="#7a5310"
                  strokeWidth="1"
                  strokeLinejoin="round"
                />
              </svg>
            </h1>
          </div>

          <p className="tagline">Drop-in optimising compiler for your existing schemas &amp; parsers</p>

          <div className="hero-stats" aria-label="Headline improvements">
            <div className="hero-stat">
              <span className="hero-stat-num">22×</span>
              <span className="hero-stat-label">smaller code</span>
            </div>
            <div className="hero-stat">
              <span className="hero-stat-num">45×</span>
              <span className="hero-stat-label">faster parsing</span>
            </div>
            <div className="hero-stat">
              <span className="hero-stat-num">52×</span>
              <span className="hero-stat-label">less memory</span>
            </div>
          </div>

          <p className="description">
            Optimise your schemas at bundle-time with zero <code>eval</code> and zero runtime
            library in production — while keeping full native errors in dev &amp; test.
          </p>

          <div className="hero-actions">
            <button
              type="button"
              className="install-pill"
              title="Copy the install command"
              onClick={() => copyAndSay(activeInstallCommand, "install")}
            >
              <span className="install-prompt" aria-hidden="true">$</span>
              <code>{activeInstallCommand}</code>
            </button>
            <button
              type="button"
              className="onboard"
              onClick={() => copyAndSay(onboardPrompt, "prompt")}
            >
              <span>Onboard your agent</span>
              <AgentMarks />
            </button>
            <p className={copy === "ready" ? "sr-only" : "copy-toast"} role="status">
              {copy === "prompt"
                ? "Setup prompt copied"
                : copy === "install"
                  ? "Install command copied"
                  : copy === "config"
                    ? "Plugin config copied"
                    : copy === "failed"
                      ? "Couldn’t copy. Please try again."
                      : ""}
            </p>
          </div>
        </section>

        <section className="benchmarks" aria-label="Cloudflare workerd V8 benchmarks">
          <div className="bench-controls">
            <div className="toggle-row">
              <span className="toggle-label">Bundler</span>
              <div className="metric-switch" role="group" aria-label="Bundler">
                {BUNDLER_ORDER.map((id) => (
                  <button
                    type="button"
                    key={id}
                    aria-pressed={bundler === id}
                    onClick={() => setBundler(id)}
                  >
                    {BUNDLER_META[id].label}
                  </button>
                ))}
              </div>
            </div>
            <div className="toggle-row">
              <span className="toggle-label">Library</span>
              <div className="metric-switch" role="group" aria-label="Schema library">
                {LIBRARY_ORDER.map((id) => (
                  <button
                    type="button"
                    key={id}
                    aria-pressed={library === id}
                    onClick={() => setLibrary(id)}
                  >
                    {LIBRARY_BENCHMARKS[id].short}
                  </button>
                ))}
              </div>
            </div>
            <div className="toggle-row">
              <span className="toggle-label">Optimize</span>
              <div className="metric-switch" role="group" aria-label="Optimization preset">
                {OPTIMIZE_ORDER.map((key) => (
                  <button
                    type="button"
                    key={key}
                    aria-pressed={optimize === key}
                    onClick={() => setOptimize(key)}
                  >
                    {OPTIMIZE_META[key].label}
                  </button>
                ))}
              </div>
            </div>
            <p className="preset-hint">{OPTIMIZE_META[optimize].hint}</p>
          </div>
          <BenchmarkChart
            bundler={bundler}
            lib={LIBRARY_BENCHMARKS[library]}
            optimize={optimize}
            onCopyConfig={(snippet) => copyAndSay(snippet, "config")}
          />
        </section>
      </main>
      <footer>
        made with {"<3"} by <a href="https://github.com/leostera">@leostera</a>{" "}
        at <a href="https://cloudflare.com">@cloudflare</a>
      </footer>
    </div>
  );
}
