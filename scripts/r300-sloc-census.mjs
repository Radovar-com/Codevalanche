#!/usr/bin/env node
// R300-O accepted-production-SLOC census.
//
// Pinned counting tool for the R300-O Rust ownership program. Every counter in
// docs/design/R300-OWNERSHIP-STATUS.md cites this script output verbatim.
//
// Method (amendment A2):
//   - tracked plus non-ignored untracked source files, so new product code is visible
//     before commit while build trees and ignored output still cannot inflate the census;
//   - Rust "accepted production" excludes blanks, comments, #[cfg(test)] modules,
//     tests/, benches/, examples/, fixtures, and the harness/test-double crates;
//   - raw all-Rust and test-Rust totals are preserved separately;
//   - the TypeScript/JavaScript surfaces mirror the design census table.
//
// Usage:
//   node scripts/r300-sloc-census.mjs            # human table
//   node scripts/r300-sloc-census.mjs --json     # machine record

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CENSUS_VERSION = "1.2.0";

function readOption(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
}

const censusRoot = path.resolve(readOption("--root") || process.cwd());

// Crates that exist only to grade other crates. Their code is never product authority.
const HARNESS_CRATES = ["fake-engine", "argv-echo", "harness-probe"];

const RUST_EXCLUDED_DIR_SEGMENTS = ["/tests/", "/benches/", "/examples/", "/fixtures/"];

function git(...args) {
  return execFileSync("git", args, {
    cwd: censusRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
}

function sourceFiles() {
  const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z")
    .split("\0")
    .filter(Boolean);
  return [...new Set([...tracked, ...untracked])];
}

function readLines(file) {
  let text;
  try {
    text = readFileSync(path.join(censusRoot, file), "utf8");
  } catch {
    return null;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.split(/\r?\n/);
}

function isHarnessCrate(path) {
  return HARNESS_CRATES.some((name) => path.includes(`/${name}/`));
}

function isRustTestPath(path) {
  if (RUST_EXCLUDED_DIR_SEGMENTS.some((seg) => path.includes(seg))) return true;
  if (path.startsWith("tests/")) return true;
  return false;
}

// Strips #[cfg(test)]-guarded items by brace matching, then blanks and comments.
// Returns { code, blank, comment, inlineTest }.
function classifyRust(lines) {
  const out = { code: 0, blank: 0, comment: 0, inlineTest: 0 };
  let inBlockComment = false;
  let cfgTestPending = false;
  let cfgTestDepth = null;
  let depth = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const enteringCfgTest = cfgTestPending;

    let effective = line;
    if (inBlockComment) {
      const end = effective.indexOf("*/");
      if (end === -1) {
        out.comment += 1;
        continue;
      }
      effective = effective.slice(end + 2).trim();
      inBlockComment = false;
      if (effective === "") {
        out.comment += 1;
        continue;
      }
    }
    const blockStart = effective.indexOf("/*");
    if (blockStart !== -1 && effective.indexOf("*/", blockStart) === -1) {
      inBlockComment = true;
      effective = effective.slice(0, blockStart).trim();
      if (effective === "") {
        out.comment += 1;
        continue;
      }
    }

    const opens = (effective.match(/\{/g) || []).length;
    const closes = (effective.match(/\}/g) || []).length;
    const depthBefore = depth;
    depth += opens - closes;

    if (cfgTestDepth !== null) {
      out.inlineTest += 1;
      if (depth <= cfgTestDepth) cfgTestDepth = null;
      continue;
    }

    if (/^#\[cfg\(test\)\]/.test(effective) || /^#\[cfg\(all\(test/.test(effective)) {
      cfgTestPending = true;
      out.inlineTest += 1;
      continue;
    }

    if (enteringCfgTest) {
      cfgTestPending = false;
      out.inlineTest += 1;
      if (opens > closes) cfgTestDepth = depthBefore;
      continue;
    }

    if (effective === "") {
      out.blank += 1;
      continue;
    }
    if (effective.startsWith("//")) {
      out.comment += 1;
      continue;
    }
    out.code += 1;
  }
  return out;
}

export function classifyTs(lines) {
  const out = { code: 0, blank: 0, comment: 0 };
  let inBlockComment = false;
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end === -1) {
        out.comment += 1;
        continue;
      }
      line = line.slice(end + 2).trim();
      inBlockComment = false;
      if (line === "") {
        out.comment += 1;
        continue;
      }
    }
    const blockStart = line.indexOf("/*");
    if (blockStart !== -1 && line.indexOf("*/", blockStart) === -1) {
      inBlockComment = true;
      line = line.slice(0, blockStart).trim();
      if (line === "") {
        out.comment += 1;
        continue;
      }
    }
    if (line === "") {
      out.blank += 1;
      continue;
    }
    if (line.startsWith("//")) {
      out.comment += 1;
      continue;
    }
    out.code += 1;
  }
  return out;
}

export function isProductTsJsFile(file) {
  const isTs = /\.(ts|tsx|mts|cts)$/.test(file);
  const isJs = /\.(js|jsx|mjs|cjs)$/.test(file);
  if (!isTs && !isJs) return false;
  if (file.startsWith("tests/") || /\.test\.(m?ts|m?js|tsx)$/.test(file)) return false;
  if (file.startsWith("campaigns/") || file.startsWith("scripts/")) return false;
  if (file.startsWith("docs/") || file.startsWith("generated/") || file.startsWith("vendor/")) return false;
  if (file.includes("/generated/") || file.includes("/vendor/") || file.includes("/node_modules/")) return false;
  if (file.startsWith(".reconcile/")) return false;
  if (/^playwright(?:\..+)?\.config\.(?:ts|js|mts|mjs)$/.test(file)) return false;
  return true;
}

const TS_SURFACES = [
  { key: "reactUi", label: "React/browser UI", match: (p) => p.endsWith(".tsx") },
  { key: "libCodevalanche", label: "lib/codevalanche", match: (p) => p.startsWith("lib/codevalanche/") },
  { key: "libDesktop", label: "lib/desktop", match: (p) => p.startsWith("lib/desktop/") },
  {
    key: "aiLibs",
    label: "AI/provider/agent libraries",
    match: (p) =>
      p.startsWith("lib/ai/") || p.startsWith("lib/ai-usage/") || p.startsWith("lib/agent/"),
  },
  { key: "apiRoutes", label: "Next API routes", match: (p) => p.startsWith("app/api/") },
  {
    key: "electronShell",
    label: "Electron/Node shell",
    match: (p) => p.startsWith("desktop/electron/"),
  },
];

function crateOf(file) {
  const marker = "desktop/native/rust/";
  if (!file.startsWith(marker)) return file.split("/").slice(0, 2).join("/");
  const rest = file.slice(marker.length);
  const parts = rest.split("/");
  if (parts.length >= 2 && parts[1] === "src") return parts[0];
  if (parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

function main() {
  const files = sourceFiles();
  const head = git("rev-parse", "HEAD").trim();

  const rust = {
    files: 0,
    physical: 0,
    code: 0,
    blank: 0,
    comment: 0,
    inlineTest: 0,
    testFileLines: 0,
    harnessCode: 0,
    acceptedProduction: 0,
    byCrate: {},
  };
  const ts = {
    tsFamilyPhysical: 0,
    jsFamilyPhysical: 0,
    productCode: 0,
    productFiles: {},
    surfaces: Object.fromEntries(
      TS_SURFACES.map((s) => [s.key, { label: s.label, physical: 0, code: 0 }]),
    ),
  };

  for (const file of files) {
    if (file.endsWith(".rs")) {
      const lines = readLines(file);
      if (!lines) continue;
      rust.files += 1;
      rust.physical += lines.length;
      const c = classifyRust(lines);
      rust.blank += c.blank;
      rust.comment += c.comment;
      rust.inlineTest += c.inlineTest;
      const testPath = isRustTestPath(file);
      const harness = isHarnessCrate(file);
      if (testPath) {
        rust.testFileLines += lines.length;
      } else if (harness) {
        rust.harnessCode += c.code;
      } else {
        rust.code += c.code;
        rust.acceptedProduction += c.code;
        const crate = crateOf(file);
        rust.byCrate[crate] = (rust.byCrate[crate] || 0) + c.code;
      }
      continue;
    }

    const isTs = /\.(ts|tsx|mts|cts)$/.test(file);
    const isJs = /\.(js|jsx|mjs|cjs)$/.test(file);
    if (!isTs && !isJs) continue;
    const lines = readLines(file);
    if (!lines) continue;
    if (isTs) ts.tsFamilyPhysical += lines.length;
    else ts.jsFamilyPhysical += lines.length;

    if (isProductTsJsFile(file)) {
      const c = classifyTs(lines);
      ts.productCode += c.code;
      ts.productFiles[file] = c.code;
      for (const surface of TS_SURFACES) {
        if (surface.match(file)) {
          ts.surfaces[surface.key].physical += lines.length;
          ts.surfaces[surface.key].code += c.code;
        }
      }
    }
  }

  const record = {
    censusVersion: CENSUS_VERSION,
    head,
    generatedFrom: "scripts/r300-sloc-census.mjs",
    rust,
    typescript: ts,
  };

  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }

  const rows = [
    ["Rust tracked files", rust.files],
    ["Rust physical lines (all tracked .rs)", rust.physical],
    ["Rust blank lines", rust.blank],
    ["Rust comment lines", rust.comment],
    ["Rust inline cfg(test) lines", rust.inlineTest],
    ["Rust test-file lines (tests/ benches/ examples/ fixtures/)", rust.testFileLines],
    ["Rust harness-crate code (fake-engine, argv-echo, harness-probe)", rust.harnessCode],
    ["ACCEPTED PRODUCTION RUST SLOC", rust.acceptedProduction],
    ["TypeScript family physical", ts.tsFamilyPhysical],
    ["JavaScript family physical", ts.jsFamilyPhysical],
    ["Product TS/JS code (no tests/campaigns/scripts, no blanks/comments)", ts.productCode],
  ];
  for (const [label, value] of rows) {
    process.stdout.write(`${label.padEnd(66)} ${String(value).padStart(10)}\n`);
  }
  process.stdout.write("\nProduct TS surfaces (physical / code):\n");
  for (const surface of TS_SURFACES) {
    const s = ts.surfaces[surface.key];
    process.stdout.write(
      `  ${s.label.padEnd(34)} ${String(s.physical).padStart(9)} ${String(s.code).padStart(9)}\n`,
    );
  }
  process.stdout.write("\nAccepted production Rust by crate:\n");
  for (const [crate, count] of Object.entries(rust.byCrate).sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`  ${crate.padEnd(40)} ${String(count).padStart(8)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
