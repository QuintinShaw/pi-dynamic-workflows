/**
 * `/workflows` slash command: list, inspect, and control background workflow runs.
 * Shares the extension's single WorkflowManager so background runs are reachable.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  fmtElapsed,
  fmtFull,
  fmtTokenSegment,
  recomputeWorkflowSnapshot,
  renderWorkflowText,
  tokenFigures,
  type WorkflowSnapshot,
} from "./display.js";
import { type EffortState, effortDirective } from "./effort-command.js";
import { resumePreview } from "./resume-preview.js";
import { type PersistedRunState, sanitizeResumeMode } from "./run-persistence.js";
import { runSummary } from "./run-record-store.js";
import { registerSavedWorkflow, savedWorkflowCommandAvailability } from "./saved-commands.js";
import { armForcedWorkflowTurn, buildForcedWorkflowPrompt, WORKFLOW_TOOL_NAME } from "./workflow-editor.js";
import type { WorkflowManager } from "./workflow-manager.js";
import type { WorkflowStorage } from "./workflow-saved.js";
import { openWorkflowNavigator } from "./workflow-ui.js";

const STATUS_ICON: Record<string, string> = {
  pending: "·",
  running: "◆",
  paused: "⏸",
  completed: "✓",
  failed: "✗",
  aborted: "⊘",
};

const USAGE =
  "Usage: /workflows [list] | run [off|high|ultra] <prompt> | status <id> | watch <id> | stop <id> | pause <id> | resume <id> [prefix|replay-completed] | rm <id> | save <name> [runId]";

const RUN_USAGE = "Usage: /workflows run [off|high|ultra] <prompt> — force a dynamic workflow from the prompt";

function summarizeRun(run: PersistedRunState): string {
  const icon = STATUS_ICON[run.status] ?? "?";
  const { done, total } = runSummary(run);
  const segment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  const tokens = segment ? ` · ${segment}` : "";
  return `${icon} ${run.runId}  ${run.workflowName} [${run.status}] ${done}/${total} agents${tokens}`;
}

function oneLineProgress(snapshot: WorkflowSnapshot): string {
  const total = snapshot.agents.length;
  const done = snapshot.agents.filter((a) => a.status === "done").length;
  const running = snapshot.agents.filter((a) => a.status === "running").length;
  const errs = snapshot.agents.filter((a) => a.status === "error").length;
  const phase = snapshot.currentPhase ? ` · ${snapshot.currentPhase}` : "";
  const elapsed = snapshot.startedAtMs === undefined ? "" : ` · ⏱ ${fmtElapsed(Date.now() - snapshot.startedAtMs)}`;
  return `◆ ${snapshot.name}: ${done}/${total} done${running ? `, ${running} running` : ""}${
    errs ? `, ${errs} err` : ""
  }${phase}${elapsed}`;
}

/**
 * Subscribe to a running run's events and stream live progress to the status bar,
 * printing the final snapshot when it finishes. Non-blocking: returns true if the
 * run was active and is now being watched, false otherwise. Listeners clean up on
 * completion so nothing leaks.
 */
function watchRun(manager: WorkflowManager, pi: ExtensionAPI, ctx: ExtensionCommandContext, id: string): boolean {
  const active = manager.getRun(id);
  if (active?.status !== "running") return false;

  const key = `wf:${id}`;
  const update = () => {
    const run = manager.getRun(id);
    if (run) ctx.ui.setStatus(key, oneLineProgress(run.snapshot));
  };
  const onEvent = (e: { runId?: string }) => {
    if (!e || e.runId === id) update();
  };
  let settled = false;
  // Elapsed time advances between progress events, so the watcher refreshes
  // its status line once a second while the run is live.
  const ticker = setInterval(update, 1000);
  (ticker as { unref?: () => void }).unref?.();
  const progressEvents = ["agentStart", "agentEnd", "phase", "log", "tokenUsage"];
  const finalEvents = ["complete", "error", "stopped", "paused", "deleted"];
  const finish = (e: { runId?: string }) => {
    if (e && e.runId !== id) return;
    if (settled) return;
    settled = true;
    clearInterval(ticker);
    for (const ev of progressEvents) manager.off(ev, onEvent);
    for (const ev of finalEvents) manager.off(ev, finish);
    try {
      ctx.ui.setStatus(key, undefined);
      const run = manager.getRun(id);
      if (run) {
        pi.sendMessage({
          customType: "workflows",
          content: renderWorkflowText(recomputeWorkflowSnapshot(run.snapshot), run.status),
          display: true,
        });
      }
    } catch {
      // Listeners are already removed; a stale-ctx/UI failure is not actionable.
    }
  };
  for (const ev of progressEvents) manager.on(ev, onEvent);
  for (const ev of finalEvents) manager.on(ev, finish);
  update();
  return true;
}

function renderPersistedStatus(run: PersistedRunState): string {
  const lines = [`${STATUS_ICON[run.status] ?? "?"} ${run.workflowName} (${run.runId}) — ${run.status}`];
  if (run.currentPhase) lines.push(`  phase: ${run.currentPhase}`);
  for (const agent of run.agents) {
    const icon =
      agent.status === "done" ? "✓" : agent.status === "error" ? "✗" : agent.status === "running" ? "◆" : "·";
    lines.push(`  ${icon} ${agent.label}`);
  }
  const tokenSegment = fmtTokenSegment(tokenFigures(run.tokenUsage), fmtFull);
  if (tokenSegment) lines.push(`  tokens: ${tokenSegment}`);
  if (run.durationMs) lines.push(`  duration: ${(run.durationMs / 1000).toFixed(1)}s`);
  return lines.join("\n");
}

export interface WorkflowCommandOptions {
  /** Saved-workflow storage, enabling `/workflows save`. */
  storage?: WorkflowStorage;
  /** Live storage accessor when the extension may replace storage after session_start. */
  getStorage?: () => WorkflowStorage | undefined;
  /** Working directory for saved workflows registered via `save`. */
  cwd?: string;
  /** Live cwd accessor. */
  getCwd?: () => string;
  /** Live manager accessor; preferred over a closed-over manager. */
  getManager?: () => WorkflowManager;
  /** Standing effort mode; `/workflows run` uses it when no per-run modifier is given. */
  effort?: EffortState;
}

/** Register the `/workflows` command against the shared manager. Idempotent. */
export function registerWorkflowCommands(
  pi: ExtensionAPI,
  manager: WorkflowManager | (() => WorkflowManager),
  opts: WorkflowCommandOptions = {},
): void {
  // Prefer opts.getManager when provided; otherwise accept a getter (or value)
  // as the second argument. Both forms are supported so embedders can pass
  // either a live accessor bag or a bare manager.
  const getManager = opts.getManager ?? (typeof manager === "function" ? manager : () => manager);
  const getCwd = () => opts.getCwd?.() ?? opts.cwd ?? process.cwd();
  const getStorage = () => opts.getStorage?.() ?? opts.storage;
  try {
    const taken = (pi.getCommands?.() ?? []).some((c: { name: string }) => c.name === "workflows");
    if (taken) return;
  } catch {
    // getCommands may be unavailable in some hosts; fall through and try to register.
  }

  pi.registerCommand("workflows", {
    description:
      "Manage workflow runs — no args (opens navigator) | run [off|high|ultra] <prompt> | status/stop/pause/resume <id> | rm <id> | save <name> [runId]",
    async handler(args: string, ctx: ExtensionCommandContext) {
      const manager = getManager();
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "list").toLowerCase();
      const id = parts[1];
      const print = (text: string) => pi.sendMessage({ customType: "workflows", content: text, display: true });

      switch (sub) {
        case "run": {
          const rest = args
            .trim()
            .slice(parts[0]?.length ?? 0)
            .trim();
          const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
          const first = match?.[1]?.toLowerCase();
          const modifier = first === "off" || first === "high" || first === "ultra" ? first : undefined;
          const prompt = modifier ? (match?.[2] ?? "").trim() : rest;
          if (!prompt) {
            ctx.ui.notify(RUN_USAGE, "warning");
            return;
          }

          // Best-effort: ensure the workflow tool is active (session_start usually has).
          // Add-only so this does not interfere with the keyword hook's save/restore state.
          try {
            const active = pi.getActiveTools?.() ?? [];
            if (!active.includes(WORKFLOW_TOOL_NAME)) pi.setActiveTools?.([...active, WORKFLOW_TOOL_NAME]);
          } catch {
            // ignore — the forced directive is the real forcing primitive
          }

          const level = modifier ?? opts.effort?.level ?? "off";
          const extra = effortDirective(level);
          ctx.ui.notify(`Running workflow: ${prompt.slice(0, 60)}${prompt.length > 60 ? "…" : ""}`, "info");
          // Prefer the normal user-message path when idle: the prompt becomes
          // the real session title, while before_agent_start restores the
          // visible workflow-run chat message carrying the explicit instruction.
          if (typeof ctx.isIdle === "function" && ctx.isIdle() && typeof pi.sendUserMessage === "function") {
            const cancelForcedArm = armForcedWorkflowTurn(pi, prompt, buildForcedWorkflowPrompt(prompt, extra));
            try {
              await pi.sendUserMessage(prompt, { deliverAs: "followUp", expandPromptTemplates: false });
            } catch {
              cancelForcedArm();
              ctx.ui.notify("Could not start the workflow turn.", "error");
            }
            return;
          }
          // Busy turns skip before_agent_start on newer hosts, and older hosts
          // lack sendUserMessage. Keep the custom message self-contained there.
          const armed = buildForcedWorkflowPrompt(prompt, extra);
          try {
            await pi.sendMessage(
              { customType: "workflow-run", content: armed, display: true },
              { triggerTurn: true, deliverAs: "followUp" },
            );
          } catch {
            ctx.ui.notify("Could not start the workflow turn.", "error");
          }
          return;
        }
        case "ui":
        case "list": {
          // Interactive navigator only in the TUI — it is a ui.custom()
          // component, which no-ops in RPC hosts even though ctx.hasUI is true
          // there (dialogs and notifications work over the RPC extension-UI
          // protocol; custom components do not). Everything else, including
          // an explicit `list`, gets the plain-text run list.
          const wantsNavigator = sub !== "list" || parts.length === 0;
          if (wantsNavigator && ctx.mode === "tui") {
            await openWorkflowNavigator(pi, manager, ctx.ui, {
              storage: getStorage(),
              cwd: getCwd(),
              getStorage,
              getCwd,
              getManager,
            });
            return;
          }
          const runs = manager.listRuns();
          if (!runs.length) {
            await print("No workflow runs yet. Start one with a background workflow (background: true).");
            return;
          }
          await print(["Workflow runs:", ...runs.map(summarizeRun), "", USAGE].join("\n"));
          return;
        }
        case "watch":
        case "status": {
          if (!id) {
            ctx.ui.notify(USAGE, "warning");
            return;
          }
          // A running run streams live progress to the status bar and prints the
          // final snapshot when it finishes — no need to re-run the command.
          if (watchRun(manager, pi, ctx, id)) {
            ctx.ui.notify(
              ctx.mode === "tui"
                ? `Watching ${id} — live progress in the status bar; result prints when it finishes.`
                : `Watching ${id} — the final status prints here when it finishes.`,
              "info",
            );
            return;
          }
          const live = manager.getSnapshot(id);
          if (live) {
            const status = manager.getRun(id)?.status ?? "running";
            const preview = resumePreview(manager.getPersistence?.().load(id) ?? undefined);
            await print(
              [renderWorkflowText(recomputeWorkflowSnapshot(live), status), preview].filter(Boolean).join("\n"),
            );
            return;
          }
          const run = manager.listRuns().find((r) => r.runId === id);
          if (!run) {
            ctx.ui.notify(`No workflow run "${id}"`, "error");
            return;
          }
          await print([renderPersistedStatus(run), resumePreview(run)].filter(Boolean).join("\n"));
          return;
        }
        case "stop": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          ctx.ui.notify(
            manager.stop(id) ? `Stopped ${id}` : `Cannot stop ${id} (not running)`,
            manager.getRun(id) ? "info" : "warning",
          );
          return;
        }
        case "pause": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          ctx.ui.notify(manager.pause(id) ? `Paused ${id}` : `Cannot pause ${id} (not running)`, "info");
          return;
        }
        case "resume": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          const mode = sanitizeResumeMode(parts[2]);
          if ((parts[2] && !mode) || parts.length > 3) {
            return ctx.ui.notify("Usage: /workflows resume <id> [prefix|replay-completed]", "warning");
          }
          const options = mode ? { resumeMode: mode } : undefined;
          const preview = resumePreview(manager.getPersistence?.().load(id) ?? undefined, options);
          if (preview) ctx.ui.notify(preview, "info");
          const ok = await manager.resume(id, options);
          ctx.ui.notify(ok ? `Resumed ${id}` : `Resume not available for ${id} yet`, ok ? "info" : "warning");
          return;
        }
        case "rm": {
          if (!id) return ctx.ui.notify(USAGE, "warning");
          if (manager.deleteRun(id)) {
            ctx.ui.notify(`Removed ${id}`, "info");
            return;
          }
          // Distinguish a lease refusal from "no such run" (audit2 #16 r1
          // MINOR 2): the run may exist but be leased by a live process
          // (resumed/running in another session) — saying "No run" would lie
          // while that process burns tokens.
          const known = manager.getRun(id) ?? manager.getPersistence?.().load(id);
          ctx.ui.notify(
            known ? `Cannot remove ${id}: it is active in another live session` : `No run ${id}`,
            known ? "warning" : "info",
          );
          return;
        }
        case "save": {
          const name = id;
          if (!name) return ctx.ui.notify("Usage: /workflows save <name> [runId]", "warning");
          const storage = getStorage();
          if (!storage) return ctx.ui.notify("Saving is not available (no storage configured)", "error");
          const availability = savedWorkflowCommandAvailability(pi, name);
          if (!availability.ok) {
            ctx.ui.notify(availability.message, "warning");
            return;
          }
          const runs = manager.listRuns();
          const runIdArg = parts[2];
          // Pick the named run, else the most recent run that still has its script.
          const run = runIdArg ? runs.find((r) => r.runId === runIdArg) : runs.find((r) => r.script);
          if (!run?.script) {
            ctx.ui.notify(runIdArg ? `No run ${runIdArg} with a script` : "No saved run to save", "error");
            return;
          }
          let saved: ReturnType<WorkflowStorage["save"]>;
          try {
            saved = storage.save({
              name,
              description: run.workflowName,
              script: run.script,
              location: "project",
            });
          } catch (error) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
            return;
          }
          const registration = registerSavedWorkflow(
            pi,
            getCwd,
            saved,
            getManager,
            // Always re-resolve storage at invocation — do not close over the
            // instance from this save call, or a later project switch leaves
            // the loader pointed at the source project's store.
            () => getStorage()?.load(name) != null,
            () => getStorage()?.load(name) ?? null,
          );
          // Surface a refused registration (audit2 #35): the file persisted,
          // but a host/extension-owned name never becomes a slash command —
          // reporting plain success would silently mislead.
          if (registration.ok) {
            ctx.ui.notify(`Saved /${name} (from ${run.runId})`, "info");
          } else {
            ctx.ui.notify(
              `Saved "${name}" to the library, but it cannot be registered as a slash command: ${registration.message}`,
              "warning",
            );
          }
          return;
        }
        default:
          ctx.ui.notify(`Unknown subcommand "${sub}". ${USAGE}`, "warning");
      }
    },
  });
}
