import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

const bundled = await esbuild.build({
	entryPoints: [path.join(root, "ui", "app.ts")],
	bundle: true,
	format: "esm",
	minify: true,
	write: false,
	target: ["es2022"],
});

const jsCode = bundled.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Pi Bridge</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    background: var(--color-background-primary, #0b0f17);
    color: var(--color-text-primary, #e5e7eb);
    font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
    font-size: 13px;
    line-height: 1.5;
  }
  .shell { display: flex; flex-direction: column; height: 100vh; overflow: hidden; }
  .header {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    padding: 10px 16px;
    border-bottom: 1px solid var(--color-border-primary, rgba(148,163,184,0.18));
    background: var(--color-background-secondary, rgba(15,23,42,0.7));
  }
  .brand { display: flex; align-items: center; gap: 8px; }
  .brand h1 { margin: 0; font-size: 14px; font-weight: 600; letter-spacing: -0.01em; }
  .status-dot { width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; }
  .status-dot.on { background: #22c55e; box-shadow: 0 0 0 3px rgba(34,197,94,0.2); }
  .status-dot.off { background: #ef4444; box-shadow: 0 0 0 3px rgba(239,68,68,0.2); }
  .status-text { font-size: 12px; color: var(--color-text-secondary, #94a3b8); }
  .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .seg {
    display: inline-flex; padding: 2px; border-radius: 8px;
    background: var(--color-background-tertiary, rgba(148,163,184,0.12));
  }
  .seg-btn {
    border: none; background: transparent; color: var(--color-text-secondary, #94a3b8);
    padding: 4px 10px; border-radius: 6px; font-size: 12px; cursor: pointer; transition: 0.15s;
  }
  .seg-btn.active {
    background: var(--color-background-primary, #1e293b);
    color: var(--color-text-primary, #fff);
    font-weight: 500;
  }
  .ghost-btn {
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.25));
    background: transparent; color: var(--color-text-primary, #e5e7eb);
    padding: 4px 10px; border-radius: 7px; font-size: 12px; cursor: pointer;
  }
  .ghost-btn:hover { background: var(--color-background-tertiary, rgba(148,163,184,0.14)); }
  .toast {
    position: fixed; bottom: 16px; right: 16px; z-index: 50;
    padding: 8px 14px; border-radius: 8px; font-size: 12px;
    background: #1e293b; color: #f8fafc; border: 1px solid #38bdf8;
    box-shadow: 0 8px 24px rgba(0,0,0,0.35);
  }
  .body { display: flex; flex: 1; min-height: 0; }
  .sidebar {
    width: 240px; flex-shrink: 0; overflow-y: auto; padding: 10px;
    border-right: 1px solid var(--color-border-primary, rgba(148,163,184,0.16));
    display: flex; flex-direction: column; gap: 4px;
  }
  @media (max-width: 640px) {
    .body { flex-direction: column; }
    .sidebar { width: 100%; max-height: 150px; border-right: none; border-bottom: 1px solid var(--color-border-primary, rgba(148,163,184,0.16)); }
  }
  .side-label { font-size: 11px; font-weight: 600; color: var(--color-text-tertiary, #64748b); padding: 4px 8px 6px; text-transform: uppercase; letter-spacing: 0.04em; }
  .sess-item {
    width: 100%; text-align: left; border: 1px solid transparent; background: transparent;
    color: var(--color-text-primary, #e5e7eb); padding: 8px 10px; border-radius: 8px; cursor: pointer;
    display: flex; flex-direction: column; gap: 3px; transition: 0.12s;
  }
  .sess-item:hover { background: var(--color-background-secondary, rgba(148,163,184,0.1)); }
  .sess-item.selected {
    background: var(--color-background-secondary, rgba(56,189,248,0.12));
    border-color: var(--color-ring-info, rgba(56,189,248,0.45));
  }
  .sess-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .sess-title { font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sess-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--color-text-secondary, #94a3b8); flex-wrap: wrap; }
  .proj-tag { padding: 1px 5px; border-radius: 4px; background: var(--color-background-tertiary, rgba(148,163,184,0.15)); font-size: 10px; }
  .pi-count { color: #38bdf8; font-weight: 600; }
  .main { flex: 1; min-width: 0; display: flex; flex-direction: column; overflow: hidden; }
  .detail-head {
    display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
    padding: 10px 16px; border-bottom: 1px solid var(--color-border-primary, rgba(148,163,184,0.16));
  }
  .detail-title-group { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .detail-title { font-weight: 600; font-size: 13.5px; }
  .detail-sub { font-size: 11px; color: var(--color-text-secondary, #94a3b8); }
  .detail-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .chat-stream {
    flex: 1; overflow-y: auto; padding: 16px;
    display: flex; flex-direction: column; gap: 16px;
    max-width: 880px; width: 100%; margin: 0 auto;
  }
  .exchange {
    display: flex; flex-direction: column; gap: 10px;
    padding-bottom: 14px;
    border-bottom: 1px solid var(--color-border-primary, rgba(148,163,184,0.12));
  }
  .exchange-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .conv-jump {
    display: inline-flex; align-items: center; gap: 6px; border: none; background: transparent;
    color: var(--color-text-primary, #e5e7eb); cursor: pointer; padding: 2px 6px; border-radius: 6px;
  }
  .conv-jump:hover { background: var(--color-background-secondary, rgba(148,163,184,0.14)); }
  .pill-kind { font-size: 10px; font-weight: 600; padding: 1px 6px; border-radius: 999px; background: rgba(56,189,248,0.18); color: #38bdf8; }
  .conv-name { font-size: 12px; font-weight: 500; }
  .exchange-actions { display: flex; align-items: center; gap: 6px; }
  .ts { font-size: 11px; color: var(--color-text-tertiary, #64748b); }
  .icon-btn {
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.22));
    background: transparent; color: var(--color-text-secondary, #94a3b8);
    padding: 2px 7px; border-radius: 5px; font-size: 11px; cursor: pointer;
  }
  .icon-btn:hover { color: var(--color-text-primary, #fff); border-color: #38bdf8; }
  .row-right { display: flex; justify-content: flex-end; }
  .row-left { display: flex; justify-content: flex-start; }
  .bubble {
    max-width: 82%; padding: 10px 13px; border-radius: 14px;
    display: flex; flex-direction: column; gap: 4px; word-break: break-word;
  }
  .pi-bubble {
    background: linear-gradient(135deg, #2563eb, #4f46e5);
    color: #fff; border-bottom-right-radius: 4px;
  }
  .pi-bubble .bubble-label { color: rgba(255,255,255,0.75); }
  .user-bubble {
    background: var(--color-background-tertiary, #1e293b);
    border: 1px solid var(--color-border-primary, #334155);
    border-bottom-right-radius: 4px;
  }
  .agy-bubble {
    background: var(--color-background-secondary, #111827);
    border: 1px solid var(--color-border-primary, rgba(148,163,184,0.2));
    border-bottom-left-radius: 4px;
  }
  .bubble-label { font-size: 10.5px; font-weight: 600; color: var(--color-text-secondary, #94a3b8); }
  .bubble-text { font-size: 13px; white-space: pre-wrap; }
  .bubble-text h3, .bubble-text h4 { margin: 6px 0 4px; font-size: 13.5px; }
  .inline-code { padding: 1px 5px; border-radius: 4px; background: rgba(148,163,184,0.18); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .code-block { margin: 6px 0; padding: 8px 10px; border-radius: 8px; background: rgba(0,0,0,0.3); overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
  .bubble-error { color: #f87171; font-size: 12.5px; }
  .bubble-preview { margin-top: 4px; font-size: 12px; color: var(--color-text-secondary, #94a3b8); white-space: pre-wrap; }
  .live-status { display: flex; align-items: center; gap: 7px; font-size: 12px; color: #38bdf8; }
  .pulse { width: 7px; height: 7px; border-radius: 999px; background: #38bdf8; animation: pulse 1.4s infinite; }
  .mini-pulse { width: 6px; height: 6px; }
  @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.8); } }
  .empty-state { margin: auto; text-align: center; padding: 40px 20px; color: var(--color-text-secondary, #94a3b8); }
  .empty-title { font-size: 14px; font-weight: 600; color: var(--color-text-primary, #e5e7eb); margin-bottom: 6px; }
  .empty-sub { font-size: 12px; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module">${jsCode}</script>
</body>
</html>
`;

const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, "app.html"), html, "utf8");
console.log(`Built ${path.join(distDir, "app.html")} (${(Buffer.byteLength(html) / 1024).toFixed(1)} KB)`);
