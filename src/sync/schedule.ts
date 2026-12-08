import { defineSchedule } from "@absolutejs/sync/engine";
import type { RAGSyncManager } from "../../types/engine";

/** Await completion so a durable worker can retry failed jobs. */
export async function runRAGSourceJob(
  manager: RAGSyncManager,
  sourceId: string,
): Promise<void> {
  if (!manager.syncSource)
    throw new Error("RAG manager does not support individual source sync");
  const result = await manager.syncSource(sourceId, { background: false });
  if (result && !result.ok) throw new Error(result.error);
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
