import {
  CommandId,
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
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { autoCompactionTarget } from "./AutoCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Dispatches `/compact` at a safe turn boundary once a thread's latest context reading reaches the
 * configured provider-instance `autoCompactWindow` threshold (currently Antigravity). Runs right
 * after turn completion while the prompt cache is warm and never mid-tool-loop.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;

  const compactIfOverThreshold = Effect.fn("AutoCompactionService.compactIfOverThreshold")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly providerInstanceId: ProviderInstanceId },
    ) {
      const current = yield* settings.getSettings;
      if (resolveAutoCompactThreshold(current, completedRun.providerInstanceId) === undefined) {
        return;
      }
      const thread = yield* projections.getThread(threadId);
      const threshold = resolveAutoCompactThreshold(current, thread.providerInstanceId);
      if (
        threshold === undefined ||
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
        threshold,
      );
      if (target === null) return;

      // Wait for turn-end checkpoint capture; its commit reports run.updated with checkpointId set.
      if (
        !latestRun?.checkpointId &&
        (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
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
        autoCompactThreshold: threshold,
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
