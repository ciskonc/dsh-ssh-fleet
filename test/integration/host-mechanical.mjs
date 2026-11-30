/**
 * L3 host-level mechanical gate (test plan §2 L3 / §3 e2e-mechanical job).
 *
 * Exercises the plugin inside a REAL DSH host process — no LLM, no browser:
 *  1. a fresh isolated DSH_HOME gets the six legacy storage-domain files seeded
 *  2. a web-template profile is bootstrapped and the packed tarball is installed
 *     the way users install it (`dsh plugin --profile ... add <tgz> --ignore-scripts`)
 *  3. the host boots headless on a system-assigned port
 *  4. the RPC auth chain is proven end to end: bare call -> 401, GET
 *     /connect?token -> 302 + auth cookie, client-request envelope -> 200
 *     double envelope with the disclosure controller's payload (probe of life)
 *  5. the legacy storage migration really happened on boot: unit names
 *     rewritten, records preserved, legacy files left untouched
 *
 * The old "grep --dump-config for the bundle id" idea is dead (measured, not
 * assumed): --dump-config only renders the profile patch layer and never shows
 * plugin-manager-installed packages. The profile's dependencies plus a live
 * RPC are the mechanical boot assertions instead.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// DSH itself runs on Windows and Linux; this gate follows the harness.
const root = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));

const dshInstall = process.env.DSH_INSTALL_DIR
  ?? join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "@deepseek-ai", "dsh");
const dshBin = join(dshInstall, "lib", "bin.js");
assert.ok(existsSync(dshBin), `DSH harness not found at ${dshBin} (set DSH_INSTALL_DIR to override)`);

const home = mkdtempSync(join(tmpdir(), "fleet-host-mech-"));
const storages = join(home, "storages");
const profileName = "hostmech";
const t0 = "2026-11-30T00:00:00.000Z";
const probeUuid = "3b241101-e2bb-4255-8caf-4136c566a962";

const legacyUnits = {
  ssh_ops_profiles: {
    tables: {
      profiles: { p1: {
        name: "legacy-lab", host: "127.0.0.1", port: 2222, username: "probe",
        authKind: "password", groupId: null, createdAt: t0, updatedAt: t0
      } },
      groups: { g1: { name: "lab", createdAt: t0, updatedAt: t0 } }
    }
  },
  ssh_ops_credentials: {
    tables: { credentials: { c1: { name: "legacy-cred", authKind: "password", createdAt: t0, updatedAt: t0 } } }
  },
  db_ops_profiles: {
    tables: { profiles: { d1: {
      name: "legacy-db", type: "sqlite", host: "", port: 0, database: null,
      username: null, ssl: "disabled", sshProfileId: null, createdAt: t0, updatedAt: t0
    } } }
  },
  ssh_ops_known_hosts: {
    tables: { known_hosts: { h1: {
      host: "127.0.0.1", port: 2222, algorithm: "ssh-ed25519",
      fingerprint: "SHA256:host-mech-probe", firstSeenAt: t0, lastSeenAt: t0
    } } }
  },
  ssh_ops_settings: {
    tables: { settings: { main: { agentAutoConnect: true } } }
  },
  ssh_ops_workspaces: {
    tables: { workspaces: { w1: {
      workspacePath: "/tmp/fleet-probe-ws", profileId: probeUuid,
      remotePath: "/tmp/fleet-probe-remote", createdAt: t0, updatedAt: t0
    } } }
  }
};

// The domainTable record shape: rows keyed by id, one "unit" header carrying
// the storage-domain name (dsh-storage-json refuses foreign unit headers, so
// the migration MUST rewrite the name, not just copy bytes).
mkdirSync(storages, { recursive: true });
for (const [name, unit] of Object.entries(legacyUnits)) {
  writeFileSync(join(storages, `${name}.json`), JSON.stringify({
    unit: { name, version: 1 }, global: null, tables: unit.tables
  }, null, 2));
}

try {
  // ── 1. pack the real artifact ──────────────────────────────────────────────
  const packDir = mkdtempSync(join(tmpdir(), "fleet-host-mech-pkg-"));
  const packOut = execFileSync("npm",
    ["pack", "--loglevel=error", "--ignore-scripts", "--pack-destination", packDir],
    { cwd: root, encoding: "utf8", shell: process.platform === "win32" });
  const tgzName = packOut.trim().split(/\r?\n/).filter((line) => line.endsWith(".tgz")).pop();
  assert.ok(tgzName, `npm pack produced no tarball line in: ${packOut.slice(0, 200)}`);
  const tgzPath = join(packDir, tgzName);
  assert.ok(existsSync(tgzPath), "packed tarball missing on disk");

  // ── 2. bootstrap a web-template profile and install the tarball ───────────
  // process.execPath is a real executable: spawn it directly (no shell) so the
  // space in "C:\Program Files\nodejs" never gets re-split by a command shell.
  // `--from-default-profile` writes the web template into the profile and then
  // BOOTS the host on the template's default port (measured: it is not a
  // create-and-exit command). Boot it once on a system-assigned port and stop
  // it as soon as the web entry line shows up — by then the template is fully
  // written, and port 0 cannot collide with anything.
  const bootOnce = () => new Promise((resolveBoot, rejectBoot) => {
    const child = spawn(process.execPath, [dshBin, "--profile", profileName,
      "--from-default-profile", "web", "--no-open", "--port", "0"],
      { env: { ...process.env, DSH_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill("SIGKILL");
      rejectBoot(new Error(`bootstrap boot never printed the web entry in 120s; output:\n${output.slice(-1500)}`));
    }, 120_000);
    const onData = (chunk) => {
      output += chunk;
      const match = output.match(/dsh web:\s*(\S+)/);
      if (!match || done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      child.on("exit", () => resolveBoot(match[1]));
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      rejectBoot(new Error(`bootstrap boot exited early with code ${code}:\n${output.slice(-1500)}`));
    });
  });
  const bootUrl = await bootOnce();
  console.log(`host-mechanical: web template bootstrapped (booted once at ${new URL(bootUrl).origin})`);
  const dsh = (...args) => execFileSync(process.execPath, [dshBin, ...args], {
    encoding: "utf8", env: { ...process.env, DSH_HOME: home }, timeout: 180_000
  });
  // pnpm (under dsh plugin add) refuses ssh2's native build scripts; --ignore-scripts
  // is the documented, supported pass-through and ssh2 falls back to pure JS.
  dsh("plugin", "--profile", profileName, "add", tgzPath, "--ignore-scripts");

  const profilePkg = JSON.parse(readFileSync(join(home, "profiles", profileName, "package.json"), "utf8"));
  assert.ok(profilePkg.dependencies?.["dsh-ssh-fleet"],
    `the profile must depend on dsh-ssh-fleet after install, got: ${JSON.stringify(profilePkg.dependencies ?? {})}`);
  console.log(`host-mechanical: tarball installed (${tgzName}), profile depends on dsh-ssh-fleet`);

  // ── 3. boot the host headless on a system-assigned port ───────────────────
  let output = "";
  const child = spawn(process.execPath, [dshBin, "--profile", profileName, "--no-open", "--port", "0"], {
    env: { ...process.env, DSH_HOME: home }, stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });

  const webLine = await new Promise((resolveWait, rejectWait) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const match = output.match(/dsh web:\s*(\S+)/);
      if (match) { clearInterval(timer); resolveWait(match[1]); }
      else if (Date.now() - started > 120_000) {
        clearInterval(timer);
        rejectWait(new Error(`host never printed its web entry in 120s; output so far:\n${output.slice(-2000)}`));
      }
    }, 500);
    child.on("exit", (code) => { clearInterval(timer); rejectWait(new Error(`host exited early with code ${code}:\n${output.slice(-2000)}`)); });
  });
  const base = new URL(webLine).origin;
  const token = new URL(webLine).searchParams.get("token");
  assert.ok(token, "the web entry URL must carry the access token");
  console.log(`host-mechanical: host booted at ${base}`);

  const envelope = JSON.stringify({
    type: "client-request", rpcId: "host-mech-1",
    method: "sshOps/disclosureGet",
    // The panel always carries its chat session id; the service answers with an
    // empty pack list when it is missing (index.js gates describe() on it).
    payload: { args: { request: { sessionId: "host-mech-probe-session" } } }
  });
  const post = (headers) => fetch(`${base}/api/sshOps/disclosureGet`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: envelope
  });

  // ── 4. the auth chain, step by step ────────────────────────────────────────
  const bare = await post({});
  assert.equal(bare.status, 401, `a call without the auth cookie must be 401, got ${bare.status}`);

  const connect = await fetch(`${base}/connect?token=${encodeURIComponent(token)}`, { redirect: "manual" });
  assert.ok([302, 303].includes(connect.status), `GET /connect?token must redirect, got ${connect.status}`);
  const cookie = (connect.headers.getSetCookie?.() ?? [])
    .map((row) => row.split(";")[0])
    .find((pair) => pair.startsWith("dsh-auth-"));
  assert.ok(cookie, `the connect redirect must set a dsh-auth-* cookie, got: ${JSON.stringify(connect.headers.getSetCookie?.() ?? [])}`);

  const authed = await post({ cookie });
  assert.equal(authed.status, 200, `the authed call must be 200, got ${authed.status}`);
  const body = await authed.json();
  assert.equal(body.type, "server-response", "the gateway must answer with a server-response");
  assert.equal(body.rpcId, "host-mech-1", "the response must echo the rpcId");
  assert.equal(body.result?.ok, true, `the gateway envelope must be ok: ${JSON.stringify(body).slice(0, 200)}`);
  const service = body.result?.value;
  assert.equal(service?.ok, true, `the service envelope must be ok: ${JSON.stringify(service).slice(0, 200)}`);
  const disclosure = service?.value;
  assert.ok(Array.isArray(disclosure?.packs), "disclosureGet must return the disclosure packs");
  assert.deepEqual(disclosure.packs.map((pack) => pack.id).sort(), ["db", "ftp", "remote-ops"],
    "the three disclosure families must be declared");
  assert.ok(Array.isArray(disclosure.coreTools) && disclosure.coreTools.includes("ssh_connect"),
    "disclosureGet must report the core tool set");
  console.log("host-mechanical: auth chain + live RPC OK (bare 401, connect cookie, envelope 200)");

  // ── 5. the legacy storage migration really happened on boot ────────────────
  for (const legacyName of Object.keys(legacyUnits)) {
    const fleetName = legacyName.replace("ssh_ops_", "ssh_fleet_").replace("db_ops_", "db_fleet_");
    const legacyRaw = JSON.parse(readFileSync(join(storages, `${legacyName}.json`), "utf8"));
    assert.equal(legacyRaw.unit.name, legacyName, `the legacy file ${legacyName} must stay untouched`);
    const fleetPath = join(storages, `${fleetName}.json`);
    assert.ok(existsSync(fleetPath), `the migrated unit file ${fleetName}.json must exist`);
    const fleetRaw = JSON.parse(readFileSync(fleetPath, "utf8"));
    assert.equal(fleetRaw.unit.name, fleetName, `the migrated unit header must carry the fleet name (${fleetName})`);
    for (const [table, rows] of Object.entries(legacyUnits[legacyName].tables)) {
      const migrated = fleetRaw.tables?.[table] ?? {};
      for (const rowId of Object.keys(rows)) {
        if (legacyName === "ssh_ops_settings") {
          // The settings row is the one unit the booting plugin legitimately
          // enriches (it stamps updatedAt and applies defaults on first save),
          // so assert the seeded fields survived instead of byte equality.
          for (const [key, value] of Object.entries(rows[rowId])) {
            assert.deepEqual(migrated[rowId]?.[key], value, `seeded settings field ${rowId}.${key} must survive migration`);
          }
        } else {
          assert.deepEqual(migrated[rowId], rows[rowId], `row ${table}.${rowId} must survive migration byte-for-byte`);
        }
      }
    }
  }
  console.log("host-mechanical: legacy storage migration OK (6 units rewritten, records intact)");

  // ── 6. teardown ────────────────────────────────────────────────────────────
  child.kill();
  await new Promise((resolveExit) => {
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolveExit(); }, 5_000);
    child.on("exit", () => { clearTimeout(timer); resolveExit(); });
  });
  console.log("host-mechanical: host stopped cleanly");
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log("host-mechanical: all legs passed inside a real DSH host");
