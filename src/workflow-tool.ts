import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { BUILTIN_WORKFLOW_NAMES, resolveWorkflowInvocation } from "./builtin-workflows.js";
import { MAX_AGENTS_PER_RUN } from "./config.js";
import {
  createToolUpdateWorkflowDisplay,
  createWorkflowSnapshot,
  fmtCost,
  fmtFull,
  fmtTokenSegment,
  recomputeWorkflowSnapshot,
  renderWorkflowText,
  tokenFigures,
  type WorkflowSnapshot,
} from "./display.js";
import {
  formatInsufficientBalanceDetail,
  isProviderInsufficientBalance,
  WorkflowError,
  WorkflowErrorCode,
} from "./errors.js";
import { resumePreview } from "./resume-preview.js";
import { parseWorkflowScript, type WorkflowResumeMode, type WorkflowRunResult } from "./workflow.js";
import { WorkflowManager } from "./workflow-manager.js";
import { createWorkflowStorage, type WorkflowStorage } from "./workflow-saved.js";
import { loadWorkflowSettings } from "./workflow-settings.js";

/** The single always-on gate that authorizes workflow use without forcing it. */
export const WORKFLOW_GATE_GUIDELINE =
  "The `workflow` tool runs multi-agent orchestration — it fans decomposable work out across subagents, and fits tasks shaped like: repo-wide inspection, independent parallel research/checks, multi-perspective review, or fan-out/fan-in synthesis. ONLY call it when the user explicitly opts in — via the workflow trigger word, `/workflows run`, or their own words (e.g. 'run a workflow', 'fan this out', '并行审一遍'). For any other task — even one that would clearly benefit — do not call it; you may briefly offer it (with a rough cost) as an option instead.";

/**
 * What a codemode script receives when it calls the workflow tool (see the
 * outputSchema spread below): started/resumed runs deliver their result back
 * into the conversation later; only a synchronous (background: false) call
 * can include `result` and the run's aggregate `tokenUsage`.
 */
const workflowOutputSchema = Type.Object({
  runId: Type.String(),
  status: Type.Union([Type.Literal("started"), Type.Literal("resumed"), Type.Literal("completed")]),
  result: Type.Optional(Type.Unknown()),
  tokenUsage: Type.Optional(
    Type.Object({
      input: Type.Number(),
      output: Type.Number(),
      cacheRead: Type.Optional(Type.Number()),
      cacheWrite: Type.Optional(Type.Number()),
      total: Type.Number(),
      cost: Type.Number(),
      estimated: Type.Optional(Type.Boolean({ description: "True when any figures come from a character heuristic." })),
    }),
  ),
});

/**
 * Attach structuredContent outside the result literals: the floor pi types do
 * not declare the field (added upstream with outputSchema), so a literal
 * property would fail the excess-property check. The model-facing `content`
 * is untouched — only tool-chaining callers (codemode) read this.
 */
function withStructuredContent<T extends object>(result: T, structuredContent: unknown): T {
  return Object.assign(result, { structuredContent });
}

const workflowToolSchema = Type.Object({
  script: Type.Optional(
    Type.String({
      description: [
        "Raw JavaScript workflow script, with no Markdown fences. Required unless `name` is given.",
        "First statement: export const meta = { name: 'short_snake_case', description: 'non-empty description' }. Add phases: [{ title: 'Phase' }] only when the workflow has named phases, and declare only phases it will use. With multiple phases, call phase('Exact Title') before each phase's work or set `phase` in the agent options.",
        "Use `await workflow(savedName, childArgs)` to run a saved workflow inline; nesting is limited to one level and shares the parent run's concurrency, agent, and token limits.",
        "Optional quality helpers include verify(), judgePanel(), loopUntilDry(), and completenessCheck().",
        "Optional control helpers include retry() and gate(); budget exposes total, spent(), and remaining(), and phase('Name', { budget: N }) sets a phase token limit.",
        "The optional `agentType` option selects a named user or project definition that can bind tools, a model, and role instructions; use it only when its name and purpose are provided in context. Its bound model overrides `tier`; an explicit `model` overrides both.",
        "Use plain JavaScript only; imports, require(), filesystem modules, Date.now(), Math.random(), and new Date() are unavailable.",
        "Use phase('Name'), agent(prompt, opts), parallel(arrayOfFunctions), pipeline(items, ...stages), log(message), args, cwd, process.cwd(), and budget. The workflow must call agent() at least once.",
        "parallel() requires functions, not promises, and returns results in input order: await parallel(items.map(item => () => agent(...))).",
        "pipeline(items, ...stages) runs stages sequentially for each item while items proceed concurrently; each stage receives (previousValue, originalItem, index).",
      ].join(" "),
    }),
  ),
  name: Type.Optional(
    Type.String({
      description:
        "Run a saved or built-in workflow by name instead of `script`; its args go in `args`. " +
        `Built-ins: ${BUILTIN_WORKFLOW_NAMES.join(", ")} — see the workflow-patterns skill for each one's args. ` +
        "A same-named saved workflow wins. Not combinable with resumeFromRunId.",
    }),
  ),
  args: Type.Optional(
    // Must be an explicitly typed object schema, not Type.Any(). Type.Any()
    // compiles to a schema with no "type" keyword at all (just
    // `{ description }`), and at least one MCP/tool-calling bridge observed
    // in the wild does not treat a typeless property as "accept any JSON
    // value" — it coerces/flattens it before the handler ever sees it, so
    // `args.scope` (etc.) arrives as `undefined` and every built-in pattern
    // that requires an args field fails validation regardless of what the
    // caller actually sent. Every built-in pattern's `args` is a JSON object
    // at the top level, so declaring `type: "object"` is lossless and fixes
    // the coercion. Type.Unsafe keeps the emitted schema minimal (no
    // `properties`/`additionalProperties` boilerplate — JSON Schema already
    // allows additional properties by default) to stay inside the
    // provider-visible tool definition's byte budget.
    Type.Unsafe<Record<string, unknown>>({
      type: "object",
      description: "Optional JSON value exposed to the workflow script as global `args`.",
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        "Run the workflow in the background. Default: true — the tool returns immediately with a run ID, the turn ends so the user isn't blocked, and the result is delivered back into the conversation when it finishes. Set to false only when you need the result inline in this same turn (the call will block until the workflow completes).",
    }),
  ),
  maxAgents: Type.Optional(
    Type.Number({
      description:
        "Agent cap (1000 default; safety). Count: verify=reviewers, judgePanel=entries×judges, completenessCheck=1. Retries add no slots. Lower for dynamic fan-out; large fan-outs need explicit user intent.",
    }),
  ),
  concurrency: Type.Optional(
    Type.Number({
      description:
        "Maximum concurrent agents for this run. Clamped to the runtime maximum. Use when provider/transport stability matters.",
    }),
  ),
  agentRetries: Type.Optional(
    Type.Number({
      description:
        "Retry attempts for recoverable agent failures such as timeout, connection failure, or empty assistant output. Default 0 unless configured.",
    }),
  ),
  agentTimeoutMs: Type.Optional(
    Type.Number({
      description:
        "Timeout per agent in milliseconds. Omit to use configured `defaultAgentTimeoutMs`; without one, there is no hard timeout. Set only when the user asks to bound time.",
    }),
  ),
  tokenBudget: Type.Optional(
    Type.Number({
      description:
        "Optional user-requested soft spend gate, not a planning target. Do not set `tokenBudget` unless the user explicitly supplies a cap or asks you to choose one; never infer or invent one from task size. If omitted, the configured `defaultTokenBudget` applies; without one, the run is unlimited. Reaching the gate blocks later `agent()` calls; concurrent in-flight work can overshoot.",
    }),
  ),
  resumeFromRunId: Type.Optional(
    Type.String({
      description: [
        "Resume a prior run (this ID) with an edited `script` instead of starting a new run.",
        "Unchanged agent() calls replay from that run's cache; the first changed/new call onward re-runs (see resumeMode).",
        "Calls match by position: keep earlier good calls identical and in order. Always background.",
      ].join(" "),
    }),
  ),
  resumeMode: Type.Optional(
    Type.Union([Type.Literal("prefix"), Type.Literal("replay-completed")], {
      description:
        "Replay policy with resumeFromRunId. prefix (default): the first changed/new/never-completed call onward re-runs. replay-completed: completed calls also replay across a never-completed gap when dispatched concurrently with it in one fan-out (paused fan-out); calls made after an await (workflow() children included) are sequential and still re-run — a workflow() call in the gap's own window keeps its child journal; a changed call still re-runs its suffix. The choice persists on the run: later resumes keep it unless overridden. Store/file-passed results are not hash-checked and can replay stale across a gap.",
    }),
  ),
});

export type WorkflowToolInput = {
  script?: string;
  name?: string;
  args?: Record<string, unknown>;
  background?: boolean;
  maxAgents?: number;
  concurrency?: number;
  agentRetries?: number;
  agentTimeoutMs?: number;
  tokenBudget?: number;
  resumeFromRunId?: string;
  resumeMode?: WorkflowResumeMode;
};

export interface WorkflowToolOptions {
  cwd?: string;
  concurrency?: number;
  /** Shared manager so background runs are reachable from the `/workflows` command. */
  manager?: WorkflowManager;
  /**
   * Live manager accessor. Prefer this over a closed-over `manager` when the
   * extension may replace the manager after session_start (cross-project resume).
   * Falls back to `manager` / a freshly constructed default.
   */
  getManager?: () => WorkflowManager;
  /** Shared saved-workflow storage. */
  storage?: WorkflowStorage;
  /** Live storage accessor; same rationale as getManager. */
  getStorage?: () => WorkflowStorage;
  /** Live project cwd for name-resolution / settings. */
  getCwd?: () => string;
  /** Default per-agent timeout for runs created by this tool. null means no hard timeout. */
  defaultAgentTimeoutMs?: number | null;
  /** Default max concurrent agents when no tool-level concurrency is passed. */
  defaultConcurrency?: number;
  /** Default retry attempts after recoverable agent failures. */
  defaultAgentRetries?: number;
}

export function createWorkflowTool(options: WorkflowToolOptions = {}): ToolDefinition<typeof workflowToolSchema, any> {
  const fallbackCwd = options.cwd ?? process.cwd();
  const fallbackStorage = options.storage ?? createWorkflowStorage(fallbackCwd);
  const defaults = resolveWorkflowToolDefaults(options, fallbackCwd);
  // Lazy (audit2 #38): WorkflowManager's constructor scans — and on stale-run
  // recovery, REWRITES — the cwd's run store. Callers that only need the
  // tool's schema/description (context measurement, release gate) must not
  // touch the developer's real global store as a side effect.
  let fallbackManager: WorkflowManager | undefined;
  const getManager = () => {
    const provided = options.getManager?.() ?? options.manager;
    if (provided) return provided;
    if (!fallbackManager) {
      fallbackManager = new WorkflowManager({
        // Bind to the factory-time cwd, not a re-read of process.cwd() at
        // execute time (r1 NIT: split-brain with fallbackStorage).
        cwd: options.cwd ?? fallbackCwd,
        concurrency: defaults.concurrency,
        loadSavedWorkflow: (name: string) => fallbackStorage.load(name)?.script,
        defaultAgentTimeoutMs: defaults.agentTimeoutMs,
        defaultAgentRetries: defaults.agentRetries,
      });
    }
    return fallbackManager;
  };
  const getStorage = () => options.getStorage?.() ?? fallbackStorage;
  const getCwd = () => options.getCwd?.() ?? fallbackCwd;

  return defineTool({
    name: "workflow",
    label: "Workflow",
    description:
      "Run a JavaScript workflow that delegates work to subagents with agent(), optionally composing calls with parallel() and pipeline().",
    promptSnippet:
      "Delegate substantive independent or staged work to subagents with a JavaScript workflow, optionally composing agent calls with parallel(), pipeline(), or both",
    get promptGuidelines() {
      return [WORKFLOW_GATE_GUIDELINE];
    },
    parameters: workflowToolSchema,
    // Codemode (pi >= 0.99, including the 1.x line) resolves a called tool to
    // its structuredContent when the declaration carries an outputSchema;
    // tools without one resolve to prose text. The provider-visible
    // declaration picks only name/description/parameters, so this costs no
    // prompt bytes, and hosts without the feature ignore the field. The floor
    // pi types predate it — spread bypasses the excess-property check.
    ...{ outputSchema: workflowOutputSchema },
    prepareArguments(args) {
      return normalizeWorkflowToolArgs(args);
    },
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const manager = getManager();
      const storage = getStorage();
      const cwd = getCwd();
      // `name` resolves through the same registry the built-in slash commands
      // and saved-workflow commands use (see builtin-workflows.ts /
      // workflow-saved.ts): a project/user saved workflow of that name wins on
      // a collision, else one of the 5 curated built-in patterns. This lets the
      // model reach a curated pattern by name instead of having to author an
      // equivalent script from scratch (and, for patterns that need it, the
      // right exec context — e.g. deep-research's web tools — travels with it).
      let invocationTools: ToolDefinition[] | undefined;
      let invocationToolset: string | undefined;
      let script: string;
      if (params.name) {
        if (params.resumeFromRunId) {
          throw new Error(
            "workflow: `name` cannot be combined with `resumeFromRunId` — resume with an edited `script` instead.",
          );
        }
        const resolved = resolveWorkflowInvocation(params.name, params.args, { storage, cwd });
        if (!resolved) {
          throw new Error(
            `workflow: no saved or built-in workflow named "${params.name}". Built-in names: ${BUILTIN_WORKFLOW_NAMES.join(", ")}.`,
          );
        }
        script = normalizeWorkflowScript(resolved.script);
        invocationTools = resolved.tools;
        invocationToolset = resolved.toolset;
      } else {
        if (!params.script) throw new Error("workflow requires either `script` or `name`");
        script = normalizeWorkflowScript(params.script);
      }
      const parsed = parseWorkflowScript(script);

      // Iteration / cached-prefix reuse: resume a prior run with THIS (edited)
      // script instead of creating a brand-new run. Unchanged agent() calls
      // replay from the prior run's journal; the first edited/new call and
      // everything after it re-run live. Always background (the resumed run is
      // detached and its result is delivered back into the conversation).
      if (params.resumeMode !== undefined && !params.resumeFromRunId) {
        throw new Error("workflow: `resumeMode` only applies together with `resumeFromRunId`.");
      }
      if (params.resumeFromRunId) {
        const runId = params.resumeFromRunId;
        const resumeOptions = {
          script,
          args: params.args,
          // Explicit raise only — resume keeps the start-time cap unless the
          // caller passes a higher maxAgents (see WorkflowManager.resume, #146).
          maxAgents: params.maxAgents,
          resumeMode: params.resumeMode,
        };
        const estimate = resumePreview(manager.getPersistence?.().load(runId) ?? undefined, resumeOptions);
        if (estimate) onUpdate?.({ content: [{ type: "text", text: estimate }], details: { runId } });
        const resumed = await manager.resume(runId, resumeOptions);
        if (!resumed) {
          throw new Error(resumeFailureText(manager, runId, params.maxAgents));
        }
        return withStructuredContent(
          {
            content: [
              {
                type: "text",
                // The EFFECTIVE policy decides the replay description: an omitted
                // resumeMode falls back to the run's persisted mode (see
                // WorkflowManager.resume), so params.resumeMode alone can
                // misdescribe what the resumed run will actually do.
                text: [
                  resumedText(parsed.meta.name, runId, manager.getRun(runId)?.resumeMode ?? params.resumeMode),
                  estimate,
                ]
                  .filter(Boolean)
                  .join("\n"),
              },
            ],
            details: { runId, background: true, resumedFrom: runId },
          },
          { runId, status: "resumed" },
        );
      }

      // checkpoint() reaches the human only on a UI-bearing foreground run; a
      // background run is detached, so checkpoint() falls back to its headless
      // default. Map a checkpoint to ctx.ui.confirm (a yes/no gate) when available.
      const uiCtx = ctx as
        | { hasUI?: boolean; ui?: { confirm?(title: string, message: string): Promise<boolean> } }
        | undefined;
      const uiConfirm = uiCtx?.hasUI ? uiCtx.ui?.confirm : undefined;
      const confirm = uiConfirm
        ? (promptText: string) => uiConfirm.call(uiCtx?.ui, "Workflow checkpoint", promptText)
        : undefined;

      // Background execution is the default: return immediately so the turn ends
      // and the user isn't blocked. The result is delivered back into the
      // conversation when the run finishes (see installResultDelivery). Only an
      // explicit `background: false` blocks for the result inline.
      if (params.background ?? true) {
        const { runId } = manager.startInBackground(script, params.args, {
          maxAgents: params.maxAgents,
          concurrency: params.concurrency,
          agentRetries: params.agentRetries,
          agentTimeoutMs: params.agentTimeoutMs,
          tokenBudget: params.tokenBudget,
          tools: invocationTools,
          toolset: invocationToolset,
        });
        return withStructuredContent(
          {
            content: [{ type: "text", text: backgroundStartedText(parsed.meta.name, runId) }],
            details: { runId, background: true },
          },
          { runId, status: "started" },
        );
      }

      // Synchronous execution (blocking) — but routed through the manager so the
      // run shows up live in the /workflows navigator and the task panel while it
      // runs, then stays in history afterwards. We still block on the result and
      // return it inline, so the model gets the full output in the same turn.
      let snapshot: WorkflowSnapshot = createWorkflowSnapshot(parsed.meta);
      const display = createToolUpdateWorkflowDisplay(onUpdate, undefined, {
        key: "workflow",
        streamToolUpdates: true,
        maxAgents: 4,
        showResultPreviews: false,
      });

      // Coalesced progress rendering state (see onProgress below).
      let latestProgress: WorkflowSnapshot | undefined;
      let progressRenderTimer: ReturnType<typeof setTimeout> | undefined;
      const flushProgress = () => {
        if (progressRenderTimer) {
          clearTimeout(progressRenderTimer);
          progressRenderTimer = undefined;
          if (latestProgress) {
            snapshot = recomputeWorkflowSnapshot(latestProgress);
            display.update(snapshot); // the last frame must not be 100ms stale
          }
        }
      };

      let result: WorkflowRunResult;
      try {
        result = await manager.runSync(script, params.args, {
          maxAgents: params.maxAgents,
          concurrency: params.concurrency,
          agentRetries: params.agentRetries,
          agentTimeoutMs: params.agentTimeoutMs,
          tokenBudget: params.tokenBudget,
          tools: invocationTools,
          toolset: invocationToolset,
          confirm,
          externalSignal: signal,
          onProgress(live) {
            // Trailing-edge coalescing (audit2 #24): with many concurrent
            // agents, progress events fire hundreds of times per second and a
            // full recompute+render each time stalls the host event loop.
            latestProgress = live;
            if (!progressRenderTimer) {
              progressRenderTimer = setTimeout(() => {
                progressRenderTimer = undefined;
                if (latestProgress) {
                  snapshot = recomputeWorkflowSnapshot(latestProgress);
                  display.update(snapshot);
                }
              }, 100);
            }
          },
        });
      } catch (error) {
        flushProgress();
        if (signal?.aborted || (error instanceof WorkflowError && error.code === WorkflowErrorCode.WORKFLOW_ABORTED)) {
          for (const agent of snapshot.agents) {
            if (agent.status === "running") {
              agent.status = "skipped";
              agent.error = "aborted";
            }
          }
          snapshot = recomputeWorkflowSnapshot(snapshot);
          display.complete(snapshot);
          throw new Error("Workflow was aborted");
        }
        if (isProviderInsufficientBalance(error)) {
          const where = error.model ? ` on ${error.model}` : "";
          const detail = formatInsufficientBalanceDetail({ message: error.message, remedy: error.remedy });
          throw new WorkflowError(
            `Workflow paused (insufficient balance${where}): ${detail}. Auto-resume is disabled — top up your provider balance before retrying or resuming.`,
            error.code,
            {
              recoverable: false,
              agentLabel: error.agentLabel,
              details: error.details,
              model: error.model,
              remedy: error.remedy,
            },
          );
        }
        throw error;
      }

      flushProgress(); // no stray timer may survive ANY exit, incl. this throw
      if (result.agentCount === 0) {
        throw new Error(
          "workflow scripts must call agent() at least once; this workflow declared phases but did not run any subagents",
        );
      }

      flushProgress();
      snapshot.result = result.result;
      snapshot.durationMs = result.durationMs;
      snapshot = recomputeWorkflowSnapshot(snapshot);
      display.complete(snapshot);

      // Format token usage (include cost when the provider reports it)
      const tokenSegment = fmtTokenSegment(tokenFigures(result.tokenUsage), fmtFull);
      const tokenInfo = tokenSegment
        ? `\n\nToken usage: ${tokenSegment}${result.tokenUsage?.cost ? ` (${fmtCost(result.tokenUsage.cost)})` : ""}`
        : "";

      const formattedResult =
        result.result !== undefined ? `\n\`\`\`json\n${JSON.stringify(result.result, null, 2)}\n\`\`\`` : "";

      const warningInfo = result.warnings?.length ? `\n\n${result.warnings.join("\n\n")}` : "";
      const tokenUsage: Static<typeof workflowOutputSchema>["tokenUsage"] = result.tokenUsage;

      return withStructuredContent(
        {
          content: [
            {
              type: "text",
              text: `Workflow **${result.meta.name}** completed with **${result.agentCount}** agent(s).${tokenInfo}\n\n## Result${formattedResult}${warningInfo}\n\n${reviseHint(result.runId)}`,
            },
          ],
          details: {
            ...snapshot,
            meta: result.meta,
            phases: result.phases,
            logs: result.logs,
            result: result.result,
            warnings: result.warnings,
            durationMs: result.durationMs,
            tokenUsage: result.tokenUsage,
            runId: result.runId,
          },
        },
        {
          runId: result.runId,
          status: "completed",
          ...(result.result === undefined ? {} : { result: result.result }),
          ...(tokenUsage === undefined ? {} : { tokenUsage }),
        },
      );
    },
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("workflow")), 0, 0);
    },
    renderResult(result, { isPartial }, theme) {
      const snapshot = result.details as (WorkflowSnapshot & { warnings?: string[] }) | undefined;
      if (snapshot?.name) {
        // Completion diagnostics (e.g. every agent's error in an all-failed fleet)
        // exist only on the finished result; the agent tree alone shows just a count.
        const warnings = !isPartial && snapshot.warnings?.length ? `\n\n${snapshot.warnings.join("\n\n")}` : "";
        return new Text(`${renderWorkflowText(snapshot, !isPartial)}${warnings}`, 0, 0);
      }
      // Fallback: strip markdown syntax so the TUI doesn't display raw asterisks/hashes.
      // The `content` field is for the LLM (where markdown is preserved), but the TUI
      // renderer (Text component) shows text literally — so we strip markdown here.
      const text = result.content?.[0];
      const raw = text?.type === "text" ? text.text : theme.fg("muted", "workflow");
      const clean = raw
        .replace(/\*\*/g, "")
        .replace(/```[a-z]*\n/g, "")
        .replace(/```/g, "")
        .replace(/^##+\s*/gm, "")
        .trim();
      return new Text(clean || theme.fg("muted", "workflow"), 0, 0);
    },
  });
}

function resolveWorkflowToolDefaults(
  options: WorkflowToolOptions,
  cwd: string,
): { agentTimeoutMs: number | null; concurrency?: number; agentRetries: number } {
  const settings = loadWorkflowSettings({ cwd });
  return {
    agentTimeoutMs:
      options.defaultAgentTimeoutMs !== undefined
        ? options.defaultAgentTimeoutMs
        : (settings.defaultAgentTimeoutMs ?? null),
    concurrency: options.defaultConcurrency ?? options.concurrency ?? settings.defaultConcurrency,
    agentRetries: options.defaultAgentRetries ?? settings.defaultAgentRetries ?? 0,
  };
}

/**
 * The tool result returned when a workflow starts in the background. It both
 * informs the model and tells it to reassure the user: the run continues on its
 * own and the conversation will resume automatically when it finishes, so the
 * user can just wait here (or go do something else).
 */
export function backgroundStartedText(name: string, runId: string): string {
  return [
    `Workflow "${name}" started in the background.`,
    `Run ID: ${runId}`,
    "It keeps running on its own. When it finishes, the result is delivered back",
    "here and the conversation continues automatically — the user does not need to",
    "do anything. Tell the user they can simply wait here for it to finish (it will",
    "resume the conversation by itself), or keep chatting / working on other things",
    "in the meantime; either way the result will come back to this conversation.",
    `They can also track or cancel it with /workflows status ${runId} or /workflows stop ${runId}.`,
    reviseHint(runId),
  ].join("\n");
}

/**
 * One-line hint telling the model it can iterate on a finished/running run by
 * resuming it with an edited script instead of re-running the whole workflow.
 * Unchanged agent() calls replay from the journal (cache); only edited/new ones
 * re-run. Omitted when there is no runId to reference.
 */
export function reviseHint(runId: string | undefined): string {
  if (!runId) return "";
  return `To revise without re-running everything: re-call workflow with resumeFromRunId="${runId}" and an edited script — the unchanged completed prefix replays from cache. The first changed or unfinished call and its suffix run again by default. For a run paused inside a fan-out, add resumeMode="replay-completed" to also replay completed fan-out siblings across the never-completed gap.`;
}

/**
 * The tool result returned when the model resumes a run with an edited script.
 * The resumed run is always background, so its result is delivered back later.
 * The replay lines describe the policy actually chosen via resumeMode.
 */
export function resumedText(name: string, runId: string, resumeMode?: WorkflowResumeMode): string {
  const replay =
    resumeMode === "replay-completed"
      ? [
          "Unchanged completed agent() calls replay from that run's journal (cache) — including",
          "completed fan-out siblings across a never-completed gap; the gap still re-runs its",
          "sequential downstream (calls after an await — workflow() children included, though",
          "one dispatched in the gap's own window replays with its child journal), and the",
          "first edited call — and everything after it — re-runs live.",
        ]
      : [
          "Unchanged agent() calls replay from that run's journal (cache); the first",
          "changed, new, or never-completed agent() call — and everything after it — re-runs live.",
        ];
  return [
    `Workflow "${name}" resumed from run ${runId} with your edited script.`,
    ...replay,
    "It runs in the background; the result is delivered back here when it finishes,",
    "and the conversation continues automatically. The user can wait or keep working.",
    `Track or cancel it with /workflows status ${runId} or /workflows stop ${runId}.`,
  ].join("\n");
}

/**
 * Explain why a resumeFromRunId could not be resumed, so the model gets a clear
 * tool error instead of a silent failure. Inspects live + persisted state to
 * name the concrete reason (not found / running / completed / stopped).
 */
export function resumeFailureText(manager: WorkflowManager, runId: string, requestedMaxAgents?: number): string {
  const active = manager.getRun(runId);
  if (active?.status === "running") {
    return `Cannot resume workflow run "${runId}": it is still running. Wait for it to finish (or /workflows stop ${runId}) before resuming with an edited script.`;
  }
  const persisted = manager.getPersistence().load(runId);
  if (!persisted) {
    return `Cannot resume workflow run "${runId}": no run with that ID was found. Use the runId from a prior workflow result, or omit resumeFromRunId to start a new run.`;
  }
  if (persisted.status === "completed") {
    return `Cannot resume workflow run "${runId}": it already completed. Start a new run instead (omit resumeFromRunId).`;
  }
  if (persisted.status === "aborted" || active?.status === "aborted") {
    return `Cannot resume workflow run "${runId}": it was stopped/aborted and is not resumable. Start a new run instead (omit resumeFromRunId).`;
  }
  if (!persisted.script) {
    return `Cannot resume workflow run "${runId}": it has no persisted script to resume. Start a new run instead (omit resumeFromRunId).`;
  }
  if (typeof requestedMaxAgents === "number" && Number.isFinite(requestedMaxAgents)) {
    const effectivePrior = persisted.maxAgents ?? MAX_AGENTS_PER_RUN;
    if (Math.floor(requestedMaxAgents) <= effectivePrior) {
      return `Cannot resume workflow run "${runId}": cannot lower or keep maxAgents at ${effectivePrior}; pass maxAgents > ${effectivePrior}.`;
    }
  }
  return `Cannot resume workflow run "${runId}": it is not currently resumable (it may be busy under another process). Try again shortly, or start a new run.`;
}

function normalizeWorkflowToolArgs(args: unknown): WorkflowToolInput {
  if (!args || typeof args !== "object")
    throw new Error("workflow requires an object argument with a `script` string or a `name`");
  const value = args as Record<string, unknown>;
  // `name` resolves a saved/built-in workflow at execute() time, so `script` is
  // optional here — but if `script` is present at all it must still be a
  // string (same requirement as the script-only path below), so a caller
  // passing a malformed `script` alongside `name` gets a clear error instead
  // of it being silently dropped.
  if (typeof value.name === "string" && value.name.trim()) {
    if (value.script !== undefined && typeof value.script !== "string") {
      throw new Error("workflow's `script` must be a string when provided alongside `name`");
    }
    return {
      ...value,
      name: value.name.trim(),
      script: typeof value.script === "string" ? normalizeWorkflowScript(value.script) : undefined,
    } as WorkflowToolInput;
  }
  if (typeof value.script !== "string") throw new Error("workflow requires either `script` or `name` to be a string");
  return { ...value, script: normalizeWorkflowScript(value.script) } as WorkflowToolInput;
}

function normalizeWorkflowScript(script: string): string {
  let text = script.trim();
  const fence = text.match(/^```(?:js|javascript)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) text = fence[1].trim();
  return text;
}
