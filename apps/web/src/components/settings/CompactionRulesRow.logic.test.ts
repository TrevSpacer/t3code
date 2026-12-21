import {
  COMPACTION_RULES_MAX_COUNT,
  ProviderDriverKind,
  ProviderInstanceId,
  type CompactionRule,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addCompactionRule,
  buildProviderRuleOptions,
  collectCatalogModelsForProvider,
  compactionRuleSpecificity,
  parseCompactionThresholdInput,
  removeCompactionRule,
  sortCompactionRulesForDisplay,
  updateCompactionRule,
} from "./CompactionRulesRow.logic";

const antigravity = ProviderInstanceId.make("antigravity");
const codex = ProviderInstanceId.make("codex");
const claude = ProviderInstanceId.make("claudeAgent");

describe("CompactionRulesRow.logic", () => {
  it("parses and validates token, percent, and off inputs", () => {
    expect(parseCompactionThresholdInput("tokens", "400,000")).toEqual({
      ok: true,
      threshold: { kind: "tokens", tokens: 400_000 },
    });
    expect(parseCompactionThresholdInput("tokens", "100000")).toEqual({
      ok: true,
      threshold: { kind: "tokens", tokens: 100_000 },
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
    expect(parseCompactionThresholdInput("percent", "96")).toEqual({
      ok: false,
      reason: "invalid_percent",
    });
    expect(parseCompactionThresholdInput("off", "")).toEqual({
      ok: true,
      threshold: { kind: "off" },
    });
  });

  it("sorts rules by 4-tier specificity and blocks duplicate scopes case-insensitively", () => {
    const initial: ReadonlyArray<CompactionRule> = [
      { id: "rule-1", threshold: { kind: "tokens", tokens: 500_000 } },
      {
        id: "rule-2",
        providerInstanceId: antigravity,
        threshold: { kind: "tokens", tokens: 400_000 },
      },
      { id: "rule-3", model: "gemini-4-neon", threshold: { kind: "percent", percent: 40 } },
      {
        id: "rule-4",
        providerInstanceId: antigravity,
        model: "gemini-4-neon",
        threshold: { kind: "tokens", tokens: 350_000 },
      },
    ];
    expect(sortCompactionRulesForDisplay(initial).map((r) => r.id)).toEqual([
      "rule-4",
      "rule-3",
      "rule-2",
      "rule-1",
    ]);
    expect(compactionRuleSpecificity(initial[3]!)).toBe(4);
    expect(compactionRuleSpecificity(initial[2]!)).toBe(3);
    expect(compactionRuleSpecificity(initial[1]!)).toBe(2);
    expect(compactionRuleSpecificity(initial[0]!)).toBe(1);

    // Case-insensitive duplicate scope rejected.
    expect(
      addCompactionRule(initial, {
        providerInstanceId: antigravity,
        model: "  GEMINI-4-NEON ",
        threshold: { kind: "off" },
      }),
    ).toEqual({ ok: false, reason: "duplicate_scope" });

    // Adding a unique rule succeeds and gets a fresh id.
    const added = addCompactionRule(initial, {
      providerInstanceId: codex,
      model: "gpt-5.4",
      threshold: { kind: "percent", percent: 50 },
    });
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.rules.some((r) => r.id === "rule-5" && r.providerInstanceId === codex)).toBe(
        true,
      );
    }

    // Updating a rule in-place keeps its id and rejects colliding with another rule's scope.
    expect(
      updateCompactionRule(initial, "rule-2", {
        providerInstanceId: antigravity,
        model: "gemini-4-neon",
        threshold: { kind: "off" },
      }),
    ).toEqual({ ok: false, reason: "duplicate_scope" });

    const updated = updateCompactionRule(initial, "rule-2", {
      providerInstanceId: antigravity,
      threshold: { kind: "percent", percent: 45 },
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.rules.find((r) => r.id === "rule-2")?.threshold).toEqual({
        kind: "percent",
        percent: 45,
      });
    }

    expect(removeCompactionRule(initial, "rule-2").map((r) => r.id)).toEqual([
      "rule-1",
      "rule-3",
      "rule-4",
    ]);
  });

  it("enforces COMPACTION_RULES_MAX_COUNT and derives provider/model catalog options", () => {
    const full: ReadonlyArray<CompactionRule> = Array.from(
      { length: COMPACTION_RULES_MAX_COUNT },
      (_, index) => ({
        id: `rule-${index + 1}`,
        model: `model-${index}`,
        threshold: { kind: "tokens" as const, tokens: 400_000 },
      }),
    );
    expect(
      addCompactionRule(full, { model: "extra", threshold: { kind: "tokens", tokens: 400_000 } }),
    ).toEqual({ ok: false, reason: "max_rules_reached" });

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
    // Union across all providers deduplicates by slug.
    expect(collectCatalogModelsForProvider(providerOptions, undefined).map((m) => m.slug)).toEqual([
      "claude-opus-4-7",
      "gpt-5.4",
    ]);
  });
});
