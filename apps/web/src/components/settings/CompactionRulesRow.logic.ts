import {
  COMPACTION_RULE_MAX_PERCENT,
  COMPACTION_RULE_MAX_TOKENS,
  COMPACTION_RULE_MIN_PERCENT,
  COMPACTION_RULE_MIN_TOKENS,
  COMPACTION_RULES_MAX_COUNT,
  PROVIDER_DISPLAY_NAMES,
  ProviderInstanceId,
  defaultInstanceIdForDriver,
  type CompactionRule,
  type CompactionRuleThreshold,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export const ALL_PROVIDERS_VALUE = "__all_providers__";
export const ALL_MODELS_VALUE = "__all_models__";
export const CUSTOM_MODEL_VALUE = "__custom_model__";
export const DEFAULT_NEW_RULE_TOKENS = 400_000;
export const DEFAULT_NEW_RULE_PERCENT = 40;

export type CompactionRuleMode = CompactionRuleThreshold["kind"];

export interface CompactionRuleModelOption {
  readonly slug: string;
  readonly name: string;
}

export interface CompactionRuleProviderOption {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly supportsCompact: boolean;
  readonly models: ReadonlyArray<CompactionRuleModelOption>;
}

function normalizeCompactionModelKey(model: string | undefined): string {
  return model?.trim().toLowerCase() ?? "";
}

function compactionRuleScopeKey(
  rule: Pick<CompactionRule, "providerInstanceId" | "model">,
): string {
  return `${rule.providerInstanceId ?? "*"}::${normalizeCompactionModelKey(rule.model) || "*"}`;
}

/** 4 = provider+model, 3 = model (any provider), 2 = provider (all models), 1 = global. */
export function compactionRuleSpecificity(
  rule: Pick<CompactionRule, "providerInstanceId" | "model">,
): 1 | 2 | 3 | 4 {
  const hasProvider = rule.providerInstanceId !== undefined;
  const hasModel = normalizeCompactionModelKey(rule.model).length > 0;
  if (hasProvider && hasModel) return 4;
  if (!hasProvider && hasModel) return 3;
  if (hasProvider && !hasModel) return 2;
  return 1;
}

export function sortCompactionRulesForDisplay(
  rules: ReadonlyArray<CompactionRule>,
): ReadonlyArray<CompactionRule> {
  return rules
    .map((rule, index) => ({ rule, index, specificity: compactionRuleSpecificity(rule) }))
    .toSorted((left, right) => right.specificity - left.specificity || left.index - right.index)
    .map(({ rule }) => rule);
}

function hasDuplicateCompactionRuleScope(
  rules: ReadonlyArray<CompactionRule>,
  candidate: Pick<CompactionRule, "providerInstanceId" | "model">,
  ignoreRuleId?: string,
): boolean {
  const key = compactionRuleScopeKey(candidate);
  return rules.some((rule) => rule.id !== ignoreRuleId && compactionRuleScopeKey(rule) === key);
}

function nextCompactionRuleId(existing: ReadonlyArray<CompactionRule>): string {
  const used = new Set(existing.map((rule) => rule.id));
  for (let index = 1; index <= existing.length + 1; index += 1) {
    const candidate = `rule-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `rule-${existing.length + 1}`;
}

export type ParseCompactionThresholdResult =
  | { readonly ok: true; readonly threshold: CompactionRuleThreshold }
  | { readonly ok: false; readonly reason: "invalid_tokens" | "invalid_percent" };

export function parseCompactionThresholdInput(
  mode: CompactionRuleMode,
  rawValue: string,
): ParseCompactionThresholdResult {
  if (mode === "off") return { ok: true, threshold: { kind: "off" } };
  const cleaned = rawValue.trim().replaceAll(",", "").replaceAll("_", "").replace(/%$/, "").trim();
  if (!/^\d+$/.test(cleaned)) {
    return { ok: false, reason: mode === "tokens" ? "invalid_tokens" : "invalid_percent" };
  }
  const value = Number(cleaned);
  if (mode === "tokens") {
    return Number.isSafeInteger(value) &&
      value >= COMPACTION_RULE_MIN_TOKENS &&
      value <= COMPACTION_RULE_MAX_TOKENS
      ? { ok: true, threshold: { kind: "tokens", tokens: value } }
      : { ok: false, reason: "invalid_tokens" };
  }
  return Number.isSafeInteger(value) &&
    value >= COMPACTION_RULE_MIN_PERCENT &&
    value <= COMPACTION_RULE_MAX_PERCENT
    ? { ok: true, threshold: { kind: "percent", percent: value } }
    : { ok: false, reason: "invalid_percent" };
}

export function buildProviderRuleOptions(
  settings: Pick<ServerSettings, "providerInstances">,
  providers: ReadonlyArray<ServerProvider>,
): ReadonlyArray<CompactionRuleProviderOption> {
  const byId = new Map<ProviderInstanceId, CompactionRuleProviderOption>();
  for (const provider of providers) {
    const baseName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
    const isDefault = provider.instanceId === defaultInstanceIdForDriver(provider.driver);
    const label = isDefault ? baseName : `${baseName} (${provider.instanceId})`;
    const seenModels = new Set<string>();
    const models: Array<CompactionRuleModelOption> = [];
    for (const model of provider.models) {
      const key = model.slug.trim().toLowerCase();
      if (key.length === 0 || seenModels.has(key)) continue;
      seenModels.add(key);
      models.push({ slug: model.slug, name: model.name });
    }
    byId.set(provider.instanceId, {
      instanceId: provider.instanceId,
      label,
      supportsCompact: provider.slashCommands.some((command) => command.name === "compact"),
      models,
    });
  }
  for (const [rawId, config] of Object.entries(settings.providerInstances ?? {})) {
    const instanceId = ProviderInstanceId.make(rawId);
    if (byId.has(instanceId)) continue;
    const baseName = PROVIDER_DISPLAY_NAMES[config.driver] ?? config.driver;
    const isDefault = instanceId === defaultInstanceIdForDriver(config.driver);
    byId.set(instanceId, {
      instanceId,
      label: isDefault ? baseName : `${baseName} (${instanceId})`,
      supportsCompact: true,
      models: [],
    });
  }
  return [...byId.values()].toSorted((left, right) => left.label.localeCompare(right.label));
}

export function collectCatalogModelsForProvider(
  providerOptions: ReadonlyArray<CompactionRuleProviderOption>,
  selectedInstanceId: ProviderInstanceId | undefined,
): ReadonlyArray<CompactionRuleModelOption> {
  if (selectedInstanceId !== undefined) {
    return providerOptions.find((option) => option.instanceId === selectedInstanceId)?.models ?? [];
  }
  const seen = new Set<string>();
  const models: Array<CompactionRuleModelOption> = [];
  for (const option of providerOptions) {
    for (const model of option.models) {
      const key = model.slug.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(model);
    }
  }
  return models.toSorted((left, right) => left.name.localeCompare(right.name));
}

export type MutateCompactionRulesResult =
  | { readonly ok: true; readonly rules: ReadonlyArray<CompactionRule> }
  | {
      readonly ok: false;
      readonly reason: "duplicate_scope" | "max_rules_reached" | "empty_model";
    };

export function addCompactionRule(
  existing: ReadonlyArray<CompactionRule>,
  draft: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly threshold: CompactionRuleThreshold;
  },
): MutateCompactionRulesResult {
  if (existing.length >= COMPACTION_RULES_MAX_COUNT) {
    return { ok: false, reason: "max_rules_reached" };
  }
  const trimmedModel = draft.model?.trim();
  if (draft.model !== undefined && trimmedModel === "") {
    return { ok: false, reason: "empty_model" };
  }
  const candidate: CompactionRule = {
    id: nextCompactionRuleId(existing),
    ...(draft.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: draft.providerInstanceId }),
    ...(trimmedModel === undefined ? {} : { model: trimmedModel }),
    threshold: draft.threshold,
  };
  if (hasDuplicateCompactionRuleScope(existing, candidate)) {
    return { ok: false, reason: "duplicate_scope" };
  }
  return { ok: true, rules: sortCompactionRulesForDisplay([...existing, candidate]) };
}

export function updateCompactionRule(
  existing: ReadonlyArray<CompactionRule>,
  ruleId: string,
  next: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly threshold: CompactionRuleThreshold;
  },
): MutateCompactionRulesResult {
  const trimmedModel = next.model?.trim();
  if (next.model !== undefined && trimmedModel === "") {
    return { ok: false, reason: "empty_model" };
  }
  const updatedRule: CompactionRule = {
    id: ruleId,
    ...(next.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: next.providerInstanceId }),
    ...(trimmedModel === undefined ? {} : { model: trimmedModel }),
    threshold: next.threshold,
  };
  if (hasDuplicateCompactionRuleScope(existing, updatedRule, ruleId)) {
    return { ok: false, reason: "duplicate_scope" };
  }
  return {
    ok: true,
    rules: sortCompactionRulesForDisplay(
      existing.map((rule) => (rule.id === ruleId ? updatedRule : rule)),
    ),
  };
}

export function removeCompactionRule(
  existing: ReadonlyArray<CompactionRule>,
  ruleId: string,
): ReadonlyArray<CompactionRule> {
  return existing.filter((rule) => rule.id !== ruleId);
}
