<p align="center">
  <img src="https://raw.githubusercontent.com/QuintinShaw/pi-dynamic-workflows/main/assets/readme/hero.png" width="100%" alt="pi-dynamic-workflows turns one prompt into a routed, resumable, cross-checked fleet of Pi subagents">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@quintinshaw/pi-dynamic-workflows"><img src="https://img.shields.io/npm/v/@quintinshaw/pi-dynamic-workflows?color=cb3837&logo=npm" alt="npm version"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <a href="https://pi.dev"><img src="https://img.shields.io/badge/for-Pi-7c3aed" alt="Built for Pi"></a>
</p>

<p align="center">
  <a href="https://quintinshaw.github.io/pi-dynamic-workflows/">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@quintinshaw/pi-dynamic-workflows">npm</a> ·
  <a href="https://pi.dev/packages/@quintinshaw/pi-dynamic-workflows">Pi package</a>
</p>

Turn one request into a JavaScript orchestration script that fans work out across isolated subagents, routes each task to the right model, cross-checks the results, and returns one synthesized answer. Intermediate work stays in script variables instead of filling your chat context.

Built for **codebase-wide audits, multi-perspective review, large refactors, and source-checked research**—the jobs that are too broad for one agent and one context window.

![A real pi-dynamic-workflows run showing parallel agents and live progress](https://raw.githubusercontent.com/QuintinShaw/pi-dynamic-workflows/main/docs/media/demo.gif)

## Start in 30 seconds

```bash
pi install npm:@quintinshaw/pi-dynamic-workflows
```

Run `/reload` in Pi, then ask naturally:

```text
Run a workflow to audit every route under src/routes/ for missing auth checks.
```

Pi writes and starts the workflow in the background. A live panel tracks progress while you keep working, and the final result is delivered back into the conversation automatically.

Keyword triggering is on by default: use the bounded word **workflow** or **workflows** in an idle interactive editor submission to arm workflow mode — the assistant then handles a request by fanning it out across agents, but still answers plainly if you're only asking *about* workflows (the trigger authorizes the tool, it doesn't force it). The directive is injected only for that turn; the original user message stays clean, and the main session stays unnamed so Pi titles it from your actual prompt and keeps it white. Print/JSON/RPC inputs and queued steering/follow-up inputs do not keyword-arm. Or run `/workflows run <prompt>` explicitly. Identifier-like text and paths such as `myworkflow`, `workflow_name`, and `src/workflow-editor.ts` do not trigger. You can change the keyword with `/workflows-trigger set pi-workflow` or disable it with `/workflows-trigger off`.

## How it works

![A prompt becomes deterministic orchestration, parallel routed agents, verification, and one result](https://raw.githubusercontent.com/QuintinShaw/pi-dynamic-workflows/main/assets/readme/workflow.png)

1. **Orchestrate** — Pi writes a deterministic JavaScript workflow with `agent()`, `parallel()`, `pipeline()`, and `phase()`.
2. **Fan out** — fresh subagent sessions run concurrently, optionally on different models or isolated git worktrees.
3. **Verify and return** — the workflow cross-checks findings, journals completed work for resume, and delivers one result.

The orchestration itself is plain JavaScript:

```js
export const meta = {
  name: 'auth_audit',
  description: 'Find routes missing auth checks and verify the findings',
  phases: [{ title: 'Scan' }, { title: 'Review' }, { title: 'Verify' }],
}

phase('Scan')
const files = await agent('List every route file under src/routes/.', { tier: 'small' })

phase('Review')
const findings = await parallel(
  files.split('\n').filter(Boolean).map((file) =>
    () => agent(`Audit ${file} for missing auth checks.`, {
      tier: 'medium',
      isolation: 'worktree',
    }),
  ),
)

phase('Verify')
return await agent(
  'Synthesize and double-check these findings:\n' + findings.join('\n\n'),
  { tier: 'big' },
)
```

## Why use it

- **Real parallel orchestration** — fan out up to 16 concurrent and 1000 total subagents from one orchestration script.
- **Per-agent model routing** — use `small`, `medium`, or `big` tiers, or choose an exact provider/model and thinking level.
- **Resumable agent-failure pause** — off by default: a workflow host can pause after an agent's ordinary retries are exhausted, replay the unchanged completed prefix on same-run retry, and rerun sequential downstream work. Eligible same-window parallel siblings may replay with `replay-completed`; enabled connection failures retry automatically with capped backoff.
- **Journaled resume** — replay completed agents after interruption instead of spending their tokens again. Replay follows the longest-unchanged-prefix rule: the first call that never journaled (or whose script changed) and everything after it re-run live; pass `resumeMode: "replay-completed"` when resuming to also replay completed calls dispatched concurrently with a never-completed gap in the same fan-out (e.g. a `parallel()` fan-out paused mid-flight). The orchestrator can also resume with an **edited script** (`resumeFromRunId`): the first changed call and its suffix run again. Use `/workflows status <id>` to preview estimated reuse, live calls and completed tasks that may repeat. For independent parallel tasks, use `/workflows resume <id> replay-completed`.
- **Git worktree isolation** — parallel agents edit on separate branches with `isolation: "worktree"`. Kept by default for merge; pass `keepWorktree: false` to delete (tests).
- **Measured usage** — report real tokens and cost from each subagent session; add run, phase, or agent budgets only when you want them. When a provider session ends without reporting usage, the affected totals are heuristic character estimates and UI token surfaces render them with a `~` prefix (e.g. `~640 tok`) — never silently as metered figures. (Script-facing `budget.spent()/remaining()` are raw numbers and cannot carry the marker.)
- **Visible background runs** — track phases, agents, models, fresh/cache tokens, cost, and live tok/s from the progress panel or `/workflows` navigator.
- **Quality patterns** — compose `verify()`, `judgePanel()`, `loopUntilDry()`, and `completenessCheck()` instead of rebuilding review loops.
- **Reusable workflows** — save any run as a command and call saved workflows from other workflows.

## Supported workflow capabilities

The installed extension generates this compact index from its executable capability contract. Read the [workflow authoring guide](docs/workflow-authoring.md) or use the packaged `workflow-authoring` skill for constraints, lifecycle guidance, and adaptable examples; configured route and agent-type values remain environment-specific.

<!-- BEGIN GENERATED SUPPORTED WORKFLOW CAPABILITIES -->
| Name | Classification | Signature | Options and defaults |
| --- | --- | --- | --- |
| agent | runtime-global | `agent(prompt, options?) => Promise<string \| structured value \| null>` | `label`: string (optional; default: derived from phase and call count)<br>`phase`: string (optional; default: current phase)<br>`schema`: plain JSON Schema (optional)<br>`model`: string (optional)<br>`thinking`: "off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max" (optional)<br>`tier`: string (optional)<br>`isolation`: "worktree" \| false (optional)<br>`keepWorktree`: boolean (optional; default: true)<br>`cwd`: string (optional)<br>`thread`: string (optional)<br>`agentType`: string (optional)<br>`timeoutMs`: number \| null (optional; default: run timeout, finite ms in [1, 2^31-1]; null disables)<br>`retries`: number (optional; default: run retry count) |
| parallel | runtime-global | `parallel(thunks) => Promise<Array<unknown \| null>>` | — |
| pipeline | runtime-global | `pipeline(items, ...stages) => Promise<Array<unknown \| null>>` | — |
| workflow | runtime-global | `workflow(savedName, childArgs?) => Promise<unknown>` | — |
| verify | runtime-global | `verify(item: unknown, options?: { reviewers?: number; threshold?: number; lens?: string \| string[] }) => Promise<{ real: boolean; realCount: number; total: number; votes: Array<{ real: boolean; reason?: string }> }>` | `reviewers`: number (optional; default: 2)<br>`threshold`: number (optional; default: 0.5)<br>`lens`: string \| string[] (optional) |
| judgePanel | runtime-global | `judgePanel(attempts: unknown[], options?: { judges?: number; rubric?: string }) => Promise<{ index: number; attempt: unknown; score: number; judgments: Array<{ score: number; reason?: string }> } \| undefined>` | `judges`: number (optional; default: 3)<br>`rubric`: string (optional; default: "overall quality and correctness") |
| loopUntilDry | runtime-global | `loopUntilDry(options: { round: (roundIndex: number) => unknown[] \| Promise<unknown[]>; key?: (item: unknown) => string; consecutiveEmpty?: number; maxRounds?: number }) => Promise<unknown[]>` | `round`: (roundIndex: number) => unknown[] \| Promise<unknown[]> (required)<br>`key`: (item: unknown) => string (optional; default: JSON.stringify)<br>`consecutiveEmpty`: number (optional; default: 2)<br>`maxRounds`: number (optional; default: 50) |
| completenessCheck | runtime-global | `completenessCheck(taskArgs: unknown, results: unknown) => Promise<{ complete: boolean; missing?: string[] } \| null>` | — |
| retry | runtime-global | `retry(thunk: (attempt: number) => unknown \| Promise<unknown>, options?: { attempts?: number; until?: (result: unknown) => boolean }) => Promise<unknown>` | `attempts`: number (optional; default: 3)<br>`until`: (result: unknown) => boolean (optional; default: accept first result when omitted) |
| gate | runtime-global | `gate(thunk: (feedback: string \| undefined, attempt: number) => unknown \| Promise<unknown>, validator: (value: unknown) => { ok: boolean; feedback?: string } \| Promise<{ ok: boolean; feedback?: string }>, options?: { attempts?: number }) => Promise<{ ok: boolean; value: unknown; attempts: number }>` | `attempts`: number (optional; default: 3) |
| checkpoint | runtime-global | `checkpoint(prompt, options?) \| checkpoint({ kind, checkpointId, payload }) => Promise<unknown>` | `default`: unknown (optional; default: true when no UI and omitted)<br>`headless`: "default" \| "abort" (optional; default: "default")<br>`kind`: "confirm" \| "input" \| "select" (optional; default: "confirm")<br>`choices`: string[] (optional)<br>`timeoutMs`: number (optional) |
| log | runtime-global | `log(message) => void` | — |
| phase | runtime-global | `phase(title, options?) => void` | `budget`: number (optional) |
| args | runtime-global | `args: unknown` | — |
| cwd | runtime-global | `cwd: string` | — |
| process | runtime-global | `process: { cwd(): string }` | — |
| budget | runtime-global | `budget: { total, spent(), remaining() }` | — |
| script | workflow-tool-input | `script?: string` | — |
| name | workflow-tool-input | `name?: string` | — |
| args | workflow-tool-input | `args?: unknown` | — |
| background | workflow-tool-input | `background?: boolean = true` | — |
| maxAgents | workflow-tool-input | `maxAgents?: number = 1000` | — |
| concurrency | workflow-tool-input | `concurrency?: number` | — |
| agentRetries | workflow-tool-input | `agentRetries?: number = configured value or 0` | — |
| agentTimeoutMs | workflow-tool-input | `agentTimeoutMs?: number = configured default or unbounded` | — |
| tokenBudget | workflow-tool-input | `tokenBudget?: number = configured default or unlimited` | — |
| resumeFromRunId | workflow-tool-input | `resumeFromRunId?: string` | — |
| resumeMode | workflow-tool-input | `resumeMode?: "prefix" \| "replay-completed" = "prefix"` | — |
<!-- END GENERATED SUPPORTED WORKFLOW CAPABILITIES -->

## Built-in workflows

```text
/deep-research <question>   source-checked web research with citations
/adversarial-review <task>  findings challenged by skeptical reviewers
/multi-perspective "<topic>" [angle …]
                            independent angles followed by synthesis
/code-review [target]       7 parallel review angles plus verification
/codebase-audit <scope> "<check>" …
                            parallel checks followed by cross-validation
```

`/code-review` defaults to the current working diff. It also accepts a git range, a file, or a GitHub PR number:

```text
/code-review
/code-review HEAD~3..HEAD
/code-review src/foo.ts
/code-review 42
```

For an always-on exhaustive mode, use `/ultracode`; `/effort high` is the lighter standing option.

These same 5 patterns are also reachable by name without a slash command — Pi can recognize a decomposable request and run the matching curated pattern directly:

```text
Do a deep-research on whether Bun's test runner is production-ready.
```

is equivalent to `/deep-research "..."`. A saved workflow always wins over a built-in of the same name, on both the slash-command and natural-language paths — so saving your own `code-review` shadows the built-in one everywhere.

Pi's built-in slash-command names (such as `model`, `compact`, `trust`, and the interactive-only `debug`) and names already provided by another extension are reserved; save and rename report a conflict before changing the saved workflow library.

## Commands and run control

Pi can manage background runs directly with the `workflow_control` tool instead of asking you to type a command. It supports `list`, `status`, `pause`, `resume`, and `stop`; run-specific actions use the canonical run ID returned when the workflow starts. Status output includes the run state, current phase, agent counts, active labels, and recorded token total.

| Command | Purpose |
| --- | --- |
| `/workflows` | Open the interactive run navigator |
| `/workflows run [off\|high\|ultra] <prompt>` | Arm workflow mode for a prompt even when keyword triggering is off; the optional effort applies only to this run |
| `/workflows status <id>` | Watch a run and print its result when complete |
| `/workflows pause\|resume\|stop\|rm <id>` | Control a run; `resume` retries the same run in place |
| `/workflows save <name>` | Save the latest script as a reusable command |
| `/workflows-trigger off\|on\|status` | Control automatic keyword triggering |
| `/workflows-trigger set <word>\|reset` | Set or reset the trigger word |
| `/workflows-progress compact\|detailed\|status\|max <N>` | Live-panel detail level (and max agents shown per phase in detailed mode) |
| `/workflows-models` | Map model tiers and thinking levels |
| `/ultracode [off]` | Toggle exhaustive automatic workflows |
| `/effort off\|high\|ultra` | Set the standing orchestration effort |

`/workflows run` accepts an optional `off`, `high`, or `ultra` immediately after `run`, overriding the standing effort for that invocation only. It does not change `/effort`; `off` suppresses a standing directive. When idle, the command submits the clean prompt as a normal user message (so the main session title is the prompt, without the modifier or directive) and shows the explicit workflow instruction as a visible purple `workflow-run` chat message for that turn; a command queued while a turn is streaming keeps the self-contained `workflow-run` message path.

In the terminal navigator: `↑/↓` select · `PgUp/PgDn` page · `Home/End` jump · `/` filter runs by name, ID, or status and saved workflows by name or description · `enter/→` open · `esc/←` back. Filter text updates the visible list immediately; `enter` commits the draft filter. In filter-edit mode, `esc` cancels the draft and keeps the committed query; in browse mode, `esc` first clears an existing filter without closing the navigator, and only a second `esc` with no filter backs/closes normally. On a run, `p` pauses (press `p` again to confirm), `x` stops (press `x` again to confirm), `r` resumes the same run, `a` toggles automatic failure pause/retry, and `s` saves; these lifecycle controls remain bound to the run while viewing its phases, agents, or detail. Resume and failure details appear in the run list and header. In the runs view, `c` toggles child-agent session persistence for subsequent runs and resumes; the footer shows `c agent sessions:on|off`. On a saved workflow (including its detail view), `r` renames and `x` deletes (press `x` again to confirm). Rename `enter` commits and `esc` cancels; names cannot contain whitespace, controls, or path separators. `q` quits.

In [Pi Web](https://github.com/agegr/pi-web), `/workflows` opens a card beside the chat. Click a row or use `↑/↓` and `Enter` to explore runs, agents and saved workflows. Press `/` to filter and `Enter` to open the selected match. Run and saved-workflow shortcuts are available once the results arrive, including Resume, failure diagnostics, and the global Auto-resume toggle. Use the expandable sections for agent details. If the card cannot load, Pi Web shows the terminal navigator. The CLI keeps its terminal navigator. RPC returns a text list without sending a card claim.

In the terminal, agent details use a compact summary by default: completed agents show their final result, while active agents show the prompt and two latest history events. Press `enter` to open the full syntax-highlighted pager. In the pager, use `j/k` or `↑/↓` for lines, `PgUp/PgDn` for pages, `g/G` for the ends, and `t` to toggle live tail mode.

## Runtime reference

| Global | What it does |
| --- | --- |
| `agent(prompt, opts)` | Spawn an isolated subagent; optionally validate its result with JSON Schema |
| `parallel(thunks)` | Run `() => agent(...)` thunks concurrently and preserve input order |
| `pipeline(items, ...stages)` | Fan items through sequential stages |
| `phase(title, { budget? })` | Group work in the live view and optionally set a phase budget |
| `verify` / `judgePanel` | Cross-check a result or choose the best candidate |
| `loopUntilDry` / `completenessCheck` | Repeat discovery until no new findings remain |
| `workflow(name, args)` | Run a saved workflow inline |
| `checkpoint(prompt, opts)` | Add a journaled human-approval gate |
| `budget` | Inspect tokens spent and remaining (raw numbers; UI surfaces mark heuristic estimates with `~`) |

| Agent option | Description |
| --- | --- |
| `tier` | `small`, `medium`, or `big` model routing |
| `model` | Exact `provider/modelId` or `provider/modelId:thinking`; overrides `tier` |
| `agentType` | Named role, tool, and model definition |
| `isolation` | `"worktree"` for conflict-free parallel edits; `false` opts out of an agentType default |
| `keepWorktree` | Default `true` (kept for merge). `false` deletes after the call (test runs) |
| `schema` | JSON Schema for a validated structured result |
| `label` / `phase` | Display label and phase override |
| `timeoutMs` / `retries` | Optional per-agent timeout and recoverable-failure retries |

Host setting / SDK option (not an `agent()` call option): `providerMiddlewareExtensions: string[]` opts child sessions into trusted file extensions or supported Pi builtin extensions; default `[]`.
Builtin entries use `builtin:<name>`; currently only `builtin:codemode` is supported.

`agent()` resolves to plain text unless `schema` is set — a prompt that merely asks the model to "return JSON" does not change that, and reading a field off unparsed text fails silently (`undefined`, not an error), which can make a whole `parallel()` fleet look "successful" while every result is unusable. Parse and validate defensively when a schema isn't set, and flag what doesn't parse instead of dropping it:

```js
function parseOrFlag(text, requiredKeys) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  try {
    const value = JSON.parse(fence ? fence[1] : text);
    if (value && typeof value === "object" && requiredKeys.every((k) => k in value)) return { ok: true, value };
  } catch {
    // fall through
  }
  return { ok: false, raw: text };
}
```

Prefer `schema` (JSON Schema validation with bounded repair) over ad hoc parsing whenever the result's shape matters downstream.

The [full documentation](https://quintinshaw.github.io/pi-dynamic-workflows/) covers every option, structured output, determinism, saved workflows, and operational control.

<details>
<summary><strong>Model tiers and run controls</strong></summary>

Settings and model-tier paths below show the default workflow home; see [active workflow home](#active-workflow-home) for custom Pi profiles.

Model tiers live at `~/.pi/workflows/model-tiers.json`. A project file at `~/.pi/workflows/projects/<project>/model-tiers.json` overlays the global map (project keys win). They accept Pi CLI-style thinking suffixes:

```json
{
  "tiers": {
    "small": "openai-codex/gpt-5.4-mini:low",
    "medium": "openai-codex/gpt-5.4:medium",
    "big": "openai-codex/gpt-5.5:xhigh"
  }
}
```

Use `/workflows-models` to edit them interactively; it is cwd-aware and can save to the project or global file. A project save writes the resolved map, including keys currently inherited from global. Without a config, the extension ranks authenticated models by capability hints and assigns distinct models when possible.

Untagged `agent()` calls (no `model`, no `tier`, and no agentType/phase routing) use the configured `medium` tier, or the Pi settings default when no tiers are saved. Set `"inheritMainModel": true` in `~/.pi/workflows/settings.json` (or a project overlay) to instead have untagged agents inherit the orchestrating session's main model — the model in effect when the run starts; a mid-run `/model` switch applies to subsequent runs; when the session has no main model, legacy routing applies — with no tier config required. Explicit `model`/`tier` tags are unaffected, and an unavailable inherited model degrades to the settings default with a run-visible warning instead of throwing.

Omitted `tokenBudget` and `agentTimeoutMs` values use configured `defaultTokenBudget` and `defaultAgentTimeoutMs` settings; without them, runs are unlimited and have no hard per-agent timeout. Add per-run or per-agent values when you need explicit gates. `concurrency` is clamped to 16; `agentRetries` retries only recoverable failures. Programmatic runs can tune the retry pacing via `agentRetryBackoffMs?: (failedAttempt: number) => number` (default `min(250*2^(N-1), 2000)` ms; the retry holds its concurrency slot during the wait). Settings load in order (later wins): global `~/.pi/workflows/settings.json` → repo-local `<cwd>/.pi/workflows/settings.json` → the existing external project override `~/.pi/workflows/projects/<project>/settings.json`. Repo-local defaults can be version-controlled and shared as common repository configuration; external project overrides remain user-specific. `defaultTokenBudget` is a soft pre-call gate, and a project-level override of `null` cancels a global budget.

The global-only `"autoResumeAgentFailures"` setting defaults to `false` and cannot be overridden by repo-local or project settings. Press `a` in `/workflows` or set it in `~/.pi/workflows/settings.json` to toggle it. When enabled, an exhausted recoverable agent failure (including an empty response) pauses the run instead of silently passing `null` onward; terminal agent failures stay failed but retain a failure marker for manual retry. Pressing `r` or `/workflows resume <id>` starts a fresh retry cycle; an automatic retry passes the original prompt plus a bounded, sanitized local summary of the previous attempt (`<prior_attempt_summary>`), without changing the call's resume hash. With the setting enabled, connection failures recognized from structured transport diagnostics retry automatically up to five times with persisted jittered backoff (starting at 30 seconds and growing to a 6-hour cap). The attempt count and retry due time survive restarts; manual Resume starts a fresh cycle, while other failures need manual Resume. When off (the default), exhausted recoverable failures keep the legacy `null` behavior and no automatic connection retries are scheduled. Usage-limit auto-resume is configured and tracked separately.

Child sessions intentionally disable host extensions to avoid per-child factory churn and recursive orchestration.
Some providers require extension request/auth hooks in addition to a shared model registry.
To opt in, set `"providerMiddlewareExtensions": ["example-provider-adapter"]` in `~/.pi/workflows/settings.json`, also available on `WorkflowAgent`, `runWorkflow`, and `WorkflowManager` SDK options.
Omitted or `[]` keeps all host extensions disabled, regardless of parent registration or Pi `defaultTools`.
File names match an extension filename without its JS/TS suffix, an exact npm package identity, or a resolved local/Git package source name, case-insensitively; ancestor directory names do not authorize descendants; only enabled resources are considered, and project resources still require Pi project trust.
`pi-dynamic-workflows`, `workflow`, and `pi-subagents` are always excluded, even if allowlisted.
Only allow trusted, child-safe extensions: the allowlist enables whole extensions, not a hook-only or operating-system sandbox.
Opted-in factories and runtimes are isolated per child session and receive `session_shutdown` before disposal.
Extension-free resource loaders remain shared.
Explicit SDK resource-loader injection remains authoritative and bypasses this discovery filter.

Built-in `/deep-research` (also `workflow` with `name: "deep-research"`) uses its own `web_search` and `web_fetch` as fallbacks. When an explicitly loaded child extension registers either name, that extension's implementation is used instead; the other built-in tool remains available if it has no replacement. This also applies when restoring the persisted `web-research` toolset. For example, an installed and enabled `pi-web-access` selected through `providerMiddlewareExtensions: ["pi-web-access"]` can supply `web_search` without a custom research script. Extension tools keep Pi's normal activation, exclusions, and permission hooks. Explicit SDK custom tools keep their normal precedence. This does not forward parent-session state or guarantee that every third-party tool supports child sessions.

Use `builtin:<name>` entries in `providerMiddlewareExtensions` to load supported Pi builtin extensions and activate their tools in each child's own runtime, independently of parent registration.
Entries are trimmed, matched case-insensitively, and deduplicated; the full identifier is required, while bare names retain file-extension matching.
No Pi `defaultTools` change is needed; the parent's settings and active tools are unchanged.
Explicit child exclusions and SDK tool restrictions still win; parent-only, recursive orchestration, and denied child tools remain unavailable.
File extensions retain their normal Pi activation behavior.
The running host must provide the requested builtin factory and native builtin loading.
Unsupported identifiers or hosts, failed builtin loads, and conflicting tool registrations fail nonrecoverably before the first model request.
Remove conflicting registrations or the builtin opt-in to resolve these errors; older hosts remain supported without the opt-in.

Currently, only `builtin:codemode` is supported, on Pi 0.99.0 and 1.x.
It runs with `models: false`, exposing child tools but no model catalog, classifier, or image APIs.
When Dynamic Workflows creates the codemode child loader (without an injected SDK `resourceLoader`),
`disallowedToolNames` is a denylist that wins even for the builtin `codemode` tool itself;
`toolNames` and the denylist also govern statically exposed `codemode`/`deferred` extension tools and are enforced
again when an extension registers a tool during `session_start` or `before_agent_start`. System tools and
`structured_output` remain the documented schema/system exemptions. This is an in-process tool-policy gate, not an
operating-system sandbox; only opt in trusted, child-safe extensions.

Set `"defaultEffort": "high"` or `"ultra"` in that settings file to opt a fresh session into the corresponding orchestration effort (`"off"` is the default). Project settings overlay the global value. This is an initial in-memory value only: `/effort` and `/ultracode` change the current session without writing settings, and reload/new/fork/session switches retain their existing in-process effort.

A schema-less agent call that comes back as whitespace-only text is a recoverable `AGENT_EMPTY_OUTPUT` failure and retries like any other. Some models occasionally hit this on an otherwise-fine first attempt; if a fleet is built on one of them, set `agentRetries: 1-2` rather than treating an isolated empty output as a failed run. Because an exhausted recoverable failure resolves to `null` rather than throwing, a run whose **every** agent came back empty still reports `completed`; when that happens the runtime logs a prominent `⚠ Workflow produced no usable results` warning (naming the empty agents and pointing at `agentRetries` and output-token limits) so an all-null fleet can't be mistaken for success.

Pausing and resuming a run keeps the limits it started with — `maxAgents`, `agentTimeoutMs`, `concurrency`, and `agentRetries` carry over instead of falling back to defaults, and `tokenBudget` tracking is cumulative across the pause, so a run can't reset its spend by pausing and resuming.

Programmatic hosts can set `drainAbortGraceMs` on `runWorkflow` or manager execution options to bound the final wait for agents that ignore cancellation. The default is 10,000 ms; `Infinity` waits without a bound. Finite values from 1 through 2,147,483,647 are rounded down; other values use the default. This is a host-only option, not a `workflow` tool input or persisted setting. It does not limit a successful run's final wait or a checkpoint suspension unless the run is also cancelled. One exception: under `resumeMode: "replay-completed"`, a nested frame's replay-quiescence drain is bounded by this grace for its whole lifetime, cancelled or not. In replay-completed mode, an already-dispatched live gap or edit is recorded before provider execution and forces subsequent parent calls live when the child returns. Finite nested grace may let those calls dispatch before the child's side effects finish. The drain does not guarantee observation of independently deferred work whose first gap/edit occurs after the child returns. Top-level successful completion still waits for outstanding agents and may remain blocked. `Infinity` removes the drain's time bound, but does not extend tracking to arbitrary deferred work. After a top-level abort-drain abandonment, already-reported terminal usage is retained, provisional usage is rolled back, and late agent callbacks cannot modify the settled run; a nested abandonment is not a rollback — the call keeps running and its usage commits when it settles.

</details>

<a name="active-workflow-home"></a>

<details>
<summary><strong>Storage, resume, and persisted sessions</strong></summary>

Extension state lives outside the repository under `~/.pi/workflows` by default:

- global settings and tiers: `~/.pi/workflows/settings.json` and `model-tiers.json`
- project runs, journals, locks, saved overrides, and optional tier overlay: `~/.pi/workflows/projects/<project>/`
- older project-local `.pi/workflows/runs` and `.pi/workflows/saved` remain readable as fallbacks
- repo-local `<cwd>/.pi/workflows/settings.json` is also read for shared defaults, between global settings and the existing external project override `~/.pi/workflows/projects/<project>/settings.json`. This path is relative to the supplied project cwd; it does not search parent directories. Missing, corrupt, or invalid files are ignored. Saving settings still targets global or external project settings, not the repo-local file.

To use a custom Pi configuration directory, export Pi's `PI_CODING_AGENT_DIR` before starting Pi (for example, in `~/.bashrc`):

```bash
export PI_CODING_AGENT_DIR="$HOME/.config/pi"
```

When this variable is non-empty, the `~/.pi/workflows` paths documented here use `$PI_CODING_AGENT_DIR/workflows` instead, including settings, model tiers, saved workflows, and project run state. The directory is resolved by Pi's `getAgentDir()`, including `~` expansion. An unset or empty variable keeps the existing default. To keep existing workflow state after changing the directory, copy the contents of `~/.pi/workflows` into the new `workflows/` directory before restarting Pi; files are not moved automatically. Repo-local `.pi` paths remain unchanged, following Pi's separate project configuration convention.

Subagents are in-memory by default. Set `persistAgentSessions: true` in the user-global `~/.pi/workflows/settings.json` to retain full transcripts in Pi's standard session directory, with one file per unthreaded call or named thread. Persisted child session headers link back to the originating host session through `parentSession` when the parent has a persisted file, and children carry a workflow session name — in Pi's session selector they appear nested under the unnamed white main session and render orange. Workflow run JSON records the original parent session ID/file and each call's child session ID/file; those links and historical call timestamps survive journal replay on resume. Delivery may move to a replacement host session without rewriting the original parent lineage. In-memory children still have session IDs, but no session files for reconstructing historical per-message usage. Persisted transcripts may store sensitive material that an agent read, so enable them deliberately. Repo-local and external project overrides cannot change `persistAgentSessions`; only the user-global setting controls it. An existing project-level `false` is ignored with a one-time notice per process when the UI is available. If the session directory cannot be created or written, workflows log a warning and continue with an in-memory child session. In the terminal navigator's runs view, press `c` to toggle the user-global `persistAgentSessions` setting for subsequent runs and resumes; the footer shows `c agent sessions:on|off`, and active executions keep the value captured at start.

`PI_WORKFLOW_AGENT_CACHE_RETENTION` sets the prompt-cache retention tier for agent sessions, overriding `PI_CACHE_RETENTION` for them only. Anthropic charges more per cache write on the 1h tier than the 5m one; a long-lived parent conversation earns that back by surviving idle gaps, but agent sessions are short-lived and rarely idle long enough to claim the longer window, so a wide fan-out pays the higher write price without the benefit. Set `PI_CACHE_RETENTION=long PI_WORKFLOW_AGENT_CACHE_RETENTION=short` to keep the longer window for your own conversation only. Unset by default, so agents inherit the parent's retention and behaviour is unchanged unless you opt in. The override is applied to each agent session's own stream function rather than to `process.env`, so a background run cannot change retention for a parent turn streaming at the same time.

Run storage uses a small versioned `<runId>.json` index head plus an append-only `<runId>.json.events.jsonl` change log. Only bytes committed by the head participate in replay. Existing full-JSON run files remain readable and migrate on their next write; read-only scans never migrate them. Older releases cannot read the new format, so retain a pre-upgrade backup if you need to downgrade. See [the storage protocol](docs/run-storage.md) for recovery and compatibility details and [the Pi Durable alignment note](docs/durable-alignment.md) for why run storage stays extension-owned.

Completed background runs retain their full result in run storage. Conversation delivery also creates an immutable JSON result artifact (`<runId>.json.result-<content-hash>`) and links to it, so a shortened summary still has a directly readable full result. These artifacts are removed with the run. Other Pi extensions can subscribe to the exported `WORKFLOW_LIFECYCLE_EVENT` through `pi.events`. Background workflows emit `{ status, runId, name }` and include `sessionId` when the originating Pi session is known, where `status` is `started`, `resumed`, `paused`, `completed`, `failed`, or `stopped`.

In Pi RPC mode, workflow and subagent progress is also published as structured session entries. Hosts can show each workflow with its child agents, current phase, model, token usage, and bounded result previews, including while the parent conversation is idle. Progress entries stay out of the model context; updates are coalesced and unchanged agent rows are omitted. A host adapter is required to render these entries, such as the Paseo Subagents adapter. Hosts can restore the display from the session after reconnecting. See the [RPC progress contract](docs/workflow-progress.md) for integration details. Full child transcripts still require `persistAgentSessions`; progress previews do not.

In-process session replacements (`/reload`, `/new`, resume, fork) keep the live workflow manager when the installed extension version has not changed. Active background runs therefore continue streaming progress, remain controllable, and deliver their result into the replacement session; session-local `/effort` also survives. If the package version changes, or the process is exiting, active runs are paused onto the journal recovery path instead of mixing extension versions or burning tokens after teardown. A process restart uses the same durable journal path, recovering an interrupted running workflow as paused so it can be resumed safely.

Finished runs (completed, failed, or aborted) are retained in full on disk, capped at the 300 most recent per project — older ones are evicted first; running, paused, leased and undelivered runs are protected. Only a smaller number (20 by default) also stay fully loaded in the live manager. History listings and startup recovery read small index heads; details hydrate on demand through a cache capped at eight records and a 16 MiB serialized-weight budget. The navigator retains only its most recently selected historical snapshot. Library embedders can tune `maxTerminalRunsInMemory` on `WorkflowManager` and `maxTerminalRunsOnDisk` on the run-persistence layer.

</details>

<details>
<summary><strong>Keyword trigger</strong></summary>

Set a literal, case-insensitive custom trigger in `~/.pi/workflows/settings.json` (see [active workflow home](#active-workflow-home) for custom Pi profiles):

```json
{
  "keywordTriggerWord": "pi-workflow"
}
```

The default `workflow` also matches `workflows`; a custom word matches exactly. Trigger words are case-insensitive and Unicode identifier-bounded, and do not activate inside paths, slash commands, or identifier-like text. Detection is purely textual, applied at submit time to the message you send — it does not depend on, or own, Pi's editor component, so it works the same regardless of what else is installed.

</details>

<details>
<summary><strong>How it maps to Claude Code dynamic workflows</strong></summary>

| Claude Code dynamic workflows | pi-dynamic-workflows on Pi |
| --- | --- |
| Code-mode orchestration | JavaScript `agent()` / `parallel()` / `pipeline()` / `phase()` in a VM realm (for determinism, not a security boundary) |
| Isolated subagent contexts | Fresh in-memory Pi sessions; results remain in variables |
| Structured outputs | JSON Schema validation with bounded repair |
| Background runs | Non-blocking run, live panel, and automatic result delivery |
| Resume | Journaled replay of the unchanged completed prefix, including edit-and-resume with a revised script (`resumeFromRunId`), an opt-in `replay-completed` mode for fan-outs paused mid-flight, and same-run Resume after agent failures |
| Model selection | Per-agent and per-phase routing across authenticated providers |
| Ultracode | `/ultracode` or `/effort ultra` |
| Additional Pi features | Worktree isolation, real cost accounting, deep research, and quality-pattern helpers |

</details>

## Determinism and limits

Workflow scripts run in a Node `vm` sandbox. `Date.now()`, `Math.random()`, `new Date()`, `require`, `import`, filesystem access, and network access are unavailable inside the orchestration script. Subagents use their assigned tools; keeping the orchestrator deterministic is what makes journal replay reliable.

Journal replay — including edit-and-resume via `resumeFromRunId` — matches cached agent results by **positional call index** (the order in which `agent()` calls execute), the same contract Claude Code uses. Editing an `agent()` prompt in place reuses the cache up to that call and re-runs it and everything after. Inserting, removing, or reordering an `agent()` call before others shifts their positions and invalidates the cache from that point on (mismatched calls simply re-run — no crash). To preserve the cached prefix, keep the earlier still-good `agent()` calls unchanged and in the same order.

Only a call that finishes with a real result is journaled — a call whose every attempt ended in a recoverable failure (including one that only ever produced `AGENT_EMPTY_OUTPUT`) is never cached. Resuming such a run with `resumeFromRunId` under the default prefix policy therefore replays every earlier, already-succeeded call from cache and re-runs only that one call and everything lexically after it — cheap and exactly targeted, not a full re-run of the fleet.

After an agent failure, `/workflows resume <id>`, the navigator's `r` key, and Pi Web's Resume button reopen the same run ID (never a duplicate). Resume works for paused, failed, stopped, and completed runs that retain an unresolved failure marker, clears the terminal delivery marker, replays the unchanged completed prefix, and retries the failed call in place with the bounded retry summary. Sequential work after the failed call reruns by default so downstream values are recomputed; only eligible calls dispatched concurrently in the same `parallel()` window can replay across the gap, and only with `resumeMode: "replay-completed"`. Changed call hashes ignore stale failure markers, and markers are removed after the matching call succeeds. Automatic retries affect only structured connection failures and are bounded to five attempts per cycle; use manual Resume for any other failure.

A call interrupted before it could journal (a pause mid-`parallel()`, a usage-limit stop) is a **gap**: under the default prefix rule it ends the replayable prefix, so its completed later siblings re-run live on resume. For fan-outs where that re-spend is unacceptable, resume with `resumeMode: "replay-completed"` (on `workflow`'s `resumeFromRunId` call or `workflow_control`'s `resume` action): a completed call replays across a gap only when it was dispatched concurrently with the gap inside one fan-out — any synchronous dispatch of a `parallel()`/`pipeline()` thunk (a thunk may dispatch several calls before its first `await`; all of them are in the window). Calls made after an `await` (including inside a fan-out thunk) count as sequential and still re-run; the `workflow()` call that opens a nested frame follows the same dispatch-timing rule as any other call — dispatched in the gap's own window it replays with its child journal, dispatched later it re-executes live — a gap inside the child follows the same same-window rule within that frame, and a gap or edit inside a nested frame also re-runs the parent calls dispatched after that frame returns; a changed call always re-runs its whole suffix. The chosen mode persists on the run, so later resumes keep it unless overridden. Results that flowed through the shared store or the filesystem rather than prompts can replay stale values across a re-run gap — no hash observes those channels — so keep the default when agents coordinate through the store or files across the gap.

## Upgrading to 3.0

3.0 is a milestone release. The one behavior change to know about:

- **Keyword triggering now _authorizes_ the workflow tool instead of _forcing_ it.** In 2.x, typing the trigger word (default `workflow`) rewrote your message into a directive that forced a background workflow. In 3.0 it _arms_ the tool and the model decides: a real, decomposable request is fanned out across agents, but a message that only mentions workflows — a question, a filename, a passing reference — is answered normally. Nothing to configure. If you relied on the word always kicking off a run, use `/workflows run <prompt>` for the explicit path. Keyword triggering stays on by default; `/workflows-trigger off` disables it and `/workflows-trigger set <word>` changes the word.

Everything else is additive or a fix: the `workflow_control` tool (list/status/pause/resume/stop), edited-script resume, auto-resume on provider usage limits, and persistence/perf hardening. Requires pi ≥ 0.80.8.

Library API note: the unused `createSharedStoreTools` export was removed — use `createAgentStoreTools`.

## Upgrading past 3.2

Two behavior changes to know about:

- **Subagents no longer load host extensions by default.** Each run now builds one shared, extension-free resource loader for all of its subagents (a memory-leak mitigation). Skills, prompts, and `AGENTS.md` context still load, and the coding tools and any toolset (e.g. `web-research`) you hand a subagent are unaffected. What subagents lose is **host-extension-registered tools** — MCP bridges, browser tools, or anything else another installed extension adds. If an `agentType` names one of those tools in its allowlist, that entry now matches nothing. This also means a subagent can no longer recurse into another orchestration extension, even one not covered by the existing tool denylist.
- **Checkpoints persisted before this release re-run once.** `checkpoint()`'s resume-identity hash now also covers `default`, `headless`, and `timeoutMs`, so changing any of them between runs correctly invalidates a stale cached answer. This is a one-time effect: any checkpoint cached under the old hash simply re-prompts once and then caches normally again.

## Host: customize worker model before session creation

An independent Pi extension (or embedder) can register one process-wide policy that runs **after** Dynamic Workflows resolves `model` / `tier` / phase intent and **before** `createAgentSession`. The policy may leave routing unchanged, override the concrete model, or reject the spawn. With no policy registered, routing is unchanged.

```ts
import { setPreSpawnModelResolver } from "@quintinshaw/pi-dynamic-workflows";

export default function (_pi) {
  // Example host policy — not required DW behavior.
  setPreSpawnModelResolver(async (ctx) => {
    // ctx.modelSource is "explicit" | "tier" | "phase" | "default" | "session"
    if (ctx.modelSource === "explicit" || ctx.modelSource === "tier" || ctx.modelSource === "phase") {
      return { action: "unchanged" };
    }
    // Only untagged default / session fallback is overridden in this example.
    return { action: "use", model: "provider/model-id" };
    // return { action: "reject", reason: "policy refused this spawn" };
  });
}
```

Unexpected policy errors do not fall back to the parent/session model.

The separate agent `thinking` option is passed to policy as `ctx.requestedThinking`. A thinking suffix on the selected model takes precedence, including a policy's `use` decision. A selection without a suffix retains the separate option; omitting both retains the existing session default. Call-site `thinking` overrides agent-type frontmatter, and invalid call-site values fail before dispatch.

**Resolver precedence (highest wins):** per-run `AgentRunOptions.preSpawnModel` > instance `WorkflowAgentOptions.preSpawnModel` > process `setPreSpawnModelResolver`.

**Process-wide, single resolver.** Registration is stored on `globalThis` under `Symbol.for("@quintinshaw/pi-dynamic-workflows.preSpawnModelResolver")` so an independent extension and the packaged/dist workflow runtime share one slot even if Node loaded two copies of this package. There is no middleware chain, priority, or registry: the last `setPreSpawnModelResolver` call wins; pass `undefined` to clear. The resolver is not serialized into worker context and does not cross process boundaries.

## Development

```bash
npm install
npm test     # Biome, TypeScript, unit tests, and release checks
```

### Optional model-comprehension evidence

The comprehension harness is manual and never runs in normal CI, `npm test`, or the release gate. Select an available model explicitly; the harness never embeds or chooses from a static model or agent-type catalogue.

```bash
npm run comprehension -- --model provider/model                    # quick writing scenario
npm run comprehension -- --model provider/model --suite full       # write, edit, review, and debug
npm run comprehension -- --model provider/model --output runs/a.json
npm run delivery-choice -- --model provider/model                  # timing and token-budget choices
```

By default, evidence is written under ignored `.pi/model-comprehension/`. Each JSON run records the exact prompts and versions, generated workflows, skill reads, provider token usage, deterministic runtime calls/topology/results, assertions, and failure details. The delivery-choice harness also checks that ordinary requests omit `tokenBudget` and explicit user caps are preserved exactly. Scenario failures are retained as non-blocking evidence and do not produce a failing exit status; argument, model-selection, and setup errors do.

Features are also verified end-to-end against real Pi subagent sessions before release. See [CONTRIBUTING.md](./CONTRIBUTING.md) to contribute.

## Credits

The code-mode orchestration idea comes from [Michael Livs' original pi-dynamic-workflows](https://github.com/Michaelliv/pi-dynamic-workflows) and Anthropic's [dynamic workflows in Claude Code](https://claude.com/blog/introducing-dynamic-workflows-in-claude-code). This project adds model routing, journaled resume, worktree isolation, measured usage, an interactive TUI, and built-in research and review workflows.

## License

MIT — see [LICENSE](./LICENSE).
