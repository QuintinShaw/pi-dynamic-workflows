/**
 * Browser-level tests for Pi Web's `/workflows` card (web/workflows-card.js), in happy-dom.
 *
 * The card runs against the real extension side: its props come from the navigator's own
 * `props()` over fake runs and saved workflows, and every `card.send()` goes back through
 * `onMessage`, as Pi Web relays them. So a change to NavigatorModel or the props shape that
 * the card does not follow fails here, and each message the card sends is checked against
 * the protocol (WebCardMessage).
 */

import assert from "node:assert/strict";
import test from "node:test";
import { Window } from "happy-dom";
import type { PersistedRunState } from "../src/run-persistence.js";
import type { WebCardProps } from "../src/workflow-web-card.js";
import { agent, defaultAgents, fakeManager, type fakeStorage, open } from "./helpers/web-card-fakes.js";

type CardFactory = (card: CardApi) => { update(next: CardApi): void; dispose(): void };

interface CardApi {
  el: HTMLElement;
  props: WebCardProps;
  send(message: unknown): void;
  cancel(): void;
  done(value?: unknown): void;
}

const { default: workflowsCard } = (await import("../web/workflows-card.js")) as { default: CardFactory };

const GLOBALS = [
  "window",
  "document",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLButtonElement",
  "KeyboardEvent",
  "Event",
];

/** A message the extension understands, as `WebCardMessage` and `WebCardView` define it. */
function assertProtocol(message: unknown): void {
  assert.ok(message && typeof message === "object", "a message is an object");
  const m = message as Record<string, unknown>;
  const id = (value: unknown) => typeof value === "string" && value.length > 0;
  switch (m.type) {
    case "open": {
      const view = m.view as Record<string, unknown>;
      const ok =
        view?.kind === "runs" ||
        (view?.kind === "run" && id(view.runId)) ||
        (view?.kind === "agent" && id(view.runId) && Number.isSafeInteger(view.agentId)) ||
        (view?.kind === "saved" && id(view.key));
      assert.ok(ok, `open names a view: ${JSON.stringify(m)}`);
      return;
    }
    case "back":
      return;
    case "filter":
      assert.equal(typeof m.text, "string");
      return;
    case "pause":
    case "stop":
    case "resume":
    case "save":
      assert.ok(id(m.runId), `${m.type} names a run`);
      return;
    case "toggleAutoResume":
      return;
    case "deleteSaved":
      assert.ok(id(m.key));
      return;
    case "renameSaved":
      assert.ok(id(m.key) && typeof m.name === "string");
      return;
    default:
      assert.fail(`unknown message ${JSON.stringify(m)}`);
  }
}

/**
 * The card mounted in a fresh document, wired to the extension side. With `deferred`, sends
 * wait for `deliver()`, as they wait on Pi Web's round trip; otherwise they apply at once.
 */
function mount(
  options: {
    manager?: ReturnType<typeof fakeManager>;
    storage?: ReturnType<typeof fakeStorage>;
    deferred?: boolean;
  } = {},
) {
  const window = new Window({ url: "https://card.test/" });
  const saved = new Map(GLOBALS.map((name) => [name, (globalThis as Record<string, unknown>)[name]]));
  for (const name of GLOBALS) {
    (globalThis as Record<string, unknown>)[name] =
      name === "window" ? window : (window as unknown as Record<string, unknown>)[name];
  }
  const host = open(options.manager, options.storage);
  const document = window.document as unknown as Document;
  const el = document.createElement("div");
  el.id = "card";
  document.body.append(el);
  const sent: Array<Record<string, unknown>> = [];
  const queue: unknown[] = [];
  let cancelled = false;
  const snapshot = () => JSON.parse(JSON.stringify(host.claim.props())) as WebCardProps;
  const api: CardApi = {
    el,
    props: snapshot(),
    send(message) {
      assertProtocol(message);
      sent.push(message as Record<string, unknown>);
      queue.push(JSON.parse(JSON.stringify(message)));
      if (!options.deferred) deliver();
    },
    cancel() {
      cancelled = true;
    },
    done() {},
  };
  const instance = workflowsCard(api);
  /** Hand the queued messages to the extension, then draw its new props, as Pi Web does. */
  function deliverOne() {
    assert.ok(queue.length);
    host.claim.onMessage(queue.shift());
    refresh();
  }
  function deliver() {
    while (queue.length) host.claim.onMessage(queue.shift());
    refresh();
  }
  /** A render: the card gets the props as they are now. */
  function refresh() {
    instance.update({ ...api, props: snapshot() });
  }
  const $ = <T extends Element = HTMLElement>(selector: string) => document.querySelector(selector) as T | null;
  const $$ = (selector: string) => [...document.querySelectorAll(selector)] as HTMLElement[];
  /** A key press on what has focus, with the browser's own Enter/Space activation of a button. */
  function press(key: string, init: { repeat?: boolean } = {}) {
    // A redraw can remove the focused element; keys then go to the body, as in a browser.
    const active = document.activeElement as HTMLElement | null;
    const target = active?.isConnected ? active : (document.body as HTMLElement);
    const event = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event as unknown as Event);
    if (!event.defaultPrevented && (key === "Enter" || key === " ") && target instanceof window.HTMLButtonElement) {
      target.click();
    }
  }
  function type(input: HTMLInputElement, text: string) {
    input.focus();
    input.value = text;
    input.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  }
  const button = (label: string) => {
    const found = $$("button").find((node) => node.textContent === label);
    assert.ok(found, `a ${label} button`);
    return found;
  };
  const text = () => ($(".wf")?.textContent ?? "").replace(/\s+/g, " ");
  async function close() {
    instance.dispose();
    host.cancel();
    await window.happyDOM.close();
    for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value;
  }
  return {
    ...host,
    window,
    document,
    sent,
    deliver,
    deliverOne,
    refresh,
    press,
    type,
    button,
    text,
    $,
    $$,
    close,
    view: () => host.claim.props().view,
    cancelled: () => cancelled,
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the card draws the extension's props and walks runs, a run and an agent", async () => {
  const card = mount();
  try {
    assert.match(card.text(), /Runs.*audit.*older.*Saved.*\/nightly/);
    card.$$(".wf-row")[0]?.click();
    assert.deepEqual(card.view(), { kind: "run", runId: "run-1" });
    assert.match(card.text(), /audit.*running.*Scan.*Report/);
    card.press("j");
    card.press("Enter");
    assert.deepEqual(card.view(), { kind: "agent", runId: "run-1", agentId: 2 });
    assert.match(card.text(), /agent 2.*Result/);
    card.press("Escape");
    assert.deepEqual(card.view(), { kind: "run", runId: "run-1" });
    card.button("Workflows").click();
    assert.deepEqual(card.view(), { kind: "runs" });
  } finally {
    await card.close();
  }
});

test("Enter on a focused Cancel cancels a delete, and only Confirm or a fresh x deletes", async () => {
  const card = mount();
  try {
    card.$$(".wf-row").at(-1)?.click();
    assert.equal(card.view().kind, "saved");
    card.button("Delete").click();
    assert.ok(card.$(".wf-confirm:not([hidden])"), "the confirm bar is shown");
    card.button("Cancel").focus();
    card.press("Enter");
    assert.ok(card.$(".wf-confirm[hidden]"), "Cancel closed the confirm bar");
    assert.ok(card.store.has("nightly"), "nothing was deleted");
    assert.ok(!card.sent.some((m) => m.type === "deleteSaved"));

    // Space on Cancel, and Enter with nothing focused, do not delete either.
    card.button("Delete").click();
    card.button("Cancel").focus();
    card.press(" ");
    card.button("Delete").click();
    (card.document.activeElement as HTMLElement | null)?.blur();
    card.press("Enter");
    assert.ok(card.store.has("nightly"));

    // A focused Confirm confirms with Enter, as a button does.
    card.button("Confirm").focus();
    card.press("Enter");
    assert.ok(!card.store.has("nightly"), "Confirm deleted it");
  } finally {
    await card.close();
  }
});

test("holding a destructive key does not confirm it: a repeat never acts", async () => {
  const card = mount();
  try {
    card.$$(".wf-row")[0]?.click();
    card.press("x");
    assert.ok(card.$(".wf-confirm:not([hidden])"), "x asks first");
    for (let i = 0; i < 5; i++) card.press("x", { repeat: true });
    assert.deepEqual(card.calls, [], "held x stopped nothing");
    assert.ok(card.$(".wf-confirm:not([hidden])"), "still asking");
    card.press("x");
    assert.deepEqual(card.calls, ["stop:run-1"], "a fresh x confirms");

    // A held p, r, a or s opens nothing and acts on nothing; a held Esc does not close the card.
    card.press("p", { repeat: true });
    card.press("r", { repeat: true });
    card.press("a", { repeat: true });
    card.press("s", { repeat: true });
    assert.deepEqual(card.calls, ["stop:run-1"]);
    assert.ok(card.$(".wf-confirm[hidden]"));
    card.press("Escape", { repeat: true });
    assert.deepEqual(card.view(), { kind: "run", runId: "run-1" });
    card.press("Escape");
    card.press("Escape", { repeat: true });
    assert.equal(card.cancelled(), false, "a held Esc did not close the card");
  } finally {
    await card.close();
  }
});

test("Enter right after typing a filter opens a row of the filtered list, never the old selection", async () => {
  const card = mount({ deferred: true });
  try {
    const filter = card.$<HTMLInputElement>(".wf-filter");
    assert.ok(filter);
    // No match: Enter before the debounce sends the filter and opens nothing.
    card.type(filter, "zzz");
    card.press("Enter");
    assert.deepEqual(
      card.sent.map((m) => m.type),
      ["filter"],
    );
    card.deliver();
    assert.equal(card.view().kind, "runs");
    assert.match(card.text(), /No matching workflows/);

    // A match: the run that was selected before is not opened; the saved workflow is.
    card.type(filter, "nightly");
    card.press("Enter");
    card.deliver();
    card.deliver();
    assert.equal(card.view().kind, "saved");
    await sleep(200);
    assert.equal(card.sent.filter((m) => m.type === "open").length, 1);
  } finally {
    await card.close();
  }
});

test("pending filters block actions on stale runs and saved rows, including clicks", async () => {
  const card = mount({ deferred: true });
  try {
    const filter = card.$<HTMLInputElement>(".wf-filter");
    assert.ok(filter);
    card.type(filter, "nightly");
    card.press("ArrowDown");
    for (const key of ["r", "s", "p", "p", "x", "x", "End", "r", "x", "x"]) card.press(key);
    card.$(".wf-row")?.click();
    assert.deepEqual(
      card.sent.map((m) => m.type),
      ["filter"],
    );
    assert.ok(card.$(".wf-confirm[hidden]"));
    card.deliver();
    card.press("r");
    card.deliver();
    assert.ok(card.$(".wf-rename input"));
  } finally {
    await card.close();
  }
});

test("Enter waits for the latest query even when an earlier response arrives after blur", async () => {
  const card = mount({ deferred: true });
  try {
    const filter = card.$<HTMLInputElement>(".wf-filter");
    assert.ok(filter);
    card.type(filter, "nightly");
    card.press("ArrowDown");
    card.type(filter, "nomatch");
    card.press("Enter");
    card.deliverOne();
    assert.equal(filter.value, "nomatch");
    card.press("r");
    card.deliverOne();
    assert.match(card.text(), /No matching workflows/);
    assert.deepEqual(
      card.sent.map((m) => m.type),
      ["filter", "filter"],
    );
    assert.equal(card.view().kind, "runs");
  } finally {
    await card.close();
  }
});

test("repeated queries wait for their own response and Escape cancels deferred opening", async () => {
  const card = mount({ deferred: true });
  try {
    const filter = card.$<HTMLInputElement>(".wf-filter");
    assert.ok(filter);
    for (const query of ["nightly", "xxx", "nightly"]) {
      card.type(filter, query);
      card.press("Enter");
    }
    card.deliverOne();
    card.deliverOne();
    assert.equal(card.sent.length, 3);
    card.deliverOne();
    assert.equal(card.sent.at(-1)?.type, "open");
    card.deliver();
    card.press("Escape");
    card.deliver();
    card.type(filter, "a".repeat(500));
    card.press("Enter");
    assert.equal(card.sent.at(-1)?.text, "a".repeat(200));
    card.press("Escape");
    card.deliverOne();
    card.deliverOne();
    assert.equal(filter.value, "");
    assert.equal(card.sent.filter((m) => m.type === "open").length, 1);
  } finally {
    await card.close();
  }
});

test("a late filter response updates the list without opening a row after timeout", async (t) => {
  const card = mount({ deferred: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const filter = card.$<HTMLInputElement>(".wf-filter");
    assert.ok(filter);
    card.type(filter, "nightly");
    card.press("Enter");
    t.mock.timers.tick(5001);
    card.deliverOne();
    assert.equal(card.view().kind, "runs");
    assert.deepEqual(
      card.sent.map((m) => m.type),
      ["filter"],
    );
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /nightly/);
  } finally {
    t.mock.timers.reset();
    await card.close();
  }
});

test("selection follows the row, not its index, when a background run is added above it", async () => {
  const manager = fakeManager();
  const card = mount({ manager });
  try {
    card.press("j");
    card.press("j");
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /nightly/);
    manager.runs.unshift({
      runId: "run-9",
      workflowName: "newer",
      status: "running",
      phases: [],
      agents: [],
      logs: [],
    } as unknown as PersistedRunState);
    card.refresh();
    assert.match(card.text(), /newer/);
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /nightly/, "still on nightly");
    card.press("Enter");
    assert.equal(card.view().kind, "saved");
  } finally {
    await card.close();
  }
});

test("r resumes the selected run, while u no longer acts", async () => {
  const manager = fakeManager();
  const run = manager.runs[0];
  assert.ok(run);
  run.status = "paused";
  const card = mount({ manager });
  try {
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /audit/);
    card.press("r");
    assert.deepEqual(card.calls, ["resume:run-1"]);
    card.press("u");
    assert.deepEqual(card.calls, ["resume:run-1"]);
  } finally {
    await card.close();
  }
});

test("r on a saved workflow in the list opens it with the rename box", async () => {
  const card = mount();
  try {
    card.press("End");
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /nightly/);
    card.press("r");
    assert.equal(card.view().kind, "saved");
    const input = card.$<HTMLInputElement>(".wf-rename input");
    assert.ok(input, "the rename box is open");
    assert.equal(input.value, "nightly");

    // A refused name keeps the box and the text; a good one renames.
    card.type(input, "bad name");
    card.press("Enter");
    assert.equal(card.$<HTMLInputElement>(".wf-rename input")?.value, "bad name");
    assert.ok(card.notified.some((n) => /slash-command-safe/.test(n.message)));
    card.type(card.$<HTMLInputElement>(".wf-rename input") as HTMLInputElement, "weekly");
    card.press("Enter");
    card.press("Enter", { repeat: true });
    assert.ok(card.store.has("weekly") && !card.store.has("nightly"));
    assert.equal(card.$(".wf-rename"), null, "the box closed on success");
    assert.match(card.$(".wf-title")?.textContent ?? "", /\/weekly/);
  } finally {
    await card.close();
  }
});

test("live updates redraw what changed and keep the card's place", async () => {
  const agents = defaultAgents();
  const card = mount({ manager: fakeManager(agents) });
  try {
    card.$$(".wf-row")[0]?.click();
    card.press("End");
    const selected = card.$(".wf-row.sel")?.textContent;
    const runningAgent = agents[2];
    assert.ok(runningAgent);
    runningAgent.status = "done";
    runningAgent.result = "all clear";
    card.refresh();
    assert.match(selected ?? "", /agent 3/);
    assert.match(card.$(".wf-row.sel")?.textContent ?? "", /agent 3/, "still on agent 3");
    card.press("Enter");
    assert.match(card.text(), /all clear/);
    const before = card.$(".wf-body")?.firstChild;
    card.refresh();
    assert.equal(card.$(".wf-body")?.firstChild, before, "an update with nothing new draws nothing");
  } finally {
    await card.close();
  }
});

test("a view too large to send shows a notice the person can leave", async () => {
  const controls = "\u0001".repeat(400);
  const many = Array.from({ length: 60 }, (_, i) =>
    agent(i + 1, controls, "done", { label: controls, model: controls }),
  );
  const card = mount({ manager: fakeManager(many) });
  try {
    card.$$(".wf-row")[0]?.click();
    assert.match(card.text(), /too large to show here/);
    card.press("Escape");
    assert.deepEqual(card.view(), { kind: "runs" });
    assert.match(card.text(), /audit/);
  } finally {
    await card.close();
  }
});
