import type { EntityFieldLifecycle, FlowHazard, LdfiCutSetRecord, WorkFlowRecord } from "../types.ts";

const DERIVED_FIELD_RE = /(?:count|total|sum|avg|cached|summary|badge|unread|pending_?count|is_?empty|has_?)/i;

export function detectDerivedStateSyncHazards(lifecycles: readonly EntityFieldLifecycle[]): FlowHazard[] {
  const hazards: FlowHazard[] = [];
  for (const lc of lifecycles) {
    if (!DERIVED_FIELD_RE.test(lc.field)) continue;
    const distinctFiles = new Set(lc.writers.map((w) => w.file));
    if (distinctFiles.size < 2) continue;
    const first = lc.writers[0];
    if (!first) continue;
    hazards.push({
      kind: "derived_state_sync",
      severity: "warn",
      file: first.file,
      line: first.line,
      subject: `${lc.entity}.${lc.field} (${distinctFiles.size} sync sites)`,
      summary: `Summary/cached field "${lc.entity}.${lc.field}" is manually kept in sync across ${distinctFiles.size} separate files — compute it on read or update it from one single owner so it cannot drift.`,
      stepIndexes: [],
    });
  }
  return hazards;
}

export function computeLdfiMinimalCutSets(workFlows: readonly WorkFlowRecord[]): LdfiCutSetRecord[] {
  const out: LdfiCutSetRecord[] = [];
  for (const wf of workFlows) {
    const ioSteps = wf.steps.filter(
      (s) =>
        s.op !== "response_send" &&
        s.op !== "span" &&
        s.op !== "call" &&
        !s.afterResponse &&
        !s.bestEffort,
    );
    if (ioSteps.length === 0) continue;

    const cutSets: LdfiCutSetRecord["cutSets"] = [];
    const parallelBuckets = new Map<number, typeof ioSteps>();
    for (const s of ioSteps) {
      if (s.parallelGroup !== undefined) {
        const list = parallelBuckets.get(s.parallelGroup) ?? [];
        list.push(s);
        parallelBuckets.set(s.parallelGroup, list);
      } else {
        cutSets.push({
          size: 1,
          kind: "single_point_of_failure",
          steps: [{ index: s.index, fn: s.fn, op: s.op, lane: s.lane, line: s.line }],
        });
      }
    }
    for (const [, groupSteps] of Array.from(parallelBuckets.entries()).sort(([a], [b]) => a - b)) {
      cutSets.push({
        size: groupSteps.length,
        kind: groupSteps.length === 1 ? "single_point_of_failure" : "redundant_group",
        steps: groupSteps.map((s) => ({ index: s.index, fn: s.fn, op: s.op, lane: s.lane, line: s.line })),
      });
    }

    out.push({
      flowId: wf.id,
      flowName: wf.name,
      file: wf.file,
      unit: wf.unit,
      cutSets: cutSets.slice(0, 16),
    });
  }
  return out;
}
