// The `/workflows` navigator as a Pi Web card (Pi Web's ADR 0008, "A command's card").
// Pi Web loads this file into a sandboxed frame with no network and no imports, so it is
// one self-contained module in plain JavaScript. It draws the props that
// src/workflow-web-card.ts builds and sends back what the person does; the extension owns
// which view is open and runs every action through the TUI navigator's own code. Colors
// are Pi Web's theme variables, so the card follows the app's theme.

const CSS = `
html.fill #card { padding: 0; height: 100%; }
.wf [hidden] { display: none !important; }
.wf { display: flex; flex-direction: column; min-height: 0; color: var(--text); font-size: 13px; }
html.fill .wf { height: 100vh; }
.wf-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--border); }
.wf-crumbs { display: flex; align-items: center; gap: 4px; min-width: 0; flex: 1; font-weight: 600; }
.wf-crumb { font: inherit; padding: 2px 6px; margin: 0; border: 0; border-radius: 6px; background: none; color: var(--text-muted); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 40%; }
.wf-crumb:hover { background: var(--bg-hover); color: var(--text); }
.wf-crumb.here { color: var(--text); cursor: default; background: none; max-width: none; flex-shrink: 1; }
.wf-sep { color: var(--text-dim); }
.wf-filter { font: inherit; width: 150px; min-width: 0; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
.wf-filter:focus { outline: none; border-color: var(--accent); }
.wf-icon { font: inherit; font-size: 16px; line-height: 1; width: 26px; height: 26px; border: 0; border-radius: 6px; background: none; color: var(--text-muted); cursor: pointer; }
.wf-icon:hover { background: var(--bg-hover); color: var(--text); }
.wf-confirm { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: color-mix(in srgb, var(--warning, #d97706) 14%, transparent); border-bottom: 1px solid var(--border); }
.wf-confirm span { flex: 1; }
.wf-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 8px 16px; }
html:not(.fill) .wf-body { max-height: 560px; }
.wf-section { margin: 12px 6px 4px; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text-dim); }
.wf-row { display: flex; align-items: flex-start; gap: 10px; width: 100%; box-sizing: border-box; padding: 7px 8px; margin: 0; border: 1px solid transparent; border-radius: 8px; background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.wf-row:hover { background: var(--bg-hover); }
.wf-row.sel { background: var(--bg-selected, var(--bg-hover)); border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
.wf-main { flex: 1; min-width: 0; }
.wf-name { display: block; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-meta { display: block; margin-top: 1px; font-size: 12px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-side { flex-shrink: 0; font-size: 12px; color: var(--text-muted); font-variant-numeric: tabular-nums; white-space: nowrap; padding-top: 1px; }
.wf-dot { flex-shrink: 0; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: var(--text-dim); }
.wf-dot.accent { background: var(--accent); animation: wf-pulse 1.4s ease-in-out infinite; }
.wf-dot.success { background: var(--success, var(--accent)); }
.wf-dot.danger { background: var(--danger, #dc2626); }
.wf-dot.warning { background: var(--warning, #d97706); }
.wf-dot.muted { background: var(--text-muted); }
@keyframes wf-pulse { 50% { opacity: 0.35; } }
.wf-chip { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; background: var(--bg-subtle, var(--bg-hover)); color: var(--text-muted); }
.wf-chip.accent { color: var(--accent); }
.wf-chip.success { color: var(--success, var(--accent)); }
.wf-chip.danger { color: var(--danger, #dc2626); }
.wf-chip.warning { color: var(--warning, #d97706); }
.wf-title { margin: 6px 6px 2px; font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.wf-sub { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; margin: 0 6px 10px; font-size: 12px; color: var(--text-muted); }
.wf-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 6px 6px; }
.wf-button { font: inherit; font-size: 12px; padding: 4px 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg-panel, var(--bg)); color: var(--text); cursor: pointer; }
.wf-button:hover { background: var(--bg-hover); }
.wf-button.danger { color: var(--danger, #dc2626); }
.wf-button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast, #fff); }
.wf-button:focus-visible, .wf-row:focus-visible, .wf-crumb:focus-visible, .wf-icon:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.wf-phase { display: flex; align-items: baseline; gap: 8px; margin: 14px 6px 4px; }
.wf-phase b { font-weight: 600; }
.wf-phase .wf-side { margin-left: auto; }
.wf-phase.current b { color: var(--accent); }
.wf-block { margin: 8px 6px; }
.wf-block > summary, .wf-label { cursor: pointer; font-size: 12px; font-weight: 600; color: var(--text-muted); padding: 4px 0; }
.wf-label { cursor: default; }
.wf-pre { margin: 4px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--tool-bg, var(--bg-subtle, var(--bg-hover))); font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; }
.wf-pre.prose { font-family: inherit; font-size: 13px; }
.wf-pre .add { color: var(--success, #16a34a); }
.wf-pre .del { color: var(--danger, #dc2626); }
.wf-error { margin: 8px 6px; padding: 8px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--danger, #dc2626) 45%, transparent); color: var(--danger, #dc2626); white-space: pre-wrap; overflow-wrap: anywhere; }
.wf-event { margin-top: 10px; }
.wf-event-head { font-size: 12px; color: var(--text-muted); overflow-wrap: anywhere; }
.wf-event-head.error { color: var(--danger, #dc2626); }
.wf-note, .wf-empty { margin: 8px 6px; font-size: 12px; color: var(--text-dim); }
.wf-empty { margin: 24px 6px; text-align: center; }
.wf-fields { display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; margin: 4px 6px 8px; font-size: 12px; }
.wf-fields dt { color: var(--text-muted); }
.wf-fields dd { margin: 0; overflow-wrap: anywhere; }
.wf-rename { display: flex; gap: 6px; margin: 6px; }
.wf-rename input { flex: 1; min-width: 0; font: inherit; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--accent); background: var(--bg); color: var(--text); }
.wf-foot { padding: 6px 12px; border-top: 1px solid var(--border); font-size: 11px; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
@media (hover: none) { .wf-foot { display: none; } }
@media (prefers-reduced-motion: reduce) { .wf-dot.accent { animation: none; } }
`;

/** A status's dot or chip color and its word for people. */
const TONE = {
  running: "accent",
  paused: "warning",
  completed: "success",
  done: "success",
  failed: "danger",
  error: "danger",
  aborted: "muted",
  skipped: "muted",
};

const SAVED_NAME_HINT = "Use a name without spaces, slashes or control characters.";

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function button(label, className, onClick) {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

/** 842, 35k, 35.7k, 1.3M: the TUI navigator's compact counts. */
function compact(n) {
  if (!n || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  const trim = (s) => (s.endsWith(".0") ? s.slice(0, -2) : s);
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : trim(k.toFixed(1))}k`;
  }
  return `${trim((n / 1_000_000).toFixed(1))}M`;
}

/** "35.7k tok · 1.2M cached", "~" for estimates, "" before anything is counted. */
function tokenText(t) {
  if (!t || t.fresh + t.cacheRead <= 0) return "";
  const text = t.cacheRead > 0 ? `${compact(t.fresh)} tok · ${compact(t.cacheRead)} cached` : `${compact(t.fresh)} tok`;
  return t.estimated ? `~${text}` : text;
}

function costText(cost) {
  if (!(cost > 0)) return "";
  if (cost < 0.0001) return "<$0.0001";
  return `$${cost.toFixed(cost >= 0.01 ? 2 : 4)}`;
}

function shortModel(model) {
  if (!model) return "";
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(slash + 1) : model;
}

function join(parts) {
  return parts.filter(Boolean).join(" · ");
}

function dot(status) {
  const node = el("span", `wf-dot ${TONE[status] || ""}`);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function chip(status) {
  return el("span", `wf-chip ${TONE[status] || ""}`, status);
}

/** A phase's dot, by the TUI's precedence: an error, then running, then all done. */
function phaseStatus(phase) {
  const statuses = phase.agents.map((agent) => agent.status);
  if (statuses.some((status) => TONE[status] === "danger")) return "error";
  if (statuses.includes("running")) return "running";
  return phase.total > 0 && phase.done === phase.total ? "done" : "";
}

/** The part of the props a view draws, so an update that changes none of it draws nothing. */
function viewContent(props) {
  const view = props.view;
  const auto = props.autoResumeAgentFailures;
  if (view.kind === "run") return [props.run, auto];
  if (view.kind === "agent") return [props.run?.name, props.agent, auto];
  if (view.kind === "saved") return [props.savedDetail, auto];
  return [props.runs, props.saved, props.omitted, props.filter, props.filterId, auto];
}

function viewKey(view) {
  return view ? JSON.stringify(view) : "";
}

/** The filter as the extension stores it: no control or format characters, at most 200. */
function cleanFilter(text) {
  return String(text || "")
    .replace(/\p{Cc}|\p{Cf}/gu, "")
    .slice(0, 200);
}

/** A row's identity: a run, a saved workflow or an agent, whatever its position. */
function itemId(view) {
  if (view.kind === "run") return `run:${view.runId}`;
  if (view.kind === "saved") return `saved:${view.key}`;
  if (view.kind === "agent") return `agent:${view.runId}:${view.agentId}`;
  return "";
}

/** Keys that change something or move between views act once per press, never on auto-repeat. */
const ONCE = new Set(["Enter", "ArrowRight", "ArrowLeft", "Escape", "q", "p", "x", "a", "r", "s", "/"]);

export default function workflowsCard(initial) {
  let card = initial;
  /** What the extension sent last. */
  let props = initial.props;
  /** The view drawn last, to tell a new view from an update of the same one. */
  let drawnView = "";
  /** The row the keyboard is on, in the open list, and its id, which outlives a redraw. */
  let selected = 0;
  let selectedId = null;
  /** Enter was pressed before the extension applied the typed filter: open once it has. */
  let openTimer = null;
  let filterId = props?.filterId ?? 0;
  /** An action waiting for a second press: { type, target, text }. */
  let confirm = null;
  /** A saved workflow being renamed: { key, draft }. */
  let renaming = null;
  /** Sections the person opened or closed, per view, so updates keep them. */
  const sections = new Map();
  /** The rows the keyboard walks, with what Enter opens: { id, view, run?, saved? }. */
  let items = [];
  let filterTimer = null;
  /** What the body was drawn from last: view content plus the card's own state. */
  let drawnFrom = "";

  const style = el("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  const root = el("div", "wf");
  const head = el("div", "wf-head");
  const crumbs = el("nav", "wf-crumbs");
  crumbs.setAttribute("aria-label", "Location");
  const filter = el("input", "wf-filter");
  filter.type = "search";
  filter.placeholder = "Filter";
  filter.setAttribute("aria-label", "Filter runs and saved workflows");
  const close = button("×", "wf-icon", closeCard);
  close.setAttribute("aria-label", "Close");
  close.title = "Close";
  head.append(crumbs, filter, close);
  const confirmBar = el("div", "wf-confirm");
  confirmBar.setAttribute("role", "alert");
  const body = el("div", "wf-body");
  const foot = el("div", "wf-foot");
  root.append(head, confirmBar, body, foot);
  card.el.appendChild(root);

  const send = (message) => card.send(message);
  function closeCard() {
    cancelOpen();
    clearTimeout(filterTimer);
    card.cancel();
  }

  function cancelOpen() {
    clearTimeout(openTimer);
    openTimer = null;
  }

  function open(view) {
    cancelOpen();
    send({ type: "open", view });
  }

  function clearFilter() {
    cancelOpen();
    filter.value = "";
    flushFilter();
  }

  filter.addEventListener("input", () => {
    clearTimeout(filterTimer);
    cancelOpen();
    if (confirm) {
      confirm = null;
      draw();
    }
    filterTimer = setTimeout(flushFilter, 150);
  });

  /** Send the typed filter now if it has not been sent. */
  function flushFilter() {
    clearTimeout(filterTimer);
    filterTimer = null;
    if (!filterApplied()) send({ type: "filter", text: cleanFilter(filter.value), filterId: ++filterId });
  }

  /** True once the props reflect what is typed, as the extension cleans it. */
  function filterApplied() {
    return filterId === (props.filterId ?? 0) && cleanFilter(filter.value) === (props.filter || "");
  }

  /** Open the selected row, but only from a list that matches the typed filter. */
  function openSelected() {
    if (props.view.kind === "runs" && !filterApplied()) {
      cancelOpen();
      openTimer = setTimeout(cancelOpen, 5000);
      flushFilter();
      return;
    }
    const item = current();
    if (item) open(item.view);
  }

  function ask(type, target, text) {
    confirm = { type, target, text };
    draw();
  }

  function settle(yes) {
    const pending = confirm;
    confirm = null;
    if (yes && pending) send(Object.assign({ type: pending.type }, pending.target));
    draw();
  }

  /** Pause, stop, resume, save: as the TUI's p, x, r and s. */
  function runAction(type, run) {
    if (type === "pause") ask("pause", { runId: run.runId }, `Pause ${run.name} (${run.runId})?`);
    else if (type === "stop") ask("stop", { runId: run.runId }, `Stop ${run.name} (${run.runId})?`);
    else send({ type, runId: run.runId });
  }

  function savedAction(type, saved) {
    if (type === "delete") ask("deleteSaved", { key: saved.key }, `Delete the saved workflow /${saved.name}?`);
    else if (type === "rename") {
      renaming = { key: saved.key, draft: saved.name };
      // From the list, open the saved workflow with its rename box; draw() keeps it for that key.
      if (props.view.kind === "saved" && props.view.key === saved.key) draw();
      else open({ kind: "saved", key: saved.key });
    }
  }

  function section(key, fallback) {
    const id = `${drawnView}|${key}`;
    return sections.has(id) ? sections.get(id) : fallback;
  }

  function details(key, label, fallbackOpen, fill) {
    const node = el("details", "wf-block");
    node.open = section(key, fallbackOpen);
    node.addEventListener("toggle", () => sections.set(`${drawnView}|${key}`, node.open));
    node.append(el("summary", "", label));
    fill(node);
    return node;
  }

  function pre(text, className) {
    return el("pre", `wf-pre ${className || ""}`, text);
  }

  function diffPre(text) {
    const node = el("pre", "wf-pre");
    for (const line of text.split("\n")) {
      const mark = line.trimStart().charAt(0);
      node.append(el("span", mark === "+" ? "add" : mark === "-" ? "del" : "", `${line}\n`));
    }
    return node;
  }

  function truncatedNote(value) {
    return value?.truncated ? el("div", "wf-note", "Truncated here; the full text is in the run's record.") : null;
  }

  /** A clipped value's text, with "…" where it was cut. */
  function clipped(value) {
    if (!value) return "";
    return value.truncated ? `${value.text}…` : value.text;
  }

  function row(dotStatus, name, meta, side, item) {
    const node = el("button", "wf-row");
    node.type = "button";
    if (dotStatus !== null) node.append(dot(dotStatus));
    const main = el("span", "wf-main");
    main.append(el("span", "wf-name", name));
    if (meta) main.append(el("span", "wf-meta", meta));
    node.append(main);
    if (side) node.append(el("span", "wf-side", side));
    const index = items.length;
    item.id = itemId(item.view);
    items.push(item);
    node.dataset.index = String(index);
    node.addEventListener("click", () => {
      if (props.view.kind === "runs" && !filterApplied()) return;
      selected = index;
      selectedId = item.id;
      open(item.view);
    });
    return node;
  }

  function drawCrumbs() {
    crumbs.replaceChildren();
    const view = props.view;
    const trail = [{ label: "Workflows", view: { kind: "runs" } }];
    if (props.run && (view.kind === "run" || view.kind === "agent")) {
      trail.push({ label: props.run.name, view: { kind: "run", runId: props.run.runId } });
    }
    if (props.agent && view.kind === "agent") trail.push({ label: props.agent.label, view });
    if (props.savedDetail && view.kind === "saved") trail.push({ label: `/${props.savedDetail.name}`, view });
    trail.forEach((step, index) => {
      if (index > 0) crumbs.append(el("span", "wf-sep", "›"));
      const last = index === trail.length - 1;
      const node = button(step.label, last ? "wf-crumb here" : "wf-crumb", () => {
        if (!last) open(step.view);
      });
      node.title = step.label;
      if (last) node.setAttribute("aria-current", "page");
      crumbs.append(node);
    });
  }

  function drawRuns() {
    const runs = props.runs || [];
    const saved = props.saved || [];
    if (!runs.length && !saved.length) {
      body.append(
        el(
          "div",
          "wf-empty",
          props.filter ? "No matching workflows." : "No runs yet. Start one with a background workflow.",
        ),
      );
      return;
    }
    if (runs.length) body.append(el("div", "wf-section", "Runs"));
    for (const run of runs) {
      const meta = join([run.runId, run.status, `${run.done}/${run.total} agents`, tokenText(run), costText(run.cost)]);
      body.append(row(run.status, run.name, meta, "", { view: { kind: "run", runId: run.runId }, run }));
      if (run.failureHint) body.append(el("div", "wf-note", run.failureHint));
    }
    if (props.omitted && props.omitted.runs > 0) {
      body.append(el("div", "wf-note", `${props.omitted.runs} older runs not shown. Filter to find them.`));
    }
    if (saved.length) body.append(el("div", "wf-section", "Saved"));
    for (const workflow of saved) {
      const location = workflow.location === "user" ? "user" : "project";
      body.append(
        row(null, `/${workflow.name}`, workflow.description, location, {
          view: { kind: "saved", key: workflow.key },
          saved: workflow,
        }),
      );
    }
    if (props.omitted && props.omitted.saved > 0) {
      body.append(el("div", "wf-note", `${props.omitted.saved} more saved workflows not shown. Filter to find them.`));
    }
  }

  function drawRun() {
    const run = props.run;
    let done = 0;
    let total = 0;
    const sum = { fresh: 0, cacheRead: 0, estimated: false };
    for (const phase of run.phases) {
      done += phase.done;
      total += phase.total;
      sum.fresh += phase.fresh;
      sum.cacheRead += phase.cacheRead;
      sum.estimated = sum.estimated || phase.estimated;
    }
    const listed = (props.runs || []).find((candidate) => candidate.runId === run.runId);
    body.append(el("div", "wf-title", run.name));
    const sub = el("div", "wf-sub");
    sub.append(
      chip(run.status),
      join([run.runId, `${done}/${total} agents`, tokenText(sum), listed && costText(listed.cost)]),
    );
    body.append(sub);
    if (listed?.failureHint) body.append(el("div", "wf-note", listed.failureHint));
    const actions = el("div", "wf-actions");
    const target = { runId: run.runId, name: run.name };
    if (run.status === "running") actions.append(button("Pause", "wf-button", () => runAction("pause", target)));
    if (run.status === "running" || run.status === "paused") {
      actions.append(button("Stop", "wf-button danger", () => runAction("stop", target)));
    }
    if (listed?.resumable) actions.append(button("Resume", "wf-button", () => runAction("resume", target)));
    actions.append(button("Save", "wf-button", () => runAction("save", target)));
    actions.append(
      button(`Auto-resume: ${props.autoResumeAgentFailures ? "On" : "Off"}`, "wf-button", () =>
        send({ type: "toggleAutoResume" }),
      ),
    );
    body.append(actions);
    if (!run.phases.length) body.append(el("div", "wf-empty", "No agents yet."));
    for (const phase of run.phases) {
      const header = el("div", "wf-phase");
      header.append(dot(phaseStatus(phase)));
      header.append(
        el("b", "", phase.title),
        el("span", "wf-side", join([`${phase.done}/${phase.total}`, tokenText(phase)])),
      );
      body.append(header);
      for (const agent of phase.agents) {
        const side = join([shortModel(agent.model), tokenText(agent)]);
        body.append(
          row(agent.status, agent.label, "", side, { view: { kind: "agent", runId: run.runId, agentId: agent.id } }),
        );
      }
    }
    if (run.phasesOmitted > 0) body.append(el("div", "wf-note", `${run.phasesOmitted} more phases not shown.`));
    if (run.agentsOmitted > 0) body.append(el("div", "wf-note", `${run.agentsOmitted} more agents not shown.`));
  }

  function drawAgent() {
    const agent = props.agent;
    body.append(el("div", "wf-title", agent.label));
    const sub = el("div", "wf-sub");
    sub.append(chip(agent.status), join([agent.phase, shortModel(agent.model), tokenText(agent)]));
    body.append(sub);
    if (agent.error) {
      const code = agent.errorCode ? `${agent.errorCode}${agent.recoverable ? " (recoverable)" : ""}: ` : "";
      body.append(el("div", "wf-error", `${code}${clipped(agent.error)}`));
    }
    if (agent.result) {
      const result = agent.result;
      body.append(
        details("result", "Result", true, (node) => {
          node.append(pre(result.text, result.json ? "" : "prose"));
          const note = truncatedNote(result);
          if (note) node.append(note);
        }),
      );
    }
    body.append(
      details("prompt", "Prompt", !agent.result, (node) => {
        node.append(pre(agent.prompt.text, "prose"));
        const note = truncatedNote(agent.prompt);
        if (note) node.append(note);
      }),
    );
    const count = agent.history.length + agent.historyOmitted;
    body.append(
      details("history", count ? `Activity (${count})` : "Activity", agent.status === "running", (node) => {
        if (!agent.history.length) {
          node.append(
            el("div", "wf-note", agent.status === "running" ? "Waiting for the first agent event…" : "No activity."),
          );
        }
        if (agent.historyOmitted > 0)
          node.append(el("div", "wf-note", `${agent.historyOmitted} earlier events not shown.`));
        for (const entry of agent.history) {
          const event = el("div", "wf-event");
          event.append(
            el(
              "div",
              `wf-event-head ${entry.isError ? "error" : ""}`,
              entry.path ? `${entry.label}: ${entry.path}` : entry.label,
            ),
          );
          if (entry.text) event.append(entry.diff ? diffPre(entry.text) : pre(entry.text, ""));
          const note = truncatedNote(entry);
          if (note) event.append(note);
          node.append(event);
        }
      }),
    );
  }

  function drawSaved() {
    const saved = props.savedDetail;
    if (renaming && renaming.key === saved.key) {
      // No <form>: Pi Web's sandbox has no allow-forms, so a submit would be blocked.
      const form = el("div", "wf-rename");
      const input = el("input");
      input.value = renaming.draft;
      input.setAttribute("aria-label", "New name");
      input.title = SAVED_NAME_HINT;
      const commit = () => {
        const name = input.value.trim();
        send({ type: "renameSaved", key: saved.key, name });
        // As the TUI: the box stays open until the rename lands (the saved key changes, and
        // draw() drops it), so a refused name can be corrected. Keeping the name closes it.
        if (name === saved.name) {
          renaming = null;
          draw();
        } else renaming.draft = name;
      };
      input.addEventListener("input", () => {
        renaming.draft = input.value;
      });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) commit();
        }
      });
      form.append(input, button("Rename", "wf-button primary", commit));
      form.append(button("Cancel", "wf-button", () => cancelRename()));
      body.append(form);
      setTimeout(() => {
        input.focus();
        if (renaming && !renaming.started) {
          renaming.started = true;
          input.select();
        }
      }, 0);
    } else {
      body.append(el("div", "wf-title", `/${saved.name}`));
      const actions = el("div", "wf-actions");
      actions.append(button("Rename", "wf-button", () => savedAction("rename", saved)));
      actions.append(button("Delete", "wf-button danger", () => savedAction("delete", saved)));
      body.append(actions);
    }
    const fields = el("dl", "wf-fields");
    const field = (label, value) => {
      if (value) fields.append(el("dt", "", label), el("dd", "", value));
    };
    field("Description", clipped(saved.description));
    field("Location", saved.location);
    field("Path", saved.path);
    field("Saved at", saved.savedAt);
    field("Parameters", clipped(saved.parameters));
    body.append(fields);
    const block = el("div", "wf-block");
    block.append(el("div", "wf-label", "Script"), pre(saved.script.text, ""));
    const note = truncatedNote(saved.script);
    if (note) block.append(note);
    body.append(block);
  }

  function cancelRename() {
    renaming = null;
    draw();
  }

  function drawFoot(kind) {
    const auto = `a auto-resume: ${props.autoResumeAgentFailures ? "On" : "Off"}`;
    const hints = {
      runs: `↑↓ select · Enter open · / filter · p pause · x stop/delete · r resume/rename · ${auto} · s save · Esc close`,
      run: `↑↓ select · Enter open · p pause · x stop · r resume · ${auto} · s save · Esc back`,
      agent: `↑↓ scroll · p pause · x stop · r resume · ${auto} · s save · Esc back`,
      saved: "r rename · x delete · Esc back",
    };
    foot.textContent = hints[kind] || "";
  }

  function markSelection(scroll) {
    const byId = selectedId ? items.findIndex((item) => item.id === selectedId) : -1;
    if (byId >= 0) selected = byId;
    if (selected >= items.length) selected = Math.max(0, items.length - 1);
    selectedId = items[selected] ? items[selected].id : null;
    for (const node of body.querySelectorAll(".wf-row")) {
      const on = Number(node.dataset.index) === selected;
      node.classList.toggle("sel", on);
      if (on && scroll) node.scrollIntoView({ block: "nearest" });
    }
  }

  function draw() {
    if (!props?.view) return;
    const view = props.view;
    const key = viewKey(view);
    const sameView = key === drawnView;
    if (!sameView) {
      selected = 0;
      selectedId = null;
      confirm = null;
      cancelOpen();
      clearTimeout(filterTimer);
      filter.value = props.filter || "";
      filterId = props.filterId ?? 0;
      if (!renaming || view.kind !== "saved" || renaming.key !== view.key) renaming = null;
    }
    drawnView = key;
    const from = JSON.stringify([key, viewContent(props), confirm, renaming?.key]);
    if (from === drawnFrom) return;
    drawnFrom = from;
    const scrollTop = body.scrollTop;
    const atBottom = body.scrollHeight - body.clientHeight - scrollTop < 4;
    drawCrumbs();
    filter.hidden = view.kind !== "runs";
    if (document.activeElement !== filter && filterApplied()) filter.value = props.filter || "";
    confirmBar.hidden = !confirm;
    confirmBar.replaceChildren();
    if (confirm) {
      confirmBar.append(el("span", "", confirm.text));
      confirmBar.append(button("Confirm", "wf-button primary", () => settle(true)));
      confirmBar.append(button("Cancel", "wf-button", () => settle(false)));
    }
    items = [];
    body.replaceChildren();
    if (props.tooLarge) drawTooLarge();
    else if (view.kind === "run" && props.run) drawRun();
    else if (view.kind === "agent" && props.agent) drawAgent();
    else if (view.kind === "saved" && props.savedDetail) drawSaved();
    else drawRuns();
    drawFoot(view.kind);
    markSelection(false);
    if (!sameView) body.scrollTop = 0;
    else if (view.kind === "agent" && props.agent && props.agent.status === "running" && atBottom) {
      body.scrollTop = body.scrollHeight;
    } else body.scrollTop = scrollTop;
    if (openTimer !== null && view.kind === "runs" && filterApplied()) {
      cancelOpen();
      openSelected();
    }
  }

  function drawTooLarge() {
    body.append(el("div", "wf-empty", "This is too large to show here. Go back, or filter to narrow the list."));
  }

  function current() {
    return items[selected];
  }

  /** Move the keyboard's row to `index`, kept by the row's id across redraws. */
  function select(index) {
    selected = Math.max(0, Math.min(items.length - 1, index));
    selectedId = items[selected] ? items[selected].id : null;
    markSelection(true);
  }

  function onKey(event) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key;
    const typing = event.target instanceof HTMLInputElement;
    // Holding a key down must not act twice: a held x would otherwise confirm its own stop.
    // In a text box only Enter and Esc act, so letters there still repeat as typing.
    if (event.repeat && ONCE.has(key) && (!typing || key === "Enter" || key === "Escape")) {
      event.preventDefault();
      return;
    }
    if (typing) {
      if (key === "Escape") {
        event.preventDefault();
        if (renaming) cancelRename();
        else {
          clearFilter();
          filter.blur();
        }
      } else if ((key === "ArrowDown" || key === "Enter") && event.target === filter) {
        event.preventDefault();
        filter.blur();
        if (key === "Enter") openSelected();
        else flushFilter();
      }
      return;
    }
    // A focused button answers Enter and Space itself, as everywhere else: Cancel cancels.
    if ((key === "Enter" || key === " ") && event.target instanceof HTMLButtonElement) return;
    if (confirm) {
      // Only a fresh press of the same key confirms, as in the TUI; Enter does not.
      const again =
        (confirm.type === "pause" && key === "p") ||
        ((confirm.type === "stop" || confirm.type === "deleteSaved") && key === "x");
      if (again) {
        event.preventDefault();
        settle(true);
      } else if (key === "Escape") {
        event.preventDefault();
        settle(false);
      }
      return;
    }
    const view = props?.view ? props.view : { kind: "runs" };
    const list = view.kind === "runs" || view.kind === "run";
    // Keep shortcuts inert while these rows still belong to an earlier query.
    const item = view.kind === "runs" && !filterApplied() ? null : current();
    const run =
      (view.kind === "run" || view.kind === "agent") && props.run
        ? { runId: props.run.runId, name: props.run.name }
        : view.kind === "runs" && item && item.run
          ? item.run
          : null;
    const saved =
      view.kind === "saved" && props.savedDetail
        ? props.savedDetail
        : view.kind === "runs" && item && item.saved
          ? item.saved
          : null;
    let handled = true;
    if ((key === "ArrowDown" || key === "j") && list) select(selected + 1);
    else if ((key === "ArrowUp" || key === "k") && list) select(selected - 1);
    else if ((key === "ArrowDown" || key === "j") && !list) body.scrollBy(0, 40);
    else if ((key === "ArrowUp" || key === "k") && !list) body.scrollBy(0, -40);
    else if (key === "Home" || key === "g") {
      if (list) select(0);
      else body.scrollTop = 0;
    } else if (key === "End" || key === "G") {
      if (list) select(items.length - 1);
      else body.scrollTop = body.scrollHeight;
    } else if ((key === "Enter" || key === "ArrowRight") && list) openSelected();
    else if (key === "Escape" || key === "ArrowLeft") {
      // As the TUI: Esc first clears a filter, then closes from the top.
      if (view.kind === "runs" && key === "Escape" && (props.filter || filter.value || !filterApplied())) {
        clearFilter();
      } else if (view.kind === "runs") closeCard();
      else send({ type: "back" });
    } else if (key === "q") closeCard();
    else if (key === "/" && view.kind === "runs") filter.focus();
    else if (key === "p" && run) runAction("pause", run);
    else if (key === "x" && run) runAction("stop", run);
    else if (key === "r" && run) runAction("resume", run);
    else if (key === "a" && view.kind !== "saved") send({ type: "toggleAutoResume" });
    else if (key === "s" && run) runAction("save", run);
    else if (key === "x" && saved) savedAction("delete", saved);
    else if (key === "r" && saved) savedAction("rename", saved);
    else handled = false;
    if (handled) event.preventDefault();
  }

  document.addEventListener("keydown", onKey);
  draw();

  return {
    update(next) {
      if (next.props?.view?.kind === "runs" && (next.props.filterId ?? 0) < filterId) return;
      card = next;
      props = next.props;
      draw();
    },
    dispose() {
      cancelOpen();
      clearTimeout(filterTimer);
      document.removeEventListener("keydown", onKey);
      style.remove();
    },
  };
}
