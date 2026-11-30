/**
 * Supply-chain leak scan (test-plan §10.2 item 1a). Scans the shipped source
 * tree for operator-machine paths, cache paths and private-key material that
 * must never ride a commit or a release archive. Substring matching only —
 * the regex variants were reviewed as broken in the incremental audit
 * (an unescaped \U degrades to a literal, and a trailing-backslash RegExp
 * throws), so every needle here is constructed from parts to also keep this
 * file from matching itself.
 *
 * Exit code 1 on any hit outside the allowlist; CI runs this as part of L0.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const thisFile = "scripts" + "/" + "leak-scan.mjs";

// Needles are split so this scanner never reports on itself.
const NEEDLES = [
  {
    label: "operator home path",
    parts: ["C:", "\\", "Users", "\\", "Gamer"],
    separator: ""
  },
  {
    label: "cache workspace path",
    parts: ["05", "_", "CACHE"],
    separator: ""
  },
  {
    label: "sandbox workspace path",
    parts: ["02", "_", "SANDBOX"],
    separator: ""
  },
  {
    label: "WSL mount path",
    parts: ["/mnt", "/", "c", "/"],
    separator: ""
  }
];

// A real key block has a base64 body between the fences; parser constants
// (pemkey.js, redact rules, dictionary labels) only carry the fence strings,
// so requiring a body keeps the scanner from crying wolf on its own codebase.

// Files that legitimately contain needle-shaped text. A hit inside these
// paths is not a leak (this scanner's own needles are also pre-split).
const ALLOWLIST = new Set([
  thisFile
]);

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "lib" || entry.name === ".git") continue;
      yield* walk(full);
    } else if (entry.isFile()) {
      yield full;
    }
  }
}

const scanned = [];
const hits = [];

for (const file of walk(root)) {
  const relative = file.slice(root.length + 1).replaceAll("\\", "/");
  const ext = relative.endsWith(".mjs") || relative.endsWith(".js") || relative.endsWith(".jsx")
    || relative.endsWith(".json") || relative.endsWith(".yml") || relative.endsWith(".yaml")
    || relative.endsWith(".md") || relative.endsWith(".svg");
  if (!ext) continue;
  let text;
  try {
    if (statSync(file).size > 2 * 1024 * 1024) continue;
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  scanned.push(relative);
  if (ALLOWLIST.has(relative)) continue;
  for (const needle of NEEDLES) {
    const compound = needle.parts.join(needle.separator);
    if (text.includes(compound)) {
      hits.push(`${relative}: ${needle.label}`);
    }
  }
  const keyBlock = new RegExp(
    "-----BEGIN [A-Z ]*KEY-----[A-Za-z0-9+/=\\s]{120,}-----END [A-Z ]*KEY-----"
  );
  if (keyBlock.test(text)) {
    hits.push(`${relative}: private key block`);
  }
}

if (hits.length > 0) {
  console.error(`leak-scan: ${hits.length} hit(s):`);
  for (const hit of hits) console.error(`  ${hit}`);
  process.exit(1);
}
console.log(`leak-scan: clean (${scanned.length} files scanned)`);
