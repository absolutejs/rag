import { defineSchedule } from "@absolutejs/sync/engine";
import type { RAGSyncManager } from "../../types/engine";

/** Persist the accepted revision at enqueue. Reconcile stale jobs before scheduling more work. */
export async function runRAGSourceJob(
  manager: RAGSyncManager,
  sourceId: string,
  expectedRevision: number,
): Promise<void> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
    throw Error("Missing sync revision");
  if (!manager.syncSource)
    throw new Error("RAG manager does not support individual source sync");
  const result = await manager.syncSource(sourceId, {
    background: false,
    expectedRevision,
  });
  if (!result) throw Error("Missing source acknowledgement");
  if (!result.ok) throw new Error(result.error);
}

/** Bind enqueue to a durable queue for work that must survive a restart. */
export function createRAGSourceSchedule(options: {
  name: string;
  pattern: string;
  sourceId: string;
  enqueue: (sourceId: string) => Promise<unknown>;
}) {
  return defineSchedule({
    name: options.name,
    pattern: options.pattern,
    run: async () => {
      await options.enqueue(options.sourceId);
    },
  });
}
