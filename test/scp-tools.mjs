import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { scpUploadFromFile, scpDownloadToFile, scpCommand } from "../src/scp.js";
import { registerScpTools } from "../src/tools/scp.js";
import { DISCLOSURE_PACKS } from "../src/progressive-disclosure.js";

/**
 * A scripted remote end of the SCP wire. The client code (ScpReader, pumps)
 * runs against a plain EventEmitter channel; the test plays the remote peer
 * by reacting to what the client writes and emitting frames back as "data".
 */
class FakeChannel extends EventEmitter {
  constructor() {
    super();
    this.written = [];
    this.scpStderr = "";
    this.pending = [];
  }
  /** Queue a remote frame; flushed once the client code attaches a data listener. */
  queue(frame) {
    this.pending.push(Buffer.from(frame));
    this.tryFlush();
  }
  tryFlush() {
    if (this.listenerCount("data") === 0) return;
    for (const frame of this.pending.splice(0)) this.emit("data", frame);
  }
  on(name, listener) {
    const result = super.on(name, listener);
    if (name === "data") this.tryFlush();
    return result;
  }
  write(chunk) {
    const buf = Buffer.from(chunk);
    this.written.push(buf);
    queueMicrotask(() => this.emit("written", buf));
    return true;
  }
  close() {
    try { this.emit("close"); } catch { /* single-shot */ }
  }
}

test("scpUploadFromFile streams one file through the sink protocol", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scp-up-"));
  try {
    const local = path.join(dir, "artifact.bin");
    const payload = Buffer.concat([Buffer.alloc(300 * 1024, 7), Buffer.from("tail")]);
    await writeFile(local, payload);
    const channel = new FakeChannel();
    const received = { header: null, body: Buffer.alloc(0) };
    let phase = "entry";
    // scp -t acks the handshake before any client write; queue() replays it
    // once scpUploadFromFile attaches its reader.
    channel.queue(Buffer.from([0]));
    channel.on("written", (chunk) => {
      if (phase === "entry") {
        const match = /^C(\d{4}) (\d+) (.+)\n$/.exec(chunk.toString("utf8"));
        if (!match) return;
        received.header = { mode: match[1], size: Number(match[2]), name: match[3] };
        phase = "payload";
        channel.emit("data", Buffer.from([0]));
        return;
      }
      if (phase === "payload") {
        received.body = Buffer.concat([received.body, chunk]);
        if (received.body.length >= received.header.size + 1) {
          phase = "done";
          channel.emit("data", Buffer.from([0]));
        }
      }
    });
    const result = await scpUploadFromFile(channel, local, "/srv/incoming/artifact.bin");
    assert.equal(result.bytes, payload.length);
    assert.equal(result.name, "artifact.bin");
    assert.deepEqual(received.body.subarray(0, payload.length), payload);
    assert.equal(received.body[payload.length], 0); // terminating ZERO
    assert.equal(received.header.name, "artifact.bin");
    assert.match(scpCommand("t", "/srv/x"), /^scp -t -- /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scpDownloadToFile writes the payload locally", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scp-dl-"));
  try {
    const local = path.join(dir, "nested", "out.bin");
    const payload = Buffer.from("fleet scp body");
    const channel = new FakeChannel();
    let started = false;
    channel.on("written", (chunk) => {
      if (started || chunk[0] !== 0 || chunk.length !== 1) return;
      started = true;
      // scp -f: after the client acks the header the sender streams the body;
      // the remote sends no ack byte of its own here.
      channel.emit("data", Buffer.from(`C0600 ${payload.length} report.txt\n`, "utf8"));
      channel.emit("data", payload);
      channel.emit("data", Buffer.from([0]));
    });
    const result = await scpDownloadToFile(channel, "/srv/report.txt", local);
    assert.equal(result.bytes, payload.length);
    assert.equal(result.name, "report.txt");
    assert.deepEqual(await readFile(local), payload);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scpDownloadToFile acks T records then transfers", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scp-t-"));
  try {
    const local = path.join(dir, "out.txt");
    const channel = new FakeChannel();
    let started = false;
    channel.on("written", (chunk) => {
      if (started || chunk[0] !== 0 || chunk.length !== 1) return;
      started = true;
      channel.emit("data", Buffer.from("T1700000000 0 1700000000 0\n", "utf8"));
      channel.emit("data", Buffer.from("C0644 10 a.txt\n", "utf8"));
      channel.emit("data", Buffer.from("with times", "utf8"));
      channel.emit("data", Buffer.from([0]));
    });
    const result = await scpDownloadToFile(channel, "/a.txt", local);
    assert.equal(result.bytes, 10);
    assert.equal(await readFile(local, "utf8"), "with times");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scpDownloadToFile refuses directories and over-limit sizes", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "scp-ref-"));
  try {
    const local = path.join(dir, "out.bin");
    const dirChannel = new FakeChannel();
    let dirStarted = false;
    dirChannel.on("written", (chunk) => {
      if (dirStarted || chunk[0] !== 0) return;
      dirStarted = true;
      dirChannel.emit("data", Buffer.from("D0755 0 archive\n", "utf8"));
    });
    await assert.rejects(
      () => scpDownloadToFile(dirChannel, "/srv/archive", local),
      /is a remote directory/
    );
    const bigChannel = new FakeChannel();
    let bigStarted = false;
    bigChannel.on("written", (chunk) => {
      if (bigStarted || chunk[0] !== 0) return;
      bigStarted = true;
      bigChannel.emit("data", Buffer.from("C0644 999999999 big.bin\n", "utf8"));
    });
    await assert.rejects(
      () => scpDownloadToFile(bigChannel, "/srv/big.bin", local, { maxBytes: 1024 }),
      /over the 1024-byte/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scp_upload tool surfaces ownership errors and wires the service result", async () => {
  const calls = [];
  const service = {
    resolveRemoteToolPath: async (request) => ({ connectionId: request.connectionId, path: request.path, bound: false }),
    scpUploadTool: async (request) => {
      calls.push(request);
      return { ok: true, value: { connectionId: "c9", host: "lab", remotePath: request.remotePath, bytes: 42 } };
    }
  };
  const tools = [];
  registerScpTools({ tools: { register: (tool) => tools.push(tool) } }, service);
  const upload = tools.find((tool) => tool.name === "scp_upload");
  const download = tools.find((tool) => tool.name === "scp_download");
  assert.ok(upload && download);
  const value = await upload.execute({ local_path: "a", remote_path: "/srv/a", connection_id: "c9" }, { callId: "k1" });
  assert.deepEqual(value, { connectionId: "c9", host: "lab", remotePath: "/srv/a", bytes: 42 });
  assert.equal(calls[0].callId, "k1");
  assert.match(upload.output.render({}, value)[0].text, /Uploaded 42 bytes to lab/);
  const failing = {
    resolveRemoteToolPath: async (request) => ({ connectionId: request.connectionId, path: request.path, bound: false }),
    scpDownloadTool: async () => ({ ok: false, error: { message: "connection c2 was established by another agent (borrow-required)" } })
  };
  const tools2 = [];
  registerScpTools({ tools: { register: (tool) => tools2.push(tool) } }, failing);
  await assert.rejects(
    () => tools2.find((tool) => tool.name === "scp_download").execute({ remote_path: "/x", local_path: "y", connection_id: "c2" }, {}),
    /borrow-required/
  );
});

test("scp tools are gated inside the file-transfer disclosure pack (0.7.3), not remote ops", () => {
  const pack = DISCLOSURE_PACKS.find((entry) => entry.id === "ftp");
  assert.equal(pack.zhLabel, "文件传输");
  assert.ok(pack.tools.includes("scp_upload"));
  assert.ok(pack.tools.includes("scp_download"));
  assert.equal(DISCLOSURE_PACKS.find((entry) => entry.id === "remote-ops").tools.includes("scp_upload"), false);
});
