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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentHistoryEntry } from "./agent-history.js";
import { tokenFigures } from "./display.js";
import { isSafeSavedWorkflowName, type SavedWorkflow, savedWorkflowRevision } from "./workflow-saved.js";
import type { NavigatorActions, NavigatorModel } from "./workflow-ui.js";

export const PI_WEB_CLAIM_UI_EVENT = "pi-web/v1/claim-ui" as const;

/** The card module, resolved inside this package's root. It ships through `files`. */
export const WORKFLOWS_WEB_CARD_ENTRY = "./web/workflows-card.js";

/** Pi Web drops props over 64 KiB of JSON; stay under it with room to spare. */
export const WEB_CARD_PROPS_BUDGET = 60_000;

const MAX_FILTER_CHARS = 200;
const MAX_LINE_CHARS = 300;

export type WebCardView =
  | { kind: "runs" }
  | { kind: "run"; runId: string }
  | { kind: "agent"; runId: string; agentId: number }
  | { kind: "saved"; key: string };

/** What the card sends back through `card.send(message)`. */
export type WebCardMessage =
  | { type: "open"; view: WebCardView }
  | { type: "back" }
  | { type: "filter"; text: string }
  | { type: "pause" | "stop" | "restart" | "save"; runId: string }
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
  error?: string;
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
  description: string;
  location: SavedWorkflow["location"];
  path: string;
  savedAt: string;
  parameters?: string;
  script: WebText;
}

export interface WebCardProps {
  view: WebCardView;
  filter: string;
  runs: WebRunRow[];
  saved: WebSavedRow[];
  /** Rows left out of `runs` and `saved` to stay within the props budget. */
  omitted: { runs: number; saved: number };
  run?: WebRunDetail;
  agent?: WebAgentDetail;
  savedDetail?: WebSavedDetail;
}

/** How much of each list and text the props carry; each step down roughly halves them. */
interface Caps {
  runs: number;
  saved: number;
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
    agents: 200,
    prompt: 3000,
    result: 8000,
    historyEntries: 15,
    historyText: 1000,
    script: 12_000,
  },
  { runs: 40, saved: 40, agents: 80, prompt: 1000, result: 2000, historyEntries: 5, historyText: 500, script: 4000 },
  { runs: 10, saved: 10, agents: 20, prompt: 200, result: 500, historyEntries: 0, historyText: 0, script: 1000 },
];

function asText(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function clip(value: unknown, max: number): WebText {
  const text = asText(value);
  return text.length > max ? { text: text.slice(0, max), truncated: true } : { text, truncated: false };
}

/** A name or label, cut to a length a row can show. */
function line(value: unknown): string {
  return clip(value, MAX_LINE_CHARS).text;
}

function tokens(figures: Tokens): Tokens {
  return { fresh: figures.fresh, cacheRead: figures.cacheRead, estimated: figures.estimated };
}

/** A saved workflow's identity: its file and its content, as the TUI's guard uses. */
export function savedKey(workflow: SavedWorkflow): string {
  return `${workflow.source}\n${workflow.path}\n${savedWorkflowRevision(workflow)}`;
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
    label: historyLabel(entry),
    ...(typeof entry.path === "string" ? { path: entry.path } : {}),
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

function isView(value: unknown): value is WebCardView {
  if (!value || typeof value !== "object") return false;
  const view = value as Record<string, unknown>;
  switch (view.kind) {
    case "runs":
      return true;
    case "run":
      return typeof view.runId === "string";
    case "agent":
      return typeof view.runId === "string" && typeof view.agentId === "number";
    case "saved":
      return typeof view.key === "string";
    default:
      return false;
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

  const findSaved = (key: string) => model.saved().find((workflow) => savedKey(workflow) === key);

  const build = (caps: Caps): WebCardProps => {
    const visible = model.visible(filter);
    const runItems = visible.items.filter((item) => item.kind === "run");
    const savedItems = visible.items.filter((item) => item.kind === "saved");
    const props: WebCardProps = {
      view,
      filter,
      runs: runItems.slice(0, caps.runs).map(({ row }) => ({
        runId: row.runId,
        name: line(row.name),
        status: row.status,
        done: row.done,
        total: row.total,
        cost: row.cost,
        ...tokens(row),
      })),
      saved: savedItems.slice(0, caps.saved).map(({ workflow }) => ({
        key: savedKey(workflow),
        name: workflow.name,
        description: line(workflow.description),
        location: workflow.location,
      })),
      omitted: {
        runs: Math.max(0, runItems.length - caps.runs),
        saved: Math.max(0, savedItems.length - caps.saved),
      },
    };

    if (view.kind === "run" || view.kind === "agent") {
      const runId = view.runId;
      const row = model.runs().find((candidate) => candidate.runId === runId);
      if (row) {
        const byPhase = model.agentsByPhase(runId);
        let budget = caps.agents;
        let omitted = 0;
        props.run = {
          runId,
          name: line(model.runName(runId)),
          status: model.runStatus(runId),
          phases: model.phases(runId).map((phase) => {
            const agents = byPhase.get(phase.title) ?? [];
            const kept = agents.slice(0, Math.max(0, budget));
            budget -= kept.length;
            omitted += agents.length - kept.length;
            return {
              title: phase.title,
              done: phase.done,
              total: phase.total,
              ...tokens(phase),
              agents: kept.map((agent) => ({
                id: agent.id,
                label: line(agent.label),
                status: asText(agent.status),
                ...(agent.model ? { model: asText(agent.model) } : {}),
                ...tokens(tokenFigures(agent.tokenUsage, agent.tokens)),
              })),
            };
          }),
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
          ...(agent.phase != null ? { phase: asText(agent.phase) } : {}),
          status: asText(agent.status),
          ...(agent.model ? { model: asText(agent.model) } : {}),
          ...(agent.error ? { error: clip(agent.error, caps.prompt).text } : {}),
          ...(agent.errorCode ? { errorCode: asText(agent.errorCode) } : {}),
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
          name: workflow.name,
          description: asText(workflow.description),
          location: workflow.location,
          path: asText(workflow.path),
          savedAt: asText(workflow.savedAt),
          ...(workflow.parameters ? { parameters: clip(JSON.stringify(workflow.parameters), caps.script).text } : {}),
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
        if (isView(message.view)) view = message.view;
        return;
      case "back":
        if (view.kind === "agent") view = { kind: "run", runId: view.runId };
        else view = { kind: "runs" };
        return;
      case "filter":
        if (typeof message.text === "string") {
          filter = message.text.replace(/\p{Cc}|\p{Cf}/gu, "").slice(0, MAX_FILTER_CHARS);
        }
        return;
      case "pause":
        if (runId) actions.pause(runId);
        return;
      case "stop":
        if (runId) actions.stop(runId);
        return;
      case "restart":
        if (runId) actions.restart(runId);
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

  return {
    props() {
      return model.withRenderFrame(() => {
        let props: WebCardProps | undefined;
        for (const caps of CAPS) {
          props = build(caps);
          props.view = settleView(props);
          if (JSON.stringify(props).length <= WEB_CARD_PROPS_BUDGET) return props;
        }
        // Not reached with real data: the smallest caps hold at most a few KiB of text.
        return props as WebCardProps;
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
