import {
  COMPACTION_RULE_MAX_PERCENT,
  COMPACTION_RULE_MAX_TOKENS,
  COMPACTION_RULE_MIN_PERCENT,
  COMPACTION_RULE_MIN_TOKENS,
  COMPACTION_RULES_MAX_COUNT,
  ProviderInstanceId,
  type CompactionRule,
} from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentProvidersIgnoringCheckedAt } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  ALL_MODELS_VALUE,
  ALL_PROVIDERS_VALUE,
  CUSTOM_MODEL_VALUE,
  DEFAULT_NEW_RULE_PERCENT,
  DEFAULT_NEW_RULE_TOKENS,
  addCompactionRule,
  buildProviderRuleOptions,
  collectCatalogModelsForProvider,
  parseCompactionThresholdInput,
  removeCompactionRule,
  sortCompactionRulesForDisplay,
  updateCompactionRule,
  type CompactionRuleMode,
  type CompactionRuleProviderOption,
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

const COMPACTION_RULE_MODES: ReadonlyArray<CompactionRuleMode> = ["tokens", "percent", "off"];

/** The Providers panel can render without a settings scope in tests; this row requires one. */
export function CompactionRulesRow() {
  return useOptionalSettingsScope() === null ? null : <ScopedCompactionRulesRow />;
}

interface RuleDraftState {
  readonly providerValue: string;
  readonly modelMode: "all" | "catalog" | "custom";
  readonly modelValue: string;
  readonly mode: CompactionRuleMode;
  readonly thresholdInput: string;
}

function defaultRuleDraft(): RuleDraftState {
  return {
    providerValue: ALL_PROVIDERS_VALUE,
    modelMode: "all",
    modelValue: "",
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
  const rules = sortCompactionRulesForDisplay(settings.compactionRules ?? []);

  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState<RuleDraftState>(defaultRuleDraft);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const commitRules = (nextRules: ReadonlyArray<CompactionRule>) => {
    setErrorMessage(null);
    updateSettings({ compactionRules: [...nextRules] });
  };

  const describeMutationError = (
    reason:
      | "duplicate_scope"
      | "max_rules_reached"
      | "empty_model"
      | "invalid_tokens"
      | "invalid_percent",
  ): string => {
    switch (reason) {
      case "duplicate_scope":
        return gt`A rule already exists for that provider and model.`;
      case "max_rules_reached":
        return gt`You can configure at most ${COMPACTION_RULES_MAX_COUNT} compaction rules.`;
      case "empty_model":
        return gt`Enter a model identifier or select All models.`;
      case "invalid_tokens":
        return gt`Enter a whole number between ${COMPACTION_RULE_MIN_TOKENS.toLocaleString()} and ${COMPACTION_RULE_MAX_TOKENS.toLocaleString()} tokens.`;
      case "invalid_percent":
        return gt`Enter a whole number between ${COMPACTION_RULE_MIN_PERCENT}% and ${COMPACTION_RULE_MAX_PERCENT}%.`;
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
    const model = draft.modelMode === "all" ? undefined : draft.modelValue;
    const result = addCompactionRule(rules, {
      ...(providerInstanceId === undefined ? {} : { providerInstanceId }),
      ...(model === undefined ? {} : { model }),
      threshold: parsed.threshold,
    });
    if (!result.ok) {
      setErrorMessage(describeMutationError(result.reason));
      return;
    }
    commitRules(result.rules);
    setAdding(false);
    setDraft(defaultRuleDraft());
  };

  const draftProviderId =
    draft.providerValue === ALL_PROVIDERS_VALUE
      ? undefined
      : ProviderInstanceId.make(draft.providerValue);
  const draftModelOptions = collectCatalogModelsForProvider(providerOptions, draftProviderId);

  return (
    <SettingsRow
      serverScoped
      settingKeys={["compactionRules"]}
      mixed={mixed}
      {...setting("compaction-rules")}
      description={gt`Automatically compact conversations at a token count or percentage of the model's context window. More specific rules (provider + model) override broader rules, and Off exempts a model from broader rules.`}
      resetAction={
        !mixed && rules.length === 0 ? null : (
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
      <div className="flex flex-col gap-2">
        {rules.map((rule) => (
          <CompactionRuleItemRow
            key={rule.id}
            rule={rule}
            providerOptions={providerOptions}
            onUpdate={(next) => {
              const result = updateCompactionRule(rules, rule.id, next);
              if (!result.ok) {
                setErrorMessage(describeMutationError(result.reason));
                return false;
              }
              commitRules(result.rules);
              return true;
            }}
            onInvalid={(reason) => setErrorMessage(describeMutationError(reason))}
            onRemove={() => commitRules(removeCompactionRule(rules, rule.id))}
          />
        ))}

        {adding ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-muted/30 p-2">
            <Select
              value={draft.providerValue}
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                setErrorMessage(null);
                setDraft((prev) => ({
                  ...prev,
                  providerValue: value,
                  ...(prev.modelMode === "catalog" ? { modelMode: "all", modelValue: "" } : {}),
                }));
              }}
            >
              <SelectTrigger size="sm" className="w-44" aria-label={gt`Rule provider`}>
                <SelectValue>
                  {(value: string | null) =>
                    value === null || value === ALL_PROVIDERS_VALUE
                      ? gt`All providers`
                      : (providerOptions.find((opt) => opt.instanceId === value)?.label ?? value)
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
              value={
                draft.modelMode === "all"
                  ? ALL_MODELS_VALUE
                  : draft.modelMode === "custom"
                    ? CUSTOM_MODEL_VALUE
                    : draft.modelValue
              }
              onValueChange={(value) => {
                if (typeof value !== "string") return;
                setErrorMessage(null);
                if (value === ALL_MODELS_VALUE) {
                  setDraft((prev) => ({ ...prev, modelMode: "all", modelValue: "" }));
                } else if (value === CUSTOM_MODEL_VALUE) {
                  setDraft((prev) => ({ ...prev, modelMode: "custom", modelValue: "" }));
                } else {
                  setDraft((prev) => ({ ...prev, modelMode: "catalog", modelValue: value }));
                }
              }}
            >
              <SelectTrigger size="sm" className="w-48" aria-label={gt`Rule model`}>
                <SelectValue>
                  {(value: string | null) =>
                    value === null || value === ALL_MODELS_VALUE
                      ? gt`All models`
                      : value === CUSTOM_MODEL_VALUE
                        ? gt`Custom model…`
                        : (draftModelOptions.find((m) => m.slug === value)?.name ?? value)
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="start" alignItemWithTrigger={false}>
                <SelectItem hideIndicator value={ALL_MODELS_VALUE}>
                  {gt`All models`}
                </SelectItem>
                {draftModelOptions.map((model) => (
                  <SelectItem hideIndicator key={model.slug} value={model.slug}>
                    {model.name}
                  </SelectItem>
                ))}
                <SelectItem hideIndicator value={CUSTOM_MODEL_VALUE}>
                  {gt`Custom model…`}
                </SelectItem>
              </SelectPopup>
            </Select>

            {draft.modelMode === "custom" ? (
              <Input
                size="sm"
                className="w-44"
                value={draft.modelValue}
                placeholder={gt`e.g. gemini-4-neon`}
                aria-label={gt`Custom model slug`}
                onChange={(event) => {
                  setErrorMessage(null);
                  setDraft((prev) => ({ ...prev, modelValue: event.target.value }));
                }}
              />
            ) : null}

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
                  draft.mode === "tokens" ? gt`Token threshold` : gt`Context percentage threshold`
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
                  setDraft(defaultRuleDraft());
                }}
              >
                {gt`Cancel`}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button
              size="sm"
              variant="outline"
              disabled={rules.length >= COMPACTION_RULES_MAX_COUNT}
              onClick={() => {
                setErrorMessage(null);
                setDraft(defaultRuleDraft());
                setAdding(true);
              }}
            >
              <PlusIcon className="size-3.5" />
              {gt`Add rule`}
            </Button>
          </div>
        )}

        {errorMessage !== null ? (
          <p className="text-xs text-destructive" role="alert">
            {errorMessage}
          </p>
        ) : null}
      </div>
    </SettingsRow>
  );
}

function CompactionRuleItemRow(props: {
  readonly rule: CompactionRule;
  readonly providerOptions: ReadonlyArray<CompactionRuleProviderOption>;
  readonly onUpdate: (next: {
    readonly providerInstanceId?: ProviderInstanceId | undefined;
    readonly model?: string | undefined;
    readonly threshold: CompactionRule["threshold"];
  }) => boolean;
  readonly onInvalid: (reason: "invalid_tokens" | "invalid_percent") => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { rule, providerOptions } = props;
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
  const catalogModels = collectCatalogModelsForProvider(providerOptions, rule.providerInstanceId);
  const modelLabel =
    rule.model === undefined
      ? gt`All models`
      : (catalogModels.find((m) => m.slug.toLowerCase() === rule.model?.toLowerCase())?.name ??
        rule.model);

  const commitValueInput = (mode: CompactionRuleMode, raw: string) => {
    const parsed = parseCompactionThresholdInput(mode, raw);
    if (!parsed.ok) {
      props.onInvalid(parsed.reason);
      return;
    }
    props.onUpdate({
      ...(rule.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: rule.providerInstanceId }),
      ...(rule.model === undefined ? {} : { model: rule.model }),
      threshold: parsed.threshold,
    });
  };

  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-1.5">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
        <span className="font-medium text-foreground">{providerLabel}</span>
        <span className="text-muted-foreground">/</span>
        <span className="truncate text-muted-foreground">{modelLabel}</span>
      </div>

      <Select
        value={rule.threshold.kind}
        onValueChange={(value) => {
          if (value !== "tokens" && value !== "percent" && value !== "off") return;
          if (value === "off") {
            props.onUpdate({
              ...(rule.providerInstanceId === undefined
                ? {}
                : { providerInstanceId: rule.providerInstanceId }),
              ...(rule.model === undefined ? {} : { model: rule.model }),
              threshold: { kind: "off" },
            });
            return;
          }
          const fallback = value === "tokens" ? DEFAULT_NEW_RULE_TOKENS : DEFAULT_NEW_RULE_PERCENT;
          setValueInput(String(fallback));
          props.onUpdate({
            ...(rule.providerInstanceId === undefined
              ? {}
              : { providerInstanceId: rule.providerInstanceId }),
            ...(rule.model === undefined ? {} : { model: rule.model }),
            threshold:
              value === "tokens"
                ? { kind: "tokens", tokens: fallback }
                : { kind: "percent", percent: fallback },
          });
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
  );
}
