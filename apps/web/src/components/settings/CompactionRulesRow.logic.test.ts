import {
  COMPACTION_RULE_MAX_MODELS,
  COMPACTION_RULES_MAX_COUNT,
  ProviderDriverKind,
  ProviderInstanceId,
  type CompactionRule,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addCompactionGroup,
  buildProviderRuleOptions,
  collectCatalogModelsForProvider,
  findOtherGroupForModel,
  formatCompactTokenCount,
  parseCompactionThresholdInput,
  partitionCompactionRules,
  removeCompactionRule,
  setGlobalCompactionRule,
  toggleModelInCompactionGroup,
  updateCompactionGroupThreshold,
} from "./CompactionRulesRow.logic";

const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

describe("CompactionRulesRow.logic", () => {
  it("parses threshold inputs and formats compact token badges", () => {
    expect(parseCompactionThresholdInput("tokens", "400,000")).toEqual({
      ok: true,
      threshold: { kind: "tokens", tokens: 400_000 },
    });
    expect(parseCompactionThresholdInput("tokens", "99999")).toEqual({
      ok: false,
      reason: "invalid_tokens",
    });
    expect(parseCompactionThresholdInput("tokens", "1000001")).toEqual({
      ok: false,
      reason: "invalid_tokens",
    });
    expect(parseCompactionThresholdInput("percent", "40%")).toEqual({
      ok: true,
      threshold: { kind: "percent", percent: 40 },
    });
    expect(parseCompactionThresholdInput("percent", "9")).toEqual({
      ok: false,
      reason: "invalid_percent",
    });
    expect(parseCompactionThresholdInput("off", "")).toEqual({
      ok: true,
      threshold: { kind: "off" },
    });

    expect(formatCompactTokenCount(400_000)).toBe("400k");
    expect(formatCompactTokenCount(1_000_000)).toBe("1M");
    expect(formatCompactTokenCount(350_500)).toBe("350.5k");
    expect(formatCompactTokenCount(333_333)).toBe("333,333");
  });

  it("partitions the global default from sorted fine-tuning groups and updates the global default", () => {
    const initial: ReadonlyArray<CompactionRule> = [
      { id: "global", threshold: { kind: "tokens", tokens: 400_000 } },
      {
        id: "prov-ag",
        providerInstanceId: antigravity,
        threshold: { kind: "percent", percent: 45 },
      },
      {
        id: "group-fast",
        models: ["gemini-4-flash", "claude-haiku-4-5"],
        threshold: { kind: "off" },
      },
      {
        id: "ag-neon",
        providerInstanceId: antigravity,
        models: ["gemini-4-neon"],
        threshold: { kind: "tokens", tokens: 300_000 },
      },
    ];

    const partitioned = partitionCompactionRules(initial);
    expect(partitioned.globalRule?.id).toBe("global");
    expect(partitioned.overrideRules.map((rule) => rule.id)).toEqual([
      "ag-neon",
      "group-fast",
      "prov-ag",
    ]);

    const updatedGlobal = setGlobalCompactionRule(initial, { kind: "percent", percent: 50 });
    expect(updatedGlobal.ok).toBe(true);
    if (updatedGlobal.ok) {
      expect(partitionCompactionRules(updatedGlobal.rules).globalRule).toEqual({
        id: "global",
        threshold: { kind: "percent", percent: 50 },
      });
    }

    const clearedGlobal = setGlobalCompactionRule(initial, null);
    expect(clearedGlobal.ok).toBe(true);
    if (clearedGlobal.ok) {
      expect(partitionCompactionRules(clearedGlobal.rules).globalRule).toBeUndefined();
      expect(partitionCompactionRules(clearedGlobal.rules).overrideRules).toHaveLength(3);
    }
  });

  it("adds multi-model groups, transfers colliding models cleanly without widening old groups, and updates thresholds", () => {
    const initial: ReadonlyArray<CompactionRule> = [
      { id: "global", threshold: { kind: "tokens", tokens: 400_000 } },
      {
        id: "group-1",
        models: ["gemini-4-neon", "claude-opus-4-7"],
        threshold: { kind: "tokens", tokens: 350_000 },
      },
      {
        id: "group-solo",
        model: "gpt-5.4",
        threshold: { kind: "tokens", tokens: 250_000 },
      },
    ];

    // Cross-provider group requires at least one model (cannot silently become global).
    expect(
      addCompactionGroup(initial, {
        models: [],
        threshold: { kind: "tokens", tokens: 300_000 },
      }),
    ).toEqual({ ok: false, reason: "empty_model" });

    // Adding a group containing gemini-4-neon and gpt-5.4 moves both cleanly:
    // group-1 keeps claude-opus-4-7; group-solo becomes empty and is dropped (never widened to global!).
    const added = addCompactionGroup(initial, {
      models: [" GEMINI-4-NEON ", "gpt-5.4", "gemini-4-neon"],
      threshold: { kind: "percent", percent: 35 },
    });
    expect(added.ok).toBe(true);
    if (!added.ok) return;

    const group1 = added.rules.find((r) => r.id === "group-1");
    expect(group1?.models).toEqual(["claude-opus-4-7"]);
    expect(added.rules.find((r) => r.id === "group-solo")).toBeUndefined();
    const newGroup = added.rules.find(
      (r) => r.threshold.kind === "percent" && r.threshold.percent === 35,
    );
    expect(newGroup?.models).toEqual(["GEMINI-4-NEON", "gpt-5.4"]);
    expect(partitionCompactionRules(added.rules).globalRule?.id).toBe("global");

    // Provider-wide override (0 models on a specific provider) succeeds once and blocks duplicate.
    const withProvider = addCompactionGroup(added.rules, {
      providerInstanceId: codex,
      models: [],
      threshold: { kind: "tokens", tokens: 300_000 },
    });
    expect(withProvider.ok).toBe(true);
    if (!withProvider.ok) return;
    expect(
      addCompactionGroup(withProvider.rules, {
        providerInstanceId: codex,
        models: [],
        threshold: { kind: "off" },
      }),
    ).toEqual({ ok: false, reason: "duplicate_scope" });

    // Updating a group's threshold updates all models in that group at once.
    const retuned = updateCompactionGroupThreshold(withProvider.rules, newGroup!.id, {
      kind: "tokens",
      tokens: 500_000,
    });
    expect(retuned.find((r) => r.id === newGroup!.id)).toMatchObject({
      models: ["GEMINI-4-NEON", "gpt-5.4"],
      threshold: { kind: "tokens", tokens: 500_000 },
    });
  });

  it("toggles models inside a group, transfers across same-scope groups, and drops empty model groups", () => {
    const initial: ReadonlyArray<CompactionRule> = [
      {
        id: "g1",
        models: ["gemini-4-neon", "claude-opus-4-7"],
        threshold: { kind: "tokens", tokens: 350_000 },
      },
      { id: "g2", models: ["gpt-5.4"], threshold: { kind: "off" } },
    ];

    // Reports cross-group assignment for the picker badge.
    expect(findOtherGroupForModel(initial, undefined, "GEMINI-4-NEON", "g2")?.id).toBe("g1");
    expect(findOtherGroupForModel(initial, undefined, "gemini-4-neon", "g1")).toBeUndefined();
    expect(findOtherGroupForModel(initial, antigravity, "gemini-4-neon", "g2")).toBeUndefined();

    // Toggling gpt-5.4 into g1 moves it out of g2 and drops now-empty g2 (never widens g2 to global).
    const moved = toggleModelInCompactionGroup(initial, "g1", "gpt-5.4");
    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.rules).toEqual([
      {
        id: "g1",
        models: ["gemini-4-neon", "claude-opus-4-7", "gpt-5.4"],
        threshold: { kind: "tokens", tokens: 350_000 },
      },
    ]);

    // Removing the last model from a 1-model group drops the group instead of widening it.
    const removedLast = toggleModelInCompactionGroup(initial, "g2", "GPT-5.4");
    expect(removedLast.ok).toBe(true);
    if (!removedLast.ok) return;
    expect(removedLast.rules.map((r) => r.id)).toEqual(["g1"]);

    expect(removeCompactionRule(initial, "g1").map((r) => r.id)).toEqual(["g2"]);
  });

  it("enforces max rules and max models per group and builds provider/model catalog options", () => {
    const fullRules: ReadonlyArray<CompactionRule> = Array.from(
      { length: COMPACTION_RULES_MAX_COUNT },
      (_, index) => ({
        id: `rule-${index + 1}`,
        models: [`model-${index}`],
        threshold: { kind: "tokens" as const, tokens: 400_000 },
      }),
    );
    expect(
      addCompactionGroup(fullRules, {
        models: ["extra-model"],
        threshold: { kind: "tokens", tokens: 400_000 },
      }),
    ).toEqual({ ok: false, reason: "max_rules_reached" });

    const tooManyModels = Array.from(
      { length: COMPACTION_RULE_MAX_MODELS + 1 },
      (_, i) => `m-${i}`,
    );
    expect(
      addCompactionGroup([], {
        models: tooManyModels,
        threshold: { kind: "tokens", tokens: 400_000 },
      }),
    ).toEqual({ ok: false, reason: "max_models_reached" });

    const liveProviders: ReadonlyArray<ServerProvider> = [
      {
        instanceId: claude,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: "2.1.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-21T00:00:00.000Z",
        models: [
          { slug: "claude-opus-4-7", name: "Claude Opus 4.7", isCustom: false, capabilities: null },
        ],
        slashCommands: [{ name: "compact", description: "Compact" }],
        skills: [],
      },
      {
        instanceId: codex,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "0.165.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-21T00:00:00.000Z",
        models: [
          { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
          { slug: "claude-opus-4-7", name: "Claude Opus 4.7", isCustom: false, capabilities: null },
        ],
        slashCommands: [{ name: "compact", description: "Compact" }],
        skills: [],
      },
    ];
    const providerOptions = buildProviderRuleOptions(
      {
        providerInstances: {
          [antigravity]: { driver: ProviderDriverKind.make("antigravity"), config: {} },
        },
      },
      liveProviders,
    );
    expect(providerOptions.map((p) => p.instanceId)).toEqual([antigravity, claude, codex]);
    expect(collectCatalogModelsForProvider(providerOptions, claude).map((m) => m.slug)).toEqual([
      "claude-opus-4-7",
    ]);
    const allModels = collectCatalogModelsForProvider(providerOptions, undefined);
    expect(allModels.map((m) => m.slug)).toEqual(["claude-opus-4-7", "gpt-5.4"]);
    expect(allModels.find((m) => m.slug === "gpt-5.4")?.providerLabel).toBe("Codex");
  });
});
