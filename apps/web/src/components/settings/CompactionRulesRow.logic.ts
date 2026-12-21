import {
  COMPACTION_RULE_MAX_MODELS,
  COMPACTION_RULE_MAX_PERCENT,
  COMPACTION_RULE_MAX_TOKENS,
  COMPACTION_RULE_MIN_PERCENT,
  COMPACTION_RULE_MIN_TOKENS,
  COMPACTION_RULES_MAX_COUNT,
  PROVIDER_DISPLAY_NAMES,
  ProviderInstanceId,
  compactionRuleModels,
  defaultInstanceIdForDriver,
  type CompactionRule,
  type CompactionRuleThreshold,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

export const ALL_PROVIDERS_VALUE = "__all_providers__";
export const DEFAULT_NEW_RULE_TOKENS = 400_000;
export const DEFAULT_NEW_RULE_PERCENT = 40;

export type CompactionRuleMode = CompactionRuleThreshold["kind"];
export type GlobalCompactionMode = "default" | "tokens" | "percent";

export interface CompactionRuleModelOption {
  readonly slug: string;
  readonly name: string;
  readonly providerLabel?: string | undefined;
}

export interface CompactionRuleProviderOption {
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  readonly supportsCompact: boolean;
  readonly models: ReadonlyArray<CompactionRuleModelOption>;
}

function normalizeModelKey(model: string): string {
  return model.trim().toLowerCase();
}

function deduplicateModels(rawModels: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of rawModels) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function isGlobalCompactionRule(rule: CompactionRule): boolean {
  return rule.providerInstanceId === undefined && compactionRuleModels(rule).length === 0;
}

/** 4 = provider+models, 3 = models (any provider), 2 = provider (all models), 1 = global. */
function compactionRuleSpecificity(rule: CompactionRule): 1 | 2 | 3 | 4 {
  const hasProvider = rule.providerInstanceId !== undefined;
  const hasModels = compactionRuleModels(rule).length > 0;
  if (hasProvider && hasModels) return 4;
  if (!hasProvider && hasModels) return 3;
  if (hasProvider && !hasModels) return 2;
  return 1;
}

function sortCompactionRulesForDisplay(
  rules: ReadonlyArray<CompactionRule>,
): ReadonlyArray<CompactionRule> {
  return rules
    .map((rule, index) => ({ rule, index, specificity: compactionRuleSpecificity(rule) }))
    .toSorted((left, right) => right.specificity - left.specificity || left.index - right.index)
    .map(({ rule }) => rule);
}

function nextCompactionRuleId(existing: ReadonlyArray<CompactionRule>, prefix = "group"): string {
  const used = new Set(existing.map((rule) => rule.id));
  for (let index = 1; index <= existing.length + 1; index += 1) {
    const candidate = `${prefix}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${prefix}-${existing.length + 1}`;
}

function buildCanonicalRule(input: {
  readonly id: string;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly models: ReadonlyArray<string>;
  readonly threshold: CompactionRuleThreshold;
}): CompactionRule {
  return {
    id: input.id,
    ...(input.providerInstanceId === undefined
      ? {}
      : { providerInstanceId: input.providerInstanceId }),
    ...(input.models.length === 0 ? {} : { models: input.models }),
    threshold: input.threshold,
  };
}

/** Removes `keysToMove` from other model-targeted rules at the same provider scope; drops empty ones. */
function stripModelsFromSameScopeRules(
  rules: ReadonlyArray<CompactionRule>,
  providerInstanceId: ProviderInstanceId | undefined,
  keysToMove: ReadonlySet<string>,
  ignoreRuleId?: string,
): ReadonlyArray<CompactionRule> {
  if (keysToMove.size === 0) return rules;
  const next: Array<CompactionRule> = [];
  for (const rule of rules) {
    if (rule.id === ignoreRuleId || rule.providerInstanceId !== providerInstanceId) {
      next.push(rule);
      continue;
    }
    const existingModels = compactionRuleModels(rule);
    if (existingModels.length === 0) {
      next.push(rule);
      continue;
    }
    const remaining = existingModels.filter((model) => !keysToMove.has(normalizeModelKey(model)));
    if (remaining.length === existingModels.length) {
      next.push(rule);
    } else if (remaining.length > 0) {
      next.push(
        buildCanonicalRule({
          id: rule.id,
          providerInstanceId: rule.providerInstanceId,
          models: remaining,
          threshold: rule.threshold,
        }),
      );
    }
    // If a model-targeted rule loses its last model, drop it rather than widening it to all-models.
  }
  return next;
}

export function partitionCompactionRules(rules: ReadonlyArray<CompactionRule>): {
  readonly globalRule: CompactionRule | undefined;
  readonly overrideRules: ReadonlyArray<CompactionRule>;
} {
  let globalRule: CompactionRule | undefined;
  const overrides: Array<CompactionRule> = [];
  for (const rule of rules) {
    if (globalRule === undefined && isGlobalCompactionRule(rule)) {
      globalRule = rule;
    } else {
      overrides.push(rule);
    }
  }
  return {
    globalRule,
    overrideRules: sortCompactionRulesForDisplay(overrides),
  };
}

type ParseCompactionThresholdResult =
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

export function formatCompactTokenCount(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 100_000 === 0) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (tokens % 1_000 === 0) {
    return `${tokens / 1_000}k`;
  }
  if (tokens % 100 === 0) {
    return `${(tokens / 1_000).toFixed(1)}k`;
  }
  return tokens.toLocaleString();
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
      const key = normalizeModelKey(model.slug);
      if (key.length === 0 || seenModels.has(key)) continue;
      seenModels.add(key);
      models.push({ slug: model.slug, name: model.name, providerLabel: label });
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
  const byKey = new Map<string, { slug: string; name: string; providers: Array<string> }>();
  for (const option of providerOptions) {
    for (const model of option.models) {
      const key = normalizeModelKey(model.slug);
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, { slug: model.slug, name: model.name, providers: [option.label] });
      } else if (!existing.providers.includes(option.label)) {
        existing.providers.push(option.label);
      }
    }
  }
  return [...byKey.values()]
    .map((entry) => ({
      slug: entry.slug,
      name: entry.name,
      providerLabel: entry.providers.join(", "),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
}

export function findOtherGroupForModel(
  rules: ReadonlyArray<CompactionRule>,
  providerInstanceId: ProviderInstanceId | undefined,
  modelSlug: string,
  ignoreRuleId?: string,
): CompactionRule | undefined {
  const targetKey = normalizeModelKey(modelSlug);
  if (targetKey.length === 0) return undefined;
  return rules.find(
    (rule) =>
      rule.id !== ignoreRuleId &&
      rule.providerInstanceId === providerInstanceId &&
      compactionRuleModels(rule).some((entry) => normalizeModelKey(entry) === targetKey),
  );
}

type MutateCompactionRulesResult =
  | { readonly ok: true; readonly rules: ReadonlyArray<CompactionRule> }
  | {
      readonly ok: false;
      readonly reason:
        | "duplicate_scope"
        | "max_rules_reached"
        | "max_models_reached"
        | "empty_model";
    };

export function setGlobalCompactionRule(
  existing: ReadonlyArray<CompactionRule>,
  threshold: CompactionRuleThreshold | null,
): MutateCompactionRulesResult {
  const currentGlobal = existing.find(isGlobalCompactionRule);
  const withoutGlobals = existing.filter((rule) => !isGlobalCompactionRule(rule));
  if (threshold === null) {
    return { ok: true, rules: sortCompactionRulesForDisplay(withoutGlobals) };
  }
  if (currentGlobal === undefined && withoutGlobals.length >= COMPACTION_RULES_MAX_COUNT) {
    return { ok: false, reason: "max_rules_reached" };
  }
  const id =
    currentGlobal?.id ??
    (withoutGlobals.some((r) => r.id === "global")
      ? nextCompactionRuleId(withoutGlobals, "global")
      : "global");
  return {
    ok: true,
    rules: sortCompactionRulesForDisplay([...withoutGlobals, { id, threshold }]),
  };
}

export function addCompactionGroup(
  existing: ReadonlyArray<CompactionRule>,
  draft: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly models: ReadonlyArray<string>;
    readonly threshold: CompactionRuleThreshold;
  },
): MutateCompactionRulesResult {
  const models = deduplicateModels(draft.models);
  if (draft.providerInstanceId === undefined && models.length === 0) {
    return { ok: false, reason: "empty_model" };
  }
  if (models.length > COMPACTION_RULE_MAX_MODELS) {
    return { ok: false, reason: "max_models_reached" };
  }
  if (models.length === 0 && draft.providerInstanceId !== undefined) {
    const hasProviderAll = existing.some(
      (rule) =>
        rule.providerInstanceId === draft.providerInstanceId &&
        compactionRuleModels(rule).length === 0,
    );
    if (hasProviderAll) {
      return { ok: false, reason: "duplicate_scope" };
    }
  }
  const movedKeys = new Set(models.map(normalizeModelKey));
  const cleaned = stripModelsFromSameScopeRules(existing, draft.providerInstanceId, movedKeys);
  if (cleaned.length >= COMPACTION_RULES_MAX_COUNT) {
    return { ok: false, reason: "max_rules_reached" };
  }
  const candidate = buildCanonicalRule({
    id: nextCompactionRuleId(cleaned),
    providerInstanceId: draft.providerInstanceId,
    models,
    threshold: draft.threshold,
  });
  return { ok: true, rules: sortCompactionRulesForDisplay([...cleaned, candidate]) };
}

export function updateCompactionGroupThreshold(
  existing: ReadonlyArray<CompactionRule>,
  ruleId: string,
  threshold: CompactionRuleThreshold,
): ReadonlyArray<CompactionRule> {
  return sortCompactionRulesForDisplay(
    existing.map((rule) => (rule.id === ruleId ? { ...rule, threshold } : rule)),
  );
}

export function toggleModelInCompactionGroup(
  existing: ReadonlyArray<CompactionRule>,
  ruleId: string,
  rawModelSlug: string,
): MutateCompactionRulesResult {
  const trimmed = rawModelSlug.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty_model" };
  }
  const target = existing.find((rule) => rule.id === ruleId);
  if (target === undefined) {
    return { ok: true, rules: existing };
  }
  const key = normalizeModelKey(trimmed);
  const currentModels = compactionRuleModels(target);
  const alreadyPresent = currentModels.some((entry) => normalizeModelKey(entry) === key);

  if (alreadyPresent) {
    const remaining = currentModels.filter((entry) => normalizeModelKey(entry) !== key);
    if (remaining.length === 0) {
      // Drop the empty model-targeted group rather than silently widening it to all-models/global.
      return { ok: true, rules: existing.filter((rule) => rule.id !== ruleId) };
    }
    const updated = buildCanonicalRule({
      id: target.id,
      providerInstanceId: target.providerInstanceId,
      models: remaining,
      threshold: target.threshold,
    });
    return {
      ok: true,
      rules: sortCompactionRulesForDisplay(
        existing.map((rule) => (rule.id === ruleId ? updated : rule)),
      ),
    };
  }

  if (currentModels.length + 1 > COMPACTION_RULE_MAX_MODELS) {
    return { ok: false, reason: "max_models_reached" };
  }
  const cleaned = stripModelsFromSameScopeRules(
    existing,
    target.providerInstanceId,
    new Set([key]),
    ruleId,
  );
  const updated = buildCanonicalRule({
    id: target.id,
    providerInstanceId: target.providerInstanceId,
    models: [...currentModels, trimmed],
    threshold: target.threshold,
  });
  return {
    ok: true,
    rules: sortCompactionRulesForDisplay(
      cleaned.map((rule) => (rule.id === ruleId ? updated : rule)),
    ),
  };
}

export function removeCompactionRule(
  existing: ReadonlyArray<CompactionRule>,
  ruleId: string,
): ReadonlyArray<CompactionRule> {
  return existing.filter((rule) => rule.id !== ruleId);
}
