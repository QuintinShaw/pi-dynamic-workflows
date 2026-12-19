/**
 * Pi Web's card for the `/workflows` navigator. Pi Web (a browser UI that runs
 * Pi in-process) can draw a command's `ctx.ui.custom()` with a small browser
 * module instead of the component's terminal lines: its ADR 0008 and the
 * "Web Cards for Extension Tools and Commands" section of its
 * docs/integrations.md.
 *
 * The navigator emits one claim on Pi's event bus from its factory's
 * synchronous part. Nothing listens for it in the pi CLI or RPC hosts, so the
 * TUI is unchanged there. In Pi Web the TUI component is still created and
 * stays the fallback: a card that cannot load hands the request back to it.
 *
 * The card ([web/workflows-card.js](../web/workflows-card.js)) draws `props()`
 * and sends back what the person did. Which run, agent or saved workflow is
 * open lives here, not in the card, so a page reload reopens the same view.
 * Every action goes through the same {@link NavigatorActions} the TUI's keys
 * use.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentHistoryEntry } from "./agent-history.js";
import { tokenFigures } from "./display.js";
import { isSafeSavedWorkflowName, type SavedWorkflow, savedWorkflowRevision } from "./workflow-saved.js";
import type { NavigatorActions, NavigatorModel } from "./workflow-ui.js";

export const PI_WEB_CLAIM_UI_EVENT = "pi-web/v1/claim-ui" as const;

/** The card module, resolved inside this package's root. It ships through `files`. */
export const WORKFLOWS_WEB_CARD_ENTRY = "./web/workflows-card.js";

/**
 * Pi Web drops props whose JSON is over 64 KiB, counted as `JSON.stringify(props).length`
 * (UTF-16 code units, not UTF-8 bytes: Pi Web's `WEB_CARD_MAX_MESSAGE_CHARS`). Stay under it
 * with room to spare, measured the same way.
 */
export const WEB_CARD_PROPS_BUDGET = 60_000;

const MAX_FILTER_CHARS = 200;
/** Names, labels, statuses, models, paths: anything drawn on one line. */
const MAX_LINE_CHARS = 300;
/** Ids the card sends back in a view. Run ids and saved keys are far shorter. */
const MAX_ID_CHARS = 200;

export type WebCardView =
  | { kind: "runs" }
  | { kind: "run"; runId: string }
  | { kind: "agent"; runId: string; agentId: number }
  | { kind: "saved"; key: string };

/** What the card sends back through `card.send(message)`. */
export type WebCardMessage =
  | { type: "open"; view: WebCardView }
  | { type: "back" }
  | { type: "filter"; text: string; filterId?: number }
  | { type: "pause" | "stop" | "resume" | "save"; runId: string }
  | { type: "toggleAutoResume" }
  | { type: "deleteSaved"; key: string }
  | { type: "renameSaved"; key: string; name: string };

interface Tokens {
  fresh: number;
  cacheRead: number;
  estimated: boolean;
}

export interface WebRunRow extends Tokens {
  runId: string;
  name: string;
  status: string;
  resumable: boolean;
  failureHint?: string;
  done: number;
  total: number;
  cost: number;
}

export interface WebSavedRow {
  key: string;
  name: string;
  description: string;
  location: SavedWorkflow["location"];
}

export interface WebAgentRow extends Tokens {
  id: number;
  label: string;
  status: string;
  model?: string;
}

export interface WebRunDetail {
  runId: string;
  name: string;
  status: string;
  phases: Array<Tokens & { title: string; done: number; total: number; agents: WebAgentRow[] }>;
  phasesOmitted: number;
  agentsOmitted: number;
}

export interface WebText {
  text: string;
  truncated: boolean;
}

export interface WebHistoryEntry extends WebText {
  label: string;
  path?: string;
  /** Pi's display diff of an edit, in place of `text`. */
  diff?: boolean;
  isError?: boolean;
}

export interface WebAgentDetail extends Tokens {
  runId: string;
  id: number;
  label: string;
  phase?: string;
  status: string;
  model?: string;
  error?: WebText;
  errorCode?: string;
  recoverable?: boolean;
  prompt: WebText;
  result?: WebText & { json: boolean };
  history: WebHistoryEntry[];
  historyOmitted: number;
}

export interface WebSavedDetail {
  key: string;
  name: string;
  description: WebText;
  location: SavedWorkflow["location"];
  path: string;
  savedAt: string;
  parameters?: WebText;
  script: WebText;
}

export interface WebCardProps {
  view: WebCardView;
  autoResumeAgentFailures: boolean;
  filter: string;
  filterId: number;
  runs: WebRunRow[];
  saved: WebSavedRow[];
  /** Rows left out of `runs` and `saved` to stay within the props budget. */
  omitted: { runs: number; saved: number };
  run?: WebRunDetail;
  agent?: WebAgentDetail;
  savedDetail?: WebSavedDetail;
  /** The open view's detail was too large to send even at the smallest caps; it is left out. */
  tooLarge?: boolean;
}

/** How much of each list and text the props carry; each step down roughly halves them. */
interface Caps {
  runs: number;
  saved: number;
  phases: number;
  agents: number;
  prompt: number;
  result: number;
  historyEntries: number;
  historyText: number;
  script: number;
}

const CAPS: Caps[] = [
  {
    runs: 200,
    saved: 200,
    phases: 100,
    agents: 400,
    prompt: 6000,
    result: 20_000,
    historyEntries: 40,
    historyText: 2000,
    script: 30_000,
  },
  {
    runs: 100,
    saved: 100,
    phases: 50,
    agents: 200,
    prompt: 3000,
    result: 8000,
    historyEntries: 15,
    historyText: 1000,
    script: 12_000,
  },
  {
    runs: 40,
    saved: 40,
    phases: 20,
    agents: 80,
    prompt: 1000,
    result: 2000,
    historyEntries: 5,
    historyText: 500,
    script: 4000,
  },
  {
    runs: 10,
    saved: 10,
    phases: 10,
    agents: 20,
    prompt: 200,
    result: 500,
    historyEntries: 0,
    historyText: 0,
    script: 1000,
  },
];

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

/** The first `max` code units of `text`, never splitting a surrogate pair. */
function head(text: string, max: number): string {
  const end = max > 0 && /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max;
  return text.slice(0, Math.max(0, end));
}

function clip(value: unknown, max: number): WebText {
  const text = asText(value);
  return text.length > max ? { text: head(text, max), truncated: true } : { text, truncated: false };
}

/** A name, label or other one-line value, cut to a length a row can show; "…" marks a cut. */
function line(value: unknown): string {
  const text = asText(value);
  return text.length > MAX_LINE_CHARS ? `${head(text, MAX_LINE_CHARS - 1)}…` : text;
}

function tokens(figures: Tokens): Tokens {
  return { fresh: figures.fresh, cacheRead: figures.cacheRead, estimated: figures.estimated };
}

/**
 * A saved workflow's identity for the card: its file and its content, as the TUI's guard
 * uses, hashed so list props carry no filesystem path. A rename or edit changes it.
 */
export function savedKey(workflow: SavedWorkflow): string {
  return createHash("sha256")
    .update(`${workflow.source}\n${workflow.path}\n${savedWorkflowRevision(workflow)}`)
    .digest("hex")
    .slice(0, 32);
}

function historyLabel(entry: AgentHistoryEntry): string {
  if (entry.kind === "toolCall") return entry.toolName ? `assistant tool ${asText(entry.toolName)}` : "assistant tool";
  if (entry.role === "tool") return entry.toolName ? `tool ${asText(entry.toolName)}` : "tool";
  if (entry.kind === "error") return `${asText(entry.role)} error`;
  return asText(entry.role);
}

function historyEntry(entry: AgentHistoryEntry, max: number): WebHistoryEntry {
  const diff = entry.kind === "toolResult" && entry.toolName === "edit" && typeof entry.diff === "string";
  return {
    label: line(historyLabel(entry)),
    ...(typeof entry.path === "string" ? { path: line(entry.path) } : {}),
    ...clip(diff ? entry.diff : entry.text, max),
    ...(diff ? { diff: true } : {}),
    ...(entry.isError ? { isError: true } : {}),
  };
}

function resultText(
  result: unknown,
  preview: string | undefined,
  max: number,
): (WebText & { json: boolean }) | undefined {
  if (result !== undefined && typeof result !== "string") {
    let json: string;
    try {
      json = JSON.stringify(result, null, 2) ?? String(result);
    } catch {
      json = String(result);
    }
    return { ...clip(json, max), json: true };
  }
  const text = typeof result === "string" ? result : preview;
  return text === undefined ? undefined : { ...clip(text, max), json: false };
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_CHARS;
}

/** Rebuild from bounded fields only. Never echo arbitrary message properties into props. */
function parseView(value: unknown): WebCardView | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, runId, agentId, key } = value as Record<string, unknown>;
  switch (kind) {
    case "runs":
      return { kind };
    case "run":
      if (isId(runId)) return { kind, runId };
      break;
    case "agent":
      if (isId(runId) && typeof agentId === "number" && Number.isSafeInteger(agentId)) return { kind, runId, agentId };
      break;
    case "saved":
      if (isId(key)) return { kind, key };
      break;
  }
}

export interface WorkflowsWebCard {
  /** The card's props: the open view and what it shows, as JSON within {@link WEB_CARD_PROPS_BUDGET}. */
  props(): WebCardProps;
  /** What the card sent. Unknown or malformed messages are ignored. */
  onMessage(message: unknown): void;
  /** True while the card shows this agent, so its history updates redraw it. */
  watchesAgent(runId: string, agentId: number | undefined): boolean;
}

export function createWorkflowsWebCard(options: {
  model: NavigatorModel;
  actions: NavigatorActions;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
}): WorkflowsWebCard {
  const { model, actions, notify } = options;
  let view: WebCardView = { kind: "runs" };
  let filter = "";
  let filterId = 0;

  const findSaved = (key: string) => model.saved().find((workflow) => savedKey(workflow) === key);

  const build = (caps: Caps): WebCardProps => {
    const visible = model.visible(filter);
    const allRuns = visible.items.filter((item) => item.kind === "run");
    // A run id is a short slug plus a stamp; one a corrupt record made too long to open is left out.
    const runItems = allRuns.filter((item) => isId(item.row.runId));
    const savedItems = visible.items.filter((item) => item.kind === "saved");
    const props: WebCardProps = {
      view,
      autoResumeAgentFailures: actions.getAutoResumeAgentFailures(),
      filter,
      filterId,
      runs: runItems.slice(0, caps.runs).map(({ row }) => ({
        runId: row.runId,
        name: line(row.name),
        status: line(row.status),
        resumable: row.resumable,
        ...(row.failureHint ? { failureHint: line(row.failureHint) } : {}),
        done: row.done,
        total: row.total,
        cost: row.cost,
        ...tokens(row),
      })),
      saved: savedItems.slice(0, caps.saved).map(({ workflow }) => ({
        key: savedKey(workflow),
        name: line(workflow.name),
        description: line(workflow.description),
        location: workflow.location,
      })),
      omitted: {
        runs: allRuns.length - Math.min(runItems.length, caps.runs),
        saved: Math.max(0, savedItems.length - caps.saved),
      },
    };

    if (view.kind === "run" || view.kind === "agent") {
      const runId = view.runId;
      const row = model.runs().find((candidate) => candidate.runId === runId);
      if (row) {
        const byPhase = model.agentsByPhase(runId);
        const phases = model.phases(runId);
        const shownPhases = phases.slice(0, caps.phases);
        let budget = caps.agents;
        let omitted = 0;
        for (const phase of phases.slice(caps.phases)) omitted += (byPhase.get(phase.title) ?? []).length;
        props.run = {
          runId,
          name: line(model.runName(runId)),
          status: line(model.runStatus(runId)),
          phases: shownPhases.map((phase) => {
            const agents = byPhase.get(phase.title) ?? [];
            const kept = agents.slice(0, Math.max(0, budget));
            budget -= kept.length;
            omitted += agents.length - kept.length;
            return {
              title: line(phase.title),
              done: phase.done,
              total: phase.total,
              ...tokens(phase),
              agents: kept.map((agent) => ({
                id: agent.id,
                label: line(agent.label),
                status: line(agent.status),
                ...(agent.model ? { model: line(agent.model) } : {}),
                ...tokens(tokenFigures(agent.tokenUsage, agent.tokens)),
              })),
            };
          }),
          phasesOmitted: phases.length - shownPhases.length,
          agentsOmitted: omitted,
        };
      }
    }

    if (view.kind === "agent" && props.run) {
      const agent = model.agentDetail(view.runId, view.agentId);
      if (agent) {
        const history = Array.isArray(agent.history) ? agent.history.filter((e) => e && typeof e === "object") : [];
        const kept = caps.historyEntries > 0 ? history.slice(-caps.historyEntries) : [];
        props.agent = {
          runId: view.runId,
          id: agent.id,
          label: line(agent.label),
          ...(agent.phase != null ? { phase: line(agent.phase) } : {}),
          status: line(agent.status),
          ...(agent.model ? { model: line(agent.model) } : {}),
          ...(agent.error ? { error: clip(agent.error, caps.prompt) } : {}),
          ...(agent.errorCode ? { errorCode: line(agent.errorCode) } : {}),
          ...(agent.recoverable ? { recoverable: true } : {}),
          ...tokens(tokenFigures(agent.tokenUsage, agent.tokens)),
          prompt: clip(agent.prompt, caps.prompt),
          ...(() => {
            const result = resultText(agent.result, agent.resultPreview, caps.result);
            return result ? { result } : {};
          })(),
          history: kept.map((entry) => historyEntry(entry, caps.historyText)),
          historyOmitted: history.length - kept.length,
        };
      }
    }

    if (view.kind === "saved") {
      const workflow = findSaved(view.key);
      if (workflow) {
        props.savedDetail = {
          key: view.key,
          name: line(workflow.name),
          description: clip(workflow.description, caps.prompt),
          location: workflow.location,
          path: line(workflow.path),
          savedAt: line(workflow.savedAt),
          ...(workflow.parameters ? { parameters: clip(JSON.stringify(workflow.parameters), caps.script) } : {}),
          script: clip(workflow.script, caps.script),
        };
      }
    }
    return props;
  };

  /** The open view, stepped back to the nearest one that still exists. */
  const settleView = (props: WebCardProps): WebCardView => {
    if (view.kind === "agent" && !props.agent) view = props.run ? { kind: "run", runId: view.runId } : { kind: "runs" };
    if (view.kind === "run" && !props.run) view = { kind: "runs" };
    if (view.kind === "saved" && !props.savedDetail) view = { kind: "runs" };
    return view;
  };

  const act = (message: Record<string, unknown>) => {
    const runId = typeof message.runId === "string" ? message.runId : undefined;
    const key = typeof message.key === "string" ? message.key : undefined;
    switch (message.type) {
      case "open":
        view = parseView(message.view) ?? view;
        return;
      case "back":
        if (view.kind === "agent") view = { kind: "run", runId: view.runId };
        else view = { kind: "runs" };
        return;
      case "filter":
        if (typeof message.text === "string") {
          const id = message.filterId;
          if (id !== undefined) {
            if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= filterId) return;
            filterId = id;
          }
          filter = message.text.replace(/\p{Cc}|\p{Cf}/gu, "").slice(0, MAX_FILTER_CHARS);
        }
        return;
      case "pause":
        if (runId) actions.pause(runId);
        return;
      case "stop":
        if (runId) actions.stop(runId);
        return;
      case "resume":
        if (runId) actions.resume(runId);
        return;
      case "toggleAutoResume":
        actions.toggleAutoResumeAgentFailures();
        return;
      case "save":
        if (runId) actions.save(runId);
        return;
      case "deleteSaved": {
        if (!key) return;
        const workflow = findSaved(key);
        if (!workflow) {
          notify("Saved workflow no longer exists.", "warning");
          return;
        }
        if (actions.deleteSaved(workflow) && view.kind === "saved" && view.key === key) view = { kind: "runs" };
        return;
      }
      case "renameSaved": {
        if (!key || typeof message.name !== "string") return;
        const name = message.name.trim();
        if (!isSafeSavedWorkflowName(name)) {
          notify(
            "Saved workflow name must be a non-empty slash-command-safe name without whitespace, controls, or paths.",
            "warning",
          );
          return;
        }
        const workflow = findSaved(key);
        if (!workflow) {
          notify("Saved workflow no longer exists.", "warning");
          return;
        }
        const renamed = actions.renameSaved(workflow, name);
        if (renamed && view.kind === "saved" && view.key === key) view = { kind: "saved", key: savedKey(renamed) };
        return;
      }
      default:
        return;
    }
  };

  /**
   * Last resort when even the smallest caps are over budget: the open view with its lists and
   * detail left out. Every field in it is bounded (ids by {@link parseView}, the filter by
   * MAX_FILTER_CHARS; JSON escapes at most six characters for one), so it is a few KiB at most.
   */
  const tooLarge = (props: WebCardProps): WebCardProps => ({
    view: props.view,
    autoResumeAgentFailures: props.autoResumeAgentFailures,
    filter,
    filterId,
    runs: [],
    saved: [],
    omitted: { runs: props.runs.length + props.omitted.runs, saved: props.saved.length + props.omitted.saved },
    tooLarge: true,
  });

  return {
    props() {
      return model.withRenderFrame(() => {
        let props: WebCardProps | undefined;
        for (const caps of CAPS) {
          props = build(caps);
          props.view = settleView(props);
          if (JSON.stringify(props).length <= WEB_CARD_PROPS_BUDGET) return props;
        }
        return tooLarge(props as WebCardProps);
      });
    },
    onMessage(message) {
      if (!message || typeof message !== "object") return;
      try {
        act(message as Record<string, unknown>);
      } catch (error) {
        notify(`Workflow action failed: ${error instanceof Error ? error.message : error}`, "error");
      }
    },
    watchesAgent(runId, agentId) {
      return view.kind === "agent" && view.runId === runId && view.agentId === agentId;
    },
  };
}

/**
 * Hand the navigator's `custom()` request to Pi Web's card, in a right-panel tab
 * beside the chat. Must run in the factory's synchronous part: Pi Web ties the
 * claim to the request whose factory is running. Other hosts have no listener.
 */
export function claimWorkflowsWebCard(pi: ExtensionAPI, card: WorkflowsWebCard): void {
  try {
    pi.events?.emit(PI_WEB_CLAIM_UI_EVENT, {
      entry: WORKFLOWS_WEB_CARD_ENTRY,
      placement: "panel",
      props: () => card.props(),
      onMessage: (message: unknown) => card.onMessage(message),
    });
  } catch {
    // A host without an event bus, or a listener that throws: the TUI navigator still opens.
  }
}
