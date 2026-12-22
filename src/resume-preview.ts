import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { agentFailureSummary, sanitizePersistedAgentFailures } from "./agent-failure.js";
import { type PersistedAgentState, type PersistedRunState, sanitizeResumeMode } from "./run-persistence.js";
import type { WorkflowResumeOptions } from "./workflow-manager.js";

export function previewLabel(label: string): string {
  const clean = stripVTControlCharacters(label.slice(0, 512))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .trim();
  const chars = Array.from(clean);
  return chars.length > 80 || label.length > 512 ? `${chars.slice(0, 79).join("")}…` : clean || "(unnamed)";
}

/** Estimate known calls without executing workflow code or changing replay policy. */
export function resumePreview(run?: PersistedRunState, options?: WorkflowResumeOptions): string {
  const failures = sanitizePersistedAgentFailures(run?.agentFailures);
  const resumableStatus =
    run?.status === "paused" ||
    run?.status === "failed" ||
    run?.status === "pending" ||
    run?.status === "aborted" ||
    (run?.status === "completed" && failures.length > 0);
  if (!run || !resumableStatus || !Array.isArray(run.agents)) return "";
  const mode = sanitizeResumeMode(options?.resumeMode) ?? sanitizeResumeMode(run.resumeMode) ?? "prefix";
  const edited =
    (options?.script !== undefined && options.script !== run.script) ||
    (options?.args !== undefined && !isDeepStrictEqual(options.args, run.args));
  const calls = new Map<number, PersistedAgentState>();
  const prefix = `${run.runId}:`;
  let unknown = 0;
  for (const row of run.agents) {
    if (!row || typeof row.label !== "string") continue;
    const index =
      typeof row.callId === "string" && row.callId.startsWith(prefix) ? Number(row.callId.slice(prefix.length)) : NaN;
    if (Number.isSafeInteger(index) && index >= 0) {
      if ((row.dispatchOrder ?? 0) >= (calls.get(index)?.dispatchOrder ?? 0)) calls.set(index, row);
    } else unknown++;
  }
  const failedHashes = new Map<string, string>();
  for (const failure of failures) {
    failedHashes.set(failure.callId, failure.hash);
  }
  const cached = new Map<number, string>();
  for (const entry of Array.isArray(run.journal) ? run.journal : []) {
    if (entry && (entry.runId ?? run.runId) === run.runId) cached.set(entry.index, entry.hash);
  }
  // A thread closes replay globally. An edited call can also leave an older
  // successful journal cell behind if the replacement failed or was paused.
  let barrier = Infinity;
  for (const [index, row] of calls) {
    if (row.replayBarrier || (row.callHash && cached.has(index) && row.callHash !== cached.get(index))) {
      barrier = Math.min(barrier, index);
    }
  }
  let gap = 0;
  while (gap < barrier && cached.has(gap)) gap++;
  const group = calls.get(gap)?.dispatchGroup;
  let sameWindow = Boolean(group);
  const repeats: string[] = [];
  let reuse = 0;
  let siblings = 0;
  for (const [index, row] of [...calls].sort(([a], [b]) => a - b)) {
    if (!cached.has(index) && row.dispatchGroup !== group) sameWindow = false;
    const sibling = index < barrier && index > gap && sameWindow && row.dispatchGroup === group && cached.has(index);
    if (sibling) siblings++;
    const retrying = row.callHash !== undefined && failedHashes.get(`${run.runId}:${index}`) === row.callHash;
    if (!retrying && cached.has(index) && (index < gap || (mode === "replay-completed" && sibling))) reuse++;
    else if (row.status === "done") repeats.push(previewLabel(row.label));
  }
  const lines = [`Resume estimate (${mode}, known top-level calls): reuse ${reuse}, execute ${calls.size - reuse}.`];
  if (repeats.length)
    lines.push(
      `Completed tasks expected to repeat: ${repeats.slice(0, 10).join(", ")}${repeats.length > 10 ? " …" : ""}.`,
    );
  if (siblings && mode === "prefix")
    lines.push(
      `Use resumeMode="replay-completed" to reuse ${siblings} completed parallel sibling(s) if inputs are independent. Store and file dependencies are not checked.`,
    );
  else if (
    mode === "prefix" &&
    repeats.length &&
    barrier === Infinity &&
    !group &&
    /\b(?:parallel|pipeline)\s*\(/.test(run.script)
  )
    lines.push(
      'For independent parallel siblings, resumeMode="replay-completed" may allow reuse. Sequential dependencies still run.',
    );
  if (unknown)
    lines.push(`${unknown} nested or unidentified rows excluded. Nested changes may invalidate later calls.`);
  const failureHint = agentFailureSummary(run);
  if (failureHint) lines.push(failureHint);
  if (edited)
    lines.unshift(
      "Script or arguments changed. These counts describe the previous script only. Changed calls and their suffix run again.",
    );
  return lines.join("\n");
}
