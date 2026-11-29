import { defineTool } from "@deepseek-ai/dsh-tools";

/**
 * Agent tools for the FTP protocol family. FTP servers accept parallel
 * logins freely, so connections follow the database-hub model: ftp_connect
 * returns a connection id that the other ftp_* tools reference. No
 * per-agent ownership applies.
 */
export function registerFtpTools(ctx, hub) {
  ctx.tools.register(defineTool({
    name: "ftp_connect",
    description: "Open an FTP or FTPS connection to a server and return its connection id; reference that id in the other ftp_* tools.",
    parameters: {
      host: { type: "string", required: true, description: "FTP server host or IP address." },
      port: { type: "number", description: "FTP port, defaults to 21 (implicit TLS usually uses 990)." },
      user: { type: "string", description: "Login user, defaults to anonymous." },
      password: { type: "string", description: "Login password; optional for anonymous access." },
      secure: { type: "string", description: "TLS mode: none (plain FTP, default), explicit (AUTH TLS), or implicit (port-990 style TLS).", enum: ["none", "explicit", "implicit"] }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          port: { type: "number", required: true },
          user: { type: "string", required: true },
          secure: { type: "string", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Connected to ${value.host}:${value.port} as ${value.user} (${value.secure}). Use connection id ${value.connectionId} with the other ftp_* tools.` }];
      }
    },
    async execute(args, exec) {
      return hub.connect({ host: args.host, port: args.port, user: args.user, password: args.password, secure: args.secure ?? "none", callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_list",
    description: "List one directory on an open FTP connection.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." },
      remote_path: { type: "string", description: "Directory to list, defaults to the login directory." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", required: true },
          entries: { type: "array", required: true }
        }
      },
      render(_args, value) {
        const lines = value.entries.map((entry) => `${entry.isDirectory ? "d" : "-"} ${entry.name}${entry.size === null ? "" : ` (${entry.size} bytes)`}`);
        return [{ type: "text", text: lines.length === 0 ? `${value.path} is empty` : `${value.path}\n${lines.join("\n")}` }];
      }
    },
    async execute(args, exec) {
      return hub.list(args.connection_id, args.remote_path ?? ".", { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_upload",
    description: "Upload one local file to an open FTP connection.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." },
      local_path: { type: "string", required: true, description: "Local file to upload. Relative paths use the current working directory." },
      remote_path: { type: "string", required: true, description: "Destination file path on the FTP server." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          remotePath: { type: "string", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Uploaded to ${value.host}:${value.remotePath} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      return hub.upload(args.connection_id, args.local_path, args.remote_path, { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_download",
    description: "Download one file from an open FTP connection to the local machine.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." },
      remote_path: { type: "string", required: true, description: "File path on the FTP server." },
      local_path: { type: "string", required: true, description: "Local destination file path. Parent directories are created; an existing file is overwritten." },
      max_bytes: { type: "number", description: "Refuse files larger than this many bytes (default 2 GiB)." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          localPath: { type: "string", required: true },
          bytes: { type: "number", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Downloaded ${value.bytes} bytes from ${value.host} to ${value.localPath} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      return hub.download(args.connection_id, args.remote_path, args.local_path, args.max_bytes, { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_delete",
    description: "Delete one regular file on an open FTP connection; it cannot delete directories.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." },
      remote_path: { type: "string", required: true, description: "File path on the FTP server to delete." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          remotePath: { type: "string", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Deleted ${value.remotePath} on ${value.host} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      return hub.remove(args.connection_id, args.remote_path, { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_mkdir",
    description: "Create a directory (including missing parents) on an open FTP connection.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." },
      remote_path: { type: "string", required: true, description: "Directory path to create on the FTP server." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          remotePath: { type: "string", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Directory ${value.remotePath} ready on ${value.host} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      return hub.mkdir(args.connection_id, args.remote_path, { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));

  ctx.tools.register(defineTool({
    name: "ftp_disconnect",
    description: "Close an open FTP connection.",
    parameters: {
      connection_id: { type: "string", required: true, description: "Connection id returned by ftp_connect." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Closed FTP connection ${value.connectionId}.` }];
      }
    },
    async execute(args, exec) {
      return hub.disconnect(args.connection_id, { callId: exec?.callId, agentKey: exec?.agent });
    }
  }));
}
