import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { autoCompactionTarget, type AutoCompactionRecords } from "./AutoCompaction.ts";
import * as AutoCompactionService from "./AutoCompactionService.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const NOW_MS = Date.parse("2026-12-20T23:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);
const threadId = ThreadId.make("auto-compact-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const providerThreadId = ProviderThreadId.make("provider-thread-1");

function makeRecords(
  overrides: {
    readonly usedTokens?: number | null;
    readonly maxTokens?: number;
    readonly messageText?: string;
    readonly providerThreadUpdatedAtMs?: number;
    readonly runStatus?: AutoCompactionRecords["runs"][number]["status"];
    readonly extraRuns?: AutoCompactionRecords["runs"];
    readonly turnItems?: AutoCompactionRecords["turnItems"];
    readonly runtimeRequests?: AutoCompactionRecords["runtimeRequests"];
    readonly archivedAt?: DateTime.Utc | null;
    readonly settledAt?: DateTime.Utc | null;
    readonly threadModel?: string;
    readonly runModel?: string;
    readonly instanceId?: ProviderInstanceId;
    readonly driver?: ProviderDriverKind;
    readonly pendingBackgroundTasks?: AutoCompactionRecords["providerThreads"][number]["pendingBackgroundTasks"];
  } = {},
): AutoCompactionRecords {
  const effectiveInstanceId = overrides.instanceId ?? instanceId;
  const effectiveDriver = overrides.driver ?? driver;
  const effectiveRunModel = overrides.runModel ?? "gemini-4-neon";
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  const usedTokens = overrides.usedTokens === undefined ? 412_000 : overrides.usedTokens;
  const maxTokens = overrides.maxTokens ?? 1_048_576;
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project-1"),
      title: "Antigravity thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: effectiveInstanceId,
      modelSelection: {
        instanceId: effectiveInstanceId,
        model: overrides.threadModel ?? effectiveRunModel,
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-60_000),
      updatedAt: at(),
      archivedAt: overrides.archivedAt ?? null,
      settledAt: overrides.settledAt ?? null,
      settledOverride: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: effectiveInstanceId,
        modelSelection: { instanceId: effectiveInstanceId, model: effectiveRunModel },
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: overrides.runStatus ?? "completed",
        requestedAt: at(-30_000),
        startedAt: at(-25_000),
        completedAt: at(-1_000),
        checkpointId: CheckpointId.make("cp-1"),
        contextHandoffId: null,
      },
      ...(overrides.extraRuns ?? []),
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: overrides.messageText ?? "Run the analysis",
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        streaming: false,
        createdAt: at(-30_000),
        updatedAt: at(-30_000),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: effectiveDriver,
        providerInstanceId: effectiveInstanceId,
        providerSessionId: ProviderSessionId.make("session-1"),
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-1", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        contextUsage:
          usedTokens === null ? null : { usedTokens, maxTokens, autoCompactThreshold: 400_000 },
        nativeMetadata: null,
        pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
        createdAt: at(-30_000),
        updatedAt: DateTime.makeUnsafe(overrides.providerThreadUpdatedAtMs ?? NOW_MS),
      },
    ],
    providerTurns: [],
    runtimeRequests: overrides.runtimeRequests ?? [],
    turnItems: overrides.turnItems ?? [],
    contextTransfers: [],
  };
}

describe("autoCompactionTarget", () => {
  it("targets the completed run once context usage reaches threshold", () => {
    expect(autoCompactionTarget(makeRecords({ usedTokens: 400_000 }), 400_000)).toEqual({
      runId,
      thresholdTokens: 400_000,
    });
    expect(autoCompactionTarget(makeRecords({ usedTokens: 412_000 }), 400_000)).toEqual({
      runId,
      thresholdTokens: 400_000,
    });
    expect(
      autoCompactionTarget(
        makeRecords({ usedTokens: 420_000, maxTokens: 1_000_000 }),
        ({ maxTokens }) => (maxTokens === null ? undefined : Math.round(maxTokens * 0.4)),
      ),
    ).toEqual({
      runId,
      thresholdTokens: 400_000,
    });
    expect(autoCompactionTarget(makeRecords({ usedTokens: 399_999 }), 400_000)).toBeNull();
    expect(autoCompactionTarget(makeRecords({ usedTokens: null }), 400_000)).toBeNull();
  });

  it("skips smaller-window models where threshold meets or exceeds maxTokens", () => {
    expect(
      autoCompactionTarget(makeRecords({ usedTokens: 190_000, maxTokens: 200_000 }), 400_000),
    ).toBeNull();
    expect(
      autoCompactionTarget(makeRecords({ usedTokens: 400_000, maxTokens: 400_000 }), 400_000),
    ).toBeNull();
  });

  it("never compacts a /compact run, a run that already compacted, or stale pre-compaction usage", () => {
    expect(autoCompactionTarget(makeRecords({ messageText: "/compact" }), 400_000)).toBeNull();
    expect(
      autoCompactionTarget(
        makeRecords({
          turnItems: [
            {
              id: TurnItemId.make("compact-1"),
              threadId,
              runId,
              nodeId: NodeId.make("root-node"),
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "compaction",
              driver,
              status: "completed",
              title: "Context compacted",
              startedAt: at(-2_000),
              completedAt: at(-500),
              updatedAt: at(-500),
            },
          ],
        }),
        400_000,
      ),
    ).toBeNull();
    // Stale usage from before a prior completed compaction on the same provider thread must not re-fire.
    expect(
      autoCompactionTarget(
        makeRecords({
          providerThreadUpdatedAtMs: NOW_MS - 5_000,
          turnItems: [
            {
              id: TurnItemId.make("compact-prev"),
              threadId,
              runId: RunId.make("run-0"),
              nodeId: NodeId.make("root-node"),
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "compaction",
              driver,
              status: "completed",
              title: "Context compacted",
              startedAt: at(-6_000),
              completedAt: at(-4_000),
              updatedAt: at(-4_000),
            },
          ],
        }),
        400_000,
      ),
    ).toBeNull();
  });

  it("never fires mid-tool-loop, with queued runs, pending approvals, background tasks, or model switches", () => {
    const base = makeRecords();
    const queuedRun = {
      ...base.runs[0]!,
      id: RunId.make("run-2"),
      ordinal: 2,
      status: "queued" as const,
    };
    expect(autoCompactionTarget(makeRecords({ runStatus: "running" }), 400_000)).toBeNull();
    expect(autoCompactionTarget(makeRecords({ extraRuns: [queuedRun] }), 400_000)).toBeNull();
    expect(autoCompactionTarget(makeRecords({ archivedAt: at() }), 400_000)).toBeNull();
    expect(autoCompactionTarget(makeRecords({ settledAt: at() }), 400_000)).toBeNull();
    expect(
      autoCompactionTarget(makeRecords({ threadModel: "claude-opus-5-5" }), 400_000),
    ).toBeNull();
    expect(
      autoCompactionTarget(
        makeRecords({
          pendingBackgroundTasks: [
            { taskId: "bg-1", kind: "command", description: "build", awaited: true },
          ],
        }),
        400_000,
      ),
    ).toBeNull();
  });
});

function makeMockProviderRegistry(
  advertisesCompact: boolean,
  target: { readonly instanceId: ProviderInstanceId; readonly driver: ProviderDriverKind } = {
    instanceId,
    driver,
  },
) {
  const snapshot: ServerProvider = {
    instanceId: target.instanceId,
    driver: target.driver,
    enabled: true,
    installed: true,
    version: "1.6.0",
    status: "ready",
    auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
    checkedAt: "2026-12-20T23:00:00.000Z",
    models: [],
    slashCommands: advertisesCompact
      ? [{ name: "compact", description: "Compact conversation" }]
      : [{ name: "plan", description: "Plan" }],
    skills: [],
  };
  return Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
      ProviderRegistry.ProviderRegistry.of({
        ...base,
        getProviders: Effect.succeed([snapshot]),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
}

function seedEvents(data: AutoCompactionRecords): ReadonlyArray<OrchestrationV2DomainEvent> {
  return [
    {
      id: EventId.make("e-thread"),
      type: "thread.created",
      threadId,
      occurredAt: at(-60_000),
      payload: data.thread,
    },
    {
      id: EventId.make("e-pt"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: data.providerThreads[0]!.updatedAt,
      payload: data.providerThreads[0]!,
    },
    {
      id: EventId.make("e-msg"),
      type: "message.updated",
      threadId,
      runId,
      occurredAt: at(-30_000),
      payload: data.messages[0]!,
    },
    {
      id: EventId.make("e-run"),
      type: "run.created",
      threadId,
      runId,
      occurredAt: at(-30_000),
      payload: data.runs[0]!,
    },
  ];
}

function makeRuntime(options: {
  readonly settings: Partial<Parameters<typeof ServerSettings.layerTest>[0]>;
  readonly advertisesCompact: boolean;
  readonly instanceId?: ProviderInstanceId;
  readonly driver?: ProviderDriverKind;
  readonly liveSession?: Partial<ProviderAdapter.ProviderAdapterSessionRuntime>;
  readonly onDispatch?: (
    command: Extract<
      Parameters<Orchestrator.OrchestratorV2Shape["dispatch"]>[0],
      { type: "message.dispatch" }
    >,
  ) => void;
}) {
  const effectiveInstanceId = options.instanceId ?? instanceId;
  const effectiveDriver = options.driver ?? driver;
  const adapter = {
    instanceId: effectiveInstanceId,
    driver: effectiveDriver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("no provider session expected"),
  } as unknown as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0][number];
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "auto-compaction" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: SqlitePersistence.layerMemory,
      runEffectWorker: false,
      settings: options.settings,
    },
  );
  const wrappedOrchestrator =
    options.onDispatch === undefined
      ? Layer.empty
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const inner = yield* Orchestrator.OrchestratorV2;
            return Orchestrator.OrchestratorV2.of({
              ...inner,
              dispatch: (command) =>
                Effect.sync(() => {
                  if (command.type === "message.dispatch") {
                    options.onDispatch?.(command);
                  }
                  return { sequence: 1, storedEvents: [] };
                }),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));

  const wrappedSessionManager =
    options.liveSession === undefined
      ? Layer.empty
      : Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.gen(function* () {
            const inner = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const liveRuntime =
              options.liveSession as ProviderAdapter.ProviderAdapterSessionRuntime;
            return ProviderSessionManager.ProviderSessionManagerV2.of({
              ...inner,
              get: () => Effect.succeedSome(liveRuntime),
            });
          }),
        ).pipe(Layer.provide(baseRuntime));
  // Provide the wrapped session manager to Orchestrator too when testing atomic dispatch guards.
  const runtimeWithSessions =
    options.liveSession === undefined
      ? baseRuntime
      : Layer.mergeAll(baseRuntime, wrappedSessionManager);

  return Layer.mergeAll(
    runtimeWithSessions,
    ServerSettings.layerTest(options.settings),
    makeMockProviderRegistry(options.advertisesCompact, {
      instanceId: effectiveInstanceId,
      driver: effectiveDriver,
    }),
    wrappedOrchestrator,
  );
}

describe("AutoCompactionService", () => {
  it.effect(
    "dispatches server /compact once when Antigravity advertises compact and exceeds threshold",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 412_000 });
        const dispatched: Array<{
          commandId: string;
          text: string;
          autoCompactThreshold?: number;
        }> = [];
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const layer = makeRuntime({
          advertisesCompact: true,
          settings: {
            providerInstances: {
              [instanceId]: {
                driver,
                enabled: true,
                config: { autoCompactWindow: "400000" },
              },
            },
          },
          onDispatch: (cmd) => {
            dispatched.push({
              commandId: cmd.commandId,
              text: cmd.text,
              ...(cmd.autoCompactThreshold === undefined
                ? {}
                : { autoCompactThreshold: cmd.autoCompactThreshold }),
            });
          },
        });

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEvents(data) });
          const service = yield* AutoCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("e-done"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

        expect(dispatched).toEqual([
          {
            commandId: `server:auto-compact:${threadId}:${runId}`,
            text: "/compact",
            autoCompactThreshold: 400_000,
          },
        ]);
      }),
  );

  it.effect("skips cleanly when the runtime does not advertise compact (older agy < 1.6.0)", () =>
    Effect.gen(function* () {
      const data = makeRecords({ usedTokens: 450_000 });
      let dispatches = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "AutoCompactionService.compactIfOverThreshold") {
              Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      const layer = makeRuntime({
        advertisesCompact: false,
        settings: {
          providerInstances: {
            [instanceId]: {
              driver,
              enabled: true,
              config: { autoCompactWindow: "400000" },
            },
          },
        },
        onDispatch: () => {
          dispatches += 1;
        },
      });

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedEvents(data) });
        const service = yield* AutoCompactionService.make;
        yield* service.start();
        yield* Effect.yieldNow;
        yield* sink.write({
          events: [
            {
              id: EventId.make("e-done"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: at(),
              payload: data.runs[0]!,
            },
          ],
        });
        yield* Deferred.await(done);
      }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

      expect(dispatches).toBe(0);
    }),
  );

  it.effect(
    "drops a stale auto-compact dispatch atomically in Orchestrator if the thread moved on",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 350_000 });
        const layer = makeRuntime({
          advertisesCompact: true,
          settings: {
            providerInstances: {
              [instanceId]: {
                driver,
                enabled: true,
                config: { autoCompactWindow: "400000" },
              },
            },
          },
        });

        const runsAfter = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          yield* sink.write({ events: seedEvents(data) });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:auto-compact:${threadId}:${runId}`),
            messageId: MessageId.make(`auto-compact:${threadId}:${runId}`),
            threadId,
            text: "/compact",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            autoCompactThreshold: 400_000,
            dispatchMode: { type: "start_immediately" },
          });
          return (yield* store.getThreadRecords(threadId, ["runs"])).runs;
        }).pipe(Effect.provide(layer));

        expect(runsAfter).toHaveLength(1);
      }),
  );

  it.effect(
    "accepts a valid auto-compact dispatch in Orchestrator and persists autoCompactThreshold",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 412_000 });
        const layer = makeRuntime({
          advertisesCompact: true,
          settings: {
            providerInstances: {
              [instanceId]: {
                driver,
                enabled: true,
                config: { autoCompactWindow: "400000" },
              },
            },
          },
        });

        const after = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          yield* sink.write({ events: seedEvents(data) });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:auto-compact:${threadId}:${runId}`),
            messageId: MessageId.make(`auto-compact:${threadId}:${runId}`),
            threadId,
            text: "/compact",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            autoCompactThreshold: 400_000,
            dispatchMode: { type: "start_immediately" },
          });
          return yield* store.getThreadRecords(threadId, ["runs", "messages"]);
        }).pipe(Effect.provide(layer));

        expect(after.runs).toHaveLength(2);
        const compactMessage = after.messages.find(
          (m) => m.id === MessageId.make(`auto-compact:${threadId}:${runId}`),
        );
        expect(compactMessage?.autoCompactThreshold).toBe(400_000);
      }),
  );

  it.effect(
    "does not query SQLite when autoCompactWindow is unset on the completed run's instance",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 450_000 });
        let threadReads = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const base = makeRuntime({
          advertisesCompact: true,
          settings: {},
        });
        const wrappedStore = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (store) =>
            ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThread: (id) => {
                threadReads += 1;
                return store.getThread(id);
              },
            }),
          ),
        ).pipe(Layer.provide(base));
        const layer = Layer.mergeAll(base, wrappedStore);

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEvents(data) });
          const service = yield* AutoCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("e-done-unset"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

        expect(threadReads).toBe(0);
      }),
  );

  it.effect(
    "fires for non-Antigravity providers (e.g. OpenCode) on a per-model percent rule and honors off exemptions",
    () =>
      Effect.gen(function* () {
        const opencodeInstance = ProviderInstanceId.make("opencode");
        const opencodeDriver = ProviderDriverKind.make("opencode");
        const data = makeRecords({
          instanceId: opencodeInstance,
          driver: opencodeDriver,
          runModel: "deepseek-r1",
          usedTokens: 420_000,
          maxTokens: 1_000_000,
        });
        const dispatched: Array<{ readonly text: string; readonly autoCompactThreshold?: number }> =
          [];
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const layer = makeRuntime({
          instanceId: opencodeInstance,
          driver: opencodeDriver,
          advertisesCompact: true,
          settings: {
            providerInstances: {
              [opencodeInstance]: { driver: opencodeDriver, enabled: true, config: {} },
            },
            compactionRules: [
              {
                id: "pct-opencode",
                providerInstanceId: opencodeInstance,
                model: "deepseek-r1",
                threshold: { kind: "percent", percent: 40 },
              },
            ],
          },
          onDispatch: (cmd) => {
            dispatched.push({
              text: cmd.text,
              ...(cmd.autoCompactThreshold === undefined
                ? {}
                : { autoCompactThreshold: cmd.autoCompactThreshold }),
            });
          },
        });

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEvents(data) });
          const service = yield* AutoCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("e-done-opencode"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

        expect(dispatched).toEqual([{ text: "/compact", autoCompactThreshold: 400_000 }]);
      }),
  );

  it.effect(
    "skips claudeAgent for native-covered thresholds (>= 67k) to prevent double-compaction, while covering sub-floor percent rules",
    () =>
      Effect.gen(function* () {
        const claudeInstance = ProviderInstanceId.make("claudeAgent");
        const claudeDriver = ProviderDriverKind.make("claudeAgent");

        const runCase = (maxTokens: number, usedTokens: number, percent: number) =>
          Effect.gen(function* () {
            const data = makeRecords({
              instanceId: claudeInstance,
              driver: claudeDriver,
              runModel: "claude-sonnet-4-6",
              usedTokens,
              maxTokens,
            });
            const dispatched: Array<number | undefined> = [];
            const done = yield* Deferred.make<void>();
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                    Deferred.doneUnsafe(done, Effect.void);
                  }
                };
                return span;
              },
            });
            const layer = makeRuntime({
              instanceId: claudeInstance,
              driver: claudeDriver,
              advertisesCompact: true,
              settings: {
                providerInstances: {
                  [claudeInstance]: { driver: claudeDriver, enabled: true, config: {} },
                },
                compactionRules: [
                  {
                    id: "claude-pct",
                    providerInstanceId: claudeInstance,
                    threshold: { kind: "percent", percent },
                  },
                ],
              },
              onDispatch: (cmd) => {
                dispatched.push(cmd.autoCompactThreshold);
              },
            });

            yield* Effect.gen(function* () {
              const sink = yield* EventSink.EventSinkV2;
              yield* sink.write({ events: seedEvents(data) });
              const service = yield* AutoCompactionService.make;
              yield* service.start();
              yield* Effect.yieldNow;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("e-done-claude"),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: at(),
                    payload: data.runs[0]!,
                  },
                ],
              });
              yield* Deferred.await(done);
            }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

            return dispatched;
          });

        // 40% of 1M = 400k (>= 67k): handled natively by ClaudeAdapter, so AutoCompactionService skips.
        expect(yield* runCase(1_000_000, 420_000, 40)).toEqual([]);
        // 20% of 200k = 40k (< 67k Claude native floor): AutoCompactionService dispatches turn-end /compact.
        expect(yield* runCase(200_000, 45_000, 20)).toEqual([40_000]);
      }),
  );

  it.effect(
    "skips auto-compact dispatch when the live provider session still has pending background work",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 450_000 });
        let dispatches = 0;
        const done = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                Deferred.doneUnsafe(done, Effect.void);
              }
            };
            return span;
          },
        });
        const layer = makeRuntime({
          advertisesCompact: true,
          liveSession: {
            hasPendingBackgroundWork: Effect.succeed(true),
          },
          settings: {
            providerInstances: {
              [instanceId]: { driver, enabled: true, config: {} },
            },
            compactionRules: [{ id: "global", threshold: { kind: "tokens", tokens: 400_000 } }],
          },
          onDispatch: () => {
            dispatches += 1;
          },
        });

        yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEvents(data) });
          const service = yield* AutoCompactionService.make;
          yield* service.start();
          yield* Effect.yieldNow;
          yield* sink.write({
            events: [
              {
                id: EventId.make("e-done-busy-session"),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: at(),
                payload: data.runs[0]!,
              },
            ],
          });
          yield* Deferred.await(done);
        }).pipe(Effect.provide(layer), Effect.withTracer(tracer));

        expect(dispatches).toBe(0);
      }),
  );

  it.effect(
    "skips auto-compact when blocksAutoCompaction is true or fails, and dispatches once idle",
    () =>
      Effect.gen(function* () {
        const runWithProbe = (probe: Effect.Effect<boolean>) =>
          Effect.gen(function* () {
            const data = makeRecords({ usedTokens: 450_000 });
            let dispatches = 0;
            const done = yield* Deferred.make<void>();
            const tracer = Tracer.make({
              span(options) {
                const span = new Tracer.NativeSpan(options);
                const end = span.end.bind(span);
                span.end = (...args) => {
                  end(...args);
                  if (span.name === "AutoCompactionService.compactIfOverThreshold") {
                    Deferred.doneUnsafe(done, Effect.void);
                  }
                };
                return span;
              },
            });
            const layer = makeRuntime({
              advertisesCompact: true,
              liveSession: {
                hasPendingBackgroundWork: Effect.succeed(false),
                blocksAutoCompaction: () => probe,
              },
              settings: {
                providerInstances: {
                  [instanceId]: { driver, enabled: true, config: {} },
                },
                compactionRules: [{ id: "global", threshold: { kind: "tokens", tokens: 400_000 } }],
              },
              onDispatch: () => {
                dispatches += 1;
              },
            });

            yield* Effect.gen(function* () {
              const sink = yield* EventSink.EventSinkV2;
              yield* sink.write({ events: seedEvents(data) });
              const service = yield* AutoCompactionService.make;
              yield* service.start();
              yield* Effect.yieldNow;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("e-done-probe"),
                    type: "run.updated",
                    threadId,
                    runId,
                    occurredAt: at(),
                    payload: data.runs[0]!,
                  },
                ],
              });
              yield* Deferred.await(done);
            }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
            return dispatches;
          });

        // Open wire prompt / pending reply blocks auto-compact even when background work is false.
        expect(yield* runWithProbe(Effect.succeed(true))).toBe(0);
        // Probe failure fails closed rather than risking interrupting live work.
        expect(yield* runWithProbe(Effect.die("probe failed"))).toBe(0);
        // Once truly idle, auto-compact dispatches cleanly.
        expect(yield* runWithProbe(Effect.succeed(false))).toBe(1);
      }),
  );

  it.effect(
    "atomically drops auto-compact dispatch in Orchestrator when the live session blocks compaction",
    () =>
      Effect.gen(function* () {
        const data = makeRecords({ usedTokens: 450_000 });
        let blocked = true;
        const providerSessionId = ProviderSessionId.make("session-1");
        const adapter = {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () =>
            Effect.succeed({
              instanceId,
              driver,
              providerSessionId,
              providerSession: {
                id: providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd: "/tmp",
                model: "gemini-4-neon",
                capabilities: CodexProviderCapabilities,
                createdAt: at(-30_000),
                updatedAt: at(-30_000),
                lastError: null,
              },
              events: Stream.never,
              blocksAutoCompaction: () => Effect.sync(() => blocked),
              ensureThread: () => Effect.die("unused"),
              resumeThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
              startTurn: () => Effect.die("unused"),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: () => Effect.die("unused"),
              respondToRequest: () => Effect.die("unused"),
              close: Effect.void,
            } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
        } as unknown as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0][number];
        const baseRuntime = ProviderReplayHarness.layerWithRegistry(
          { name: "auto-compaction-atomic-live" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          {
            databaseLayer: SqlitePersistence.layerMemory,
            runEffectWorker: false,
          },
        );

        const result = yield* Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          yield* sink.write({ events: seedEvents(data) });
          yield* sessions.open({
            threadId,
            providerSessionId,
            modelSelection: { instanceId, model: "gemini-4-neon" },
            runtimePolicy: {
              cwd: "/tmp",
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          });

          // While the live session reports active work, Orchestrator drops the auto-compact command.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:auto-compact:${threadId}:${runId}:blocked`),
            messageId: MessageId.make(`auto-compact:${threadId}:${runId}:blocked`),
            threadId,
            text: "/compact",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            autoCompactThreshold: 400_000,
            dispatchMode: { type: "start_immediately" },
          });
          const runsWhileBlocked = (yield* store.getThreadRecords(threadId, ["runs"])).runs.length;

          // Once the live session goes idle, Orchestrator accepts the auto-compact command.
          blocked = false;
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`server:auto-compact:${threadId}:${runId}:idle`),
            messageId: MessageId.make(`auto-compact:${threadId}:${runId}:idle`),
            threadId,
            text: "/compact",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            autoCompactThreshold: 400_000,
            dispatchMode: { type: "start_immediately" },
          });
          const runsAfterIdle = (yield* store.getThreadRecords(threadId, ["runs"])).runs.length;
          return { runsWhileBlocked, runsAfterIdle };
        }).pipe(Effect.provide(baseRuntime));

        expect(result).toEqual({ runsWhileBlocked: 1, runsAfterIdle: 2 });
      }),
  );
});
