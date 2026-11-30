import { createReadStream, createWriteStream } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "basic-ftp";

/**
 * Transient FTP connection registry. Unlike SSH connections, FTP servers
 * tolerate parallel logins freely, so these follow the database-hub model:
 * the caller opens one with ftp_connect and references it by connection id;
 * no per-agent ownership applies.
 */
export function createFtpHub({ createClient = defaultCreateClient } = {}) {
  const connections = new Map();
  const closedIds = new Set();

  function dropEntry(entry) {
    connections.delete(entry.connectionId);
    entry.closed = true;
    closedIds.add(entry.connectionId);
    if (closedIds.size > 64) closedIds.delete(closedIds.values().next().value);
    try { entry.client.close(); } catch { /* already closed */ }
  }

  function describe(entry) {
    return { connectionId: entry.connectionId, host: entry.host, port: entry.port, user: entry.user, secure: entry.secure };
  }

  function assertOpen(entry) {
    if (entry.closed) throw new Error(`FTP connection ${entry.connectionId} is already closed; call ftp_connect again`);
  }

  const hub = {
    async connect({ host, port = 21, user = "anonymous", password = "", secure = "none", callId, agentKey } = {}) {
      if (!host || typeof host !== "string") throw new Error("FTP connect requires a host");
      const client = createClient();
      const connectionId = `ftp-${randomUUID().slice(0, 8)}`;
      const entry = { connectionId, client, host, port, user, secure, closed: false, callId, agentKey };
      connections.set(connectionId, entry);
      try {
        await client.access({ host, port, user, password, secure: secure === "none" ? false : secure });
      } catch (error) {
        connections.delete(connectionId);
        try { client.close(); } catch { /* never opened */ }
        throw new Error(`FTP login to ${host}:${port} failed: ${error.message}`);
      }
      return describe(entry);
    },
    resolve(connectionId) {
      if (closedIds.has(connectionId)) {
        throw new Error(`FTP connection ${connectionId} is already closed; call ftp_connect again`);
      }
      const entry = connections.get(connectionId);
      if (!entry) {
        const known = [...connections.values()].map((item) => item.connectionId).slice(0, 5).join(", ");
        throw new Error(`unknown FTP connection id: ${connectionId}${known ? ` (open: ${known})` : " (none open; call ftp_connect first)"}`);
      }
      assertOpen(entry);
      return entry;
    },
    async list(connectionId, remotePath = ".") {
      const entry = hub.resolve(connectionId);
      const infos = await entry.client.list(remotePath || ".");
      return {
        path: remotePath || ".",
        entries: infos.map((info) => ({
          name: info.name,
          isDirectory: info.isDirectory === true,
          size: typeof info.size === "number" ? info.size : null,
          modifiedAt: info.modifiedAt instanceof Date ? info.modifiedAt.toISOString() : null
        }))
      };
    },
    async upload(connectionId, localPath, remotePath) {
      const entry = hub.resolve(connectionId);
      let source;
      try {
        source = createReadStream(localPath);
      } catch (error) {
        throw new Error(`cannot read local file ${localPath}: ${error.message}`);
      }
      try {
        await entry.client.uploadFrom(source, remotePath);
      } catch (error) {
        try { source.destroy(); } catch { /* already gone */ }
        throw new Error(`FTP upload to ${remotePath} failed: ${error.message}`);
      }
      return { connectionId: entry.connectionId, host: entry.host, remotePath };
    },
    async download(connectionId, remotePath, localPath, maxBytes = 2 * 1024 * 1024 * 1024) {
      const entry = hub.resolve(connectionId);
      let size = null;
      try {
        for (const info of await entry.client.list(path.dirname(remotePath) || ".")) {
          if (info.name === path.basename(remotePath) && typeof info.size === "number") size = info.size;
        }
      } catch { /* listing is best-effort; download enforces nothing if unknown */ }
      if (size !== null && size > maxBytes) {
        throw new Error(`"${remotePath}" declares ${size} bytes — over the ${maxBytes}-byte FTP download limit`);
      }
      const sink = createWriteStream(await ensureParentDir(localPath));
      try {
        await entry.client.downloadTo(sink, remotePath);
      } catch (error) {
        try { sink.destroy(); } catch { /* already gone */ }
        throw new Error(`FTP download of ${remotePath} failed: ${error.message}`);
      }
      return { connectionId: entry.connectionId, host: entry.host, localPath, bytes: sink.bytesWritten };
    },
    async remove(connectionId, remotePath) {
      const entry = hub.resolve(connectionId);
      try {
        await entry.client.remove(remotePath);
      } catch (error) {
        throw new Error(`FTP remove of ${remotePath} failed: ${error.message} (directories need ftp_mkdir/empty handling or SFTP)`);
      }
      return { connectionId: entry.connectionId, host: entry.host, remotePath };
    },
    async mkdir(connectionId, remotePath) {
      const entry = hub.resolve(connectionId);
      try {
        await entry.client.ensureDir(remotePath);
      } catch (error) {
        throw new Error(`FTP mkdir ${remotePath} failed: ${error.message}`);
      }
      return { connectionId: entry.connectionId, host: entry.host, remotePath };
    },
    disconnect(connectionId) {
      const entry = connections.get(connectionId);
      if (!entry) {
        if (closedIds.has(connectionId)) throw new Error(`FTP connection ${connectionId} is already closed`);
        throw new Error(`unknown FTP connection id: ${connectionId}`);
      }
      dropEntry(entry);
      return { connectionId };
    },
    describeOpen() {
      return [...connections.values()].filter((entry) => !entry.closed).map(describe);
    },
    disposeAll() {
      for (const entry of [...connections.values()]) dropEntry(entry);
    }
  };
  return hub;
}

async function ensureParentDir(localPath) {
  const target = path.resolve(localPath);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  return target;
}

function defaultCreateClient() {
  return new Client();
}
