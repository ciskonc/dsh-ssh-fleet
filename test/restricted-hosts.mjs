// Restricted hosts (single-session servers): the v0.8.0 step 3c probe
// enhancements. These cases pin down:
//   - signal C: the pure sshd-config parser (hit / no-hit / Match-block
//     partial confidence) and the evidence summary built from it;
//   - the probe wiring: a hit records `singleSessionDetected` + evidence +
//     check timestamp WITHOUT ever enabling sharing (D10); an unavailable
//     config writes nothing; a re-verification that no longer hits clears the
//     detection and logs the event (m9); a manual tick is never rewritten;
//   - the signal-B false-positive classifier: MaxStartups / fail2ban /
//     pam_limits shapes are excluded before anything is recorded;
//   - the manual-off display rule (m8): unticking the box keeps the detection
//     visible but not effective.
//
// The single invariant that ties all of this together (design §4, D10): every
// probe verdict is EVIDENCE ONLY — the operator's `singleSessionHost` tick is
// the single source of effect, and nothing here may turn sharing on by itself.
import test from "node:test";
import assert from "node:assert/strict";

import { default as SshOpsService } from "../src/index.js";
import {
  buildSingleSessionEvidence,
  isFalsePositiveLimitForm,
  looksLikeSessionLimit,
  parseSshdConfig,
  restrictedHostState
} from "../src/restricted-host.js";

const PROFILE_ID = "11111111-1111-1111-1111-111111111111";
const HOST = "single.example.test";

function makeService({ profile = null } = {}) {
  const proto = SshOpsService.prototype;
  const service = Object.create(proto);
  service.connections = new Map();
  service.sessions = new Map();
  service.profileTable = new Map();
  if (profile !== null) service.profileTable.set(profile.profileId, profile);
  service.requireCredentialTable = () => new Map();
  service.requireGroupTable = () => new Map();
  service.requireProfileTable = () => ({
    get: (id) => service.profileTable.get(id),
    put: async (id, record) => { service.profileTable.set(id, record); },
    entries: () => [...service.profileTable.entries()]
  });
  service.usageLog = null;
  service.logUsage = async () => {};
  service.ctx = { agents: new Map(), credentials: { describe: async () => ({ configured: false }) } };
  return service;
}

function liveRecord(overrides = {}) {
  return {
    id: "c1",
    profileId: PROFILE_ID,
    dead: false,
    closing: false,
    connecting: false,
    client: { exec: () => {} },
    ...overrides
  };
}

function profileRecord(overrides = {}) {
  return { profileId: PROFILE_ID, name: "dev", host: HOST, port: 22, username: "deploy", ...overrides };
}

// ── signal C: the pure parser ────────────────────────────────────────────────
test("parseSshdConfig: an explicit MaxSessions <= 1 is the only hit", () => {
  const one = parseSshdConfig("maxsessions 1\nport 22\npermittty no");
  assert.equal(one.parsed, true);
  assert.equal(one.hit, true, "MaxSessions 1 is the single-session shape");
  assert.equal(one.maxSessions, 1);
  assert.equal(one.matchBlock, false);

  const ten = parseSshdConfig("maxsessions 10\nmaxauthtries 6");
  assert.equal(ten.hit, false, "the sshd default of 10 is NOT single-session");
  assert.equal(ten.maxSessions, 10);

  const absent = parseSshdConfig("port 22\npermitrootlogin yes");
  assert.equal(absent.parsed, true);
  assert.equal(absent.hit, false, "an absent MaxSessions means the default (10), not a hit");
  assert.equal(absent.maxSessions, null);
});

test("parseSshdConfig: sshd_config source form (comments, case, Match block)", () => {
  const raw = [
    "# This is the sshd server system-wide configuration file.",
    "Port 22",
    "MaxSessions 1",
    "Match User deploy",
    "  PasswordAuthentication no"
  ].join("\n");
  const verdict = parseSshdConfig(raw);
  assert.equal(verdict.parsed, true);
  assert.equal(verdict.hit, true);
  assert.equal(verdict.maxSessions, 1);
  assert.equal(verdict.matchBlock, true, "a Match block downgrades the evidence to partial confidence");
});

test("parseSshdConfig: empty / comment-only text is not parsed (caller writes nothing)", () => {
  assert.equal(parseSshdConfig("").parsed, false);
  assert.equal(parseSshdConfig(null).parsed, false);
  assert.equal(parseSshdConfig(undefined).parsed, false);
  assert.equal(parseSshdConfig("# only a comment\n\n").parsed, false, "no real line → the probe gives up");
  assert.equal(parseSshdConfig("# only a comment").hit, false);
});

test("buildSingleSessionEvidence: source, value and the partial-confidence marker", () => {
  const full = buildSingleSessionEvidence({ maxSessions: 1, matchBlock: false }, "sshd -T");
  assert.equal(full, "sshd -T: maxsessions 1");
  const partial = buildSingleSessionEvidence({ maxSessions: 1, matchBlock: true }, "sshd_config");
  assert.match(partial, /^sshd_config: maxsessions 1/);
  assert.match(partial, /Match block present; partial confidence/i, "a Match block is flagged as partial confidence");
});

// ── signal B: the false-positive classifier ──────────────────────────────────
test("isFalsePositiveLimitForm: MaxStartups / fail2ban / pam_limits shapes", () => {
  assert.equal(isFalsePositiveLimitForm("error: beginning MaxStartups conflict"), true);
  assert.equal(isFalsePositiveLimitForm("Exceeded MaxStartups"), true);
  assert.equal(isFalsePositiveLimitForm("fail2ban: your IP has been banned"), true);
  assert.equal(isFalsePositiveLimitForm("pam_limits(sshd:session): maxlogins exceeded"), true);
  assert.equal(isFalsePositiveLimitForm("Maximum number of sessions exceeded"), false, "a real session limit is not a false positive");
  assert.equal(isFalsePositiveLimitForm(""), false);
  assert.equal(isFalsePositiveLimitForm(undefined), false);
});

test("looksLikeSessionLimit: a false-positive shape wins over session wording", () => {
  // In the wild these connection-level failures also carry session-ish words;
  // the classifier must keep signal B from recording a verdict on them.
  assert.equal(looksLikeSessionLimit("error: beginning MaxStartups conflict, session limit reached"), false,
    "a MaxStartups shape is excluded even when it also says 'session limit'");
  assert.equal(looksLikeSessionLimit("fail2ban drop: session limit"), false);
  assert.equal(looksLikeSessionLimit("pam_limits: session limit exceeded"), false);
  // Genuine session-limit wording still matches (and still only suggests).
  assert.equal(looksLikeSessionLimit("Maximum number of sessions exceeded"), true);
  assert.equal(looksLikeSessionLimit("open session: administratively prohibited"), true);
  assert.equal(looksLikeSessionLimit("该账号只允许一个会话"), true);
});

// ── signal C: the probe wiring (evidence only, D10) ──────────────────────────
test("signal C hit: records detected + evidence + checkedAt, never enabling sharing", async () => {
  const service = makeService({ profile: profileRecord() });
  service.collectExecOutput = async (client, command) => {
    if (command === "sshd -T") return { exitCode: 0, timedOut: false, stdout: "maxsessions 1\nport 22\n", stderr: "" };
    return { exitCode: 255, timedOut: false, stdout: "", stderr: "" };
  };
  await service.probeSingleSessionConfig(liveRecord(), PROFILE_ID);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionDetected, true, "the hit is recorded");
  assert.equal(stored.singleSessionEvidence, "sshd -T: maxsessions 1");
  assert.equal(typeof stored.singleSessionCheckedAt, "number", "the check timestamp is stored");
  // D10: evidence only — the sharing verdict stays pending, never restricted.
  const verdict = service.restrictedHostVerdict(PROFILE_ID);
  assert.equal(verdict.restricted, false, "a signal-C hit alone must NOT enable sharing");
  assert.equal(verdict.pending, true);
});

test("signal C falls back to sshd_config when sshd -T is unavailable", async () => {
  const service = makeService({ profile: profileRecord() });
  service.collectExecOutput = async (client, command) => {
    if (command === "sshd -T") return { exitCode: 1, timedOut: false, stdout: "", stderr: "Could not load host key" };
    return { exitCode: 0, timedOut: false, stdout: "# config\nMaxSessions 1\n", stderr: "" };
  };
  await service.probeSingleSessionConfig(liveRecord(), PROFILE_ID);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionDetected, true);
  assert.match(stored.singleSessionEvidence, /^sshd_config: maxsessions 1/);
});

test("signal C unavailable: nothing is written (not even a clear)", async () => {
  const service = makeService({
    profile: profileRecord({ singleSessionDetected: true, singleSessionEvidence: "sshd -T: maxsessions 1", singleSessionCheckedAt: 123 })
  });
  // Both sources fail (e.g. a Windows target with no sshd and no /etc/ssh).
  service.collectExecOutput = async () => ({ exitCode: 255, timedOut: false, stdout: "", stderr: "not found" });
  await service.probeSingleSessionConfig(liveRecord(), PROFILE_ID);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionDetected, true, "an unavailable probe must not clear the existing detection");
  assert.equal(stored.singleSessionEvidence, "sshd -T: maxsessions 1");
  assert.equal(stored.singleSessionCheckedAt, 123, "and must not stamp a new check time");
});

test("signal C re-verification: a config that no longer hits clears the detection and logs", async () => {
  let cleared = 0;
  const service = makeService({
    profile: profileRecord({ singleSessionDetected: true, singleSessionEvidence: "sshd -T: maxsessions 1", singleSessionCheckedAt: 123 })
  });
  service.logUsage = async (kind) => { if (kind === "restricted-host-cleared") cleared += 1; };
  service.collectExecOutput = async (client, command) => {
    if (command === "sshd -T") return { exitCode: 0, timedOut: false, stdout: "maxsessions 10\n", stderr: "" };
    return { exitCode: 255, timedOut: false, stdout: "", stderr: "" };
  };
  await service.probeSingleSessionConfig(liveRecord(), PROFILE_ID);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionDetected, false, "a config that no longer hits clears the detection");
  assert.equal(stored.singleSessionEvidence, null);
  assert.equal(cleared, 1, "the downgrade is logged as an event (m9)");
});

test("signal C never rewrites a manually confirmed record (D10)", async () => {
  const service = makeService({
    profile: profileRecord({ singleSessionHost: true, singleSessionDetected: true, singleSessionEvidence: "sshd -T: maxsessions 1" })
  });
  // Even a config that no longer hits must not touch the manual record.
  service.collectExecOutput = async (client, command) => {
    if (command === "sshd -T") return { exitCode: 0, timedOut: false, stdout: "maxsessions 10\n", stderr: "" };
    return { exitCode: 255, timedOut: false, stdout: "", stderr: "" };
  };
  await service.probeSingleSessionConfig(liveRecord(), PROFILE_ID);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionHost, true, "the manual tick is untouched");
  assert.equal(stored.singleSessionDetected, true, "the probe does not clear a manual record");
  assert.equal(stored.singleSessionEvidence, "sshd -T: maxsessions 1");
});

// ── manual-off display rule (m8) ─────────────────────────────────────────────
test("m8: unticking the manual box keeps the detection visible but not effective", async () => {
  const service = makeService({
    profile: profileRecord({ singleSessionDetected: true, singleSessionEvidence: "sshd -T: maxsessions 1", singleSessionCheckedAt: 123 })
  });
  service.defaultUsername = null;
  service.patchSettingsRecord = async () => {};
  const base = { name: "dev", host: HOST, port: 22, username: "deploy", authKind: "password" };
  const saved = await service.profileSave({ ...base, profileId: PROFILE_ID, singleSessionHost: false });
  assert.equal(saved.ok, true);
  const stored = service.profileTable.get(PROFILE_ID);
  assert.equal(stored.singleSessionHost, false, "the manual tick is off");
  assert.equal(stored.singleSessionDetected, true, "m8: unticking keeps the detection");
  assert.equal(stored.singleSessionEvidence, "sshd -T: maxsessions 1", "the evidence rides along");
  // ...and it still does NOT take effect.
  const verdict = service.restrictedHostVerdict(PROFILE_ID);
  assert.equal(verdict.restricted, false, "a kept detection still does not enable sharing");
  assert.equal(verdict.pending, true);
});

test("m8: ticking the manual box confirms the detection (the single source of effect)", async () => {
  const service = makeService({ profile: profileRecord({ singleSessionDetected: true }) });
  service.defaultUsername = null;
  service.patchSettingsRecord = async () => {};
  const base = { name: "dev", host: HOST, port: 22, username: "deploy", authKind: "password" };
  const saved = await service.profileSave({ ...base, profileId: PROFILE_ID, singleSessionHost: true });
  assert.equal(saved.ok, true);
  const verdict = service.restrictedHostVerdict(PROFILE_ID);
  assert.equal(verdict.restricted, true, "the tick is the single source of effect");
  assert.equal(verdict.source, "manual");
});

// ── the failure-guidance wording (detected/manual composite) ─────────────────
test("singleSessionConnectNote: manual keeps the firm wording, no suspicion hedge", () => {
  const service = makeService({ profile: profileRecord({ singleSessionHost: true }) });
  service.connections.set("c1", liveRecord());
  const note = service.singleSessionConnectNote(PROFILE_ID);
  assert.match(note, /单会话主机/);
  assert.doesNotMatch(note, /疑似/, "a confirmed host is not 'suspected'");
});

test("singleSessionConnectNote: detected adds the suspicion wording with its evidence", () => {
  const service = makeService({
    profile: profileRecord({ singleSessionDetected: true, singleSessionEvidence: "sshd -T: maxsessions 1" })
  });
  service.connections.set("c1", liveRecord());
  const note = service.singleSessionConnectNote(PROFILE_ID);
  assert.match(note, /疑似单会话主机/);
  assert.match(note, /sshd -T: maxsessions 1/, "the evidence is shown");
  assert.match(note, /勾选「单会话主机」/, "it points at the tick that enables sharing");
});

test("singleSessionConnectNote: detected without evidence omits the evidence clause", () => {
  const service = makeService({ profile: profileRecord({ singleSessionDetected: true }) });
  service.connections.set("c1", liveRecord());
  const note = service.singleSessionConnectNote(PROFILE_ID);
  assert.match(note, /疑似单会话主机/);
  assert.doesNotMatch(note, /证据：/);
});

test("singleSessionConnectNote: an unflagged host stays silent", () => {
  const service = makeService({ profile: profileRecord() });
  service.connections.set("c1", liveRecord());
  assert.equal(service.singleSessionConnectNote(PROFILE_ID), "");
});

test("restrictedHostState still reads the二值 manual/detected model (no tri-state)", () => {
  // 3c does NOT extend the state machine: detected stays a non-effective
  // suggestion (v0.7.0 semantics preserved).
  assert.deepEqual(restrictedHostState({ singleSessionDetected: true }), { restricted: false, source: "detected", pending: true });
  assert.deepEqual(restrictedHostState({ singleSessionHost: true, singleSessionDetected: true }), { restricted: true, source: "manual", pending: false });
});

console.log("restricted hosts 3c: signal C parsing + probe wiring, false-positive classifier, m8 manual-off rule and the guidance wording all passed");