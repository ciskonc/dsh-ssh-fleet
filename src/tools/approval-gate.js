/**
 * Shared verdict helpers for fleet's tools/pre-execute approval gates
 * (v0.7.4, design §6.1). Two questions every gate must answer before it
 * asks the operator anything:
 *
 *  1. toolHiddenForCaller — did the HOST already refuse this call for this
 *     agent? `ctx.tools.get(name, agent)` resolves through the caller's
 *     scope and returns undefined for a restricted or unregistered tool;
 *     that is version-independent (0.2.x and 0.3.0-rc.1 share the
 *     signature). The execution object's `definition` field is NOT used:
 *     0.2.x does not carry it, so a definition-based check would read as
 *     "hidden" on every 0.2.x call and silently close all three gates.
 *     A hidden tool's call still runs the pre-execute waterfall (the host
 *     fails it later with a neutral UNKNOWN_TOOL), so without this check a
 *     mis-named hidden tool would pop an approval card whose "allow" leads
 *     nowhere — noise, and a leak of the tool's existence.
 *
 *  2. guardVerdict — does the disclosure guard refuse this call anyway?
 *     The host resolves `ask` BEFORE its monotonic guards run, so a gate
 *     that returns ask for a call the guard would deny makes the operator
 *     approve something doomed. Reading the controller's guardDecision
 *     here (the SAME function the T_guard guard runs) lets the gate return
 *     deny directly: no card, and the refusal reason matches the guard's
 *     word for word.
 *
 * Both helpers degrade to "no opinion" (false / undefined) whenever the
 * host or controller cannot answer — the gates then keep their pre-0.7.4
 * behaviour exactly.
 */

/**
 * True when the host already refuses this call for its agent. Never throws:
 * a missing `get`, a throwing registry or a malformed execution all read as
 * "not hidden here", which keeps the gate's ask behaviour unchanged.
 */
export function toolHiddenForCaller(ctx, execution) {
  try {
    if (typeof ctx?.tools?.get !== "function") return false;
    return ctx.tools.get(execution?.name, execution?.agent) === undefined;
  } catch {
    return false;
  }
}

/**
 * The disclosure guard's refusal reason for this call, or undefined when
 * the guard does not refuse it (controller missing / disposed / method
 * absent / call allowed). Same function, same verdict as the T_guard
 * guard — the two can never disagree.
 */
export function guardVerdict(service, execution) {
  try {
    const decision = service?.disclosure?.guardDecision;
    if (typeof decision !== "function") return undefined;
    return decision(execution);
  } catch {
    return undefined;
  }
}

/** Best-effort audit for a hidden-tool probe; never throws. */
export function recordHiddenToolProbe(service, execution) {
  try {
    void service?.usageLog?.record({
      kind: "hidden-tool-probe",
      agentKey: execution?.agent?.id ?? null,
      connectionId: null,
      source: "guard",
      command: execution?.name
    });
  } catch { /* the log is a decoration */ }
}
