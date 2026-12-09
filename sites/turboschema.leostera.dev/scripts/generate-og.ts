import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const siteDir = resolve(import.meta.dirname, "..");
const fontPath = resolve(
  siteDir,
  "node_modules/@fontsource/fugaz-one/files/fugaz-one-latin-400-normal.woff2",
);
const fontB64 = readFileSync(fontPath).toString("base64");
const outPath = resolve(siteDir, "public/og.png");
const htmlPath = resolve(siteDir, ".og-render.tmp.html");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @font-face {
    font-family: "Fugaz One";
    font-style: normal;
    font-weight: 400;
    src: url("data:font/woff2;base64,${fontB64}") format("woff2");
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1200px;
    height: 630px;
    overflow: hidden;
    background: #faf8f1;
    color: #2f2617;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .canvas {
    position: relative;
    width: 1200px;
    height: 630px;
    padding: 50px 56px 46px;
    display: grid;
    grid-template-columns: 1.18fr 0.92fr;
    gap: 44px;
    align-items: center;
    background:
      radial-gradient(640px 420px at 14% 20%, rgba(243, 200, 75, 0.20), transparent 68%),
      radial-gradient(520px 380px at 88% 85%, rgba(212, 155, 26, 0.10), transparent 70%),
      #faf8f1;
  }
  .frame {
    position: absolute;
    inset: 16px;
    border: 1.5px solid #e9e0c9;
    border-radius: 22px;
    pointer-events: none;
  }

  /* Left column */
  .left {
    display: flex;
    flex-direction: column;
    gap: 24px;
    position: relative;
    z-index: 1;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 18px;
  }
  .bolt {
    width: 84px;
    height: 84px;
    flex: none;
    filter: drop-shadow(0 6px 14px rgba(181, 128, 12, 0.24));
  }
  .wordmark {
    font-family: "Fugaz One", system-ui, sans-serif;
    font-size: 62px;
    line-height: 1;
    letter-spacing: -0.02em;
    background: linear-gradient(108deg, #2f2617 0%, #2f2617 55%, #b5800c 82%, #e6ae24 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    padding-right: 6px;
  }
  .subtitle {
    font-size: 25px;
    line-height: 1.35;
    font-weight: 500;
    color: #574a34;
    letter-spacing: -0.015em;
    max-width: 560px;
  }
  .stats-row {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 14px;
  }
  .stat {
    background: #fffef9;
    border: 1.5px solid #e8dfc8;
    border-radius: 14px;
    padding: 14px 16px;
  }
  .stat-num {
    font-family: "Fugaz One", system-ui, sans-serif;
    font-size: 34px;
    line-height: 1.05;
    color: #9e6e07;
  }
  .stat-label {
    margin-top: 4px;
    font-size: 14px;
    font-weight: 600;
    color: #6b5d44;
  }
  .install-row {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin-top: 2px;
  }
  .cmd {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    align-self: flex-start;
    background: #2f2617;
    color: #faf8f1;
    border-radius: 12px;
    padding: 12px 20px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 19px;
    font-weight: 600;
    letter-spacing: -0.01em;
    box-shadow: 0 8px 20px rgba(47, 38, 23, 0.14);
  }
  .cmd .prompt {
    color: #f3c84b;
  }
  .compat {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    font-size: 14px;
    font-weight: 600;
    color: #7c6d53;
  }
  .compat .sep {
    color: #c9b892;
  }

  /* Right column: live benchmark card */
  .card {
    position: relative;
    z-index: 1;
    background: #fffef9;
    border: 1.5px solid #e6dcc3;
    border-radius: 20px;
    padding: 26px 28px 22px;
    box-shadow:
      0 18px 40px rgba(47, 38, 23, 0.08),
      0 2px 6px rgba(47, 38, 23, 0.04);
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .card-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    padding-bottom: 12px;
    border-bottom: 1px solid #f0e8d4;
  }
  .card-title {
    font-size: 19px;
    font-weight: 700;
    color: #2f2617;
    letter-spacing: -0.01em;
  }
  .card-sub {
    font-size: 13px;
    font-weight: 600;
    color: #8a7a5f;
  }
  .metric {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .metric-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
  }
  .metric-name {
    font-size: 14.5px;
    font-weight: 650;
    color: #3f3422;
  }
  .badge {
    font-size: 13px;
    font-weight: 700;
    color: #8f6408;
    background: #f5edd3;
    padding: 2px 9px;
    border-radius: 999px;
  }
  .bars {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .bar-row {
    display: grid;
    grid-template-columns: 58px 1fr 74px;
    align-items: center;
    gap: 10px;
  }
  .bar-lbl {
    font-size: 12.5px;
    font-weight: 600;
    color: #796b52;
  }
  .bar-lbl.turbo {
    color: #8f6408;
    font-weight: 700;
  }
  .track {
    height: 12px;
    background: #f3ede0;
    border-radius: 999px;
    overflow: hidden;
  }
  .fill {
    height: 100%;
    border-radius: 999px;
  }
  .fill.native {
    background: #b8aa8f;
  }
  .fill.turbo {
    background: linear-gradient(90deg, #d49b1a 0%, #f0bc35 100%);
  }
  .bar-val {
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 12.5px;
    font-weight: 650;
    color: #6a5c44;
    text-align: right;
  }
  .bar-val.turbo {
    color: #2f2617;
    font-weight: 750;
  }
  .card-foot {
    margin-top: 2px;
    padding-top: 13px;
    border-top: 1px solid #f0e8d4;
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 13px;
  }
  .cfg-file {
    color: #8a7a5f;
    font-weight: 600;
  }
  .cfg-code {
    color: #2f2617;
    font-weight: 700;
    background: #f5edd3;
    padding: 4px 10px;
    border-radius: 7px;
  }
  .domain {
    position: absolute;
    right: 40px;
    bottom: 28px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 14px;
    font-weight: 600;
    color: #8a7a5f;
    z-index: 2;
  }
</style>
</head>
<body>
  <div class="canvas">
    <div class="frame"></div>

    <div class="left">
      <div class="brand-row">
        <svg class="bolt" viewBox="0 0 96 96" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M57 6 20 53h23l-7 37 40-50H52l5-34Z" fill="#f3c84b" stroke="#6e4b10" stroke-width="3" stroke-linejoin="round"/>
          <path d="M52 40h24L36 90l7-37h9V40Z" fill="#dfa422" opacity="0.55"/>
          <path d="M56 10 25 50h11l18-27 2-13Z" fill="#fff1b8" opacity="0.65"/>
          <circle cx="43.5" cy="44" r="2.2" fill="#3a2809"/>
          <circle cx="53.5" cy="44" r="2.2" fill="#3a2809"/>
          <path d="M46 49q2.5 3.2 5 0" stroke="#3a2809" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="38.5" cy="47.5" r="2.1" fill="#e89a5a" fill-opacity="0.45"/>
          <circle cx="58.5" cy="47.5" r="2.1" fill="#e89a5a" fill-opacity="0.45"/>
          <path d="M81 12c.6 3.2 1.6 4.2 4.8 4.8-3.2.6-4.2 1.6-4.8 4.8-.6-3.2-1.6-4.2-4.8-4.8 3.2-.6 4.2-1.6 4.8-4.8Z" fill="#f7da73" stroke="#6e4b10" stroke-width="1.3" stroke-linejoin="round"/>
        </svg>
        <div class="wordmark">turboschema</div>
      </div>

      <p class="subtitle">Drop-in optimising compiler for your existing schemas &amp; parsers</p>

      <div class="stats-row">
        <div class="stat">
          <div class="stat-num">22&times;</div>
          <div class="stat-label">smaller code</div>
        </div>
        <div class="stat">
          <div class="stat-num">45&times;</div>
          <div class="stat-label">faster parsing</div>
        </div>
        <div class="stat">
          <div class="stat-num">52&times;</div>
          <div class="stat-label">less memory</div>
        </div>
      </div>

      <div class="install-row">
        <div class="cmd"><span class="prompt">$</span> bun add -D @turboschema/vite</div>
        <div class="compat">
          <span>Zod</span><span class="sep">&middot;</span>
          <span>Valibot</span><span class="sep">&middot;</span>
          <span>ArkType</span><span class="sep">&middot;</span>
          <span>Effect</span><span class="sep">&middot;</span>
          <span>Yup</span><span class="sep">&middot;</span>
          <span>Typia</span>
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <span class="card-title">Zod v4 &rarr; turboschema</span>
        <span class="card-sub">workerd V8 &middot; 12 schemas</span>
      </div>

      <div class="metric">
        <div class="metric-top">
          <span class="metric-name">Bundle size (gzip)</span>
          <span class="badge">13&times; smaller</span>
        </div>
        <div class="bars">
          <div class="bar-row">
            <span class="bar-lbl">Zod v4</span>
            <div class="track"><div class="fill native" style="width: 100%"></div></div>
            <span class="bar-val">94.4 KB</span>
          </div>
          <div class="bar-row">
            <span class="bar-lbl turbo">turbo</span>
            <div class="track"><div class="fill turbo" style="width: 7.6%"></div></div>
            <span class="bar-val turbo">7.2 KB</span>
          </div>
        </div>
      </div>

      <div class="metric">
        <div class="metric-top">
          <span class="metric-name">Cold-start boot</span>
          <span class="badge">29&times; faster</span>
        </div>
        <div class="bars">
          <div class="bar-row">
            <span class="bar-lbl">Zod v4</span>
            <div class="track"><div class="fill native" style="width: 100%"></div></div>
            <span class="bar-val">16.2 ms</span>
          </div>
          <div class="bar-row">
            <span class="bar-lbl turbo">turbo</span>
            <div class="track"><div class="fill turbo" style="width: 4%"></div></div>
            <span class="bar-val turbo">0.56 ms</span>
          </div>
        </div>
      </div>

      <div class="metric">
        <div class="metric-top">
          <span class="metric-name">Validation (valid)</span>
          <span class="badge">9.3&times; faster</span>
        </div>
        <div class="bars">
          <div class="bar-row">
            <span class="bar-lbl">Zod v4</span>
            <div class="track"><div class="fill native" style="width: 100%"></div></div>
            <span class="bar-val">1,348 ns</span>
          </div>
          <div class="bar-row">
            <span class="bar-lbl turbo">turbo</span>
            <div class="track"><div class="fill turbo" style="width: 10.7%"></div></div>
            <span class="bar-val turbo">145 ns</span>
          </div>
        </div>
      </div>

      <div class="metric">
        <div class="metric-top">
          <span class="metric-name">Peak isolate RSS</span>
          <span class="badge">30&times; less</span>
        </div>
        <div class="bars">
          <div class="bar-row">
            <span class="bar-lbl">Zod v4</span>
            <div class="track"><div class="fill native" style="width: 100%"></div></div>
            <span class="bar-val">7.3 MB</span>
          </div>
          <div class="bar-row">
            <span class="bar-lbl turbo">turbo</span>
            <div class="track"><div class="fill turbo" style="width: 4%"></div></div>
            <span class="bar-val turbo">239 KB</span>
          </div>
        </div>
      </div>

      <div class="card-foot">
        <span class="cfg-file">vite.config.ts</span>
        <span class="cfg-code">turboschema()</span>
      </div>
    </div>

    <div class="domain">turboschema.leostera.dev</div>
  </div>
</body>
</html>
`;

writeFileSync(htmlPath, html, "utf8");
try {
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const res = spawnSync(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--window-size=1200,630",
      `--screenshot=${outPath}`,
      `file://${htmlPath}`,
    ],
    { encoding: "utf8" },
  );
  if (res.status !== 0) {
    throw new Error(`Chrome exited ${res.status}: ${res.stderr}`);
  }
  console.log(`Generated ${outPath}`);
} finally {
  try {
    unlinkSync(htmlPath);
  } catch {
    // ignore cleanup errors
  }
}
