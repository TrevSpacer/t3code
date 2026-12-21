import {
  isCompactionCommandMessage,
  isListedThreadLineage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

const ACTIVE_OR_QUEUED_RUN_STATUSES: ReadonlySet<
  OrchestrationV2ThreadProjection["runs"][number]["status"]
> = new Set(["preparing", "queued", "starting", "running", "waiting"]);

export type AutoCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

interface LatestContextReading {
  readonly usedTokens: number;
  readonly maxTokens: number | null;
  readonly updatedAtMs: number;
}

function latestContextReading(
  providerThread: AutoCompactionRecords["providerThreads"][number],
  providerTurns: AutoCompactionRecords["providerTurns"],
): LatestContextReading | null {
  let best: LatestContextReading | null =
    providerThread.contextUsage == null
      ? null
      : {
          usedTokens: providerThread.contextUsage.usedTokens,
          maxTokens: providerThread.contextUsage.maxTokens ?? null,
          updatedAtMs: DateTime.toEpochMillis(providerThread.updatedAt),
        };
  for (const turn of providerTurns) {
    if (turn.providerThreadId !== providerThread.id || turn.tokenUsage === undefined) continue;
    const updatedAtMs = Date.parse(turn.tokenUsage.updatedAt);
    if (!Number.isFinite(updatedAtMs)) continue;
    if (best === null || updatedAtMs > best.updatedAtMs) {
      best = {
        usedTokens: turn.tokenUsage.usedTokens,
        maxTokens: turn.tokenUsage.maxTokens ?? null,
        updatedAtMs,
      };
    }
  }
  return best;
}

export type AutoCompactionThresholdResolver =
  | number
  | ((usage: { readonly maxTokens: number | null }) => number | undefined);

/**
 * Decides whether a completed thread turn should trigger a server-initiated `/compact` because
 * its latest context reading reached the resolved threshold. Pure guard set: never mid-tool-loop,
 * never over pending approvals/background work/queued runs, and never on compaction runs or
 * stale pre-compaction usage snapshots.
 */
export function autoCompactionTarget(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: AutoCompactionRecords,
  resolveThreshold: AutoCompactionThresholdResolver,
): { readonly runId: (typeof runs)[number]["id"]; readonly thresholdTokens: number } | null {
  if (
    typeof resolveThreshold === "number" &&
    (!Number.isFinite(resolveThreshold) || resolveThreshold <= 0)
  ) {
    return null;
  }
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  if (runs.some((run) => ACTIVE_OR_QUEUED_RUN_STATUSES.has(run.status))) return null;

  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;

  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, or a turn that already compacted.
  if (message === undefined || isCompactionCommandMessage(message)) return null;
  if (turnItems.some((item) => item.runId === latestRun.id && item.type === "compaction")) {
    return null;
  }

  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  ) {
    return null;
  }

  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  if (
    providerThread === undefined ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    latestRun.modelSelection.model !== thread.modelSelection.model
  ) {
    return null;
  }

  const usage = latestContextReading(providerThread, providerTurns);
  if (usage === null) return null;
  const thresholdTokens =
    typeof resolveThreshold === "function"
      ? resolveThreshold({ maxTokens: usage.maxTokens })
      : resolveThreshold;
  if (thresholdTokens === undefined || !Number.isFinite(thresholdTokens) || thresholdTokens <= 0) {
    return null;
  }
  if (usage.maxTokens !== null && thresholdTokens >= usage.maxTokens) return null;
  if (usage.usedTokens < thresholdTokens) return null;

  let latestCompactionMs = -Infinity;
  for (const item of turnItems) {
    if (
      item.type === "compaction" &&
      item.status === "completed" &&
      item.providerThreadId === providerThread.id
    ) {
      const ts = DateTime.toEpochMillis(item.completedAt ?? item.updatedAt);
      if (ts > latestCompactionMs) latestCompactionMs = ts;
    }
  }
  if (Number.isFinite(latestCompactionMs) && usage.updatedAtMs <= latestCompactionMs) {
    return null;
  }

  return { runId: latestRun.id, thresholdTokens };
}
