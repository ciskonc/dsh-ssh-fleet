/**
 * v0.7.4 build-ownership scan (design §6.2 T12 / B7): run skillmcp's
 * ownership-scan rules over the BUILT artifact and assert that all 51 fleet
 * tool names are extractable. This is the mechanical guard for the S-1 fix —
 * the barrel module (src/tools/define.js) keeps the external import single,
 * so esbuild cannot rename defineTool into defineTool2…8, and db.js's 13
 * tools register through bare `defineTool({` literals instead of one shared
 * variable argument.
 *
 * The scan mirrors dsh-skillmcp-gate 0.8.x src/src/index.ts exactly:
 *   - walk the package dir (depth ≤ 4, ≤ 60 files, skip node_modules/dotfiles),
 *   - .js/.mjs/.cjs only, each file ≤ 1,500,000 bytes,
 *   - start regex /\b(?:defineTool|registerTool)\s*\(\s*\{/g,
 *   - name window = start + match length + 400 chars, first `name:` literal.
 *
 * lib/ is a build output: when it is missing the file builds it (same pattern
 * as test/manifest.mjs and test/db-lazy-load.mjs), so `npm test` passes on a
 * fresh clone without a prior manual build.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { CORE_TOOLS, DISCLOSURE_PACKS } from "../src/progressive-disclosure.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const libDir = join(root, "lib");

if (!existsSync(join(libDir, "index.js"))) {
  execFileSync("npm", ["run", "build:host"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
}

// ── skillmcp-equivalent scan (constants and regexes copied verbatim) ────────
const TOOL_NAME_WINDOW = 400;
const TOOL_SCAN_FILE_MAX = 1_500_000;
const TOOL_SCAN_FILES_MAX = 60;

function scanDefineToolNames(pkgDir) {
  const found = new Set();
  const files = [];
  const walk = (dir, depth) => {
    if (depth > 4 || files.length >= TOOL_SCAN_FILES_MAX) return;
    let entries;
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (files.length >= TOOL_SCAN_FILES_MAX) return;
      const full = join(dir, entry);
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { walk(full, depth + 1); continue; }
      const ext = extname(entry).toLowerCase();
      if (ext !== ".js" && ext !== ".mjs" && ext !== ".cjs") continue;
      if (st.size > TOOL_SCAN_FILE_MAX) continue;
      files.push(full);
    }
  };
  walk(pkgDir, 0);
  const RE = /\b(?:defineTool|registerTool)\s*\(\s*\{/g;
  const NAME_RE = /\bname\s*:\s*['"]([A-Za-z][\w:.-]*)['"]/;
  for (const file of files) {
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    for (let m = RE.exec(text); m !== null; m = RE.exec(text)) {
      const window = text.slice(m.index, m.index + m[0].length + TOOL_NAME_WINDOW);
      const nm = NAME_RE.exec(window);
      if (nm?.[1]) found.add(nm[1]);
    }
  }
  return [...found];
}

const scanned = new Set(scanDefineToolNames(libDir));
const expected = new Set([...CORE_TOOLS, ...DISCLOSURE_PACKS.flatMap((pack) => pack.tools)]);
assert.equal(expected.size, 51, "the fleet tool set is 51 (core 6 + 45 gated)");

const missing = [...expected].filter((name) => !scanned.has(name));
assert.deepEqual(missing, [], `every fleet tool name must be extractable from lib/ by the skillmcp-equivalent scan; missing: ${missing.join(", ")}`);

// The scan may also pick up names from OTHER plugins' code when installed
// side by side — in a bare repo checkout it should find exactly our 51.
const extra = [...scanned].filter((name) => !expected.has(name));
assert.deepEqual(extra, [], `the scan found no foreign tool names in a bare build; extra: ${extra.join(", ")}`);

console.log(`build-ownership: skillmcp-equivalent scan extracts all 51 fleet tool names from lib/`);
