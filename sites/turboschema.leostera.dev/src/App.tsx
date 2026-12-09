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
        <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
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
