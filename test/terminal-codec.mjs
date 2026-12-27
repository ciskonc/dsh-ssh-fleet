// Chinese text through the SSH byte streams: characters split across chunks,
// a remote that answers in GBK instead of UTF-8, invalid bytes, and the caps
// that cut a string. Every case must stay readable — no U+FFFD debris, no
// crash, no lost character.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import SshOpsService from "../src/index.js";
import {
  createByteDecoder,
  decodeBytes,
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

// ── ASCII is untouched ──
{
  const decoder = createByteDecoder();
  const text = decoder.write(Buffer.from("hello world\r\n$ ", "utf8")) + decoder.end();
  assert.equal(text, "hello world\r\n$ ");
  assert.equal(decoder.encoding(), "utf-8");
}

// ── a remote that speaks GBK is read as GB18030, not mangled ──
{
  const decoder = createByteDecoder();
  const text = decoder.write(GBK_VERSION) + decoder.write(GBK_COPYRIGHT) + decoder.end();
  assert.equal(text, "版本版权所有");
  assert.ok(!text.includes("\ufffd"), "a GBK stream must not produce U+FFFD");
  assert.equal(decoder.encoding(), "gb18030");
}

// ── the byte sequence from this machine's own session log ──
// "Microsoft Windows [<GBK 版本> 10.0.26100.10248]" decoded as UTF-8 used to
// become "[锟芥本 ..." — the U+FFFD is the tell-tale of the wrong encoding.
{
  const raw = Buffer.concat([
    Buffer.from("Microsoft Windows [", "utf8"),
    GBK_VERSION,
    Buffer.from(" 10.0.26100.10248]\r\n", "utf8")
  ]);
  const text = decodeBytes(raw);
  assert.equal(text, "Microsoft Windows [版本 10.0.26100.10248]\r\n");
  assert.ok(!text.includes("\ufffd"));
}

// ── a GBK stream split across chunks ──
{
  const decoder = createByteDecoder();
  let text = "";
  for (const byte of GBK_LINE) text += decoder.write(Buffer.from([byte]));
  text += decoder.end();
  assert.equal(text, "中文命令输出：你好");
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
  const client = fakeClient([GBK_LINE]);
  const state = await service.collectExecOutput(client, "echo 测试", 1000);
  assert.equal(state.stdout, "中文命令输出：你好", "a GBK host must be readable too");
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

console.log("terminal-codec: all checks passed");
