import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  AntigravitySettings,
  ClientSettingsSchema,
  ClaudeSettings,
  COMPACTION_RULE_MAX_MODELS,
  COMPACTION_RULES_MAX_COUNT,
  compactionRuleModels,
  type CompactionRule,
  DEFAULT_SERVER_SETTINGS,
  hasAnyCompactionRuleForInstance,
  requiredScopesForProjectMutation,
  resolveAutoCompactThreshold,
  resolveCompactionPolicy,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownSync(AntigravitySettings);

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);

describe("AntigravitySettings autoCompactWindow", () => {
  it("defaults autoCompactWindow to empty and accepts valid 100k-1M thresholds", () => {
    expect(decodeAntigravitySettings({}).autoCompactWindow).toBe("");
    for (const valid of ["", "100000", "400000", "1000000"]) {
      expect(decodeAntigravitySettings({ autoCompactWindow: valid }).autoCompactWindow).toBe(valid);
    }
    for (const invalid of ["0", "50000", "99999", "1000001", "400k", "-400000"]) {
      expect(() => decodeAntigravitySettings({ autoCompactWindow: invalid })).toThrow();
    }
  });

  it("resolves configured autoCompactWindow threshold for an Antigravity instance", () => {
    const instanceId = ProviderInstanceId.make("antigravity");
    expect(
      resolveAutoCompactThreshold(
        {
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { autoCompactWindow: "400000" },
            },
          },
        },
        instanceId,
      ),
    ).toBe(400_000);
    expect(
      resolveAutoCompactThreshold(
        {
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { autoCompactWindow: "" },
            },
          },
        },
        instanceId,
      ),
    ).toBeUndefined();
    expect(resolveAutoCompactThreshold({ providerInstances: {} }, instanceId)).toBeUndefined();
  });
});

describe("compactionRules schema and resolveCompactionPolicy", () => {
  const antigravity = ProviderInstanceId.make("antigravity");
  const claude = ProviderInstanceId.make("claudeAgent");
  const codex = ProviderInstanceId.make("codex");

  it("defaults compactionRules to [] and drops malformed entries resiliently on decode", () => {
    expect(DEFAULT_SERVER_SETTINGS.compactionRules).toEqual([]);
    const decoded = decodeServerSettings({
      compactionRules: [
        { id: "r-valid-tokens", threshold: { kind: "tokens", tokens: 400_000 } },
        { id: "r-bad-tokens", threshold: { kind: "tokens", tokens: 50_000 } },
        { id: "r-bad-pct", threshold: { kind: "percent", percent: 99 } },
        { id: "", threshold: { kind: "off" } },
        "not-an-object",
        {
          id: "r-valid-pct",
          providerInstanceId: "codex",
          model: "gpt-5.4",
          threshold: { kind: "percent", percent: 40 },
        },
        {
          id: "r-valid-off",
          model: "gemini-2.5-flash",
          threshold: { kind: "off" },
        },
      ],
    });
    expect(decoded.compactionRules).toEqual([
      { id: "r-valid-tokens", threshold: { kind: "tokens", tokens: 400_000 } },
      {
        id: "r-valid-pct",
        providerInstanceId: codex,
        model: "gpt-5.4",
        threshold: { kind: "percent", percent: 40 },
      },
      { id: "r-valid-off", model: "gemini-2.5-flash", threshold: { kind: "off" } },
    ]);

    const overCap = Array.from({ length: COMPACTION_RULES_MAX_COUNT + 5 }, (_, index) => ({
      id: `rule-${index}`,
      threshold: { kind: "tokens", tokens: 400_000 },
    }));
    expect(decodeServerSettings({ compactionRules: overCap }).compactionRules).toHaveLength(
      COMPACTION_RULES_MAX_COUNT,
    );

    expect(() =>
      decodeServerSettingsPatch({
        compactionRules: [{ id: "bad", threshold: { kind: "tokens", tokens: 10_000 } }],
      }),
    ).toThrow();
  });

  it("applies 4-tier specificity: instance+model > model > instance > global > legacy > default", () => {
    const rules: ReadonlyArray<CompactionRule> = [
      { id: "global", threshold: { kind: "tokens", tokens: 500_000 } },
      {
        id: "inst",
        providerInstanceId: antigravity,
        threshold: { kind: "tokens", tokens: 400_000 },
      },
      { id: "model", model: "Gemini-3-Pro", threshold: { kind: "tokens", tokens: 350_000 } },
      {
        id: "inst-model",
        providerInstanceId: antigravity,
        model: "gemini-3-pro",
        threshold: { kind: "tokens", tokens: 300_000 },
      },
    ];
    const settings = {
      providerInstances: {
        [antigravity]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { autoCompactWindow: "450000" },
        },
      },
      compactionRules: rules,
    };

    expect(
      resolveCompactionPolicy(settings, {
        instanceId: antigravity,
        model: "  GEMINI-3-PRO ",
        maxTokens: 1_048_576,
      }),
    ).toEqual({ kind: "threshold", tokens: 300_000, source: "rule", ruleId: "inst-model" });

    expect(
      resolveCompactionPolicy(settings, {
        instanceId: codex,
        model: "gemini-3-pro",
        maxTokens: 1_048_576,
      }),
    ).toEqual({ kind: "threshold", tokens: 350_000, source: "rule", ruleId: "model" });

    expect(
      resolveCompactionPolicy(settings, {
        instanceId: antigravity,
        model: "other-model",
        maxTokens: 1_048_576,
      }),
    ).toEqual({ kind: "threshold", tokens: 400_000, source: "rule", ruleId: "inst" });

    expect(
      resolveCompactionPolicy(settings, {
        instanceId: claude,
        model: "claude-opus-4-7",
        maxTokens: 1_000_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 500_000, source: "rule", ruleId: "global" });

    // Falls back to legacy Antigravity autoCompactWindow when no rule matches.
    expect(
      resolveCompactionPolicy(
        { providerInstances: settings.providerInstances, compactionRules: [] },
        { instanceId: antigravity, model: "other-model", maxTokens: 1_048_576 },
      ),
    ).toEqual({ kind: "threshold", tokens: 450_000, source: "instance_window" });
  });

  it("computes percentage thresholds, guards unknown maxTokens and ceiling >= maxTokens, and honors off exemptions", () => {
    const settings = {
      providerInstances: {
        [antigravity]: {
          driver: ProviderDriverKind.make("antigravity"),
          config: { autoCompactWindow: "400000" },
        },
      },
      compactionRules: [
        { id: "pct-global", threshold: { kind: "percent", percent: 40 } },
        { id: "off-exempt", model: "claude-haiku-4-5", threshold: { kind: "off" } },
        {
          id: "fixed-400k",
          providerInstanceId: codex,
          threshold: { kind: "tokens", tokens: 400_000 },
        },
      ] satisfies ReadonlyArray<CompactionRule>,
    };

    expect(
      resolveCompactionPolicy(settings, {
        instanceId: claude,
        model: "claude-opus-4-7",
        maxTokens: 1_000_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 400_000, source: "rule", ruleId: "pct-global" });
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: claude,
        model: "claude-sonnet-4-6",
        maxTokens: 200_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 80_000, source: "rule", ruleId: "pct-global" });

    // Unknown maxTokens for percent rule returns default (never guesses).
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: claude,
        model: "claude-sonnet-4-6",
        maxTokens: null,
      }),
    ).toEqual({ kind: "default" });

    // Fixed 400k threshold >= 200k or 400k model window returns default (ceiling guard).
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: codex,
        model: "gpt-mini",
        maxTokens: 200_000,
      }),
    ).toEqual({ kind: "default" });
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: codex,
        model: "gpt-5.4",
        maxTokens: 400_000,
      }),
    ).toEqual({ kind: "default" });
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: codex,
        model: "gpt-5.4",
        maxTokens: 1_000_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 400_000, source: "rule", ruleId: "fixed-400k" });

    // Explicit off exempts the model from both global rules and legacy autoCompactWindow.
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: antigravity,
        model: "claude-haiku-4-5",
        maxTokens: 1_048_576,
      }),
    ).toEqual({ kind: "off", ruleId: "off-exempt" });
    expect(
      resolveAutoCompactThreshold(settings, antigravity, "claude-haiku-4-5", 1_048_576),
    ).toBeUndefined();
  });

  it("reports hasAnyCompactionRuleForInstance in O(1) for unrelated vs matching instances", () => {
    expect(
      hasAnyCompactionRuleForInstance({ providerInstances: {}, compactionRules: [] }, codex),
    ).toBe(false);
    expect(
      hasAnyCompactionRuleForInstance(
        {
          providerInstances: {},
          compactionRules: [
            {
              id: "r1",
              providerInstanceId: antigravity,
              threshold: { kind: "tokens", tokens: 400_000 },
            },
          ],
        },
        codex,
      ),
    ).toBe(false);
    expect(
      hasAnyCompactionRuleForInstance(
        {
          providerInstances: {},
          compactionRules: [
            { id: "r1", model: "gpt-5.4", threshold: { kind: "tokens", tokens: 400_000 } },
          ],
        },
        codex,
      ),
    ).toBe(true);
    expect(
      hasAnyCompactionRuleForInstance(
        {
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { autoCompactWindow: "400000" },
            },
          },
          compactionRules: [],
        },
        antigravity,
      ),
    ).toBe(true);
  });

  it("supports multi-model grouped compactionRules with 4-tier specificity and bounds", () => {
    const decoded = decodeServerSettings({
      compactionRules: [
        {
          id: "group-heavy",
          models: ["gemini-4-neon", "claude-opus-4-7", "gpt-5.4"],
          threshold: { kind: "tokens", tokens: 350_000 },
        },
        {
          id: "bad-empty-models",
          models: [],
          threshold: { kind: "tokens", tokens: 300_000 },
        },
        {
          id: "bad-too-many-models",
          models: Array.from({ length: COMPACTION_RULE_MAX_MODELS + 1 }, (_, i) => `m-${i}`),
          threshold: { kind: "tokens", tokens: 300_000 },
        },
      ],
    });
    expect(decoded.compactionRules).toEqual([
      {
        id: "group-heavy",
        models: ["gemini-4-neon", "claude-opus-4-7", "gpt-5.4"],
        threshold: { kind: "tokens", tokens: 350_000 },
      },
    ]);

    expect(
      compactionRuleModels({
        models: ["Gemini-4-Neon", "claude-opus-4-7", "gemini-4-neon"],
        model: "claude-opus-4-7",
      }),
    ).toEqual(["Gemini-4-Neon", "claude-opus-4-7"]);

    const settings = {
      providerInstances: {},
      compactionRules: [
        { id: "global", threshold: { kind: "tokens", tokens: 400_000 } },
        {
          id: "fast-group",
          models: ["gemini-4-flash", "claude-haiku-4-5"],
          threshold: { kind: "percent", percent: 50 },
        },
        {
          id: "ag-special",
          providerInstanceId: antigravity,
          models: ["gemini-4-flash", "gemini-4-neon"],
          threshold: { kind: "tokens", tokens: 250_000 },
        },
      ] satisfies ReadonlyArray<CompactionRule>,
    };

    // Tier 4 provider+models group beats Tier 3 cross-provider group.
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: antigravity,
        model: "GEMINI-4-FLASH",
        maxTokens: 1_048_576,
      }),
    ).toEqual({ kind: "threshold", tokens: 250_000, source: "rule", ruleId: "ag-special" });

    // Tier 3 cross-provider group applies to claude-haiku-4-5 on Claude.
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: claude,
        model: "claude-haiku-4-5",
        maxTokens: 200_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 100_000, source: "rule", ruleId: "fast-group" });

    // Unlisted model falls back to Tier 1 global rule.
    expect(
      resolveCompactionPolicy(settings, {
        instanceId: codex,
        model: "gpt-5.4",
        maxTokens: 1_000_000,
      }),
    ).toEqual({ kind: "threshold", tokens: 400_000, source: "rule", ruleId: "global" });
  });
});
