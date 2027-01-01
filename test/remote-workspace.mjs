/**
 * Remote-workspace unit tests (issue #38): path canonicalization, containment,
 * workspace-relative mapping, the prompt paragraph, and the binding store.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as hostResolve, sep } from "node:path";
import {
  RemoteWorkspacePathError,
  RemoteWorkspaceStore,
  canonicalizeHostDirectory,
  hostDirectoryDepth,
  hostDirectoryRelative,
  remoteWorkspaceBindingKey,
  remoteWorkspaceDomainSpec,
  remoteWorkspaceRecordSchema,
  isRemotePathInside,
  normalizeRemoteRoot,
  remoteWorkspacePromptText,
  resolveRemotePath,
  workspaceRelativePart,
  REMOTE_WORKSPACE_OUTSIDE
} from "../src/remote-workspace.js";

/** Minimal stand-in for a storage-domain table. */
function memoryTable() {
  const rows = new Map();
  return {
    get: (key) => rows.get(key),
    put: async (key, value) => { rows.set(key, value); },
    delete: async (key) => { rows.delete(key); },
    entries: () => rows.entries(),
    size: () => rows.size
  };
}

test("normalizeRemoteRoot canonicalizes and rejects relative or empty input", () => {
  assert.equal(normalizeRemoteRoot("/srv/app"), "/srv/app");
  assert.equal(normalizeRemoteRoot("/srv/app/"), "/srv/app");
  assert.equal(normalizeRemoteRoot("/srv//app/./x/../y"), "/srv/app/y");
  assert.equal(normalizeRemoteRoot("/"), "/");
  assert.throws(() => normalizeRemoteRoot("srv/app"), RemoteWorkspacePathError);
  assert.throws(() => normalizeRemoteRoot("   "), RemoteWorkspacePathError);
  for (const control of ["\0", "\n", "\t", "\x7f"]) {
    assert.throws(() => normalizeRemoteRoot(`/srv/app${control}x`), /control characters/);
    assert.throws(() => normalizeRemoteRoot(`${control}/srv/app`), /control characters/);
  }
  assert.throws(() => normalizeRemoteRoot(42), /must be a string/);
});

test("isRemotePathInside accepts descendants and rejects escapes", () => {
  assert.equal(isRemotePathInside("/srv/app", "/srv/app"), true);
  assert.equal(isRemotePathInside("/srv/app", "/srv/app/releases/1"), true);
  // A sibling that merely shares the prefix is NOT inside.
  assert.equal(isRemotePathInside("/srv/app", "/srv/application"), false);
  assert.equal(isRemotePathInside("/srv/app", "/srv"), false);
  // "/" contains everything, by definition.
  assert.equal(isRemotePathInside("/", "/etc/passwd"), true);
});

test("resolveRemotePath joins relative input and pins absolute input to the root", () => {
  assert.equal(resolveRemotePath("/srv/app", "config/app.yml"), "/srv/app/config/app.yml");
  assert.equal(resolveRemotePath("/srv/app", "./config/../config/x"), "/srv/app/config/x");
  assert.equal(resolveRemotePath("/srv/app", "/srv/app/deep/file"), "/srv/app/deep/file");
  // An absolute path outside the root is the escape this module exists to stop.
  assert.throws(() => resolveRemotePath("/srv/app", "/etc/passwd"), /escapes the remote workspace root/);
  assert.equal(
    resolveRemotePath("/srv/app/sub", "/srv/app/config.yml", "/srv/app"),
    "/srv/app/config.yml",
    "absolute paths are checked against the workspace root even when relative paths use a subdirectory"
  );
  assert.throws(() => resolveRemotePath("/srv/app/sub", "/srv/app-other/file", "/srv/app"), /escapes the remote workspace root/);
  assert.throws(() => resolveRemotePath("/srv/app", "../../etc/passwd"), /escapes the remote workspace root/);
  assert.throws(() => resolveRemotePath("/srv/app", ""), /must not be empty/);
  assert.throws(() => resolveRemotePath("/srv/app", "bad\nname"), /control characters/);
  assert.throws(() => resolveRemotePath("/srv/app", "\tbad"), /control characters/);
  const error = (() => { try { resolveRemotePath("/srv/app", "/root/.ssh/id_rsa"); } catch (caught) { return caught; } })();
  assert.equal(error.code, REMOTE_WORKSPACE_OUTSIDE);
});

test("workspaceRelativePart maps a host path into its workspace", () => {
  assert.equal(workspaceRelativePart("/work/app", "/work/app"), "");
  assert.equal(workspaceRelativePart("/work/app", "/work/app/src/index.js"), "src/index.js");
  assert.equal(workspaceRelativePart("/work/app", "/work/other/x"), null);
  assert.equal(workspaceRelativePart("/work/app", "/work/application/x"), null);
  assert.equal(workspaceRelativePart("/work/app", "/"), null);
});

test("canonicalizeHostDirectory resolves a spelling to the directory it names", () => {
  assert.equal(canonicalizeHostDirectory("/work/app"), hostResolve("/work/app"), "a path that does not exist falls back to lexical resolution");
  assert.equal(canonicalizeHostDirectory("/work/app/../app"), hostResolve("/work/app"), "a `..` segment is resolved");
  assert.equal(canonicalizeHostDirectory(""), "", "an empty value stays empty instead of throwing");
  assert.equal(canonicalizeHostDirectory(undefined), undefined);
});

test("hostDirectoryRelative compares canonical directories, not spellings", () => {
  const root = mkdtempSync(join(tmpdir(), "fleet-canon-"));
  try {
    const real = join(root, "app");
    mkdirSync(join(real, "sub"), { recursive: true });
    const link = join(root, "link");
    let linked = true;
    try { symlinkSync(real, link, "junction"); } catch { linked = false; }
    assert.equal(hostDirectoryRelative(real, real), "", "the root itself is an empty relative part");
    assert.equal(hostDirectoryRelative(`${real}${sep}`, join(real, "src")), "src", "a trailing separator is tolerated");
    assert.equal(hostDirectoryRelative(real, `${real}${sep}sub${sep}..${sep}lib`), "lib", "a `..` segment is resolved");
    assert.equal(hostDirectoryRelative(real, join(root, "other")), null, "a sibling does not match");
    assert.equal(hostDirectoryRelative(real, "/"), null, "a filesystem root does not match a subdirectory");
    assert.equal(hostDirectoryDepth(join(real, "sub")), hostDirectoryDepth(real) + 1, "depth counts path segments, not characters");
    if (linked) {
      assert.equal(canonicalizeHostDirectory(link), canonicalizeHostDirectory(real), "a link spelling resolves to its target");
      assert.equal(hostDirectoryRelative(real, join(link, "sub")), "sub", "a linked spelling still matches the real directory");
    }
    if (process.platform === "win32") {
      assert.equal(hostDirectoryRelative(real.toUpperCase(), join(real, "sub")), "sub", "Windows compares directories case-insensitively");
    } else {
      assert.equal(hostDirectoryRelative(real.toUpperCase(), join(real, "sub")), null, "POSIX keeps directories case-sensitive");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// POSIX-only: on Windows a backslash IS the separator and "/" names the
// current drive root, so both behaviors hold there already.
test("a POSIX root holds every directory and a backslash is an ordinary name character", { skip: process.platform === "win32" ? "POSIX-only behavior" : false }, () => {
  assert.equal(hostDirectoryRelative("/", "/etc/passwd"), "etc/passwd", "the POSIX root contains every directory");
  assert.equal(hostDirectoryRelative("/", "/"), "", "the POSIX root is itself");
  assert.equal(hostDirectoryRelative("/tmp/we\\ird", "/tmp/we/ird/file"), null, "a backslash in a POSIX name is not a separator");
  assert.equal(hostDirectoryRelative("/tmp/we\\ird", "/tmp/we\\ird/sub"), "sub", "the same backslash name still matches its own subtree");
});

test("remoteWorkspacePromptText names the root, the tools and the local caveat", () => {
  const text = remoteWorkspacePromptText({
    workspacePath: "/Users/me/work/app",
    remotePath: "/srv/app",
    resourceName: "web-prod",
    username: "deploy",
    host: "10.0.0.5",
    port: 22,
    relative: "src"
  });
  assert.match(text, /Remote workspace/);
  assert.match(text, /\/srv\/app\/src/);
  assert.match(text, /web-prod/);
  assert.match(text, /sftp_\*/);
  assert.match(text, /ssh_exec/);
  // The paragraph must warn that the native tools stay local rather than imply
  // a transparent remote mount.
  assert.match(text, /local filesystem/);
  assert.match(text, /Do not use them/);
  assert.equal(remoteWorkspacePromptText(undefined), "");
  assert.equal(remoteWorkspacePromptText({ workspacePath: "/x" }), "");
});

test("the prompt corrects itself for a session on another execution host", () => {
  const text = remoteWorkspacePromptText({
    workspacePath: "/Users/me/work/app",
    remotePath: "/srv/app",
    resourceName: "web-prod",
    username: "deploy",
    host: "10.0.0.5",
    port: 22,
    // A member of the bound workspace that works outside its directories:
    // there is no subdirectory to join, and the remote root is the base.
    relative: null,
    execHostId: "exec-1"
  });
  assert.match(text, /exec-1/, "the correction names the execution host");
  assert.match(text, /does not apply here/, "the correction says the binding does not apply");
  assert.doesNotMatch(text, /operator's machine/, "the correction never claims the native tools run on the operator's machine");
  assert.doesNotMatch(text, /\/srv\/app\/null/, "a missing relative part never leaks into the path");
});

// The paragraph above must state what such a session really gets. Positive
// facts, not the absence of a word: under DSH 0.4 the file tools of an
// exec-host call address THAT host, and the fleet tools stay unbound.
test("the prompt states what an execution-host session really gets", () => {
  const text = remoteWorkspacePromptText({
    workspacePath: "/Users/me/work/app",
    remotePath: "/srv/app",
    resourceName: "web-prod",
    username: "deploy",
    host: "10.0.0.5",
    port: 22,
    relative: null,
    execHostId: "exec-1"
  });
  assert.match(text, /execution host "exec-1"/, "the prompt names the execution host");
  assert.match(text, /does not apply here/, "the prompt says the binding does not apply");
  assert.match(text, /stays unbound/, "the prompt says the session is not bound");
  assert.match(text, /left in place, not removed/, "the prompt says an existing binding is not removed");
  assert.match(text, /address the files of the execution host "exec-1"/, "the native file tools address the execution host");
  assert.match(text, /not the local filesystem/, "the native file tools are not the local ones");
  assert.match(text, /are not bound here/, "the fleet sftp tools are not bound here");
  assert.match(text, /without a workspace-root confinement/, "no workspace-root confinement is claimed");
  assert.doesNotMatch(text, /confined to that root/, "the prompt claims no confinement for an unbound session");
});

test("RemoteWorkspaceStore saves, lists, resolves the deepest binding and removes", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  await store.save({ workspacePath: "/work/parent", profileId, remotePath: "/srv/parent/" });
  await store.save({ workspacePath: "/work/parent/nested", profileId: otherId, remotePath: "/srv/nested", autoConnect: true });

  const listed = store.list();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].remotePath, "/srv/parent");

  assert.equal(store.get("/work/parent").profileId, profileId);
  assert.equal(store.get("/work/missing"), undefined);

  const nested = store.findForPath("/work/parent/nested/src/a.js");
  assert.equal(nested.record.profileId, otherId);
  assert.equal(nested.relative, "src/a.js");
  const parent = store.findForPath("/work/parent/docs");
  assert.equal(parent.record.profileId, profileId);
  assert.equal(parent.relative, "docs");
  assert.equal(store.findForPath("/tmp/elsewhere"), undefined);

  // Re-binding the same workspace replaces the row instead of duplicating it.
  await store.save({ workspacePath: "/work/parent", profileId: otherId, remotePath: "/srv/replaced" });
  assert.equal(store.list().length, 2);
  assert.equal(store.get("/work/parent").remotePath, "/srv/replaced");

  assert.equal(await store.remove("/work/parent/nested"), true);
  assert.equal(await store.remove("/work/parent/nested"), false);
  // With the nested binding gone, the path falls back to the enclosing one.
  const fallback = store.findForPath("/work/parent/nested/src");
  assert.equal(fallback.record.workspacePath, "/work/parent");
  assert.equal(fallback.relative, "nested/src");
});

test("save refuses a non-absolute remote root", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  await assert.rejects(
    store.save({ workspacePath: "/work/app", profileId: "11111111-1111-4111-8111-111111111111", remotePath: "srv/app" }),
    RemoteWorkspacePathError
  );
});

// Regression class of #20: a record the write path accepts but the domain
// schema rejects aborts the whole domain at boot, not just this plugin.
test("every persisted record parses back through the boot schema", async () => {
  const table = memoryTable();
  const store = new RemoteWorkspaceStore(table);
  await store.save({ workspacePath: "/work/app", profileId: "11111111-1111-4111-8111-111111111111", remotePath: "/srv/app/" });
  await store.save({ workspacePath: "/work/other", profileId: "22222222-2222-4222-8222-222222222222", remotePath: "/srv/other", autoConnect: true });

  assert.equal(remoteWorkspaceDomainSpec.version, 2);
  assert.deepEqual(remoteWorkspaceDomainSpec.compatibleVersions, [1], "version 1 rows stay readable");
  for (const [, record] of table.entries()) {
    const parsed = remoteWorkspaceRecordSchema.safeParse(record);
    assert.equal(parsed.success, true, `boot revalidation must accept ${JSON.stringify(record)}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

test("the store keys a binding by the workspace id and re-keys a legacy row", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  const legacy = await store.save({ workspacePath: "/work/app", profileId, remotePath: "/srv/app" });
  assert.equal(remoteWorkspaceBindingKey(legacy), "/work/app", "a record without an id is keyed by its directory");

  const migrated = await store.save({ workspaceId: "w1", workspacePath: "/work/app", profileId, remotePath: "/srv/app" });
  assert.equal(remoteWorkspaceBindingKey(migrated), "w1", "a record with an id is keyed by it");
  assert.equal(store.list().length, 1, "the re-key does not duplicate the row");
  assert.equal(store.get("/work/app"), undefined, "the old path-keyed row is gone");
  assert.equal(store.getById("w1").remotePath, "/srv/app");
  assert.equal(store.getById("w1").createdAt, legacy.createdAt, "the re-key keeps the original creation time");
  assert.equal(await store.remove({ workspaceId: "w1" }), true, "a binding can be removed by its id");
  assert.equal(store.getById("w1"), undefined);
});

test("the migration moves a legacy row onto the workspace id without losing its age", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  // A legacy row keyed by a directory the workspace no longer lists as its
  // main directory.
  const legacy = await store.save({ workspacePath: "/work/old-app", profileId, remotePath: "/srv/app" });

  const migrated = await store.migrateToWorkspaceId("w1", "/work/app", [{ key: "/work/old-app", record: legacy }]);
  assert.equal(migrated.workspaceId, "w1", "the record is keyed by the workspace id");
  assert.equal(migrated.workspacePath, "/work/app", "the id row carries the workspace's main directory");
  assert.equal(migrated.remotePath, "/srv/app", "the legacy data is carried over");
  assert.equal(migrated.createdAt, legacy.createdAt, "the move keeps the original creation time");
  assert.equal(store.list().length, 1, "the workspace ends up with one row");
  assert.equal(store.get("/work/old-app"), undefined, "the legacy row is retired by its own key");
  assert.equal(store.getById("w1").remotePath, "/srv/app");
});

test("the migration never overwrites the binding that already owns the id", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  const otherId = "22222222-2222-4222-8222-222222222222";
  const legacy = await store.save({ workspacePath: "/work/old-app", profileId, remotePath: "/srv/old" });
  const bound = await store.save({ workspaceId: "w1", workspacePath: "/work/app", profileId: otherId, remotePath: "/srv/new" });

  await store.migrateToWorkspaceId("w1", "/work/app", [{ key: "/work/old-app", record: legacy }]);
  assert.equal(store.list().length, 1, "the stale row does not survive beside the id row");
  assert.equal(store.getById("w1").remotePath, "/srv/new", "the re-bound binding is not reverted by the stale row");
  assert.equal(store.getById("w1").profileId, otherId, "the stale row does not change the bound resource");
  assert.equal(store.getById("w1").createdAt, bound.createdAt, "the id row keeps its own creation time");
});

test("several legacy rows of one workspace converge on a single id row", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  const stale = await store.save({ workspacePath: "/work/old-app", profileId, remotePath: "/srv/old" });
  const main = await store.save({ workspacePath: "/work/app", profileId, remotePath: "/srv/main" });

  await store.migrateToWorkspaceId("w1", "/work/app", [
    { key: "/work/old-app", record: stale },
    { key: "/work/app", record: main }
  ]);
  assert.equal(store.list().length, 1, "one workspace keeps one binding");
  assert.equal(store.getById("w1").remotePath, "/srv/main", "the row keyed by the main directory speaks for the workspace");
  assert.equal(store.get("/work/old-app"), undefined, "every legacy row is retired by its own key");
});

test("a path-only request reaches a row that was re-keyed to the workspace id", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  const profileId = "11111111-1111-4111-8111-111111111111";
  await store.save({ workspaceId: "w1", workspacePath: "/work/app", profileId, remotePath: "/srv/app" });
  assert.equal(store.get("/work/app"), undefined, "the row is keyed by the workspace id, not by its directory");
  assert.equal(await store.remove({ workspacePath: "/work/app" }), true, "the old client's path-only request still unbinds");
  assert.equal(store.getById("w1"), undefined, "the id row is gone");
});

test("the store refuses a binding without a directory to display", async () => {
  const store = new RemoteWorkspaceStore(memoryTable());
  await assert.rejects(
    store.save({ workspaceId: "w1", profileId: "11111111-1111-4111-8111-111111111111", remotePath: "/srv/app" }),
    /workspacePath/
  );
});

test("a version 1 record (no workspace id) still parses back", () => {
  const parsed = remoteWorkspaceRecordSchema.safeParse({
    workspacePath: "/work/app",
    profileId: "11111111-1111-4111-8111-111111111111",
    remotePath: "/srv/app",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z"
  });
  assert.equal(parsed.success, true, "a version 1 row stays readable by the version 2 schema");
});
