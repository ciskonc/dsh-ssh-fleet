/**
 * Rebrand storage migration: pre-0.5.0 ssh_ops_* domain files must be copied
 * to their ssh_fleet_* names with the embedded unit header rewritten, because
 * the JSON storage backend rejects a foreign unit name on open. The legacy
 * file itself is never modified, and an existing fleet file always wins.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LEGACY_DOMAIN_RENAMES, migrateLegacyStorageDomains, storageRootFor } from "../src/legacy-migration.js";

/** A unit document shaped like dsh-storage-json serialize() output. */
function unitDocument(name) {
  return JSON.stringify({
    unit: { name, version: 1 },
    global: null,
    tables: { settings: { main: { agentAutoConnect: true } } }
  }, null, 2) + "\n";
}

function scratchRoot() {
  return mkdtempSync(join(tmpdir(), "dsh-ssh-fleet-migration-"));
}

// 1. Every legacy file is copied, and the copy carries the fleet unit name.
{
  const root = scratchRoot();
  try {
    for (const [legacy] of LEGACY_DOMAIN_RENAMES) writeFileSync(join(root, `${legacy}.json`), unitDocument(legacy), "utf8");
    const migrated = migrateLegacyStorageDomains({ root, log: () => {} });
    assert.equal(migrated, LEGACY_DOMAIN_RENAMES.length);
    for (const [legacy, fleet] of LEGACY_DOMAIN_RENAMES) {
      const fleetPath = join(root, `${fleet}.json`);
      assert.ok(existsSync(fleetPath), `${fleet}.json must exist after migration`);
      const document = JSON.parse(readFileSync(fleetPath, "utf8"));
      assert.equal(document.unit.name, fleet, "the copied unit header must carry the fleet name");
      assert.equal(document.unit.version, 1, "the unit version is carried over");
      assert.equal(document.tables.settings.main.agentAutoConnect, true, "table content survives verbatim");
      assert.ok(existsSync(join(root, `${legacy}.json`)), `the legacy ${legacy}.json stays untouched as a backup`);
      assert.match(readFileSync(join(root, `${legacy}.json`), "utf8"), new RegExp(`"name": "${legacy}"`), "the legacy header still carries the legacy name");
    }
    // 2. A second run migrates nothing (idempotent) and leaves everything intact.
    assert.equal(migrateLegacyStorageDomains({ root, log: () => {} }), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 3. An existing fleet file wins; the legacy file is left alone beside it.
{
  const root = scratchRoot();
  try {
    const fleetPath = join(root, "ssh_fleet_settings.json");
    const liveDocument = { unit: { name: "ssh_fleet_settings", version: 1 }, global: null, tables: { settings: { main: { agentAutoConnect: false } } } };
    writeFileSync(fleetPath, `${JSON.stringify(liveDocument, null, 2)}\n`, "utf8");
    writeFileSync(join(root, "ssh_ops_settings.json"), unitDocument("ssh_ops_settings"), "utf8");
    assert.equal(migrateLegacyStorageDomains({ root, log: () => {} }), 0, "an existing fleet file must not be clobbered");
    const document = JSON.parse(readFileSync(fleetPath, "utf8"));
    assert.equal(document.tables.settings.main.agentAutoConnect, false, "the live fleet file content is unchanged");
    assert.ok(existsSync(join(root, "ssh_ops_settings.json")), "the legacy file stays untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 4. A malformed legacy file is skipped without blocking the other pairs.
{
  const root = scratchRoot();
  try {
    writeFileSync(join(root, "ssh_ops_settings.json"), "{ this is not JSON", "utf8");
    writeFileSync(join(root, "ssh_ops_profiles.json"), unitDocument("ssh_ops_profiles"), "utf8");
    const migrated = migrateLegacyStorageDomains({ root, log: () => {} });
    assert.equal(migrated, 1, "only the healthy pair migrates");
    assert.ok(existsSync(join(root, "ssh_fleet_profiles.json")), "the healthy pair lands");
    assert.equal(existsSync(join(root, "ssh_fleet_settings.json")), false, "the malformed pair produces no fleet file");
    assert.ok(existsSync(join(root, "ssh_ops_settings.json")), "the malformed legacy file stays untouched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 5. A legacy file that is not a unit document is skipped, not migrated.
{
  const root = scratchRoot();
  try {
    writeFileSync(join(root, "ssh_ops_settings.json"), JSON.stringify({ hello: "world" }), "utf8");
    assert.equal(migrateLegacyStorageDomains({ root, log: () => {} }), 0, "a non-unit document is skipped");
    assert.equal(existsSync(join(root, "ssh_fleet_settings.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// 6. storageRootFor precedence: explicit override > DSH_HOME > os homedir.
{
  const osHomedir = () => "/home/operator";
  assert.equal(storageRootFor({ DSH_SSH_FLEET_STORAGE_ROOT: "/tmp/scratch" }, osHomedir), resolve("/tmp/scratch"));
  assert.equal(storageRootFor({ DSH_HOME: "/home/dsh" }, osHomedir), join(resolve("/home/dsh"), "storages"));
  assert.equal(storageRootFor({}, osHomedir), join("/home/operator", ".dsh", "storages"));
  assert.equal(storageRootFor({ DSH_SSH_FLEET_STORAGE_ROOT: "   " }, osHomedir), join("/home/operator", ".dsh", "storages"), "a blank override is ignored");
}

console.log(`rebrand-migration: ${6} checks passed`);
