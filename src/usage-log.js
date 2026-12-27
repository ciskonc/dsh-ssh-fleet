/**
 * Step-two G: the minimal usage log. v0.8.0 step 3b grows it into the full
 * usage log (design §3): day-sharded storage keys, retention pruning and
 * filtered queries — all judged by `record.at`, never by the key shape.
 *
 * What it is: an append-only, in-memory ring of structured events, with an
 * optional storage-table mirror the service writes best-effort. Every event
 * carries at most an 80-character command digest run through the SAME
 * redaction the model-facing reads use — the log must be safe to show in the
 * panel, which means secrets never land here even when the command that
 * produced them did.
 *
 * What it is not: a query language. The ring stays bounded (oldest dropped
 * first) as the live decoration; the durable half (ssh_fleet_usage) carries
 * the retention window and the filters.
 */
import { redactForModel } from "./redact.js";
import { randomUUID } from "node:crypto";

/** The single command-digest implementation: redact → collapse → truncate. */
export function digestCommand(command) {
  const { text } = redactForModel(String(command ?? ""));
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 80 ? oneLine.slice(0, 80) : oneLine;
}

/**
 * A bounded event ring. `record` accepts `{ kind, agentKey, connectionId,
 * command, source }`; `command` is optional and only ever stored in digest
 * form. `list` returns newest-last copies so callers can slice from the end.
 */
export function createUsageLog({ limit = 500 } = {}) {
  const events = [];
  return {
    record(event) {
      const entry = {
        at: new Date().toISOString(),
        kind: String(event?.kind ?? "unknown"),
        agentKey: event?.agentKey ?? null,
        connectionId: event?.connectionId ?? null,
        digest: event?.command !== undefined ? digestCommand(event.command) : null,
        source: event?.source ?? null
      };
      // The reason rides along only when the caller gave one: the entry
      // shape of every pre-W1 event stays byte-identical.
      if (event?.reason !== undefined && event?.reason !== null) entry.reason = event.reason;
      events.push(entry);
      while (events.length > limit) events.shift();
      return entry;
    },
    list(count = limit) {
      const size = Number.isInteger(count) && count > 0 ? Math.min(count, events.length) : events.length;
      return events.slice(-size).map((entry) => ({ ...entry }));
    },
    size() {
      return events.length;
    },
    clear() {
      events.length = 0;
    }
  };
}

/**
 * v0.8.0 step 3b (design §3, D12): the day-shard row-key convention for NEW
 * usage events — `YYYYMMDD-<epoch-ms>-<uuid8>` in LOCAL time, so a day's
 * events cluster lexicographically. The prefix is a CONVENTION only: query
 * and pruning judge by `record.at`, which is why the legacy
 * `${Date.now()}-${uuid8}` keys keep working untouched and need no migration.
 */
export function usageShardDayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

/** One new-event storage key: day shard + millisecond stamp + random tail. */
export function usageEventRowId(date = new Date()) {
  return `${usageShardDayKey(date)}-${date.getTime()}-${randomUUID().slice(0, 8)}`;
}

/**
 * Retention judgment (design §3): an event is expired when `record.at` is
 * older than the cutoff. The key shape is deliberately irrelevant — legacy
 * ms keys and new day-shard keys alike. An unparseable stamp is KEPT rather
 * than deleted on doubt (a prune must never widen into data loss).
 */
export function isExpiredUsageRecord(record, cutoffMs) {
  const at = Date.parse(record?.at ?? "");
  if (!Number.isFinite(at)) return false;
  return at < cutoffMs;
}
