import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import fc from "fast-check";
import { registerWorkflowCommands } from "../src/workflow-commands.js";
import type { SavedWorkflow } from "../src/workflow-saved.js";
import { openWorkflowNavigator } from "../src/workflow-ui.js";
import {
  PI_WEB_CLAIM_UI_EVENT,
  savedKey,
  WEB_CARD_PROPS_BUDGET,
  type WebCardProps,
  WORKFLOWS_WEB_CARD_ENTRY,
} from "../src/workflow-web-card.js";
import { agent, fakeManager, fakeStorage, open } from "./helpers/web-card-fakes.js";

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

test("run actions go through the navigator's own actions", async () => {
  const { send, calls, notified, runs, cancel } = open();
  send({ type: "pause", runId: "run-1" });
  send({ type: "stop", runId: "run-1" });
  runs[0] = { ...runs[0], status: "paused" };
  send({ type: "resume", runId: "run-1" });
  send({ type: "stop", runId: "run-0" });
  send({ type: "resume", runId: "run-0" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["pause:run-1", "stop:run-1", "resume:run-1"]);
  assert.deepEqual(notified, [
    { message: "Paused run-1", type: "info" },
    { message: "Stopped run-1", type: "info" },
    { message: "Cannot stop run-0", type: "warning" },
    { message: "Cannot resume run-0", type: "warning" },
    { message: "Resumed run-1", type: "info" },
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

const VIEWS = [
  { kind: "runs" },
  { kind: "run", runId: "run-1" },
  { kind: "agent", runId: "run-1", agentId: 1 },
] as const;

/** Pi Web's own measure: `JSON.stringify(props).length`, in UTF-16 code units. */
function propsLength(props: WebCardProps): number {
  return JSON.stringify(props).length;
}

test("saved keys are opaque: list props carry no filesystem path", () => {
  const { props, send, store, cancel } = open();
  const list = props();
  const key = list.saved[0]?.key ?? "";
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.ok(!JSON.stringify(list).includes("/project/"), "no path in the list");
  // The saved workflow's own view still shows where it lives.
  send({ type: "open", view: { kind: "saved", key } });
  assert.equal(props().savedDetail?.path, store.get("nightly")?.path);
  cancel();
});

test("views with an id too long to be real are refused", () => {
  const { props, send, cancel } = open();
  send({ type: "open", view: { kind: "run", runId: "r".repeat(10_000) } });
  assert.deepEqual(props().view, { kind: "runs" });
  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 1.5 } });
  assert.deepEqual(props().view, { kind: "runs" });
  cancel();
});

test("open only retains whitelisted view fields and obsolete filters cannot replace the latest query", () => {
  const { props, send, cancel } = open();
  for (const view of [{ kind: "runs" }, { kind: "run", runId: "run-1" }]) {
    send({ type: "open", view: { ...view, extra: "x".repeat(65400) } });
    const shown = props();
    assert.deepEqual(shown.view, view);
    assert.ok(propsLength(shown) <= WEB_CARD_PROPS_BUDGET);
  }
  send({ type: "filter", text: "nightly", filterId: 2 });
  send({ type: "filter", text: "old", filterId: 1 });
  assert.equal(props().filter, "nightly");
  cancel();
});

test("every clipped field keeps a mark that it was cut", () => {
  const long = "w".repeat(80_000);
  const agents = [agent(1, "p".repeat(500), "error", { label: long, error: long, model: long })];
  const { props, send, store, cancel } = open(fakeManager(agents, { name: long }));
  const workflow = store.get("nightly");
  assert.ok(workflow);
  workflow.description = long;
  workflow.parameters = { type: "object", description: long } as unknown as SavedWorkflow["parameters"];
  send({ type: "open", view: { kind: "agent", runId: "run-1", agentId: 1 } });
  const shown = props();
  assert.ok(shown.run?.name.endsWith("…"), "run name");
  const phase = shown.run?.phases.find((candidate) => candidate.title.startsWith("ppp"));
  assert.ok(phase?.title.endsWith("…"), "phase title");
  assert.ok(phase?.agents[0]?.label.endsWith("…"), "agent label");
  assert.equal(shown.agent?.error?.truncated, true);
  assert.ok(shown.agent?.model?.endsWith("…"), "model");
  send({ type: "open", view: { kind: "saved", key: props().saved[0]?.key } });
  const saved = props();
  assert.ok(saved.saved[0]?.description.endsWith("…"), "listed description");
  assert.equal(saved.savedDetail?.description.truncated, true);
  assert.equal(saved.savedDetail?.parameters?.truncated, true);
  cancel();
});

test("a 70k-character saved description and thousands of phases stay within budget", () => {
  const phases = Array.from({ length: 3000 }, (_, i) => `phase ${i} ${"t".repeat(300)}`);
  const agents = phases.map((phase, i) => agent(i + 1, phase, "done"));
  const { props, send, store, cancel } = open(fakeManager(agents, { phases }));
  const workflow = store.get("nightly");
  assert.ok(workflow);
  workflow.description = "d".repeat(70_000);
  for (const view of [...VIEWS, { kind: "saved", key: props().saved[0]?.key }]) {
    send({ type: "open", view });
    const shown = props();
    assert.deepEqual(shown.view, view);
    assert.ok(propsLength(shown) <= WEB_CARD_PROPS_BUDGET, `${view.kind}: ${propsLength(shown)}`);
  }
  send({ type: "open", view: { kind: "run", runId: "run-1" } });
  const run = props().run;
  assert.ok((run?.phasesOmitted ?? 0) > 0);
  assert.ok((run?.agentsOmitted ?? 0) > 0);
  cancel();
});

/** Text that is long, wide in UTF-8, or escaped by JSON: CJK, emoji, lone surrogates, controls, quotes. */
const hostileText = fc
  .tuple(fc.constantFrom("x", "中", "😀", "\uD800", "\u0001", '"', "\\", "\u200B"), fc.nat(80_000))
  .map(([unit, count]) => unit.repeat(count));

test("props never exceed the budget, whatever the text and on every view", () => {
  fc.assert(
    fc.property(
      fc.record({
        name: hostileText,
        description: hostileText,
        text: hostileText,
        phaseCount: fc.integer({ min: 1, max: 400 }),
      }),
      ({ name, description, text, phaseCount }) => {
        const phases = Array.from({ length: phaseCount }, (_, i) => `${i}${text.slice(0, 400)}`);
        const agents = phases.map((phase, i) =>
          agent(i + 1, phase, i % 2 ? "running" : "error", {
            label: text,
            model: text,
            error: text,
            prompt: text,
            result: text,
            history: [{ role: "tool" as const, kind: "toolResult" as const, toolName: text, path: text, text }],
          }),
        );
        const { props, send, store, cancel } = open(fakeManager(agents, { name, phases }), fakeStorage(["a", "b"]));
        for (const workflow of store.values()) {
          workflow.description = description;
          workflow.script = text;
        }
        try {
          for (const view of [...VIEWS, { kind: "saved", key: props().saved[0]?.key }]) {
            send({ type: "open", view });
            const length = propsLength(props());
            assert.ok(length <= WEB_CARD_PROPS_BUDGET, `${view.kind}: ${length}`);
          }
        } finally {
          cancel();
        }
      },
    ),
    { numRuns: 30 },
  );
});

test("when even the smallest caps are too large, a small notice stands in for the view", () => {
  // Every character of a control-character label is escaped to six by JSON.
  const controls = "\u0001".repeat(400);
  const agents = Array.from({ length: 60 }, (_, i) =>
    agent(i + 1, controls, "done", { label: controls, model: controls }),
  );
  const { props, send, cancel } = open(fakeManager(agents));
  send({ type: "open", view: { kind: "run", runId: "run-1" } });
  const shown = props();
  assert.equal(shown.tooLarge, true);
  assert.deepEqual(shown.view, { kind: "run", runId: "run-1" });
  assert.equal(shown.run, undefined);
  assert.ok(propsLength(shown) < 4096, `the notice is small: ${propsLength(shown)}`);
  send({ type: "back" });
  assert.equal(props().tooLarge, undefined);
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
