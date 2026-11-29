/**
 * One-time storage migration from the dsh-ssh-ops era (pre-0.5.0). The rebrand
 * renamed every storage domain (ssh_ops_* / db_ops_profiles → *_fleet_*), and
 * the JSON backend rejects a unit file whose embedded `unit.name` does not
 * match the opened domain (dsh-storage-json format.ts treats it as a "missing
 * or foreign unit header"). Before any domain opens, copy each legacy file to
 * its fleet name with the unit header rewritten.
 *
 * Rules:
 * - the legacy file is NEVER modified or deleted — it stays as a backup;
 * - an existing file under the new name always wins (never clobber newer
 *   live data with an older backup);
 * - every pair fails independently: a malformed or unreadable legacy file is
 *   skipped with a warning and never blocks the plugin from booting.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Legacy → fleet domain names, in a stable order for reporting and tests. */
export const LEGACY_DOMAIN_RENAMES = Object.freeze([
  ["ssh_ops_profiles", "ssh_fleet_profiles"],
  ["ssh_ops_credentials", "ssh_fleet_credentials"],
  ["db_ops_profiles", "db_fleet_profiles"],
  ["ssh_ops_known_hosts", "ssh_fleet_known_hosts"],
  ["ssh_ops_settings", "ssh_fleet_settings"],
  ["ssh_ops_workspaces", "ssh_fleet_workspaces"]
]);

/**
 * Resolve the storage root the same way the default assembly does
 * (dsh-base mounts storage-json with root `dshHomePath('storages')`).
 * `DSH_SSH_FLEET_STORAGE_ROOT` overrides everything — tests use it to point
 * the migration at a scratch directory instead of the operator's real home.
 */
export function storageRootFor(env = process.env, osHomedir = homedir) {
  if (typeof env.DSH_SSH_FLEET_STORAGE_ROOT === "string" && env.DSH_SSH_FLEET_STORAGE_ROOT.trim() !== "") {
    return resolve(env.DSH_SSH_FLEET_STORAGE_ROOT);
  }
  const home = typeof env.DSH_HOME === "string" && env.DSH_HOME.trim() !== "" ? resolve(env.DSH_HOME) : join(osHomedir(), ".dsh");
  return join(home, "storages");
}

/**
 * Copy every legacy domain file that has no fleet counterpart yet.
 * @param {object} [options]
 * @param {string} [options.root] storage root; defaults to storageRootFor()
 * @param {(message: string) => void} [options.log] progress/diagnostic sink
 * @returns {number} how many domains were migrated
 */
export function migrateLegacyStorageDomains({ root = storageRootFor(), log = () => {} } = {}) {
  let migrated = 0;
  for (const [legacyName, fleetName] of LEGACY_DOMAIN_RENAMES) {
    const legacyPath = join(root, `${legacyName}.json`);
    const fleetPath = join(root, `${fleetName}.json`);
    try {
      if (!existsSync(legacyPath) || existsSync(fleetPath)) continue;
      const document = JSON.parse(readFileSync(legacyPath, "utf8"));
      if (typeof document !== "object" || document === null || typeof document.unit !== "object" || document.unit === null) {
        log(`legacy storage migration skipped ${legacyName}: not a unit document`);
        continue;
      }
      document.unit = { ...document.unit, name: fleetName };
      mkdirSync(root, { recursive: true });
      const tmpPath = `${fleetPath}.migrating-${process.pid}`;
      writeFileSync(tmpPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
      renameSync(tmpPath, fleetPath);
      migrated += 1;
      log(`legacy storage migration: ${legacyName} -> ${fleetName}`);
    } catch (error) {
      log(`legacy storage migration failed for ${legacyName}: ${error?.message ?? error}`);
    }
  }
  return migrated;
}
