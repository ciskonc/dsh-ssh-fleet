/**
 * Step-two G: the minimal usage log.
 *
 * What it is: an append-only, in-memory ring of structured events, with an
 * optional storage-table mirror the service writes best-effort. Every event
 * carries at most an 80-character command digest run through the SAME
 * redaction the model-facing reads use — the log must be safe to show in the
 * panel, which means secrets never land here even when the command that
 * produced them did.
 *
 * What it is not (deliberately, per the step-two scope): no per-day pruning,
 * no filter views, no query language. The ring is bounded (oldest dropped
 * first), and clearing is a single call.
 */
import { redactForModel } from "./redact.js";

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
