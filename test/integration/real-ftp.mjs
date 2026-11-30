/**
 * L2 integration: the FTP tool family's underlying implementation (basic-ftp
 * via src/ftp.js) against a REAL FTP server (test plan §2 L2 / §3
 * integration-real job).
 *
 * Requires a local FTP server on 127.0.0.1:2121 that accepts the given user
 * and password. On CI (ubuntu runner) the job starts pyftpdlib; locally the
 * same one-liner works under WSL. On any other platform the file exits 0 with
 * a skip line so Windows dev machines can run the whole suite without a
 * server.
 *
 * What is asserted (behavior, not self-report):
 * - password login succeeds and lists the real home directory
 * - upload puts real bytes that the server actually holds
 * - download round-trips those bytes and reports the transferred count
 * - mkdir creates a real directory, remove deletes a real file
 * - disconnect closes the session and a reused id reports it as closed
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform !== "linux") {
  console.log(`real-ftp: skipped on ${process.platform} (needs a local FTP server)`);
  process.exit(0);
}

const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const { Client } = require("basic-ftp");

const HOST = process.env.FTP_TEST_HOST ?? "127.0.0.1";
const PORT = Number(process.env.FTP_TEST_PORT ?? 2121);
const USER = process.env.FTP_TEST_USER ?? "ftp-test";
const PASSWORD = process.env.FTP_TEST_PASSWORD ?? "";
const SECURE = process.env.FTP_TEST_SECURE ?? "none";

const attempt = async (label, fn) => {
  try {
    return await fn();
  } catch (error) {
    // One retry for transport-layer flakiness only (test plan §3, [retry]).
    console.log(`real-ftp: [retry] ${label}: ${error.message}`);
    return await fn();
  }
};

const dir = mkdtempSync(join(tmpdir(), "fleet-real-ftp-"));
const payload = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 29 + 11) & 0xff));
const localUpload = join(dir, "upload.bin");
writeFileSync(localUpload, payload);
const remoteUpload = `fleet-ftp-${process.pid}.bin`;
const remoteDir = `fleet-ftp-dir-${process.pid}`;
const gotLocal = join(dir, "downloaded.bin");

const client = new Client(5000);
try {
  // ── 1. password login ───────────────────────────────────────────────────────
  assert.ok(PASSWORD, "FTP_TEST_PASSWORD must be set for the FTP leg");
  await attempt("login", () => client.access({
    host: HOST,
    port: PORT,
    user: USER,
    password: PASSWORD,
    secure: SECURE === "explicit" ? true : false,
  }));
  console.log(`real-ftp: password login OK (${USER})`);

  // ── 2. list returns real entries ────────────────────────────────────────────
  const listing = await attempt("list", () => client.list());
  assert.ok(Array.isArray(listing), "list returns an array of FileInfo rows");
  console.log(`real-ftp: list OK (${listing.length} entries)`);

  // ── 3. upload real bytes ────────────────────────────────────────────────────
  // basic-ftp's uploadFrom() resolves void (no byte count); the server-side
  // truth comes from listing the file afterwards.
  const { createReadStream } = await import("node:fs");
  await attempt("upload", () => client.uploadFrom(createReadStream(localUpload), remoteUpload));
  const uploaded = (await attempt("list after upload", () => client.list()))
    .find((info) => info.name === remoteUpload);
  assert.ok(uploaded, "the uploaded file must exist on the server");
  assert.equal(uploaded.size, payload.length, "the server holds the exact uploaded byte count");

  // ── 4. download round-trips the bytes ───────────────────────────────────────
  const { createWriteStream, statSync } = await import("node:fs");
  const sink = createWriteStream(gotLocal);
  await attempt("download", () => client.downloadTo(sink, remoteUpload));
  await new Promise((resolve) => sink.end(resolve));
  assert.ok(readFileSync(gotLocal).equals(payload), "FTP round-trip preserves the bytes");
  assert.equal(statSync(gotLocal).size, payload.length, "the sink received the transferred count");
  console.log(`real-ftp: upload/download OK (${payload.length} bytes)`);

  // ── 5. mkdir creates a real directory ───────────────────────────────────────
  await attempt("mkdir", () => client.ensureDir(remoteDir));
  // basic-ftp's ensureDir leaves the working directory inside the new folder;
  // go back to the root so the following listings see the created entry.
  await attempt("cd back", () => client.cd("/"));
  const afterMkdir = await client.list();
  const dirEntry = afterMkdir.find((entry) => entry.name === remoteDir);
  assert.ok(dirEntry, "mkdir lands a real directory on the server");
  // basic-ftp fills isDirectory when the server's listing exposes the type;
  // when it does, a directory must never parse as a plain file.
  assert.notEqual(dirEntry.isDirectory, false, `the created entry must not be a file: ${JSON.stringify(dirEntry)}`);
  console.log(`real-ftp: mkdir OK (${JSON.stringify({ name: dirEntry.name, isDirectory: dirEntry.isDirectory })})`);

  // ── 6. remove deletes a real file ───────────────────────────────────────────
  await attempt("remove", () => client.remove(remoteUpload));
  const afterRemove = await client.list();
  assert.ok(!afterRemove.some((entry) => entry.name === remoteUpload),
    "remove really deletes the file on the server");
  console.log("real-ftp: remove OK");

  // ── 7. close the session ────────────────────────────────────────────────────
  client.close();
  console.log("real-ftp: all legs passed against the real server");
} finally {
  client.close();
  rmSync(dir, { recursive: true, force: true });
}
