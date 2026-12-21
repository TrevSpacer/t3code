import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  compactBeforeSendTokens,
  deriveLatestContextWindowSnapshot,
  withConfiguredAutoCompactThreshold,
} from "./contextWindow.ts";
import type { ThreadStructure } from "./models.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const claudeOtherHome = ProviderInstanceId.make("claude_other_home");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function sendInput(
  overrides: {
    readonly usedTokens?: number;
    readonly promptCacheTtlMs?: number;
    readonly now?: string;
    readonly settings?: Partial<ServerSettings>;
    readonly source?: ProviderInstanceId;
    readonly selected?: ProviderInstanceId;
    readonly onlyEarlierConversationUsage?: boolean;
    readonly unstartedFork?: boolean;
    readonly slashCommands?: ReadonlyArray<string>;
    readonly dismissed?: boolean;
    readonly heldQueue?: boolean;
    readonly pendingRequest?: boolean;
    readonly onlyCompactMessages?: boolean;
    readonly promptOutsideWindow?: boolean;
    readonly text?: string;
    readonly threadIdle?: boolean;
    readonly rewound?: boolean;
  } = {},
) {
  const source = overrides.source ?? claude;
  const sourceSelection = {
    instanceId: source,
    model: source === codex ? "gpt-5.4" : "claude-opus-4-6",
  };
  const providers = [
    { instanceId: claude, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeWork, driver: "claudeAgent", groupKey: "claude:~/.claude" },
    { instanceId: claudeOtherHome, driver: "claudeAgent", groupKey: "claude:~/.claude-other" },
    { instanceId: codex, driver: "codex", groupKey: "codex:~/.codex" },
  ].map(({ instanceId, driver, groupKey }) => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    continuation: { groupKey },
    slashCommands: (overrides.slashCommands ?? ["compact"]).map((name) => ({ name })),
  })) as unknown as ReadonlyArray<ServerProvider>;
  const providerThread = (id: string) => ({
    id: ProviderThreadId.make(id),
    driver: providers.find((provider) => provider.instanceId === source)!.driver,
    providerInstanceId: source,
    contextUsage: null,
    updatedAt: DateTime.makeUnsafe(lastTurnAt),
  });
  const visibleTurnItems =
    overrides.promptOutsideWindow === true
      ? [{ item: { type: "assistant_message", text: "Build fixed" } }]
      : [
          {
            item: {
              type: "user_message",
              runId: RunId.make("run-1"),
              text: overrides.onlyCompactMessages === true ? "/compact" : "Fix the build",
              attachments: [],
            },
          },
        ];
  const projection = {
    ...v2Projection,
    thread: {
      ...v2Projection.thread,
      providerInstanceId: source,
      modelSelection: sourceSelection,
      activeProviderThreadId: ProviderThreadId.make("provider-thread-current"),
    },
    providerThreads: [
      providerThread("provider-thread-earlier"),
      providerThread("provider-thread-current"),
    ],
    providerTurns: [
      {
        providerThreadId: ProviderThreadId.make(
          overrides.onlyEarlierConversationUsage === true
            ? "provider-thread-earlier"
            : "provider-thread-current",
        ),
        runAttemptId: "attempt-1",
        tokenUsage: {
          usedTokens: overrides.usedTokens ?? 293_611,
          updatedAt: lastTurnAt,
          ...(overrides.promptCacheTtlMs === undefined
            ? {}
            : { promptCacheTtlMs: overrides.promptCacheTtlMs }),
        },
      },
    ],
    runs: [
      {
        id: RunId.make("run-1"),
        ordinal: 1,
        providerInstanceId: source,
        modelSelection: sourceSelection,
        status: overrides.rewound === true ? "rolled_back" : "completed",
        startedAt: "2026-10-30T14:20:00.000Z",
        contextHandoffId: null,
      },
      ...(overrides.heldQueue === true
        ? [{ id: RunId.make("queued-run"), status: "queued", queueHeld: true, startedAt: null }]
        : []),
    ],
    attempts: [{ id: "attempt-1", runId: RunId.make("run-1") }],
    runtimeRequests: [
      ...(overrides.dismissed === true
        ? [
            {
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : []),
      ...(overrides.pendingRequest === true ? [{ kind: "approval", status: "pending" }] : []),
    ],
    visibleTurnItems,
  } as unknown as ThreadStructure;
  if (overrides.unstartedFork === true) {
    Object.assign(projection, {
      thread: {
        ...projection.thread,
        activeProviderThreadId: null,
        forkedFrom: { type: "run", threadId: "source-thread", runId: "source-run" },
      },
      runs: [],
      providerThreads: [],
      providerTurns: [],
      contextTransfers: [
        {
          type: "fork",
          targetThreadId: projection.thread.id,
          sourceThreadId: "source-thread",
          sourcePoint: { runId: "source-run" },
          sourceProviderInstanceId: source,
          status: "pending",
          sourceTokenUsage: { usedTokens: 293_611, updatedAt: lastTurnAt },
        },
      ],
    });
  }
  const selected = overrides.selected ?? claude;
  return {
    projection,
    visibleTurnItems: visibleTurnItems as never,
    selection: {
      instanceId: selected,
      model: selected === codex ? "gpt-5.4" : "claude-opus-4-6",
    },
    providers,
    settings: { ...DEFAULT_SERVER_SETTINGS, ...overrides.settings },
    text: overrides.text ?? "back again",
    threadIdle: overrides.threadIdle ?? true,
    now: overrides.now ?? returnedAt,
  };
}

describe("compactBeforeSendTokens", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expected: false,
    },
    { name: "while the thread is working", threadIdle: false, expected: false },
    { name: "after the turn that filled it was rewound", rewound: true, expected: false },
  ] as const)("$name", ({ name: _name, expected, ...overrides }) => {
    expect(compactBeforeSendTokens(sendInput(overrides as Parameters<typeof sendInput>[0]))).toBe(
      expected ? 293_611 : null,
    );
  });
});

describe("deriveLatestContextWindowSnapshot", () => {
  it("flows autoCompactThreshold from providerThread.contextUsage and clears after a completed compaction without afterTokenCount", () => {
    const providerThreadId = ProviderThreadId.make("pt-antigravity");
    const updatedAt = DateTime.makeUnsafe("2026-12-20T23:00:00.000Z");
    const providerThread = {
      id: providerThreadId,
      contextUsage: {
        usedTokens: 412_000,
        maxTokens: 1_048_576,
        autoCompactThreshold: 400_000,
      },
      updatedAt,
    };

    const active = deriveLatestContextWindowSnapshot([], null, providerThread);
    expect(active).toMatchObject({
      usedTokens: 412_000,
      maxTokens: 1_048_576,
      autoCompactThreshold: 400_000,
    });

    const compactedAfter = deriveLatestContextWindowSnapshot(
      [
        {
          item: {
            type: "compaction",
            status: "completed",
            providerThreadId,
            beforeTokenCount: 412_000,
            completedAt: DateTime.makeUnsafe("2026-12-20T23:00:05.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-12-20T23:00:05.000Z"),
          } as never,
        },
      ],
      null,
      providerThread,
    );
    expect(compactedAfter).toBeNull();
  });

  it("overlays live Antigravity autoCompactWindow changes without affecting other providers", () => {
    const providerThreadId = ProviderThreadId.make("pt-antigravity-live");
    const agyInstanceId = ProviderInstanceId.make("antigravity");
    const agyDriver = ProviderDriverKind.make("antigravity");
    const baseSnapshot = deriveLatestContextWindowSnapshot([], null, {
      id: providerThreadId,
      contextUsage: { usedTokens: 250_000, maxTokens: 1_048_576 },
      updatedAt: DateTime.makeUnsafe("2026-12-20T23:00:00.000Z"),
    });
    expect(baseSnapshot?.autoCompactThreshold).toBeNull();

    const agyThread = { driver: agyDriver, providerInstanceId: agyInstanceId };
    const with400k = withConfiguredAutoCompactThreshold(baseSnapshot, agyThread, {
      providerInstances: {
        [agyInstanceId]: {
          driver: agyDriver,
          enabled: true,
          config: { autoCompactWindow: "400000" },
        },
      },
    });
    expect(with400k?.autoCompactThreshold).toBe(400_000);

    // Clearing the setting clears the tick mark immediately.
    const cleared = withConfiguredAutoCompactThreshold(with400k, agyThread, {
      providerInstances: {
        [agyInstanceId]: {
          driver: agyDriver,
          enabled: true,
          config: { autoCompactWindow: "" },
        },
      },
    });
    expect(cleared?.autoCompactThreshold).toBeNull();

    // Claude keeps its provider-reported threshold when no rule matches.
    const claudeSnapshot = { ...baseSnapshot!, autoCompactThreshold: 167_000 };
    expect(
      withConfiguredAutoCompactThreshold(
        claudeSnapshot,
        { driver: ProviderDriverKind.make("claudeAgent"), providerInstanceId: claude },
        { providerInstances: {}, compactionRules: [] },
      ),
    ).toBe(claudeSnapshot);

    // Universal compactionRules apply live across Codex, Claude, and percentage rules, respecting off & supportsCompact.
    const codexTarget = {
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: codex,
      model: "gpt-5.4",
      supportsCompact: true,
    };
    const codexWithPct = withConfiguredAutoCompactThreshold(baseSnapshot, codexTarget, {
      providerInstances: {},
      compactionRules: [
        { id: "r-pct", providerInstanceId: codex, threshold: { kind: "percent", percent: 50 } },
      ],
    });
    expect(codexWithPct?.autoCompactThreshold).toBe(524_288);

    // Exempting a model via off clears the tick on non-Claude providers immediately.
    const codexExempt = withConfiguredAutoCompactThreshold(codexWithPct, codexTarget, {
      providerInstances: {},
      compactionRules: [
        { id: "r-pct", providerInstanceId: codex, threshold: { kind: "percent", percent: 50 } },
        { id: "r-off", model: "gpt-5.4", threshold: { kind: "off" } },
      ],
    });
    expect(codexExempt?.autoCompactThreshold).toBeNull();

    // Providers not advertising compact are left untouched.
    expect(
      withConfiguredAutoCompactThreshold(
        baseSnapshot,
        { ...codexTarget, supportsCompact: false },
        {
          providerInstances: {},
          compactionRules: [{ id: "r-global", threshold: { kind: "tokens", tokens: 400_000 } }],
        },
      ),
    ).toBe(baseSnapshot);

    // Claude gets live overlay when a rule matches.
    const claudeWithRule = withConfiguredAutoCompactThreshold(
      claudeSnapshot,
      {
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claude,
        model: "claude-opus-4-7",
        supportsCompact: true,
      },
      {
        providerInstances: {},
        compactionRules: [
          {
            id: "r-claude",
            model: "claude-opus-4-7",
            threshold: { kind: "tokens", tokens: 400_000 },
          },
        ],
      },
    );
    expect(claudeWithRule?.autoCompactThreshold).toBe(400_000);
  });
});
