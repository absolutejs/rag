import { expect, test } from "bun:test";
import { createInMemoryRAGStore } from "../src/adapters/inMemory";
import { createRAGCollection } from "../src/retrieval/collection";
import { createRAGSnapshotSyncSource } from "../src/sync/sync";
import { createRAGSourceSchedule, runRAGSourceJob } from "../src/sync/schedule";
test("schedules enqueue and workers report failed ingestion", async () => {
  const calls: string[] = [];
  const schedule = createRAGSourceSchedule({
    name: "sync",
    pattern: "* * * * *",
    sourceId: "account",
    enqueue: async (id) => calls.push(id),
  });
  await schedule.run({} as Parameters<typeof schedule.run>[0]);
  expect(calls).toEqual(["account"]);
  await expect(
    runRAGSourceJob(
      {
        syncSource: async (id, options) => {
          expect(options?.background).toBe(false);
          return { ok: false, error: id };
        },
      },
      "failed",
      1,
    ),
  ).rejects.toThrow("failed");
});
test("an unreadable committed snapshot leaves indexed documents intact", async () => {
  const collection = createRAGCollection({
    store: createInMemoryRAGStore({ dimensions: 8 }),
  });
  const source = createRAGSnapshotSyncSource({
    id: "chat",
    label: "Chat",
    readDocuments: async () => {
      throw new Error("store unavailable");
    },
  });
  let deleted = false;
  await expect(
    Promise.resolve(
      source.sync({
        collection,
        listDocuments: async () => [],
        deleteDocument: () => {
          deleted = true;
          return true;
        },
      }),
    ),
  ).rejects.toThrow("store unavailable");
  expect(deleted).toBe(false);
});

test("a snapshot edit and deletion remove superseded documents only from that source", async () => {
  const collection = createRAGCollection({
    store: createInMemoryRAGStore({ dimensions: 8 }),
  });
  const list = async () => [...records.values()];
  const records = new Map<
    string,
    {
      id: string;
      title: string;
      source: string;
      metadata?: Record<string, unknown>;
    }
  >();
  const deleted: string[] = [];
  let messages = [{ id: "m", text: "first" }];
  const source = createRAGSnapshotSyncSource({
    id: "account-A",
    label: "A",
    readDocuments: async () => messages,
  });
  const other = createRAGSnapshotSyncSource({
    id: "account-B",
    label: "B",
    readDocuments: async () => [{ id: "m", text: "other" }],
  });
  const context = {
    collection: {
      ...collection,
      ingest: async (input: Parameters<typeof collection.ingest>[0]) => {
        for (const chunk of input.chunks) {
          const id = String(chunk.metadata?.documentId);
          records.set(id, {
            id,
            title: chunk.title ?? id,
            source: chunk.source ?? id,
            metadata: chunk.metadata,
          });
        }
        return collection.ingest(input);
      },
    },
    listDocuments: list,
    deleteDocument: (id: string) => {
      deleted.push(id);
      return records.delete(id);
    },
  };
  await other.sync(context);
  await source.sync(context);
  expect(records.size).toBe(2);
  messages = [{ id: "m", text: "edited" }];
  await source.sync(context);
  expect(records.size).toBe(2);
  expect(deleted.length).toBe(1);
  messages = [];
  await source.sync(context);
  expect(records.size).toBe(1);
  expect([...records.values()][0]?.metadata?.syncSourceId).toBe("account-B");
});

test("finishing a resumed mailbox scan preserves documents from earlier pages", async () => {
  const { createRAGEmailSyncSource } = await import("../src/sync/sync");
  const source = createRAGEmailSyncSource({
    id: "mail",
    label: "Mail",
    client: {
      listMessages: ({ cursor } = {}) => {
        expect(cursor).toBe("last");
        return { messages: [] };
      },
    },
  });
  const collection = createRAGCollection({
    store: createInMemoryRAGStore({ dimensions: 8 }),
  });
  const deleted: string[] = [];
  await source.sync({
    collection,
    sourceRecord: {
      id: "mail",
      label: "Mail",
      kind: "email",
      status: "idle",
      metadata: { resumeNextCursor: "last" },
    },
    listDocuments: () => [
      {
        id: "prior",
        title: "Prior",
        source: "prior",
        metadata: { syncSourceId: "mail", syncKey: "prior" },
      },
    ],
    deleteDocument: (id) => {
      deleted.push(id);
      return true;
    },
  });
  expect(deleted).toEqual([]);
});
