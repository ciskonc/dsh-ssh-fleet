/**
 * L2 integration: this plugin's SCP wire protocol and the ssh2 transport
 * against a REAL OpenSSH server (test plan §2 L2 / §3 integration-real job).
 *
 * Requires a local sshd on 127.0.0.1:2222 that accepts the current user with
 * password auth AND the key at $SSH_TEST_KEY. On CI (ubuntu runner) the job
 * sets that up; locally the same one-liner works under WSL. On any other
 * platform the file exits 0 with a skip line so Windows dev machines can run
 * the whole suite without a server.
 *
 * What is asserted (behavior, not self-report):
 * - password auth execs and returns the real username
 * - key auth opens the SFTP subsystem and round-trips bytes
 * - the fleet SCP implementation (src/scp.js legacy `scp -t`/`-f` protocol)
 *   uploads and downloads against real OpenSSH, byte-for-byte
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";

if (process.platform !== "linux") {
  console.log(`real-ssh: skipped on ${process.platform} (needs a local OpenSSH server)`);
  process.exit(0);
}

const require = createRequire(import.meta.url);
const ssh2 = require("ssh2");
const { Client } = ssh2;

const HOST = process.env.SSH_TEST_HOST ?? "127.0.0.1";
const PORT = Number(process.env.SSH_TEST_PORT ?? 2222);
const USER = process.env.SSH_TEST_USER ?? execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
const PASSWORD = process.env.SSH_TEST_PASSWORD ?? "";
const KEY_PATH = process.env.SSH_TEST_KEY ?? "";
const KEY = KEY_PATH ? readFileSync(KEY_PATH, "utf8") : null;

const connectOnce = (config) => new Promise((resolve, reject) => {
  const client = new Client();
  const timer = setTimeout(() => { client.end(); reject(new Error("connect timeout")); }, 15000);
  client.on("ready", () => { clearTimeout(timer); resolve(client); });
  client.on("error", (error) => { clearTimeout(timer); reject(error); });
  client.connect({ host: HOST, port: PORT, username: USER, readyTimeout: 15000, ...config });
});

const execAndRead = (client, command) => new Promise((resolve, reject) => {
  client.exec(command, (error, stream) => {
    if (error) return reject(error);
    let out = "";
    let err = "";
    stream.on("data", (chunk) => { out += chunk; });
    stream.stderr.on("data", (chunk) => { err += chunk; });
    stream.on("close", (code) => resolve({ code, out, err }));
  });
});

const attempt = async (label, fn) => {
  try {
    return await fn();
  } catch (error) {
    // One retry for transport-layer flakiness only (test plan §3, [retry]).
    console.log(`real-ssh: [retry] ${label}: ${error.message}`);
    return await fn();
  }
};

// ── 1. password auth: exec round-trip ────────────────────────────────────────
{
  assert.ok(PASSWORD, "SSH_TEST_PASSWORD must be set for the password leg");
  const client = await attempt("password connect", () => connectOnce({ password: PASSWORD }));
  const who = await execAndRead(client, "whoami");
  assert.equal(who.code, 0, `whoami exited ${who.code}: ${who.err}`);
  assert.equal(who.out.trim(), USER, "password auth exec lands on the test account");
  client.end();
  console.log(`real-ssh: password auth exec OK (${USER})`);
}

// ── 2. key auth: SFTP subsystem round-trip ───────────────────────────────────
{
  assert.ok(KEY, "SSH_TEST_KEY must point at a key authorized on the test server");
  const client = await attempt("key connect", () => connectOnce({ privateKey: KEY }));
  const sftp = await new Promise((resolve, reject) => {
    client.sftp((error, channel) => (error ? reject(error) : resolve(channel)));
  });
  const dir = mkdtempSync(join(tmpdir(), "fleet-real-ssh-"));
  const local = join(dir, "payload.bin");
  const remote = `/tmp/fleet-real-ssh-${process.pid}.bin`;
  const payload = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31 + 7) & 0xff));
  writeFileSync(local, payload);
  await new Promise((resolve, reject) => sftp.fastPut(local, remote, (error) => (error ? reject(error) : resolve())));
  const gotLocal = join(dir, "downloaded.bin");
  await new Promise((resolve, reject) => sftp.fastGet(remote, gotLocal, (error) => (error ? reject(error) : resolve())));
  assert.ok(readFileSync(gotLocal).equals(payload), "SFTP round-trip preserves the bytes");
  await new Promise((resolve) => sftp.unlink(remote, () => resolve()));
  rmSync(dir, { recursive: true, force: true });
  client.end();
  console.log("real-ssh: key auth SFTP round-trip OK (300000 bytes)");
}

// ── 3. the fleet SCP legacy wire protocol against real OpenSSH ───────────────
{
  const { scpUploadFromFile, scpDownloadToFile } = await import("../../src/scp.js");
  const client = await attempt("scp connect", () => connectOnce({ privateKey: KEY }));
  const dir = mkdtempSync(join(tmpdir(), "fleet-real-scp-"));
  const local = join(dir, "scp-payload.bin");
  const payload = Buffer.from(Array.from({ length: 512_000 }, (_, i) => (i * 17 + 3) & 0xff));
  writeFileSync(local, payload);
  const remote = `/tmp/fleet-real-scp-${process.pid}.bin`;

  const upload = await new Promise((resolve, reject) => {
    client.exec(`scp -t ${remote}`, (error, stream) => {
      if (error) return reject(error);
      scpUploadFromFile(stream, local, remote).then(resolve, reject);
    });
  });
  assert.equal(upload.bytes, payload.length, "scp upload reports the real byte count");

  const gotLocal = join(dir, "scp-downloaded.bin");
  const download = await new Promise((resolve, reject) => {
    client.exec(`scp -f ${remote}`, (error, stream) => {
      if (error) return reject(error);
      scpDownloadToFile(stream, remote, gotLocal).then(resolve, reject);
    });
  });
  assert.equal(download.bytes, payload.length, "scp download reports the real byte count");
  assert.ok(readFileSync(gotLocal).equals(payload), "fleet SCP round-trip preserves the bytes byte-for-byte");

  await execAndRead(client, `rm -f ${remote}`);
  rmSync(dir, { recursive: true, force: true });
  client.end();
  console.log(`real-ssh: fleet scp protocol OK (${upload.bytes} bytes up, ${download.bytes} bytes down)`);
}

console.log("real-ssh: all legs passed against the real server");
