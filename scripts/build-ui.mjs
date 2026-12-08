#!/usr/bin/env node
/**
 * Build script that compiles `ui-src/dashboard.js` + `ui-src/dashboard.css`
 * (bundling official `@modelcontextprotocol/ext-apps`) into a single self-contained,
 * zero-external-dependency HTML file at `ui/dashboard.html`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENTRY_JS = path.join(ROOT_DIR, "ui-src", "dashboard.js");
const ENTRY_CSS = path.join(ROOT_DIR, "ui-src", "dashboard.css");
const OUT_DIR = path.join(ROOT_DIR, "ui");
const OUT_HTML = path.join(OUT_DIR, "dashboard.html");

async function main() {
  const result = await build({
    entryPoints: [ENTRY_JS],
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: ["es2020"],
    write: false,
    legalComments: "none",
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });

  if (!result.outputFiles || result.outputFiles.length === 0) {
    throw new Error("esbuild produced no output files");
  }

  // Safely escape any literal `</script` sequences inside bundled JS so HTML parsing never breaks.
  const jsBundle = result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  const cssRaw = fs.readFileSync(ENTRY_CSS, "utf8");
  const cssMinified = cssRaw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,])\s*/g, "$1")
    .trim();

  const html = [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0">',
    "  <title>反重力额度监控 · Usage Monitor</title>",
    `  <style>${cssMinified}</style>`,
    "</head>",
    "<body>",
    '  <div id="root"></div>',
    `  <script>${jsBundle}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");

  // Guardrail: verify zero external CDN script/style links in final HTML.
  if (/<(?:script|link)[^>]+(?:src|href)\s*=\s*["']https?:\/\//i.test(html)) {
    throw new Error("External script/style URL detected in built ui/dashboard.html");
  }
  if (Buffer.byteLength(html, "utf8") >= 10 * 1024 * 1024) {
    throw new Error("Built ui/dashboard.html exceeds Antigravity 10 MiB MCP App limit");
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTML, html, "utf8");

  const sizeKb = (Buffer.byteLength(html, "utf8") / 1024).toFixed(1);
  process.stdout.write(`Built ${path.relative(ROOT_DIR, OUT_HTML)} (${sizeKb} KB)\n`);
}

main().catch((err) => {
  process.stderr.write(`build-ui failed: ${err?.stack || err}\n`);
  process.exit(1);
});
