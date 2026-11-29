/**
 * Agent tools for SCP file transfer on hosts whose SSH server has no SFTP
 * subsystem. The connection resolves through the same per-agent ownership
 * routing as every other fleet tool (explicit connection_id, the caller's own
 * default, or a pinned one); a foreign connection answers borrow-required.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { agentKeyOf } from "../agent-scope.js";

const SSH_TARGET_DESCRIPTION = "SSH ID. In a bound workspace, use its server (your own connection). Otherwise defaults to your own default connection (each agent has its own).";

export function registerScpTools(ctx, service) {
  ctx.tools.register(defineTool({
    name: "scp_upload",
    description: "Upload one local file to the remote host through SCP (legacy protocol, for servers without an SFTP subsystem). Single regular file; use sftp_upload_file for directories.",
    parameters: {
      connection_id: { type: "string", description: SSH_TARGET_DESCRIPTION },
      local_path: { type: "string", required: true, description: "Local file to upload. Relative paths use the current working directory." },
      remote_path: { type: "string", required: true, description: "Complete remote file path to write. Relative to the current remote workspace directory when bound." }
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectionId: { type: "string", required: true },
          host: { type: "string", required: true },
          remotePath: { type: "string", required: true },
          bytes: { type: "number", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Uploaded ${value.bytes} bytes to ${value.host}:${value.remotePath} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      const agentKey = agentKeyOf(exec);
      const target = await service.resolveRemoteToolPath({ connectionId: args.connection_id, path: args.remote_path }, exec);
      const result = await service.scpUploadTool({ connectionId: target.connectionId, remotePath: target.path, localPath: args.local_path, agentKey, callId: exec?.callId });
      if (!result.ok) throw new Error(`scp_upload failed: ${result.error.message}`);
      return result.value;
    }
  }));

  ctx.tools.register(defineTool({
    name: "scp_download",
    description: "Download one remote file to the local machine through SCP (legacy protocol, for servers without an SFTP subsystem). Single regular file; directories are refused.",
    parameters: {
      connection_id: { type: "string", description: SSH_TARGET_DESCRIPTION },
      remote_path: { type: "string", required: true, description: "Remote file to download. Relative to the current remote workspace directory when bound." },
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
          remotePath: { type: "string", required: true },
          localPath: { type: "string", required: true },
          bytes: { type: "number", required: true }
        }
      },
      render(_args, value) {
        return [{ type: "text", text: `Downloaded ${value.bytes} bytes from ${value.host}:${value.remotePath} to ${value.localPath} (connection ${value.connectionId}).` }];
      }
    },
    async execute(args, exec) {
      const agentKey = agentKeyOf(exec);
      const target = await service.resolveRemoteToolPath({ connectionId: args.connection_id, path: args.remote_path }, exec);
      const result = await service.scpDownloadTool({ connectionId: target.connectionId, remotePath: target.path, localPath: args.local_path, maxBytes: args.max_bytes, agentKey, callId: exec?.callId });
      if (!result.ok) throw new Error(`scp_download failed: ${result.error.message}`);
      return result.value;
    }
  }));
}
