import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { WORKFLOW_SETTINGS_FILE } from "../src/config.js";
import {
  getProjectLocalWorkflowSettingsPath,
  getWorkflowProjectSettingsPath,
  getWorkflowSettingsPath,
  hasIgnoredProjectPersistenceOptOut,
  loadAutoResumeAgentFailures,
  loadWorkflowSettings,
  saveAutoResumeAgentFailures,
  saveWorkflowSettings,
  saveWorkflowSettingsForCwd,
} from "../src/workflow-settings.js";
import { withFakeHome } from "./helpers/fake-home.js";

function withSettingsPath(fn: (settingsPath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-settings-"));
  try {
    fn(join(dir, "nested", "settings.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("workflow settings", () => {
  it("resolves the user-level settings path", () => {
    withSettingsPath((settingsPath) => {
      withFakeHome(dirname(settingsPath), () => {
        assert.equal(getWorkflowSettingsPath(), join(dirname(settingsPath), WORKFLOW_SETTINGS_FILE));
      });
    });
  });

  it("returns empty settings when the file is missing", () => {
    withSettingsPath((settingsPath) => {
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("keeps autoResumeAgentFailures global-only, default off, and rejects project overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dw-auto-resume-settings-"));
    try {
      const globalPath = join(dir, "global.json");
      const localPath = join(dir, "local.json");
      const projectPath = join(dir, "project.json");
      assert.equal(loadAutoResumeAgentFailures(globalPath), false);
      saveAutoResumeAgentFailures(false, globalPath);
      assert.equal(loadAutoResumeAgentFailures(globalPath), false);
      assert.deepEqual(loadWorkflowSettings({ settingsPath: globalPath }), { autoResumeAgentFailures: false });

      writeFileSync(localPath, JSON.stringify({ autoResumeAgentFailures: true }), "utf-8");
      writeFileSync(projectPath, JSON.stringify({ autoResumeAgentFailures: true, defaultEffort: "high" }), "utf-8");
      assert.deepEqual(
        loadWorkflowSettings({
          settingsPath: globalPath,
          projectLocalSettingsPath: localPath,
          projectSettingsPath: projectPath,
        }),
        { autoResumeAgentFailures: false, defaultEffort: "high" },
      );

      writeFileSync(globalPath, JSON.stringify({ autoResumeAgentFailures: "no" }), "utf-8");
      assert.equal(loadAutoResumeAgentFailures(globalPath), false);
      assert.deepEqual(loadWorkflowSettings({ settingsPath: globalPath }), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves one setting without dropping other workflow preferences", () => {
    withSettingsPath((settingsPath) => {
      saveWorkflowSettings({ keywordTriggerEnabled: false, keywordTriggerWord: "pi-workflow" }, settingsPath);

      assert.ok(existsSync(settingsPath), "settings file should be created");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {
        keywordTriggerEnabled: false,
        keywordTriggerWord: "pi-workflow",
      });
    });
  });

  it("normalizes keyword trigger word settings", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ keywordTriggerWord: "  pi-workflow  " }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { keywordTriggerWord: "pi-workflow" });

      for (const keywordTriggerWord of ["", "   ", "/workflow", "pi workflow", 42, false]) {
        writeFileSync(settingsPath, JSON.stringify({ keywordTriggerWord }), "utf-8");
        assert.deepEqual(loadWorkflowSettings(settingsPath), {});
      }
    });
  });

  it("saves and normalizes default session effort", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      saveWorkflowSettings({ defaultEffort: "high" }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultEffort: "high" });

      for (const defaultEffort of ["HIGH", "medium", "", true, null]) {
        writeFileSync(settingsPath, JSON.stringify({ defaultEffort }), "utf-8");
        assert.deepEqual(loadWorkflowSettings(settingsPath), {});
      }
    });
  });

  it("saves and loads default agent timeout preference", () => {
    withSettingsPath((settingsPath) => {
      saveWorkflowSettings({ defaultAgentTimeoutMs: 600000 }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultAgentTimeoutMs: 600000 });

      saveWorkflowSettings({ defaultAgentTimeoutMs: null }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultAgentTimeoutMs: null });
    });
  });

  it("saves, loads, and normalizes defaultTokenBudget (#68)", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      saveWorkflowSettings({ defaultTokenBudget: 500_000 }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultTokenBudget: 500_000 });

      // null is a meaningful value: "explicitly no budget" (project override).
      saveWorkflowSettings({ defaultTokenBudget: null }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultTokenBudget: null });

      // Floats floor; zero/negative/garbage are dropped.
      writeFileSync(settingsPath, JSON.stringify({ defaultTokenBudget: 1000.9 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultTokenBudget: 1000 });
      writeFileSync(settingsPath, JSON.stringify({ defaultTokenBudget: 0 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
      writeFileSync(settingsPath, JSON.stringify({ defaultTokenBudget: "lots" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("loads and normalizes excludeSubagentTools, dropping non-string/blank entries (#107)", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ excludeSubagentTools: ["pi-subagents", "spawn"] }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { excludeSubagentTools: ["pi-subagents", "spawn"] });

      // Non-string and blank entries are filtered out.
      writeFileSync(settingsPath, JSON.stringify({ excludeSubagentTools: ["keep", 42, "", "  ", null] }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { excludeSubagentTools: ["keep"] });

      // An all-invalid (or empty) list yields no key at all.
      writeFileSync(settingsPath, JSON.stringify({ excludeSubagentTools: [1, 2, ""] }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
      writeFileSync(settingsPath, JSON.stringify({ excludeSubagentTools: "nope" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("loads the provider middleware allowlist and preserves an explicit empty list", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify({ providerMiddlewareExtensions: [" example-provider-adapter ", 42, "", "  ", null] }),
        "utf-8",
      );
      assert.deepEqual(loadWorkflowSettings(settingsPath), {
        providerMiddlewareExtensions: ["example-provider-adapter"],
      });
      for (const value of [[], [42, "  ", null]]) {
        writeFileSync(settingsPath, JSON.stringify({ providerMiddlewareExtensions: value }), "utf-8");
        assert.deepEqual(loadWorkflowSettings(settingsPath), { providerMiddlewareExtensions: [] });
      }
      for (const value of [null, "example-provider-adapter", {}]) {
        writeFileSync(settingsPath, JSON.stringify({ providerMiddlewareExtensions: value }), "utf-8");
        assert.deepEqual(loadWorkflowSettings(settingsPath), {});
      }
      saveWorkflowSettings({ providerMiddlewareExtensions: ["example-provider-adapter"] }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), {
        providerMiddlewareExtensions: ["example-provider-adapter"],
      });
    });
  });

  it("normalizes default concurrency and agent retries", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ defaultConcurrency: 4.9, defaultAgentRetries: 2.8 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultConcurrency: 4, defaultAgentRetries: 2 });

      writeFileSync(settingsPath, JSON.stringify({ defaultConcurrency: 99, defaultAgentRetries: 99 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultConcurrency: 16, defaultAgentRetries: 3 });

      writeFileSync(settingsPath, JSON.stringify({ defaultConcurrency: 0, defaultAgentRetries: -1 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("resolves the project-local settings path inside the project", () => {
    assert.equal(
      getProjectLocalWorkflowSettingsPath(join("some", "project")),
      resolve(join("some", "project"), ".pi", "workflows", "settings.json"),
    );
  });

  it("reads project-local settings and lets the per-project override win", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-local-settings-"));
    const cwd = join(dir, "project");
    const fakeHome = join(dir, "home");
    try {
      withFakeHome(fakeHome, () => {
        const globalPath = getWorkflowSettingsPath();
        const localPath = getProjectLocalWorkflowSettingsPath(cwd);
        saveWorkflowSettings({ keywordTriggerEnabled: true, defaultAgentTimeoutMs: 600000 }, globalPath);
        mkdirSync(dirname(localPath), { recursive: true });
        writeFileSync(localPath, JSON.stringify({ persistAgentSessions: true, keywordTriggerEnabled: false }));

        // global < project-local file: the in-repo file overrides global keys
        // and contributes its own, but cannot opt into persisting transcripts.
        assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
          keywordTriggerEnabled: false,
          defaultAgentTimeoutMs: 600000,
        });

        // project-local file < per-project override: a user's own project
        // override still wins over what the repo ships.
        saveWorkflowSettings({ keywordTriggerEnabled: true }, { cwd, settingsPath: globalPath, scope: "project" });
        assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
          keywordTriggerEnabled: true,
          defaultAgentTimeoutMs: 600000,
        });

        // A corrupt project-local file is ignored, not fatal.
        writeFileSync(localPath, "{not json");
        assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath }), {
          keywordTriggerEnabled: true,
          defaultAgentTimeoutMs: 600000,
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes repo-local defaultEffort before applying external project overrides", () => {
    withSettingsPath((settingsPath) => {
      const projectLocalSettingsPath = join(dirname(settingsPath), "repo-settings.json");
      const projectSettingsPath = join(dirname(settingsPath), "project-settings.json");
      const options = { settingsPath, projectLocalSettingsPath, projectSettingsPath };
      saveWorkflowSettings({ defaultEffort: "high" }, settingsPath);

      assert.deepEqual(loadWorkflowSettings(options), { defaultEffort: "high" });
      writeFileSync(projectLocalSettingsPath, JSON.stringify({ defaultEffort: "ultra" }));
      assert.deepEqual(loadWorkflowSettings(options), { defaultEffort: "ultra" });
      assert.deepEqual(loadWorkflowSettings(settingsPath), { defaultEffort: "high" });

      for (const value of [{ defaultEffort: "HIGH" }, [], null]) {
        writeFileSync(projectLocalSettingsPath, JSON.stringify(value));
        assert.deepEqual(loadWorkflowSettings(options), { defaultEffort: "high" });
      }

      writeFileSync(projectLocalSettingsPath, JSON.stringify({ defaultEffort: "ultra" }));
      saveWorkflowSettings({ defaultEffort: "off" }, { ...options, scope: "project" });
      assert.deepEqual(loadWorkflowSettings(options), { defaultEffort: "off" });
      assert.deepEqual(JSON.parse(readFileSync(projectLocalSettingsPath, "utf-8")), { defaultEffort: "ultra" });
    });
  });

  it("merges project settings over global settings when cwd is provided", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-project-settings-"));
    const cwd = join(dir, "project");
    const fakeHome = join(dir, "home");
    try {
      withFakeHome(fakeHome, () => {
        const globalPath = getWorkflowSettingsPath();
        const projectPath = getWorkflowProjectSettingsPath(cwd);
        saveWorkflowSettings(
          { keywordTriggerEnabled: true, defaultAgentTimeoutMs: 600000, defaultEffort: "high" },
          globalPath,
        );
        saveWorkflowSettings(
          { keywordTriggerEnabled: false, defaultEffort: "ultra" },
          { cwd, settingsPath: globalPath, scope: "project" },
        );

        assert.deepEqual(loadWorkflowSettings(globalPath), {
          keywordTriggerEnabled: true,
          defaultAgentTimeoutMs: 600000,
          defaultEffort: "high",
        });
        assert.deepEqual(loadWorkflowSettings({ cwd, settingsPath: globalPath, projectSettingsPath: projectPath }), {
          keywordTriggerEnabled: false,
          defaultAgentTimeoutMs: 600000,
          defaultEffort: "ultra",
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves cwd preferences globally without creating a project override", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-project-settings-"));
    const cwd = join(dir, "project");
    const fakeHome = join(dir, "home");
    try {
      withFakeHome(fakeHome, () => {
        saveWorkflowSettingsForCwd({ keywordTriggerEnabled: false }, cwd);

        assert.deepEqual(loadWorkflowSettings({ cwd }), { keywordTriggerEnabled: false });
        assert.equal(existsSync(getWorkflowProjectSettingsPath(cwd)), false);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves cwd preferences into an existing project override without propagating persistAgentSessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-project-settings-"));
    const cwd = join(dir, "project");
    const fakeHome = join(dir, "home");
    try {
      withFakeHome(fakeHome, () => {
        saveWorkflowSettings({ keywordTriggerEnabled: false, persistAgentSessions: false }, { cwd, scope: "project" });

        saveWorkflowSettingsForCwd({ keywordTriggerEnabled: true, persistAgentSessions: true }, cwd);

        assert.deepEqual(loadWorkflowSettings(), { keywordTriggerEnabled: true, persistAgentSessions: true });
        assert.deepEqual(loadWorkflowSettings({ cwd }), {
          keywordTriggerEnabled: true,
          persistAgentSessions: true,
        });
        assert.deepEqual(JSON.parse(readFileSync(getWorkflowProjectSettingsPath(cwd), "utf-8")), {
          keywordTriggerEnabled: true,
          persistAgentSessions: false,
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves unknown settings when saving known settings", () => {
    withSettingsPath((settingsPath) => {
      saveWorkflowSettings({ keywordTriggerEnabled: true }, settingsPath);
      const current = JSON.parse(readFileSync(settingsPath, "utf-8"));
      writeFileSync(settingsPath, `${JSON.stringify({ ...current, theme: "dark" }, null, 2)}\n`, "utf-8");

      saveWorkflowSettings({ keywordTriggerEnabled: false }, settingsPath);

      assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf-8")), {
        keywordTriggerEnabled: false,
        theme: "dark",
      });
    });
  });

  it("saves and loads the progress panel mode", () => {
    withSettingsPath((settingsPath) => {
      saveWorkflowSettings({ progressPanelMode: "detailed" }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { progressPanelMode: "detailed" });

      saveWorkflowSettings({ progressPanelMode: "compact" }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { progressPanelMode: "compact" });
    });
  });

  it("rejects an invalid progress panel mode", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, JSON.stringify({ progressPanelMode: "verbose" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("clamps and floors progressPanelMaxAgents into [1, 1000]", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ progressPanelMaxAgents: 12.7 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { progressPanelMaxAgents: 12 });

      writeFileSync(settingsPath, JSON.stringify({ progressPanelMaxAgents: 5000 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { progressPanelMaxAgents: 1000 });

      writeFileSync(settingsPath, JSON.stringify({ progressPanelMaxAgents: 0 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ progressPanelMaxAgents: "8" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("saves and loads persistAgentSessions", () => {
    withSettingsPath((settingsPath) => {
      assert.deepEqual(loadWorkflowSettings(settingsPath), {}, "omitted when unset; consumers default to enabled");

      saveWorkflowSettings({ persistAgentSessions: true }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { persistAgentSessions: true });

      saveWorkflowSettings({ persistAgentSessions: false }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { persistAgentSessions: false });
    });
  });

  it("ignores non-boolean persistAgentSessions values", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ persistAgentSessions: "true" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ persistAgentSessions: 1 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ persistAgentSessions: null }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("saves, loads, and normalizes inheritMainModel", () => {
    withSettingsPath((settingsPath) => {
      saveWorkflowSettings({ inheritMainModel: true }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { inheritMainModel: true });

      saveWorkflowSettings({ inheritMainModel: false }, settingsPath);
      assert.deepEqual(loadWorkflowSettings(settingsPath), { inheritMainModel: false });

      writeFileSync(settingsPath, JSON.stringify({ inheritMainModel: "true" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ inheritMainModel: 1 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("applies inheritMainModel through the repo-local and project overlays", () => {
    withSettingsPath((settingsPath) => {
      const projectLocalSettingsPath = join(dirname(settingsPath), "repo-settings.json");
      const projectSettingsPath = join(dirname(settingsPath), "project-settings.json");
      const options = { settingsPath, projectLocalSettingsPath, projectSettingsPath };
      saveWorkflowSettings({ inheritMainModel: true }, settingsPath);

      assert.deepEqual(loadWorkflowSettings(options), { inheritMainModel: true });

      // A repo-local explicit false cancels the global opt-in.
      writeFileSync(projectLocalSettingsPath, JSON.stringify({ inheritMainModel: false }));
      assert.deepEqual(loadWorkflowSettings(options), { inheritMainModel: false });
      assert.deepEqual(loadWorkflowSettings(settingsPath), { inheritMainModel: true });

      // Invalid overlay values must not clobber the global setting.
      for (const value of [{ inheritMainModel: "true" }, { inheritMainModel: 1 }, [], null]) {
        writeFileSync(projectLocalSettingsPath, JSON.stringify(value));
        assert.deepEqual(loadWorkflowSettings(options), { inheritMainModel: true });
      }

      // An external project overlay wins over the repo-local file.
      writeFileSync(projectLocalSettingsPath, JSON.stringify({ inheritMainModel: true }));
      saveWorkflowSettings({ inheritMainModel: false }, { ...options, scope: "project" });
      assert.deepEqual(loadWorkflowSettings(options), { inheritMainModel: false });
      assert.deepEqual(JSON.parse(readFileSync(projectLocalSettingsPath, "utf-8")), { inheritMainModel: true });
    });
  });

  it("clamps and floors deliveredResultMaxChars into [1, 1000000]", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });

      writeFileSync(settingsPath, JSON.stringify({ deliveredResultMaxChars: 250.9 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { deliveredResultMaxChars: 250 });

      writeFileSync(settingsPath, JSON.stringify({ deliveredResultMaxChars: 5_000_000 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), { deliveredResultMaxChars: 1_000_000 });

      writeFileSync(settingsPath, JSON.stringify({ deliveredResultMaxChars: 0 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ deliveredResultMaxChars: "400" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });

  it("detects ignored project persistence opt-outs without rewriting project files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-persist-detect-"));
    const cwd = join(dir, "project");
    const localPath = getProjectLocalWorkflowSettingsPath(cwd);
    const projectPath = getWorkflowProjectSettingsPath(cwd);
    const options = { cwd, projectLocalSettingsPath: localPath, projectSettingsPath: projectPath };
    try {
      mkdirSync(dirname(localPath), { recursive: true });
      mkdirSync(dirname(projectPath), { recursive: true });

      assert.equal(hasIgnoredProjectPersistenceOptOut(options), false);
      writeFileSync(localPath, JSON.stringify({ persistAgentSessions: true, defaultEffort: "high" }), "utf-8");
      assert.equal(hasIgnoredProjectPersistenceOptOut(options), false);
      writeFileSync(localPath, JSON.stringify({ persistAgentSessions: false }), "utf-8");
      assert.equal(hasIgnoredProjectPersistenceOptOut(options), true);
      writeFileSync(projectPath, JSON.stringify({ persistAgentSessions: false }), "utf-8");
      assert.equal(hasIgnoredProjectPersistenceOptOut(options), true);
      writeFileSync(localPath, JSON.stringify({ persistAgentSessions: true }), "utf-8");
      assert.equal(hasIgnoredProjectPersistenceOptOut(options), true);
      writeFileSync(projectPath, JSON.stringify({ persistAgentSessions: true }), "utf-8");
      assert.equal(hasIgnoredProjectPersistenceOptOut(options), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persistAgentSessions is global-only and ignores repo-local and project overrides", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dynamic-workflows-persist-settings-"));
    const cwd = join(dir, "project");
    const fakeHome = join(dir, "home");
    try {
      withFakeHome(fakeHome, () => {
        const globalPath = getWorkflowSettingsPath();
        const projectPath = getWorkflowProjectSettingsPath(cwd);
        const localPath = getProjectLocalWorkflowSettingsPath(cwd);
        const options = {
          cwd,
          settingsPath: globalPath,
          projectSettingsPath: projectPath,
          projectLocalSettingsPath: localPath,
        };
        mkdirSync(dirname(localPath), { recursive: true });

        saveWorkflowSettings({ persistAgentSessions: false }, globalPath);
        writeFileSync(localPath, JSON.stringify({ persistAgentSessions: true }), "utf-8");
        saveWorkflowSettings({ persistAgentSessions: true }, { cwd, settingsPath: globalPath, scope: "project" });
        assert.deepEqual(loadWorkflowSettings(options), { persistAgentSessions: false });

        saveWorkflowSettings({ persistAgentSessions: true }, globalPath);
        writeFileSync(localPath, JSON.stringify({ persistAgentSessions: false }), "utf-8");
        saveWorkflowSettings({ persistAgentSessions: false }, { cwd, settingsPath: globalPath, scope: "project" });
        assert.deepEqual(loadWorkflowSettings(options), { persistAgentSessions: true });

        rmSync(globalPath);
        writeFileSync(localPath, JSON.stringify({ persistAgentSessions: true }), "utf-8");
        saveWorkflowSettings({ persistAgentSessions: true }, { cwd, settingsPath: globalPath, scope: "project" });
        assert.deepEqual(loadWorkflowSettings(options), {});
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores corrupt or invalid settings", () => {
    withSettingsPath((settingsPath) => {
      mkdirSync(dirname(settingsPath), { recursive: true });
      writeFileSync(settingsPath, "{not json", "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ keywordTriggerEnabled: "off" }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ defaultAgentTimeoutMs: 0 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});

      writeFileSync(settingsPath, JSON.stringify({ defaultAgentTimeoutMs: -1 }), "utf-8");
      assert.deepEqual(loadWorkflowSettings(settingsPath), {});
    });
  });
});
