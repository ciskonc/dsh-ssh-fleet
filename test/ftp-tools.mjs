import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createFtpHub } from "../src/ftp.js";
import { registerFtpTools } from "../src/tools/ftp.js";
import { DISCLOSURE_PACKS } from "../src/progressive-disclosure.js";

function fakeClient(overrides = {}) {
  const calls = [];
  return {
    calls,
    async access(config) { calls.push(["access", config]); await overrides.access?.(config); },
    async list(requested) { calls.push(["list", requested]); return overrides.list?.(requested) ?? []; },
    async uploadFrom(source, remote) { calls.push(["uploadFrom", remote]); await overrides.uploadFrom?.(source, remote); },
    async downloadTo(sink, remote) { calls.push(["downloadTo", remote]); await overrides.downloadTo?.(sink, remote); },
    async remove(remote) { calls.push(["remove", remote]); await overrides.remove?.(remote); },
    async ensureDir(remote) { calls.push(["ensureDir", remote]); await overrides.ensureDir?.(remote); },
    close() { calls.push(["close"]); overrides.close?.(); }
  };
}

function collectingRegistry() {
  const tools = [];
  return { tools, ctx: { tools: { register: (tool) => tools.push(tool) } } };
}

test("ftp hub opens a connection and lists through it", async () => {
  const client = fakeClient({ list: () => [{ name: "a.txt", isDirectory: false, size: 3 }, { name: "sub", isDirectory: true, size: null }] });
  const hub = createFtpHub({ createClient: () => client });
  const opened = await hub.connect({ host: "ftp.example", user: "anon", secure: "none" });
  assert.match(opened.connectionId, /^ftp-/);
  assert.equal(opened.host, "ftp.example");
  const listing = await hub.list(opened.connectionId, "/pub");
  assert.equal(listing.path, "/pub");
  assert.deepEqual(listing.entries, [
    { name: "a.txt", isDirectory: false, size: 3, modifiedAt: null },
    { name: "sub", isDirectory: true, size: null, modifiedAt: null }
  ]);
  const accessCall = client.calls.find(([kind]) => kind === "access");
  assert.equal(accessCall[1].host, "ftp.example");
  assert.equal(accessCall[1].user, "anon");
  hub.disposeAll();
});

test("ftp hub refuses a failed login and unknown connection ids", async () => {
  const hub = createFtpHub({ createClient: () => fakeClient({ access: () => { throw new Error("530 login incorrect"); } }) });
  await assert.rejects(() => hub.connect({ host: "bad.example" }), /530 login incorrect/);
  await assert.rejects(() => hub.list("ftp-none"), /unknown FTP connection id/);
});

test("ftp hub streams upload and download payloads through the client", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ftp-io-"));
  try {
    const payload = Buffer.from("ftp fleet body");
    const local = path.join(dir, "source.bin");
    await writeFile(local, payload);
    let uploaded = Buffer.alloc(0);
    const hub = createFtpHub({
      createClient: () => fakeClient({
        async uploadFrom(source) { for await (const chunk of source) uploaded = Buffer.concat([uploaded, chunk]); },
        async downloadTo(sink) { sink.write(payload); await new Promise((resolve) => sink.end(resolve)); }
      })
    });
    const opened = await hub.connect({ host: "ftp.example" });
    const upload = await hub.upload(opened.connectionId, local, "/srv/incoming.bin");
    assert.deepEqual(upload, { connectionId: opened.connectionId, host: "ftp.example", remotePath: "/srv/incoming.bin" });
    assert.deepEqual(uploaded, payload);
    const target = path.join(dir, "out", "landing.bin");
    const download = await hub.download(opened.connectionId, "/srv/landing.bin", target);
    assert.equal(download.connectionId, opened.connectionId);
    assert.equal(download.host, "ftp.example");
    assert.equal(download.localPath, target);
    assert.equal(download.bytes, payload.length);
    assert.deepEqual(Object.keys(download).sort(), ["bytes", "connectionId", "host", "localPath"], "download result must match the ftp_download output schema exactly");
    assert.deepEqual(await readFile(target), payload);
    hub.disposeAll();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ftp hub enforces the declared-size download limit", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "ftp-max-"));
  try {
    const hub = createFtpHub({
      createClient: () => fakeClient({
        list: () => [{ name: "big.bin", isDirectory: false, size: 5000 }]
      })
    });
    const opened = await hub.connect({ host: "ftp.example" });
    await assert.rejects(
      () => hub.download(opened.connectionId, "/big.bin", path.join(dir, "x.bin"), 1024),
      /over the 1024-byte/
    );
    hub.disposeAll();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ftp hub wires remove, mkdir, disconnect, and disposal", async () => {
  const client = fakeClient();
  const hub = createFtpHub({ createClient: () => client });
  const opened = await hub.connect({ host: "ftp.example" });
  const removed = await hub.remove(opened.connectionId, "/old.txt");
  assert.deepEqual(removed, { connectionId: opened.connectionId, host: "ftp.example", remotePath: "/old.txt" });
  const created = await hub.mkdir(opened.connectionId, "/srv/new");
  assert.deepEqual(created, { connectionId: opened.connectionId, host: "ftp.example", remotePath: "/srv/new" });
  assert.ok(client.calls.some(([kind, arg]) => kind === "remove" && arg === "/old.txt"));
  assert.ok(client.calls.some(([kind, arg]) => kind === "ensureDir" && arg === "/srv/new"));
  const closed = hub.disconnect(opened.connectionId);
  assert.deepEqual(closed, { connectionId: opened.connectionId }, "disconnect must match the ftp_disconnect output schema exactly");
  assert.ok(client.calls.some(([kind]) => kind === "close"));
  await assert.rejects(() => hub.list(opened.connectionId), /already closed/);
  const second = await hub.connect({ host: "other.example" });
  hub.disposeAll();
  assert.equal(hub.describeOpen().length, 0);
  await assert.rejects(() => hub.list(second.connectionId), /already closed/);
});

test("registerFtpTools exposes seven tools wired to the hub", async () => {
  const { tools, ctx } = collectingRegistry();
  const hub = createFtpHub({ createClient: () => fakeClient() });
  registerFtpTools(ctx, hub);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["ftp_connect", "ftp_list", "ftp_upload", "ftp_download", "ftp_delete", "ftp_mkdir", "ftp_disconnect"]
  );
  const connect = tools.find((tool) => tool.name === "ftp_connect");
  const value = await connect.execute({ host: "ftp.example", user: "anon" }, { callId: "k1" });
  assert.equal(value.host, "ftp.example");
  assert.match(value.connectionId, /^ftp-/);
  const list = tools.find((tool) => tool.name === "ftp_list");
  const renderFor = (tool, result) => tool.output.render({}, result)[0].text;
  assert.match(renderFor(list, { path: "/", entries: [{ name: "a", isDirectory: false, size: null }] }), /a/);
  hub.disposeAll();
});

test("ftp tools are gated inside the file-transfer disclosure pack (with sftp and scp, 0.7.3)", () => {
  const pack = DISCLOSURE_PACKS.find((entry) => entry.id === "ftp");
  assert.ok(pack, "the ftp pack exists");
  assert.equal(pack.zhLabel, "文件传输");
  assert.equal(pack.enLabel, "File transfer");
  assert.deepEqual([...pack.tools].filter((name) => name.startsWith("ftp_")), ["ftp_connect", "ftp_list", "ftp_upload", "ftp_download", "ftp_delete", "ftp_mkdir", "ftp_disconnect"]);
  assert.equal(pack.tools.length, 18, "the family is every file-moving tool: ftp 7 + sftp 9 + scp 2");
});
