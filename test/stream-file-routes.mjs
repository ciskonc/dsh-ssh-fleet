import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import SshOpsService, { streamRequestRejection } from "../src/index.js";

function response() {
  return {
    destroyed: false,
    headersSent: false,
    writableEnded: false,
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body = "") {
      this.body += body;
      this.writableEnded = true;
    },
    destroy() {
      this.destroyed = true;
    }
  };
}

// An SFTP path is not proof that the same absolute path in an SSH exec channel
// is safe: chrooted SFTP and shell namespaces may resolve it differently. The
// emergency mitigation must reject archive requests before any exec path runs.
{
  const service = Object.create(SshOpsService.prototype);
  let archiveCalled = false;
  service.streamDownloadArchive = async () => { archiveCalled = true; };
  const res = response();
  service.handleStreamRoute(
    { method: "GET", url: "/ssh-fleet/stream/archive?connectionId=c1&path=%2Fdata", socket: {} },
    res,
    { requestRejection: () => undefined }
  );

  assert.equal(archiveCalled, false, "archive must never enter the SSH exec implementation");
  assert.equal(res.status, 501);
  assert.deepEqual(JSON.parse(res.body), {
    ok: false,
    error: {
      code: "archive-unavailable",
      message: "archive streaming is disabled until SFTP namespace-safe archiving is available"
    }
  });
}

console.log("stream routes: archive namespace guard passed");

// The route's request-source fence follows the host generation it runs on.
// DSH 0.3.0-rc.1 removed connection.requestRejection(req): the webServer now
// admits every named route before its handler (auth defaults to "required")
// and hands the admitted Peer to the handler as its third argument; the same
// verdict is available through connection.admit(request) as { peer } or
// { rejection }. Reading the removed method threw a TypeError on the first
// line of every request, so the byte plane (SFTP upload/download streams)
// answered 500. DSH 0.2.x hosts still answer through requestRejection, and
// that verdict outranks everything else. Without any fence the route refuses.
{
  const service = Object.create(SshOpsService.prototype);
  const ARCHIVE = "/ssh-fleet/stream/archive?connectionId=c1&path=%2Fdata";
  const request = (overrides = {}) => ({ method: "GET", url: ARCHIVE, headers: { host: "127.0.0.1:3086" }, socket: { destroyed: false }, ...overrides });
  const serve = (connection, peer, req = request()) => {
    const res = response();
    assert.doesNotThrow(() => service.handleStreamRoute(req, res, connection, peer));
    return res;
  };
  // 501 is the archive branch: proof the fence let the request through.
  const SERVED = 501;
  const peer = { principal: { kind: "owner" } };

  // Admitted by the webServer (Peer handed over): served, admit() not consulted.
  const consulted = [];
  assert.equal(serve({ admit: (facts) => { consulted.push(facts); return { rejection: 403 }; } }, peer).status, SERVED);
  assert.deepEqual(consulted, []);

  // No Peer: admit() decides, and receives the request facts the host fence reads.
  const facts = [];
  const admitOnly = (verdict) => ({ admit: (value) => { facts.push(value); return verdict; } });
  const refused = serve(admitOnly({ rejection: 403 }), undefined);
  assert.equal(refused.status, 403);
  assert.equal(refused.body, "forbidden");
  assert.equal(serve(admitOnly({ rejection: 401 }), undefined).body, "unauthorized");
  assert.equal(serve(admitOnly({ rejection: 503 }), undefined).status, 503);
  assert.deepEqual(facts[0], { headers: { host: "127.0.0.1:3086" }, method: "GET", url: ARCHIVE, socket: { destroyed: false } });
  assert.equal(serve(admitOnly({ peer }), undefined).status, SERVED);

  // A request whose carrier already dropped reports that socket state.
  const dropped = [];
  streamRequestRejection({ admit: (value) => { dropped.push(value); return { rejection: 403 }; } }, request({ socket: { destroyed: true } }), undefined);
  assert.equal(dropped[0].socket.destroyed, true);
  assert.equal(streamRequestRejection({ admit: () => ({ rejection: 403 }) }, request({ socket: undefined }), undefined), 403);
  // A request without method/url still gets a fence decision.
  const bare = [];
  assert.equal(streamRequestRejection({ admit: (value) => { bare.push(value); return { rejection: 401 }; } }, { headers: {} }, undefined), 401);
  assert.deepEqual(bare, [{ headers: {} }]);

  // No fence at all: refused, never a TypeError that turns the route into a 500.
  assert.equal(serve({}, undefined).status, 403);
  assert.equal(serve(undefined, undefined).status, 403);
  assert.equal(serve(null, null).status, 403);
}

// DSH 0.2.x hosts answer through requestRejection(req) alone: that verdict
// stands, an undefined one serves, and an admitted Peer never bypasses it.
{
  const service = Object.create(SshOpsService.prototype);
  const ARCHIVE = "/ssh-fleet/stream/archive?connectionId=c1&path=%2Fdata";
  const seen = [];
  const legacy = (verdict) => ({ requestRejection: (req) => { seen.push(req); return verdict; } });
  const req = { method: "GET", url: ARCHIVE, headers: { host: "127.0.0.1:3086" }, socket: {} };
  const peer = { principal: { kind: "owner" } };
  const admitted = response();
  service.handleStreamRoute(req, admitted, legacy(undefined), undefined);
  assert.equal(admitted.status, 501);
  assert.equal(seen[0], req, "the legacy fence receives the raw request");
  const refused = response();
  service.handleStreamRoute(req, refused, legacy(403), peer);
  assert.equal(refused.status, 403, "a legacy refusal outranks an admitted Peer");
}

console.log("stream routes: request-source fence follows the host generation (0.2.x requestRejection / 0.3.0-rc.1 admitted Peer + admit)");

// A browser disconnect must stop the upstream SFTP stream, even if the peer
// would otherwise continue producing data indefinitely.
{
  const service = Object.create(SshOpsService.prototype);
  const upstream = new PassThrough();
  service.ctx = { logger: { warn() {} } };
  service.streamPrepareSftp = async () => ({ sftp: {
    stat(_path, cb) { cb(null, { size: 1024, mode: 0o100600 }); },
    createReadStream() { queueMicrotask(() => upstream.emit("open")); return upstream; }
  } });
  const res = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
  res.writeHead = () => {};
  await service.streamDownloadFile({}, res, new URL("http://localhost/?path=%2Flarge"), "c1");
  res.destroy();
  await new Promise((resolve) => res.once("close", resolve));
  assert.equal(upstream.destroyed, true, "closing the HTTP response destroys the SFTP reader");
}

{
  const service = Object.create(SshOpsService.prototype);
  const upstream = new PassThrough();
  service.streamPrepareSftp = async () => ({ sftp: {
    stat(_path, cb) { cb(null, { size: 1024, mode: 0o100600 }); },
    createReadStream() { return upstream; }
  } });
  const res = new Writable({ write(_chunk, _encoding, cb) { cb(); } });
  const id = "3d706ab7-640f-49bf-9a09-6bce2a82110a";
  const pending = service.streamDownloadFile({}, res, new URL(`http://localhost/?path=%2Flarge&verify=sha256&verificationId=${id}`), "c1");
  await new Promise((resolve) => setImmediate(resolve));
  upstream.write(Buffer.alloc(256));
  await new Promise((resolve) => setImmediate(resolve));
  const poll = (connectionId) => {
    const reply = response();
    service.handleStreamRoute({ method: "GET", url: `/ssh-fleet/stream/verification?connectionId=${connectionId}&id=${id}` }, reply, { requestRejection: () => undefined });
    return reply;
  };
  assert.deepEqual(JSON.parse(poll("c1").body), { bytes: 256, total: 1024 });
  assert.equal(poll("c2").status, 404);
  res.destroy();
  await pending;
  assert.equal(upstream.destroyed, true, "cancelling during hashing destroys the SFTP reader");
  assert.equal(poll("c1").status, 404, "progress is removed when cancelled");
}

// A browser upload must never truncate or delete an existing destination when
// the request is cancelled. Only a completed temporary file may replace it.
async function uploadFixture(cancel, concurrentTarget = false) {
  const files = concurrentTarget ? new Map() : new Map([["/data/config", Buffer.from("original")]]);
  const sftp = {
    createWriteStream(path) {
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          files.set(path, Buffer.concat([files.get(path) ?? Buffer.alloc(0), chunk]));
          callback();
        }
      });
      queueMicrotask(() => stream.emit("open"));
      return stream;
    },
    stat(path, callback) { callback(files.has(path) ? null : new Error("missing"), files.has(path) ? { size: files.get(path).length } : undefined); },
    lstat(path, callback) {
      if (files.has(path)) callback(null, { size: files.get(path).length });
      else callback(Object.assign(new Error("missing"), { code: 2 }));
    },
    unlink(path, callback) { files.delete(path); callback(null); },
    rename(_from, to, callback) {
      assert.equal(concurrentTarget, true);
      // A different client creates the target after our final existence check.
      files.set(to, Buffer.from("other client"));
      callback(new Error("already exists"));
    },
    ext_openssh_rename(from, to, callback) {
      assert.equal(concurrentTarget, false, "no-overwrite transfers must not use the replacing rename extension");
      if (!files.has(from)) return callback(new Error("temporary file missing"));
      files.set(to, files.get(from));
      files.delete(from);
      callback(null);
    }
  };
  const service = Object.create(SshOpsService.prototype);
  const connection = { client: new EventEmitter() };
  service.streamPrepareSftp = async () => ({ connection, sftp });
  const req = new EventEmitter();
  req.socket = { setTimeout() {}, removeListener() {} };
  req.pause = () => {};
  req.resume = () => {};
  const res = Object.assign(new EventEmitter(), response());
  const finished = new Promise((resolve) => {
    const end = res.end.bind(res);
    res.end = (body) => { end(body); resolve(); };
  });
  const url = new URL("http://localhost/ssh-fleet/stream/file?path=%2Fdata%2Fconfig");
  if (concurrentTarget) url.searchParams.set("overwrite", "false");
  await service.streamUploadFile(req, res, url, "c1");
  req.emit("data", Buffer.from("replacement"));
  if (cancel) req.emit("aborted");
  else req.emit("end");
  await finished;
  assert.equal(files.get("/data/config").toString(), cancel ? "original" : concurrentTarget ? "other client" : "replacement");
  assert.equal([...files.keys()].some((path) => path.includes(".dsh-upload-")), false);
  assert.equal(res.status, cancel ? 502 : concurrentTarget ? 409 : 200);
  if (concurrentTarget) assert.equal(JSON.parse(res.body).error.code, "target-exists");
}

await uploadFixture(true);
await uploadFixture(false);
await uploadFixture(false, true);
console.log("stream routes: cancelled upload preserves target; completed upload replaces it");
