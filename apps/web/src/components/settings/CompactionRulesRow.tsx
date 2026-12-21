import {
  COMPACTION_RULE_MAX_MODELS,
  COMPACTION_RULE_MAX_PERCENT,
  COMPACTION_RULE_MAX_TOKENS,
  COMPACTION_RULE_MIN_PERCENT,
  COMPACTION_RULE_MIN_TOKENS,
  COMPACTION_RULES_MAX_COUNT,
  ProviderInstanceId,
  compactionRuleModels,
  type CompactionRule,
  type CompactionRuleThreshold,
} from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  ALL_PROVIDERS_VALUE,
  DEFAULT_NEW_RULE_PERCENT,
  DEFAULT_NEW_RULE_TOKENS,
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
  type CompactionRuleMode,
  type CompactionRuleModelOption,
  type CompactionRuleProviderOption,
  type GlobalCompactionMode,
} from "./CompactionRulesRow.logic";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const MODE_LABELS: Record<CompactionRuleMode, string | Msg> = {
  tokens: msg("Tokens"),
  percent: msg("% of window"),
  off: msg("Off (provider default)"),
};

const GLOBAL_MODE_LABELS: Record<GlobalCompactionMode, string | Msg> = {
  default: msg("Provider default"),
  tokens: msg("Tokens"),
  percent: msg("% of window"),
};

const COMPACTION_RULE_MODES: ReadonlyArray<CompactionRuleMode> = ["tokens", "percent", "off"];
const GLOBAL_COMPACTION_MODES: ReadonlyArray<GlobalCompactionMode> = [
  "default",
  "tokens",
  "percent",
];

type CompactionErrorReason =
  | "duplicate_scope"
  | "max_rules_reached"
  | "max_models_reached"
  | "empty_model"
  | "invalid_tokens"
  | "invalid_percent";

/** The Providers panel can render without a settings scope in tests; this row requires one. */
export function CompactionRulesRow() {
  return useOptionalSettingsScope() === null ? null : <ScopedCompactionRulesRow />;
}

interface GroupDraftState {
  readonly providerValue: string;
  readonly models: ReadonlyArray<string>;
  readonly mode: CompactionRuleMode;
  readonly thresholdInput: string;
}

function defaultGroupDraft(): GroupDraftState {
  return {
    providerValue: ALL_PROVIDERS_VALUE,
    models: [],
    mode: "tokens",
    thresholdInput: String(DEFAULT_NEW_RULE_TOKENS),
  };
}

function ScopedCompactionRulesRow() {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["compactionRules"]);
  const { environment } = useSettingsScope();
  const providersByEnvironment = useEnvironmentProvidersIgnoringCheckedAt();
  const liveProviders =
    (environment?.serverConfig
      ? providersByEnvironment.get(environment.environmentId)
      : undefined) ?? EMPTY_SERVER_PROVIDERS;

  const providerOptions = buildProviderRuleOptions(settings, liveProviders);
  const allRules = settings.compactionRules ?? [];
  const { globalRule, overrideRules } = partitionCompactionRules(allRules);

  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<GroupDraftState>(defaultGroupDraft);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const commitRules = (nextRules: ReadonlyArray<CompactionRule>) => {
    setErrorMessage(null);
    updateSettings({ compactionRules: [...nextRules] });
  };

  const describeMutationError = (reason: CompactionErrorReason): string => {
    switch (reason) {
      case "duplicate_scope":
        return gt`A group already exists for all models on that provider.`;
      case "max_rules_reached":
        return gt`You can configure at most ${COMPACTION_RULES_MAX_COUNT} compaction rules.`;
      case "max_models_reached":
        return gt`A group can include at most ${COMPACTION_RULE_MAX_MODELS} models.`;
      case "empty_model":
        return gt`Pick at least one model or choose a specific provider.`;
      case "invalid_tokens":
        return gt`Enter a whole number between ${COMPACTION_RULE_MIN_TOKENS.toLocaleString()} and ${COMPACTION_RULE_MAX_TOKENS.toLocaleString()} tokens.`;
      case "invalid_percent":
        return gt`Enter a whole number between ${COMPACTION_RULE_MIN_PERCENT}% and ${COMPACTION_RULE_MAX_PERCENT}%.`;
    }
  };

  const formatThresholdTag = (threshold: CompactionRuleThreshold): string => {
    switch (threshold.kind) {
      case "tokens":
        return formatCompactTokenCount(threshold.tokens);
      case "percent":
        return `${threshold.percent}%`;
      case "off":
        return gt`Off`;
    }
  };

  const handleSaveDraft = () => {
    const parsed = parseCompactionThresholdInput(draft.mode, draft.thresholdInput);
    if (!parsed.ok) {
      setErrorMessage(describeMutationError(parsed.reason));
      return;
    }
    const providerInstanceId =
      draft.providerValue === ALL_PROVIDERS_VALUE
        ? undefined
        : ProviderInstanceId.make(draft.providerValue);
    const result = addCompactionGroup(allRules, {
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
      models: draft.models,
      threshold: parsed.threshold,
    });
    if (!result.ok) {
      setErrorMessage(describeMutationError(result.reason));
      return;
    }
    commitRules(result.rules);
    setAdding(false);
    setDraft(defaultGroupDraft());
  };

  const draftProviderId =
    draft.providerValue === ALL_PROVIDERS_VALUE
      ? undefined
      : ProviderInstanceId.make(draft.providerValue);
  const draftCatalogModels = collectCatalogModelsForProvider(providerOptions, draftProviderId);
  const draftProviderLabel =
    draftProviderId === undefined
      ? gt`All providers`
      : (providerOptions.find((opt) => opt.instanceId === draftProviderId)?.label ??
        draftProviderId);

  const toggleDraftModel = (slug: string) => {
    const trimmed = slug.trim();
    if (trimmed.length === 0) return;
    setErrorMessage(null);
    setDraft((prev) => {
      const key = trimmed.toLowerCase();
      const exists = prev.models.some((entry) => entry.toLowerCase() === key);
      if (exists) {
        return {
          ...prev,
          models: prev.models.filter((entry) => entry.toLowerCase() !== key),
        };
      }
      if (prev.models.length >= COMPACTION_RULE_MAX_MODELS) {
        setErrorMessage(describeMutationError("max_models_reached"));
        return prev;
      }
      return { ...prev, models: [...prev.models, trimmed] };
    });
  };

  return (
    <SettingsRow
      serverScoped
      settingKeys={["compactionRules"]}
      mixed={mixed}
      {...setting("compaction-rules")}
      description={gt`Set a default auto-compact threshold for all models, then group specific models or providers below to fine-tune or exempt them.`}
      resetAction={
        !mixed && allRules.length === 0 ? null : (
          <SettingResetButton
            ariaLabel={gt`Clear all auto-compact rules`}
            onClick={() => {
              setAdding(false);
              commitRules([]);
            }}
          />
        )
      }
    >
      <div className="flex flex-col gap-3">
        <GlobalCompactionDefaultCard
          globalRule={globalRule}
          onChangeThreshold={(nextThreshold) => {
            const result = setGlobalCompactionRule(allRules, nextThreshold);
            if (!result.ok) {
              setErrorMessage(describeMutationError(result.reason));
              return;
            }
            commitRules(result.rules);
          }}
          onInvalid={(reason) => setErrorMessage(describeMutationError(reason))}
        />

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-muted-foreground">
              {gt`Fine-tuning groups`}
            </span>
            {!adding ? (
              <Button
                size="sm"
                variant="outline"
                disabled={allRules.length >= COMPACTION_RULES_MAX_COUNT}
                onClick={() => {
                  setErrorMessage(null);
                  setDraft(defaultGroupDraft());
                  setAdding(true);
                }}
              >
                <PlusIcon className="size-3.5" />
                {gt`Add group`}
              </Button>
            ) : null}
          </div>

          {overrideRules.length === 0 && !adding ? (
            <p className="text-xs text-muted-foreground">
              {gt`No model or provider groups yet. Add a group to give specific models their own compaction threshold or exempt them.`}
            </p>
          ) : null}

          {overrideRules.map((rule) => (
            <CompactionGroupCard
              key={rule.id}
              rule={rule}
              allRules={allRules}
              providerOptions={providerOptions}
              formatThresholdTag={formatThresholdTag}
              onUpdateThreshold={(threshold) =>
                commitRules(updateCompactionGroupThreshold(allRules, rule.id, threshold))
              }
              onToggleModel={(slug) => {
                const result = toggleModelInCompactionGroup(allRules, rule.id, slug);
                if (!result.ok) {
                  setErrorMessage(describeMutationError(result.reason));
                  return;
                }
                commitRules(result.rules);
              }}
              onInvalid={(reason) => setErrorMessage(describeMutationError(reason))}
              onRemove={() => commitRules(removeCompactionRule(allRules, rule.id))}
            />
          ))}

          {adding ? (
            <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/30 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={draft.providerValue}
                  onValueChange={(value) => {
                    if (typeof value !== "string") return;
                    setErrorMessage(null);
                    setDraft((prev) => ({ ...prev, providerValue: value }));
                  }}
                >
                  <SelectTrigger size="sm" className="w-44" aria-label={gt`Rule provider`}>
                    <SelectValue>
                      {(value: string | null) =>
                        value === null || value === ALL_PROVIDERS_VALUE
                          ? gt`All providers`
                          : (providerOptions.find((opt) => opt.instanceId === value)?.label ??
                            value)
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    <SelectItem hideIndicator value={ALL_PROVIDERS_VALUE}>
                      {gt`All providers`}
                    </SelectItem>
                    {providerOptions.map((option) => (
                      <SelectItem hideIndicator key={option.instanceId} value={option.instanceId}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>

                <Select
                  value={draft.mode}
                  onValueChange={(value) => {
                    if (value !== "tokens" && value !== "percent" && value !== "off") return;
                    setErrorMessage(null);
                    setDraft((prev) => ({
                      ...prev,
                      mode: value,
                      thresholdInput:
                        value === "tokens"
                          ? String(DEFAULT_NEW_RULE_TOKENS)
                          : value === "percent"
                            ? String(DEFAULT_NEW_RULE_PERCENT)
                            : "",
                    }));
                  }}
                >
                  <SelectTrigger size="sm" className="w-44" aria-label={gt`Rule threshold type`}>
                    <SelectValue>
                      {(value: string | null) =>
                        value === "tokens" || value === "percent" || value === "off"
                          ? messages(MODE_LABELS[value])
                          : undefined
                      }
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    {COMPACTION_RULE_MODES.map((mode) => (
                      <SelectItem hideIndicator key={mode} value={mode}>
                        {messages(MODE_LABELS[mode])}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>

                {draft.mode !== "off" ? (
                  <Input
                    size="sm"
                    className="w-28"
                    value={draft.thresholdInput}
                    placeholder={draft.mode === "tokens" ? "400000" : "40"}
                    aria-label={
                      draft.mode === "tokens"
                        ? gt`Token threshold`
                        : gt`Context percentage threshold`
                    }
                    onChange={(event) => {
                      setErrorMessage(null);
                      setDraft((prev) => ({ ...prev, thresholdInput: event.target.value }));
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") handleSaveDraft();
                    }}
                  />
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {draft.models.map((slug) => {
                  const displayName =
                    draftCatalogModels.find((m) => m.slug.toLowerCase() === slug.toLowerCase())
                      ?.name ?? slug;
                  return (
                    <Badge key={slug} variant="secondary" size="control">
                      <span className="max-w-44 truncate">{displayName}</span>
                      <button
                        type="button"
                        className="rounded-xs p-0.5 text-muted-foreground hover:bg-background/60 hover:text-foreground"
                        aria-label={gt`Remove model ${displayName}`}
                        onClick={() => toggleDraftModel(slug)}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </Badge>
                  );
                })}

                <CompactionModelPickerPopover
                  selectedModels={draft.models}
                  catalogModels={draftCatalogModels}
                  allRules={allRules}
                  providerInstanceId={draftProviderId}
                  triggerLabel={draft.models.length === 0 ? gt`Pick models` : gt`Models`}
                  formatThresholdTag={formatThresholdTag}
                  onToggleModel={toggleDraftModel}
                />

                {draft.models.length === 0 ? (
                  <span className="text-xs text-muted-foreground">
                    {draftProviderId === undefined
                      ? gt`Pick one or more models for this group.`
                      : gt`Applies to all models on ${draftProviderLabel}, or pick specific models.`}
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="default" onClick={handleSaveDraft}>
                  {gt`Save`}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setAdding(false);
                    setErrorMessage(null);
                    setDraft(defaultGroupDraft());
                  }}
                >
                  {gt`Cancel`}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        {errorMessage !== null ? (
          <p className="text-xs text-destructive" role="alert">
            {errorMessage}
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function GlobalCompactionDefaultCard(props: {
  readonly globalRule: CompactionRule | undefined;
  readonly onChangeThreshold: (threshold: CompactionRuleThreshold | null) => void;
  readonly onInvalid: (reason: "invalid_tokens" | "invalid_percent") => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { globalRule } = props;

  const currentMode: GlobalCompactionMode =
    globalRule === undefined || globalRule.threshold.kind === "off"
      ? "default"
      : globalRule.threshold.kind;

  const [valueInput, setValueInput] = useState(() =>
    globalRule?.threshold.kind === "tokens"
      ? String(globalRule.threshold.tokens)
      : globalRule?.threshold.kind === "percent"
        ? String(globalRule.threshold.percent)
        : "",
  );
  const [trackedThreshold, setTrackedThreshold] = useState(globalRule?.threshold);
  if (trackedThreshold !== globalRule?.threshold) {
    setTrackedThreshold(globalRule?.threshold);
    setValueInput(
      globalRule?.threshold.kind === "tokens"
        ? String(globalRule.threshold.tokens)
        : globalRule?.threshold.kind === "percent"
          ? String(globalRule.threshold.percent)
          : "",
    );
  }

  const commitGlobalInput = (mode: "tokens" | "percent", raw: string) => {
    const parsed = parseCompactionThresholdInput(mode, raw);
    if (!parsed.ok) {
      props.onInvalid(parsed.reason);
      return;
    }
    props.onChangeThreshold(parsed.threshold);
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-muted/25 px-3 py-2">
      <div className="flex min-w-0 flex-col">
        <span className="text-xs font-medium text-foreground">{gt`Default (all models)`}</span>
        <span className="text-2xs text-muted-foreground">
          {gt`Baseline across every provider unless a fine-tuning group below overrides it.`}
        </span>
      </div>

      <div className="flex items-center gap-2">
        <Select
          value={currentMode}
          onValueChange={(value) => {
            if (value !== "default" && value !== "tokens" && value !== "percent") return;
            if (value === "default") {
              setValueInput("");
              props.onChangeThreshold(null);
              return;
            }
            const fallback =
              value === "tokens" ? DEFAULT_NEW_RULE_TOKENS : DEFAULT_NEW_RULE_PERCENT;
            setValueInput(String(fallback));
            props.onChangeThreshold(
              value === "tokens"
                ? { kind: "tokens", tokens: fallback }
                : { kind: "percent", percent: fallback },
            );
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`Default auto-compact mode`}>
            <SelectValue>
              {(value: string | null) =>
                value === "default" || value === "tokens" || value === "percent"
                  ? messages(GLOBAL_MODE_LABELS[value])
                  : undefined
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {GLOBAL_COMPACTION_MODES.map((mode) => (
              <SelectItem hideIndicator key={mode} value={mode}>
                {messages(GLOBAL_MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {currentMode !== "default" ? (
          <Input
            size="sm"
            className="w-28"
            value={valueInput}
            placeholder={currentMode === "tokens" ? "400000" : "40"}
            aria-label={
              currentMode === "tokens" ? gt`Token threshold` : gt`Context percentage threshold`
            }
            onChange={(event) => setValueInput(event.target.value)}
            onBlur={() => commitGlobalInput(currentMode, valueInput)}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitGlobalInput(currentMode, valueInput);
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function CompactionGroupCard(props: {
  readonly rule: CompactionRule;
  readonly allRules: ReadonlyArray<CompactionRule>;
  readonly providerOptions: ReadonlyArray<CompactionRuleProviderOption>;
  readonly formatThresholdTag: (threshold: CompactionRuleThreshold) => string;
  readonly onUpdateThreshold: (threshold: CompactionRuleThreshold) => void;
  readonly onToggleModel: (slug: string) => void;
  readonly onInvalid: (reason: "invalid_tokens" | "invalid_percent") => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { rule, allRules, providerOptions, formatThresholdTag } = props;
  const models = compactionRuleModels(rule);
  const catalogModels = collectCatalogModelsForProvider(providerOptions, rule.providerInstanceId);

  const [valueInput, setValueInput] = useState(() =>
    rule.threshold.kind === "tokens"
      ? String(rule.threshold.tokens)
      : rule.threshold.kind === "percent"
        ? String(rule.threshold.percent)
        : "",
  );
  const [trackedThreshold, setTrackedThreshold] = useState(rule.threshold);
  if (trackedThreshold !== rule.threshold) {
    setTrackedThreshold(rule.threshold);
    setValueInput(
      rule.threshold.kind === "tokens"
        ? String(rule.threshold.tokens)
        : rule.threshold.kind === "percent"
          ? String(rule.threshold.percent)
          : "",
    );
  }

  const providerLabel =
    rule.providerInstanceId === undefined
      ? gt`All providers`
      : (providerOptions.find((opt) => opt.instanceId === rule.providerInstanceId)?.label ??
        rule.providerInstanceId);

  const commitValueInput = (mode: CompactionRuleMode, raw: string) => {
    const parsed = parseCompactionThresholdInput(mode, raw);
    if (!parsed.ok) {
      props.onInvalid(parsed.reason);
      return;
    }
    props.onUpdateThreshold(parsed.threshold);
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
          <Badge variant="outline">{providerLabel}</Badge>
          {models.length === 0 ? (
            <span className="text-muted-foreground">{gt`All models`}</span>
          ) : (
            <span className="text-muted-foreground">
              {models.length === 1 ? gt`1 model` : gt`${models.length} models`}
            </span>
          )}
        </div>

        <Select
          value={rule.threshold.kind}
          onValueChange={(value) => {
            if (value !== "tokens" && value !== "percent" && value !== "off") return;
            if (value === "off") {
              props.onUpdateThreshold({ kind: "off" });
              return;
            }
            const fallback =
              value === "tokens" ? DEFAULT_NEW_RULE_TOKENS : DEFAULT_NEW_RULE_PERCENT;
            setValueInput(String(fallback));
            props.onUpdateThreshold(
              value === "tokens"
                ? { kind: "tokens", tokens: fallback }
                : { kind: "percent", percent: fallback },
            );
          }}
        >
          <SelectTrigger size="sm" className="w-40" aria-label={gt`Rule threshold type`}>
            <SelectValue>
              {(value: string | null) =>
                value === "tokens" || value === "percent" || value === "off"
                  ? messages(MODE_LABELS[value])
                  : undefined
              }
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {COMPACTION_RULE_MODES.map((mode) => (
              <SelectItem hideIndicator key={mode} value={mode}>
                {messages(MODE_LABELS[mode])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>

        {rule.threshold.kind !== "off" ? (
          <Input
            size="sm"
            className="w-24"
            value={valueInput}
            aria-label={
              rule.threshold.kind === "tokens"
                ? gt`Token threshold`
                : gt`Context percentage threshold`
            }
            onChange={(event) => setValueInput(event.target.value)}
            onBlur={() => commitValueInput(rule.threshold.kind, valueInput)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                commitValueInput(rule.threshold.kind, valueInput);
              }
            }}
          />
        ) : null}

        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Remove auto-compact rule`}
          onClick={props.onRemove}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {models.map((slug) => {
          const displayName =
            catalogModels.find((m) => m.slug.toLowerCase() === slug.toLowerCase())?.name ?? slug;
          return (
            <Badge key={slug} variant="secondary" size="control">
              <span className="max-w-44 truncate">{displayName}</span>
              <button
                type="button"
                className="rounded-xs p-0.5 text-muted-foreground hover:bg-background/60 hover:text-foreground"
                aria-label={gt`Remove model ${displayName}`}
                onClick={() => props.onToggleModel(slug)}
              >
                <XIcon className="size-3" />
              </button>
            </Badge>
          );
        })}

        <CompactionModelPickerPopover
          selectedModels={models}
          catalogModels={catalogModels}
          allRules={allRules}
          providerInstanceId={rule.providerInstanceId}
          ignoreRuleId={rule.id}
          triggerLabel={models.length === 0 ? gt`Pick models` : gt`Models`}
          formatThresholdTag={formatThresholdTag}
          onToggleModel={props.onToggleModel}
        />
      </div>
    </div>
  );
}

function CompactionModelPickerPopover(props: {
  readonly selectedModels: ReadonlyArray<string>;
  readonly catalogModels: ReadonlyArray<CompactionRuleModelOption>;
  readonly allRules: ReadonlyArray<CompactionRule>;
  readonly providerInstanceId: ProviderInstanceId | undefined;
  readonly ignoreRuleId?: string | undefined;
  readonly triggerLabel: string;
  readonly formatThresholdTag: (threshold: CompactionRuleThreshold) => string;
  readonly onToggleModel: (slug: string) => void;
}) {
  const gt = useGT();
  const [filter, setFilter] = useState("");
  const [customSlug, setCustomSlug] = useState("");

  const selectedKeys = new Set(props.selectedModels.map((slug) => slug.trim().toLowerCase()));
  const normalizedFilter = filter.trim().toLowerCase();
  const filteredModels =
    normalizedFilter.length === 0
      ? props.catalogModels
      : props.catalogModels.filter(
          (model) =>
            model.name.toLowerCase().includes(normalizedFilter) ||
            model.slug.toLowerCase().includes(normalizedFilter) ||
            (model.providerLabel?.toLowerCase().includes(normalizedFilter) ?? false),
        );

  const handleAddCustom = () => {
    const trimmed = customSlug.trim();
    if (trimmed.length === 0) return;
    if (!selectedKeys.has(trimmed.toLowerCase())) {
      props.onToggleModel(trimmed);
    }
    setCustomSlug("");
  };

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button size="xs" variant="outline">
            <PlusIcon className="size-3" />
            {props.triggerLabel}
          </Button>
        }
      />
      <PopoverPopup align="start" width="md" padding="compact">
        <div className="flex flex-col gap-2">
          {props.catalogModels.length > 6 ? (
            <Input
              size="sm"
              value={filter}
              placeholder={gt`Filter models…`}
              aria-label={gt`Filter models`}
              onChange={(event) => setFilter(event.target.value)}
            />
          ) : null}

          <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto pr-0.5">
            {filteredModels.length === 0 ? (
              <p className="px-2 py-2 text-xs text-muted-foreground">
                {gt`No matching catalog models. Add a custom slug below.`}
              </p>
            ) : (
              filteredModels.map((model) => {
                const isSelected = selectedKeys.has(model.slug.trim().toLowerCase());
                const otherGroup = isSelected
                  ? undefined
                  : findOtherGroupForModel(
                      props.allRules,
                      props.providerInstanceId,
                      model.slug,
                      props.ignoreRuleId,
                    );
                return (
                  <button
                    key={model.slug}
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent/60"
                    onClick={() => props.onToggleModel(model.slug)}
                  >
                    <span
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-sm border",
                        isSelected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-input bg-background",
                      )}
                    >
                      {isSelected ? <CheckIcon className="size-3" /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                      {model.name}
                    </span>
                    {props.providerInstanceId === undefined && model.providerLabel ? (
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {model.providerLabel}
                      </span>
                    ) : null}
                    {otherGroup !== undefined ? (
                      <Badge variant="outline" size="sm">
                        {props.formatThresholdTag(otherGroup.threshold)}
                      </Badge>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>

          <div className="flex items-center gap-1.5 border-t border-border/60 pt-2">
            <Input
              size="sm"
              className="flex-1"
              value={customSlug}
              placeholder={gt`Custom model slug…`}
              aria-label={gt`Custom model slug`}
              onChange={(event) => setCustomSlug(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  handleAddCustom();
                }
              }}
            />
            <Button size="sm" variant="outline" onClick={handleAddCustom}>
              {gt`Add`}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
