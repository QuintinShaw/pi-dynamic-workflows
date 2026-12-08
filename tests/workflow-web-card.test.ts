import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowAgentSnapshot, WorkflowSnapshot } from "../src/display.js";
import type { PersistedRunState } from "../src/run-persistence.js";
import { registerWorkflowCommands } from "../src/workflow-commands.js";
import type { ManagedRun, WorkflowManager } from "../src/workflow-manager.js";
import { type SavedWorkflow, savedWorkflowRevision, type WorkflowStorage } from "../src/workflow-saved.js";
import { openWorkflowNavigator } from "../src/workflow-ui.js";
import {
  PI_WEB_CLAIM_UI_EVENT,
  savedKey,
  WEB_CARD_PROPS_BUDGET,
  type WebCardProps,
  WORKFLOWS_WEB_CARD_ENTRY,
} from "../src/workflow-web-card.js";

/**
 * Pi Web's card for the `/workflows` navigator, on Pi's real event bus. `ui.custom`
 * stands in for Pi Web's: it runs the factory synchronously and records a claim
 * emitted while the factory runs, which is how Pi Web ties a claim to its request.
 */

interface Claim {
  entry: string;
  placement: string;
  props: () => WebCardProps;
  onMessage: (message: unknown) => void;
  duringFactory: boolean;
}

function agent(id: number, phase: string, status: WorkflowAgentSnapshot["status"], extra = {}): WorkflowAgentSnapshot {
  return { id, label: `agent ${id}`, phase, prompt: `prompt ${id}`, status, tokens: 100 * id, ...extra };
}

/** One running run with two phases, one finished run, and an event emitter like the real manager. */
function fakeManager(agents: WorkflowAgentSnapshot[] = defaultAgents()) {
  const calls: string[] = [];
  const emitter = new EventEmitter();
  const snapshot: WorkflowSnapshot = {
    name: "audit",
    phases: ["Scan", "Report"],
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
      workflowName: "audit",
      status: "running",
      phases: ["Scan", "Report"],
      agents,
      logs: [],
      script: "export default async () => {}",
    },
    { runId: "run-0", workflowName: "older", status: "completed", phases: [], agents: [], logs: [] },
  ] as unknown as PersistedRunState[];
  const manager = Object.assign(emitter, {
    listRuns: () => runs,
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
    startInBackground: (script: string) => {
      calls.push(`start:${script.length}`);
      return { runId: "run-2" };
    },
  });
  return { manager: manager as unknown as WorkflowManager, calls, emitter, runs };
}

function defaultAgents(): WorkflowAgentSnapshot[] {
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

function savedWorkflow(name: string): SavedWorkflow {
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

function fakeStorage(names: string[] = ["nightly"]) {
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

function webHost(bus = createEventBus()) {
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

function open(managerParts = fakeManager(), storageParts = fakeStorage()) {
  const host = webHost();
  const closed = openWorkflowNavigator(host.pi, managerParts.manager, host.ui, { storage: storageParts.storage });
  assert.equal(host.claims.length, 1, "the navigator claims its request once");
  const claim = host.claims[0];
  const props = () => claim.props();
  const send = (message: unknown) => claim.onMessage(message);
  return { ...host, ...managerParts, ...storageParts, claim, props, send, closed };
}

test("the navigator claims its custom() for the card from the factory, in a panel tab", async () => {
  const { claim, cancel, closed } = open();
  assert.equal(claim.duringFactory, true);
  assert.equal(claim.entry, WORKFLOWS_WEB_CARD_ENTRY);
  assert.equal(claim.placement, "panel");
  assert.equal(typeof claim.props, "function");
  assert.equal(typeof claim.onMessage, "function");
  cancel();
  assert.equal(await closed, undefined);
});

test("the card module ships in the package and exports the card factory", async () => {
  const path = WORKFLOWS_WEB_CARD_ENTRY.replace(/^\.\//, "");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { files: string[] };
  assert.ok(
    pkg.files.some((entry) => path === entry || path.startsWith(entry.endsWith("/") ? entry : `${entry}/`)),
    `${path} must be in package.json files`,
  );
  const url = new URL(`../${path}`, import.meta.url);
  assert.ok(existsSync(url));
  // A plain-JS browser module; importing it touches no DOM until the card is called.
  const mod = (await import(url.href)) as { default: unknown };
  assert.equal(typeof mod.default, "function");
});

test("a host without an event bus still opens the TUI navigator", async () => {
  const { manager } = fakeManager();
  let factoryRan = false;
  const ui = {
    notify: () => {},
    custom: (factory: (...args: unknown[]) => unknown) => {
      factory({ requestRender: () => {} }, { fg: (_c: string, s: string) => s, bold: (s: string) => s }, {}, () => {});
      factoryRan = true;
      return Promise.resolve();
    },
  } as unknown as ExtensionUIContext;
  await openWorkflowNavigator({} as ExtensionAPI, manager, ui);
  assert.equal(factoryRan, true);
});

test("props walk runs, a run's phases and agents, and an agent's detail", () => {
  const { props, send, cancel } = open();
  const top = props();
  assert.deepEqual(top.view, { kind: "runs" });
  assert.deepEqual(
    top.runs.map((run) => [run.runId, run.name, run.status, run.done, run.total]),
    [
      ["run-1", "audit", "running", 2, 3],
      ["run-0", "older", "completed", 0, 0],
    ],
  );
  assert.deepEqual(
    top.saved.map((saved) => saved.name),
    ["nightly"],
  );
  assert.equal(top.run, undefined);

  send({ type: "open", view: { kind: "run", runId: "run-1" } });
  const run = props();
  assert.deepEqual(
    run.run?.phases.map((phase) => [phase.title, phase.done, phase.total, phase.agents.map((a) => a.status)]),
    [
      ["Scan", 2, 2, ["done", "done"]],
      ["Report", 0, 1, ["running"]],
    ],
  );
  assert.equal(run.run?.phases[0].agents[0].model, "fast-llm/model");

  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 2 } });
  assert.deepEqual(props().agent?.result, { text: '{\n  "findings": 1\n}', truncated: false, json: true });

  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 3 } });
  const detail = props().agent;
  assert.equal(detail?.status, "running");
  assert.equal(detail?.prompt.text, "prompt 3");
  assert.deepEqual(
    detail?.history.map((entry) => [entry.label, entry.text, entry.diff ?? false]),
    [
      ["assistant tool read", '{"path":"README.md"}', false],
      ["tool edit", "+1 new line\n-1 old line", true],
    ],
  );

  send({ type: "back" });
  assert.deepEqual(props().view, { kind: "run", runId: "run-1" });
  send({ type: "back" });
  assert.deepEqual(props().view, { kind: "runs" });
  cancel();
});

test("a view whose run or agent is gone steps back to what still exists", () => {
  const { props, send, cancel } = open();
  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 99 } });
  assert.deepEqual(props().view, { kind: "run", runId: "run-1" });
  send({ type: "open", view: { kind: "run", runId: "missing" } });
  assert.deepEqual(props().view, { kind: "runs" });
  send({ type: "open", view: { kind: "saved", key: "missing" } });
  assert.deepEqual(props().view, { kind: "runs" });
  send({ type: "open", view: { kind: "nonsense" } });
  send("not an object");
  assert.deepEqual(props().view, { kind: "runs" });
  cancel();
});

test("the filter narrows runs and saved workflows as the TUI's does", () => {
  const { props, send, cancel } = open(fakeManager(), fakeStorage(["nightly", "weekly"]));
  send({ type: "filter", text: "week\u0007" });
  const filtered = props();
  assert.equal(filtered.filter, "week");
  assert.deepEqual(filtered.runs, []);
  assert.deepEqual(
    filtered.saved.map((saved) => saved.name),
    ["weekly"],
  );
  cancel();
});

test("run actions go through the navigator's own actions", () => {
  const { send, calls, notified, cancel } = open();
  send({ type: "pause", runId: "run-1" });
  send({ type: "stop", runId: "run-1" });
  send({ type: "restart", runId: "run-1" });
  send({ type: "stop", runId: "run-0" });
  send({ type: "restart", runId: "run-0" });
  assert.deepEqual(calls, ["pause:run-1", "stop:run-1", `start:${"export default async () => {}".length}`]);
  assert.deepEqual(notified, [
    { message: "Paused run-1", type: "info" },
    { message: "Stopped run-1", type: "info" },
    { message: "Restarted audit as run-2", type: "info" },
    { message: "Cannot stop run-0", type: "warning" },
    { message: "Cannot restart run-0 (no script saved)", type: "warning" },
  ]);
  cancel();
});

test("save, rename and delete act on exactly the saved workflow the card showed", () => {
  const { props, send, store, notified, cancel } = open();
  send({ type: "save", runId: "run-1" });
  assert.ok(store.has("audit"));
  assert.deepEqual(notified.at(-1), { message: "Saved /audit", type: "info" });

  const nightly = props().saved.find((saved) => saved.name === "nightly");
  assert.ok(nightly);
  send({ type: "open", view: { kind: "saved", key: nightly.key } });
  assert.equal(props().savedDetail?.name, "nightly");

  send({ type: "renameSaved", key: nightly.key, name: "bad name" });
  assert.match(notified.at(-1)?.message ?? "", /slash-command-safe/);
  assert.ok(store.has("nightly"));

  send({ type: "renameSaved", key: nightly.key, name: "daily" });
  assert.deepEqual(notified.at(-1), { message: "Renamed /nightly to /daily", type: "info" });
  const renamed = props();
  assert.equal(renamed.savedDetail?.name, "daily", "the open view follows the rename");
  const daily = store.get("daily");
  assert.ok(daily);
  assert.equal(renamed.savedDetail?.key, savedKey(daily));

  // The old key no longer names anything: a stale delete changes nothing.
  send({ type: "deleteSaved", key: nightly.key });
  assert.deepEqual(notified.at(-1), { message: "Saved workflow no longer exists.", type: "warning" });
  assert.ok(store.has("daily"));

  send({ type: "deleteSaved", key: savedKey(daily) });
  assert.deepEqual(notified.at(-1), { message: "Deleted /daily", type: "info" });
  assert.equal(store.has("daily"), false);
  assert.deepEqual(props().view, { kind: "runs" });
  cancel();
});

test("an action that throws is reported, not raised into Pi Web", () => {
  const parts = fakeManager();
  (parts.manager as unknown as { stop: () => never }).stop = () => {
    throw new Error("ENOSPC: no space left on device");
  };
  const { send, notified, cancel } = open(parts);
  assert.doesNotThrow(() => send({ type: "stop", runId: "run-1" }));
  assert.equal(notified.at(-1)?.type, "error");
  assert.match(notified.at(-1)?.message ?? "", /Workflow action failed: ENOSPC/);
  cancel();
});

test("props stay within Pi Web's 64 KiB, cutting long text and marking it", () => {
  const huge = "x".repeat(200_000);
  const history = Array.from({ length: 40 }, (_, i) => ({
    role: "assistant" as const,
    kind: "text" as const,
    text: `${i}:${"y".repeat(2000)}`,
  }));
  const agents = [
    agent(1, "Scan", "done", { result: huge, prompt: huge, history }),
    ...Array.from({ length: 500 }, (_, i) => agent(i + 2, `Phase ${i % 20}`, "done", { label: "z".repeat(400) })),
  ];
  const { props, send, cancel } = open(
    fakeManager(agents),
    fakeStorage(Array.from({ length: 300 }, (_, i) => `w${i}`)),
  );
  for (const view of [
    { kind: "runs" },
    { kind: "run", runId: "run-1" },
    { kind: "agent", runId: "run-1", agentId: 1 },
  ]) {
    send({ type: "open", view });
    const current = props();
    assert.deepEqual(current.view, view);
    assert.ok(JSON.stringify(current).length <= WEB_CARD_PROPS_BUDGET, `${view.kind} props fit`);
  }
  const detail = props().agent;
  assert.equal(detail?.result?.truncated, true);
  assert.equal(detail?.prompt.truncated, true);
  assert.ok((detail?.historyOmitted ?? 0) > 0);
  cancel();
});

test("history updates redraw while the card shows that agent, and stop when it closes", async () => {
  const parts = fakeManager();
  const { send, renders, emitter, cancel } = open(parts);
  const before = renders();
  emitter.emit("agentHistory", { runId: "run-1", agentId: 3 });
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(renders(), before, "not shown: no redraw");

  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 3 } });
  emitter.emit("agentHistory", { runId: "run-1", agentId: 3 });
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(renders(), before + 1);

  cancel();
  assert.equal(emitter.listenerCount("agentHistory"), 0);
  assert.equal(emitter.listenerCount("agentEnd"), 0);
});

test("/workflows in RPC mode opens no custom() and makes no claim", async () => {
  const bus = createEventBus();
  const claims: unknown[] = [];
  bus.on(PI_WEB_CLAIM_UI_EVENT, (data: unknown) => claims.push(data));
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  const printed: string[] = [];
  const pi = {
    events: bus,
    getCommands: () => [],
    registerCommand: (_name: string, spec: { handler: typeof handler }) => {
      handler = spec.handler;
    },
    sendMessage: async (message: { content: string }) => {
      printed.push(message.content);
    },
  } as unknown as ExtensionAPI;
  registerWorkflowCommands(pi, fakeManager().manager);
  let customCalled = false;
  await handler?.("", {
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: () => {},
      custom: () => {
        customCalled = true;
        return Promise.resolve();
      },
    },
  });
  assert.equal(customCalled, false);
  assert.deepEqual(claims, []);
  assert.match(printed[0] ?? "", /Workflow runs:/);
});
