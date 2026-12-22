import {
  CommandId,
  COMPACTION_RULE_MIN_TOKENS,
  hasAnyCompactionRuleForInstance,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveAutoCompactThreshold,
  resolveProjectProviderInstanceEnabled,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { autoCompactionTarget } from "./AutoCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

// Claude Code compacts 33,000 tokens below CLAUDE_CODE_AUTO_COMPACT_WINDOW (floor 100,000),
// so Claude handles resolved thresholds >= 67,000 natively without turn-end /compact.
const CLAUDE_NATIVE_MIN_AUTO_COMPACT_THRESHOLD = COMPACTION_RULE_MIN_TOKENS - 33_000;

/**
 * Dispatches `/compact` at a safe turn boundary once a thread's latest context reading reaches its
 * resolved compaction threshold across `compactionRules` or legacy `autoCompactWindow`. Runs right
 * after turn completion while the prompt cache is warm and never mid-tool-loop.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const providerSessions = yield* Effect.serviceOption(
    ProviderSessionManager.ProviderSessionManagerV2,
  );

  const compactIfOverThreshold = Effect.fn("AutoCompactionService.compactIfOverThreshold")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly providerInstanceId: ProviderInstanceId },
    ) {
      const current = yield* settings.getSettings;
      if (!hasAnyCompactionRuleForInstance(current, completedRun.providerInstanceId)) {
        return;
      }
      const thread = yield* projections.getThread(threadId);
      if (
        !hasAnyCompactionRuleForInstance(current, thread.providerInstanceId) ||
        !resolveProjectProviderInstanceEnabled(current, thread.projectId, thread.providerInstanceId)
      ) {
        return;
      }

      const providerSnapshot = (yield* providers.getProviders).find(
        (candidate) => candidate.instanceId === thread.providerInstanceId,
      );
      if (
        providerSnapshot === undefined ||
        !providerSnapshot.slashCommands.some((command) => command.name === "compact")
      ) {
        return;
      }

      const activeProviderThreadIds =
        thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
      const [records, compactionRecords] = yield* Effect.all([
        projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [completedRun.id],
            turnItemStatuses: ["pending", "running", "waiting"],
            runStatuses: ["preparing", "queued", "starting", "running", "waiting", "rolled_back"],
            includeLatestRun: true,
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        ),
        projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["compaction"],
        }),
      ]);

      const mergedTurnItems = [...records.turnItems, ...compactionRecords.turnItems];
      const latestRun = records.runs
        .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
        .reduce<(typeof records.runs)[number] | undefined>(
          (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
          undefined,
        );
      const targetRun =
        latestRun?.status === "completed" && latestRun.id !== completedRun.id
          ? latestRun
          : completedRun;
      const messages =
        targetRun.id === completedRun.id
          ? records.messages
          : [
              ...records.messages,
              ...(yield* projections.getThreadRecords(threadId, ["messages"], {
                messageRunIds: [targetRun.id],
              })).messages,
            ];

      const target = autoCompactionTarget(
        { ...records, messages, turnItems: mergedTurnItems },
        ({ maxTokens }) => {
          const resolved = resolveAutoCompactThreshold(
            current,
            thread.providerInstanceId,
            thread.modelSelection.model,
            maxTokens,
          );
          if (resolved === undefined) return undefined;
          if (
            providerSnapshot.driver === "claudeAgent" &&
            resolved >= CLAUDE_NATIVE_MIN_AUTO_COMPACT_THRESHOLD
          ) {
            return undefined;
          }
          return resolved;
        },
      );
      if (target === null) return;

      // Wait for turn-end checkpoint capture; its commit reports run.updated with checkpointId set.
      if (
        !latestRun?.checkpointId &&
        (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
      ) {
        return;
      }

      const activeProviderThread = records.providerThreads.find(
        (candidate) => candidate.id === thread.activeProviderThreadId,
      );
      if (
        Option.isSome(providerSessions) &&
        activeProviderThread !== undefined &&
        (yield* ProviderSessionManager.sessionBlocksAutoCompaction(
          providerSessions.value,
          activeProviderThread,
        ))
      ) {
        return;
      }

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`server:auto-compact:${threadId}:${target.runId}`),
        messageId: MessageId.make(`auto-compact:${threadId}:${target.runId}`),
        threadId,
        text: IDLE_COMPACTION_TEXT,
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        autoCompactThreshold: target.thresholdTokens,
        dispatchMode: { type: "start_immediately" },
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("auto compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("AutoCompactionService.start")(function* () {
    const tasks = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(
              tasks,
              event.threadId,
              compactIfOverThreshold(event.threadId, event.payload),
            )
          : Effect.void,
      ),
    );
  });

  return { start };
});
