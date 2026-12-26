// Degraded-tunnel self-shutdown + reconnect listener rebuild regression net.
// The 2026-12-26 DSH crash chain: a local tunnel on a transport with
// AllowTcpForwarding=no kept accepting while every forwardOut was refused —
// a half-dead port. The caller traced "which process holds this port" to the
// DSH host pid (ssh2 tunnels are in-process) and killed it, taking DSH down.
// Covers: the listener shuts itself down after consecutive forward
// rejections, ownership is surfaced (listenerPid/listenerNote), transport
// loss keeps paused records, and a restored transport rebuilds the listener.
// Uses prototype stubs and real loopback net servers — no ssh2 transport.
import assert from "node:assert/strict";
import net from "node:net";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import SshOpsService from "../src/index.js";
import { registerTunnelTools } from "../src/tools/tunnel.js";

const openServers = [];
const services = [];

function makeService() {
  const service = Object.create(SshOpsService.prototype);
  service.config = { maxBufferBytes: 65536, maxCaptureBytes: 65536 };
  service.connections = new Map();
  service.sessions = new Map();
  service.exitedSessions = new Map();
  service.activeConnectionId = null;
  service.scheduleReconnect = () => {};
  service.log = () => {};
  services.push(service);
  return service;
}

/** Agent-level tool views (their hand-written output schemas are what the host validates). */
function tunnelTools(service) {
  const tools = new Map();
  registerTunnelTools({ tools: { register: (tool) => tools.set(tool.name, tool) } }, service);
  return tools;
}

function fakeConn(service, client, { dead = false, closing = false } = {}) {
  const conn = {
    id: "c1", profileId: null, client,
    name: null, host: "10.0.0.5", username: "root",
    connectConfig: { host: "10.0.0.5", port: 22 },
    sessions: new Set(), sftp: null, tunnels: new Map(),
    hops: [], dead, closing,
    reconnectTimer: null
  };
  service.connections.set("c1", conn);
  service.resolveConnection = () => ({ ok: true, connection: conn });
  return conn;
}

function fakeSocket() {
  const socket = new net.Socket({ allowHalfOpen: false });
  return Object.assign(socket, { destroyed: false, _piped: [], pipe(dest) { socket._piped.push(dest); return dest; }, destroy() { socket.destroyed = true; } });
}

async function startLocal(service, client, overrides = {}) {
  const result = await service.tunnelStartLocal({
    connectionId: "c1", bindAddr: "127.0.0.1", bindPort: 0,
    remoteHost: "10.9.9.9", remotePort: 5432, ...overrides
  });
  assert.equal(result.ok, true, result.error?.message);
  const tunnel = service.connections.get("c1").tunnels.get(result.value.tunnelId);
  if (tunnel.server) openServers.push(tunnel.server);
  return result.value;
}

function fireAccept(server, socket) {
  server.emit("connection", socket);
}

try {
// ── 1. startLocal surfaces the listener owner so agents never hunt it down ──
{
  const service = makeService();
  service.ensureAlive = async () => true;
  fakeConn(service, { forwardOut() {} });
  const start = tunnelTools(service).get("tunnel_start");
  const value = await start.execute({ kind: "local", bind_addr: "127.0.0.1", bind_port: 0, remote_host: "10.9.9.9", remote_port: 5432 });
  assert.equal(value.listenerPid, process.pid, "the listener pid is the DSH host process itself");
  assert.match(value.listenerNote, /DSH 主进程/, "the note names the DSH host process");
  assert.match(value.listenerNote, new RegExp(String(process.pid)), "the note carries the concrete pid");
  assert.deepEqual(validateJsonSchemaValue(start.output.schema, value), [], "tool output schema accepts the new fields");
  const rendered = start.output.render({}, value)[0].text;
  assert.match(rendered, /⚠/, "the rendered summary carries the ownership warning");
  assert.match(rendered, /DSH 主进程/, "the rendered summary names the DSH host process");
}

// ── 2. consecutive forward rejections shut the listener down (half-dead port released) ──
{
  const service = makeService();
  const pending = [];
  fakeConn(service, { forwardOut(_a, _b, _c, _d, cb) { pending.push(cb); } });
  const value = await startLocal(service);
  const conn = service.connections.get("c1");
  const tunnel = conn.tunnels.get(value.tunnelId);
  const server = tunnel.server;

  // Two rejections: the listener stays up (limit is 3), reason grows.
  for (let i = 1; i <= 2; i += 1) {
    const socket = fakeSocket();
    fireAccept(server, socket);
    pending.shift()(new Error("Administratively prohibited"));
    assert.equal(socket.destroyed, true, `rejection ${i} destroys the socket`);
    assert.equal(tunnel.forwardFailures, i, `rejection ${i} is counted`);
    assert.equal(tunnel.active, true, `listener still up after ${i} rejections`);
    assert.equal(tunnel.lastForwardError, "Administratively prohibited");
  }

  // Third consecutive rejection: the listener closes itself, reason recorded.
  {
    const closedPort = tunnel.bindPort;
    const socket = fakeSocket();
    fireAccept(server, socket);
    pending.shift()(new Error("Administratively prohibited"));
    assert.equal(tunnel.forwardFailures, 3, "the third consecutive rejection is counted");
    assert.equal(tunnel.active, false, "the tunnel is marked inactive");
    assert.ok(tunnel.degradedReason, "the degraded reason is recorded for tunnel_list");
    assert.match(tunnel.degradedReason, /Administratively prohibited/);
    await new Promise((resolve) => server.close(() => resolve()));
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const probe = net.connect(closedPort, "127.0.0.1");
        probe.once("connect", () => { probe.destroy(); resolve(); });
        probe.once("error", reject);
      }),
      "the half-dead port is actually released",
    );
  }
}

// ── 2b. a success between rejections resets the counter (only consecutive failures count) ──
{
  const service = makeService();
  const pending = [];
  fakeConn(service, { forwardOut(_a, _b, _c, _d, cb) { pending.push(cb); } });
  const value = await startLocal(service);
  const conn = service.connections.get("c1");
  const tunnel = conn.tunnels.get(value.tunnelId);
  const server = tunnel.server;

  fireAccept(server, fakeSocket());
  pending.shift()(new Error("Administratively prohibited"));
  fireAccept(server, fakeSocket());
  pending.shift()(new Error("Administratively prohibited"));
  assert.equal(tunnel.forwardFailures, 2);

  const socket = fakeSocket();
  const channel = fakeChannelLike();
  fireAccept(server, socket);
  pending.shift()(null, channel);
  assert.deepEqual(socket._piped, [channel], "healthy path pipes both ways");
  assert.equal(tunnel.forwardFailures, 0, "success resets the failure counter");
  assert.equal(tunnel.lastForwardError, null);
}

// ── 3. tunnel_list surfaces ownership and health, schema validates ──
{
  const service = makeService();
  const pending = [];
  fakeConn(service, { forwardOut(_a, _b, _c, _d, cb) { pending.push(cb); } });
  const value = await startLocal(service);
  const conn = service.connections.get("c1");
  const tunnel = conn.tunnels.get(value.tunnelId);

  const socket = fakeSocket();
  fireAccept(tunnel.server, socket);
  pending.shift()(new Error("Administratively prohibited"));

  const tools = tunnelTools(service);
  const list = tools.get("tunnel_list");
  const listed = await list.execute({ connection_id: "c1" });
  const entry = listed.tunnels.find((t) => t.tunnelId === value.tunnelId);
  assert.equal(entry.listenerPid, process.pid);
  assert.equal(entry.forwardFailures, 1);
  assert.equal(entry.lastForwardError, "Administratively prohibited");
  assert.equal(entry.degradedReason, undefined, "no degraded reason before the limit");
  assert.deepEqual(validateJsonSchemaValue(list.output.schema, listed), [], "list schema accepts the health fields");
  const rendered = list.output.render({}, listed)[0].text;
  assert.match(rendered, /local: 127\.0\.0\.1:\d+ -> 10\.9\.9\.9:5432/, "active tunnels render as before");
}

// ── 4. transport loss keeps paused records (so reconnect can rebuild) ──
{
  const service = makeService();
  const closed = [];
  const fakeServer = (kind) => ({ kind, close(cb) { closed.push(kind); cb?.(); }, on() {} });
  const client = new net.Socket();
  const conn = fakeConn(service, client);
  conn.tunnels.set("t1", { id: "t1", kind: "local", active: true, bindAddr: "127.0.0.1", bindPort: 12345, remoteHost: "10.0.0.9", remotePort: 80, server: fakeServer("local") });
  conn.tunnels.set("t2", { id: "t2", kind: "dynamic", active: true, bindAddr: "127.0.0.1", bindPort: 12346, server: fakeServer("dynamic") });

  service.handleTransportLoss(conn, client, null);
  assert.deepEqual(closed.sort(), ["dynamic", "local"], "transport loss closes every listener");
  assert.equal(conn.tunnels.size, 2, "records are KEPT for the reconnect rebuild");
  for (const tunnel of conn.tunnels.values()) {
    assert.equal(tunnel.active, false, `${tunnel.id} is paused`);
    assert.equal(tunnel.server, null, `${tunnel.id} server reference is dropped`);
    assert.equal(tunnel.forwardFailures, 0, `${tunnel.id} failure counter is reset`);
  }

  // Explicit disconnect still clears everything (permanent close semantics).
  const gone = await service.disconnect({ connectionId: "c1" });
  assert.equal(gone.ok, true);
  assert.equal(conn.tunnels.size, 0, "explicit disconnect clears the kept records");
}

// ── 5. recreateLocalTunnelListener rebuilds a working listener ──
{
  const service = makeService();
  const connected = [];
  const client = {
    forwardOut(_bind, _port, host, remote, cb) { connected.push(`${host}:${remote}`); cb(null, fakeChannelLike()); }
  };
  const conn = fakeConn(service, client);
  const tunnel = { id: "t-re", kind: "local", active: false, bindAddr: "127.0.0.1", bindPort: 0, remoteHost: "10.9.9.9", remotePort: 5432, server: null, forwardFailures: 2, lastForwardError: "stale", degradedReason: "stale" };
  conn.tunnels.set(tunnel.id, tunnel);
  openServers.push({ close(cb) { tunnel.server?.close(cb); } });

  await service.recreateLocalTunnelListener(conn, tunnel);
  assert.equal(tunnel.active, true, "the tunnel is active again");
  assert.equal(tunnel.forwardFailures, 0, "stale health state is reset");
  assert.equal(tunnel.degradedReason, null, "stale degraded reason is cleared");
  assert.ok(tunnel.server, "a new listener exists");
  assert.ok(tunnel.bindPort > 0, "the OS assigned a port");

  // The rebuilt listener actually forwards.
  const probe = net.connect(tunnel.bindPort, "127.0.0.1");
  await new Promise((resolve, reject) => { probe.once("connect", resolve); probe.once("error", reject); });
  probe.destroy();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(connected, ["10.9.9.9:5432"], "the rebuilt listener forwards to the recorded remote");
}

// ── 6. a busy port surfaces as a rebuild failure, never a crash ──
{
  const service = makeService();
  const conn = fakeConn(service, { forwardOut() {} });
  const blocker = net.createServer(() => {});
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  openServers.push(blocker);
  const tunnel = { id: "t-busy", kind: "local", active: false, bindAddr: "127.0.0.1", bindPort: blocker.address().port, remoteHost: "10.9.9.9", remotePort: 5432, server: null };
  conn.tunnels.set(tunnel.id, tunnel);
  await assert.rejects(
    () => service.recreateLocalTunnelListener(conn, tunnel),
    (error) => /EADDRINUSE|listen/.test(error.message),
    "a busy port rejects the rebuild (caller marks it degraded)",
  );
}

} finally {
  const servers = [...openServers];
  for (const service of services) {
    for (const conn of service.connections.values()) {
      for (const tunnel of conn.tunnels.values()) tunnel.server && servers.push(tunnel.server);
    }
  }
  await Promise.all(servers.map((server) => new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } })));
}
console.log("tunnel self-heal: ownership surfaced, consecutive-rejection shutdown, list health, keep-on-loss, rebuild, busy-port refusal: passed");

/** A channel stand-in with pipe bookkeeping (mirrors tunnel-crash.mjs). */
function fakeChannelLike() {
  const channel = new net.Socket();
  return Object.assign(channel, { destroyed: false, _piped: [], pipe(dest) { channel._piped.push(dest); return dest; }, destroy() { channel.destroyed = true; } });
}
