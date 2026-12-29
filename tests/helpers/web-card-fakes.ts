/**
 * Test doubles for Pi Web's card for the `/workflows` navigator, shared by the Node-side
 * tests (workflow-web-card.test.ts) and the browser-level ones (workflow-web-card-dom.test.ts).
 */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createEventBus, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../../src/display.js";
import type { PersistedRunState } from "../../src/run-persistence.js";
import type { ManagedRun, WorkflowManager } from "../../src/workflow-manager.js";
import { type SavedWorkflow, savedWorkflowRevision, type WorkflowStorage } from "../../src/workflow-saved.js";
import { openWorkflowNavigator } from "../../src/workflow-ui.js";
import { PI_WEB_CLAIM_UI_EVENT, type WebCardProps } from "../../src/workflow-web-card.js";

/**
 * Pi Web's card for the `/workflows` navigator, on Pi's real event bus. `ui.custom`
 * stands in for Pi Web's: it runs the factory synchronously and records a claim
 * emitted while the factory runs, which is how Pi Web ties a claim to its request.
 */

export interface Claim {
  entry: string;
  placement: string;
  props: () => WebCardProps;
  onMessage: (message: unknown) => void;
  duringFactory: boolean;
}

export function agent(
  id: number,
  phase: string,
  status: WorkflowAgentSnapshot["status"],
  extra = {},
): WorkflowAgentSnapshot {
  return { id, label: `agent ${id}`, phase, prompt: `prompt ${id}`, status, tokens: 100 * id, ...extra };
}

/** One running run with two phases, one finished run, and an event emitter like the real manager. */
export function fakeManager(
  agents: WorkflowAgentSnapshot[] = defaultAgents(),
  { name = "audit", phases = ["Scan", "Report"] }: { name?: string; phases?: string[] } = {},
) {
  const calls: string[] = [];
  const emitter = new EventEmitter();
  const snapshot: WorkflowSnapshot = {
    name,
    phases,
    logs: [],
    agents,
    agentCount: agents.length,
    runningCount: agents.filter((a) => a.status === "running").length,
    doneCount: agents.filter((a) => a.status === "done").length,
    errorCount: 0,
  };
  const runs = [
    {
      runId: "run-1",
      workflowName: name,
      status: "running",
      phases,
      agents,
      logs: [],
      script: "export default async () => {}",
    },
    { runId: "run-0", workflowName: "older", status: "completed", phases: [], agents: [], logs: [] },
  ] as unknown as PersistedRunState[];
  let autoResumeAgentFailures = false;
  const manager = Object.assign(emitter, {
    listRuns: () => runs,
    listAllRuns: () => runs,
    getRun: (id: string) =>
      id === "run-1" ? ({ runId: "run-1", status: "running", snapshot } as unknown as ManagedRun) : undefined,
    pause: (id: string) => {
      calls.push(`pause:${id}`);
      return true;
    },
    stop: (id: string) => {
      calls.push(`stop:${id}`);
      return true;
    },
    resume: (id: string) => {
      calls.push(`resume:${id}`);
      return Promise.resolve(true);
    },
    getAutoResumeAgentFailures: () => autoResumeAgentFailures,
    setAutoResumeAgentFailures: (enabled: boolean) => {
      autoResumeAgentFailures = enabled;
    },
    startInBackground: (script: string) => {
      calls.push(`start:${script.length}`);
      return { runId: "run-2" };
    },
  });
  return { manager: manager as unknown as WorkflowManager, calls, emitter, runs };
}

export function defaultAgents(): WorkflowAgentSnapshot[] {
  return [
    agent(1, "Scan", "done", { resultPreview: "found 2", model: "fast-llm/model" }),
    agent(2, "Scan", "done", { result: { findings: 1 } }),
    agent(3, "Report", "running", {
      history: [
        { role: "assistant", kind: "toolCall", toolName: "read", text: '{"path":"README.md"}' },
        { role: "tool", kind: "toolResult", toolName: "edit", text: "{}", diff: "+1 new line\n-1 old line" },
      ],
    }),
  ];
}

export function savedWorkflow(name: string): SavedWorkflow {
  return {
    name,
    description: `${name} description`,
    script: "export default async () => {}",
    location: "project",
    source: "project",
    path: `/project/.pi/workflows/${name}.json`,
    savedAt: "2026-12-01T00:00:00.000Z",
  };
}

export function fakeStorage(names: string[] = ["nightly"]) {
  const store = new Map(names.map((name) => [name, savedWorkflow(name)]));
  const storage = {
    list: () => [...store.values()],
    load: (name: string) => store.get(name) ?? null,
    save: (input: Omit<SavedWorkflow, "path" | "source" | "savedAt">) => {
      const saved = { ...savedWorkflow(input.name), ...input };
      store.set(input.name, saved);
      return saved;
    },
    delete: (workflow: SavedWorkflow) => {
      const current = store.get(workflow.name);
      if (!current || savedWorkflowRevision(current) !== savedWorkflowRevision(workflow)) {
        return { ok: false as const, code: "stale" as const, message: "changed" };
      }
      store.delete(workflow.name);
      return { ok: true as const };
    },
    rename: (workflow: SavedWorkflow, name: string) => {
      store.delete(workflow.name);
      const renamed = { ...workflow, name, path: `/project/.pi/workflows/${name}.json` };
      store.set(name, renamed);
      return { ok: true as const, workflow: renamed };
    },
  };
  return { storage: storage as unknown as WorkflowStorage, store };
}

export function webHost(bus = createEventBus()) {
  let factoryRunning = false;
  const claims: Claim[] = [];
  const notified: Array<{ message: string; type?: string }> = [];
  let renders = 0;
  let settle: ((value: unknown) => void) | undefined;
  let component: { dispose?(): void } | undefined;
  bus.on(PI_WEB_CLAIM_UI_EVENT, (data: unknown) => {
    claims.push({ ...(data as Omit<Claim, "duringFactory">), duringFactory: factoryRunning });
  });
  const ui = {
    notify: (message: string, type?: string) => notified.push({ message, type }),
    custom: (factory: (...args: unknown[]) => unknown) =>
      new Promise((resolve) => {
        settle = resolve;
        const tui = { requestRender: () => renders++, terminal: { rows: 24, columns: 100 } };
        const theme = { fg: (_c: string, s: string) => s, bg: (_c: string, s: string) => s, bold: (s: string) => s };
        factoryRunning = true;
        try {
          component = factory(tui, theme, {}, resolve) as { dispose?(): void };
        } finally {
          factoryRunning = false;
        }
      }),
  } as unknown as ExtensionUIContext;
  const pi = { events: bus, getCommands: () => [], registerCommand: () => {} } as unknown as ExtensionAPI;
  /** The card's cancel(): Pi Web settles the request and disposes the component. */
  const cancel = () => {
    component?.dispose?.();
    settle?.(undefined);
  };
  return { bus, pi, ui, claims, notified, renders: () => renders, cancel };
}

export function open(managerParts = fakeManager(), storageParts = fakeStorage()) {
  const host = webHost();
  const closed = openWorkflowNavigator(host.pi, managerParts.manager, host.ui, {
    storage: storageParts.storage,
    saveAutoResumeAgentFailures: () => {},
  });
  assert.equal(host.claims.length, 1, "the navigator claims its request once");
  const claim = host.claims[0];
  const props = () => claim.props();
  const send = (message: unknown) => claim.onMessage(message);
  return { ...host, ...managerParts, ...storageParts, claim, props, send, closed };
}
