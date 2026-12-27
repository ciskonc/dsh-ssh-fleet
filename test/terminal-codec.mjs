// Chinese text through the SSH byte streams: characters split across chunks,
// the encoding the remote actually speaks, invalid bytes, the caps that cut
// a string, and the flushes that must not drop a trailing character.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import SshOpsService, { parseTerminalEncoding } from "../src/index.js";
import {
  createByteDecoder,
  decodeBytes,
  normalizeTerminalEncoding,
  sliceUtf8,
  completeUtf8Prefix,
  truncateUtf8Head,
  truncateUtf8Tail
} from "../src/terminal-codec.js";
import { createTerminalOutput } from "../src/terminal-output.js";
import { redactForModel } from "../src/redact.js";

const CHINESE = "中文命令输出：你好，世界";
const GBK_VERSION = Buffer.from("b0e6b1be", "hex"); // 版本
const GBK_COPYRIGHT = Buffer.from("b0e6c8a8cbf9d3d0", "hex"); // 版权所有
const GBK_LINE = Buffer.from("d6d0cec4c3fcc1eecae4b3f6a3bac4e3bac3", "hex"); // 中文命令输出：你好
const GB18030_4BYTE = Buffer.from("95328236", "hex"); // U+20000
const EMOJI = "😀";

// ── a character split across two chunks survives ──
{
  const bytes = Buffer.from(CHINESE, "utf8");
  for (let cut = 1; cut < bytes.length; cut += 1) {
    const decoder = createByteDecoder();
    const text = decoder.write(bytes.subarray(0, cut)) + decoder.write(bytes.subarray(cut)) + decoder.end();
    assert.equal(text, CHINESE, `split at byte ${cut} must round-trip`);
    assert.ok(!text.includes("\ufffd"), `split at byte ${cut} must not produce U+FFFD`);
  }
}

// ── one byte at a time (the worst case for a per-chunk decode) ──
{
  const decoder = createByteDecoder();
  let text = "";
  for (const byte of Buffer.from(CHINESE, "utf8")) text += decoder.write(Buffer.from([byte]));
  text += decoder.end();
  assert.equal(text, CHINESE);
  assert.equal(decoder.encoding(), "utf-8");
}

// ── a four-byte character (emoji) split across chunks ──
{
  const bytes = Buffer.from(EMOJI, "utf8");
  const decoder = createByteDecoder();
  const text = decoder.write(bytes.subarray(0, 2)) + decoder.write(bytes.subarray(2)) + decoder.end();
  assert.equal(text, EMOJI);
  assert.ok(!text.includes("\ufffd"));
}

// ── ASCII is untouched ──
{
  const decoder = createByteDecoder();
  const text = decoder.write(Buffer.from("hello world\r\n$ ", "utf8")) + decoder.end();
  assert.equal(text, "hello world\r\n$ ");
  assert.equal(decoder.encoding(), "utf-8");
}

// ── the default does NOT guess an encoding ──
// A GBK byte pair such as c2 a1 is also a valid UTF-8 sequence, so an
// automatic fallback would lock the whole stream onto the wrong decoding.
{
  assert.equal(decodeBytes(Buffer.from("c2a1", "hex")), "¡", "a GBK pair must not become a Chinese character");
  assert.ok(!decodeBytes(Buffer.from("c2a1", "hex")).includes("隆"));

  const version = decodeBytes(GBK_VERSION);
  assert.ok(version.includes("\ufffd"), "a GBK stream in UTF-8 mode shows the replacement character");
  assert.ok(!version.includes("版本"), "a GBK stream is not silently decoded as Chinese");
}

// ── latin1 is not quietly turned into Chinese ──
{
  const text = decodeBytes(Buffer.from([0x63, 0x61, 0x66, 0xe9])); // café in latin1
  assert.ok(text.includes("\ufffd"), "a latin1 byte stays unknown in UTF-8 mode");
  assert.ok(!/[\u4e00-\u9fff]/.test(text), "a latin1 byte must not become a Chinese character");
}

// ── an explicit GB18030 stream is read as GB18030 ──
{
  const decoder = createByteDecoder({ encoding: "gb18030" });
  const text = decoder.write(GBK_VERSION) + decoder.write(GBK_COPYRIGHT) + decoder.end();
  assert.equal(text, "版本版权所有");
  assert.ok(!text.includes("\ufffd"));
  assert.equal(decoder.encoding(), "gb18030");
}

// ── the explicit GB18030 mode covers the four-byte area ──
{
  const decoder = createByteDecoder({ encoding: "gb18030" });
  const text = decoder.write(GB18030_4BYTE) + decoder.end();
  assert.equal(text, "\u{20000}");
  assert.equal(text.codePointAt(0), 0x20000);
}

// ── the explicit GB18030 stream split across chunks ──
{
  const decoder = createByteDecoder({ encoding: "gb18030" });
  let text = "";
  for (const byte of GBK_LINE) text += decoder.write(Buffer.from([byte]));
  text += decoder.end();
  assert.equal(text, "中文命令输出：你好");
}

// ── the four-byte area split across chunks ──
{
  const decoder = createByteDecoder({ encoding: "gb18030" });
  const text = decoder.write(GB18030_4BYTE.subarray(0, 2)) + decoder.write(GB18030_4BYTE.subarray(2)) + decoder.end();
  assert.equal(text, "\u{20000}");
}

// ── the encoding name is normalized, an unknown name falls back to UTF-8 ──
{
  assert.equal(normalizeTerminalEncoding("UTF-8"), "utf-8");
  assert.equal(normalizeTerminalEncoding("utf8"), "utf-8");
  assert.equal(normalizeTerminalEncoding("gbk"), "gb18030");
  assert.equal(normalizeTerminalEncoding("gb18030"), "gb18030");
  assert.equal(normalizeTerminalEncoding("nonsense"), "utf-8");
  assert.equal(normalizeTerminalEncoding(undefined), "utf-8");
}

// ── invalid bytes substitute, they never crash or eat the rest ──
{
  const decoder = createByteDecoder();
  const text = decoder.write(Buffer.from([0x41, 0xff, 0xfe, 0x42])) + decoder.end();
  assert.ok(text.includes("\ufffd"), "invalid bytes become the replacement character");
  assert.ok(text.startsWith("A") && text.endsWith("B"), "the readable bytes survive");
}

// ── an incomplete character at the end of a stream ──
{
  const decoder = createByteDecoder();
  const text = decoder.write(Buffer.from([0xe4, 0xb8])) + decoder.end();
  assert.ok(text.includes("\ufffd"), "a truncated character becomes the replacement character");
}

// ── end() is idempotent: the tail is returned exactly once ──
{
  const decoder = createByteDecoder();
  assert.equal(decoder.write(Buffer.from(CHINESE, "utf8")), CHINESE, "complete text is emitted right away");
  assert.equal(decoder.end(), "", "nothing is left over");
  assert.equal(decoder.end(), "", "a second end() must not repeat the tail");
  assert.equal(decoder.write(Buffer.from("x", "utf8")), "", "a closed decoder stays closed");
}
{
  const decoder = createByteDecoder();
  decoder.write(Buffer.from([0xe4, 0xb8])); // an incomplete character
  const first = decoder.end();
  assert.ok(first.includes("\ufffd"), "the incomplete tail is flushed");
  assert.equal(decoder.end(), "", "the tail is returned exactly once");
}

// ── caps that cut a string never split a character ──
{
  const bytes = Buffer.from(CHINESE, "utf8");
  for (let limit = 1; limit < bytes.length; limit += 1) {
    const head = truncateUtf8Head(CHINESE, limit);
    const tail = truncateUtf8Tail(CHINESE, limit);
    assert.ok(!head.includes("\ufffd"), `head at ${limit} bytes must stay readable`);
    assert.ok(!tail.includes("\ufffd"), `tail at ${limit} bytes must stay readable`);
    assert.ok(Buffer.byteLength(head, "utf8") <= limit);
    assert.ok(Buffer.byteLength(tail, "utf8") <= limit);
    assert.ok(CHINESE.startsWith(head), `head at ${limit} bytes must be a prefix`);
    assert.ok(CHINESE.endsWith(tail), `tail at ${limit} bytes must be a suffix`);
  }
  assert.equal(sliceUtf8(bytes, bytes.length).length, bytes.length);
  assert.equal(completeUtf8Prefix(Buffer.from([0xe4, 0xb8])), 0);
  assert.equal(completeUtf8Prefix(Buffer.from("好", "utf8")), 3);
}

// ── the terminal journal hands out readable text at a byte boundary ──
{
  const journal = createTerminalOutput(CHINESE, 1024);
  const window = journal.readWindow(undefined, 7);
  assert.ok(!window.data.includes("\ufffd"), "a window cut on a byte boundary stays readable");
  assert.ok(window.data.length > 0, "the window still carries text");
  assert.ok(CHINESE.endsWith(window.data), `the window is a suffix: ${window.data}`);
}

// ── redaction keeps Chinese intact ──
{
  const text = `PASSWORD=secret 密码=${"密码".repeat(3)}`;
  const redacted = redactForModel(text);
  assert.ok(redacted.text.includes("密码密码密码"), "redaction must not break Chinese");
  assert.ok(!redacted.text.includes("\ufffd"));
}

// ── the agent's exec path: Chinese stdout survives a split character ──
function makeService(config = {}) {
  const service = Object.create(SshOpsService.prototype);
  service.config = { maxCommandOutputBytes: 1024 * 1024, ...config };
  service.connections = new Map();
  service.sessions = new Map();
  service.exitedSessions = new Map();
  return service;
}

function fakeClient(chunks, { stderrChunks = [] } = {}) {
  return {
    exec(_command, _options, callback) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.close = () => {};
      callback(null, stream);
      setImmediate(() => {
        for (const chunk of chunks) stream.emit("data", chunk);
        for (const chunk of stderrChunks) stream.stderr.emit("data", chunk);
        stream.emit("close", 0);
      });
      return stream;
    }
  };
}

{
  const service = makeService();
  const bytes = Buffer.from(CHINESE, "utf8");
  const client = fakeClient([bytes.subarray(0, 5), bytes.subarray(5)]);
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.equal(state.stdout, CHINESE, "the agent must read the Chinese output");
  assert.ok(!state.stdout.includes("\ufffd"));
}

{
  const service = makeService();
  const client = fakeClient([Buffer.from("输出", "utf8")], { stderrChunks: [Buffer.from("错误", "utf8")] });
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.equal(state.stdout, "输出");
  assert.equal(state.stderr, "错误");
}

// ── the output cap cuts a Chinese string without breaking it ──
{
  const service = makeService({ maxCommandOutputBytes: 5 });
  const client = fakeClient([Buffer.from(CHINESE, "utf8")]);
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.ok(!state.stdout.includes("\ufffd"), "the cap must not produce U+FFFD");
  assert.ok(state.truncated, "the cap reports the truncation");
  assert.ok(Buffer.byteLength(state.stdout, "utf8") <= 5);
}

// ── invalid bytes in a command stream do not break the collection ──
{
  const service = makeService();
  const client = fakeClient([Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("完成", "utf8")])]);
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.ok(state.stdout.endsWith("完成"), "the readable tail survives");
}

// ── an explicitly GB18030 connection reads a GBK host ──
{
  const service = makeService({ terminalEncoding: "gb18030" });
  const client = fakeClient([GBK_LINE]);
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.equal(state.stdout, "中文命令输出：你好", "an explicit GB18030 connection reads a GBK host");
}

// ── the network CLI flushes its decoder when the command times out ──
{
  const service = makeService();
  const handlers = new Map();
  const session = {
    buffer: "Router# ",
    stream: {
      on(event, handler) { handlers.set(event, handler); return this; },
      removeListener() {},
      write() {}
    }
  };
  const conn = { cliBusy: false };
  const running = service.cliExecOnSession(conn, session, "display version", 60);
  const bytes = Buffer.from("好", "utf8");
  handlers.get("data")(bytes.subarray(0, 2));
  handlers.get("data")(bytes.subarray(2));
  const result = await running;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.value.stdout.includes("好"), "the tail character must survive the timeout");
}

// ── the SCP channel flushes its stderr decoder when the channel ends ──
{
  const service = makeService();
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  const connection = {
    closing: false,
    dead: false,
    client: {
      exec(_command, _options, callback) {
        callback(null, stream);
      }
    }
  };
  const opened = await service.openScpChannel(connection, "scp -t /tmp");
  const bytes = Buffer.from("好", "utf8");
  stream.stderr.emit("data", bytes.subarray(0, 2));
  stream.stderr.emit("data", bytes.subarray(2));
  stream.emit("close");
  assert.ok(opened.scpStderr.includes("好"), "the tail character must survive the channel close");
}

// ── the encoding configuration: env default, config override, illegal values ──
{
  // The environment variable is the host-process default: no value means
  // "not configured" and the service falls back to UTF-8.
  assert.equal(parseTerminalEncoding(undefined), undefined);
  assert.equal(parseTerminalEncoding(""), undefined);
  assert.equal(parseTerminalEncoding("   "), undefined);
  assert.equal(parseTerminalEncoding("UTF-8"), "utf-8");
  assert.equal(parseTerminalEncoding("utf8"), "utf-8");
  assert.equal(parseTerminalEncoding("gbk"), "gb18030");
  assert.equal(parseTerminalEncoding("gb18030"), "gb18030");
  // An unusable environment value refuses to start: a wrong encoding must
  // never be applied silently.
  assert.throws(() => parseTerminalEncoding("bogus"), /DSH_SSH_FLEET_TERMINAL_ENCODING/);
}
{
  // A plugin config value that is not a known encoding falls back to UTF-8
  // instead of breaking the plugin.
  assert.equal(makeService({ terminalEncoding: "bogus" }).terminalEncoding(), "utf-8");
  assert.equal(makeService({ terminalEncoding: "gbk" }).terminalEncoding(), "gb18030");
  assert.equal(makeService({}).terminalEncoding(), "utf-8");
}

console.log("terminal-codec: all checks passed");