import {
  createManagedRAGTask,
  createRAGSyncScheduler,
  type RAGScheduleJob,
} from "../src/index";
import { runRAGSourceJob } from "../src/index";
import { SQL } from "bun";
import {
  createPostgresCheckpointStore,
  syncCheckpointMigration,
} from "@absolutejs/sync/engine";
import { test, expect } from "bun:test";
import {
  createSyncCheckpoint,
  createSyntheticCheckpointStore,
} from "@absolutejs/sync/engine";
import {
  adoptRAGSyncSource,
  createRAGSyncManager,
  createRAGEmailSyncSource,
  type RAGSyncSourceDefinition,
  type RAGSyncSourceRecord,
  type RAGCollection,
} from "../src/index";
const scope = {
  tenant: "t",
  source: "s",
  target: "index",
  account: "a",
  configuration: "v1",
};
async function fixture(
  sync: RAGSyncSourceDefinition["sync"],
  source: RAGSyncSourceDefinition = {
    id: "s",
    kind: "custom",
    label: "test",
    sync,
  },
  interrupted = false,
) {
  const memory = createSyntheticCheckpointStore({ synthetic: true });
  const control = { deny: "", proof: false, loss: "", writes: 0 };
  // Fault injection only. Simulate durable commits and independent lost acknowledgements.
  const cp = createSyncCheckpoint<RAGSyncSourceRecord>({
    scope,
    store: {
      ...memory,
      durable: true,
      async commit(...args) {
        const complete = args[3].action === "complete";
        if (complete && control.loss === "before") throw Error();
        const ok = await memory.commit(...args);
        if (complete && control.loss === "after") throw Error();
        return ok;
      },
    },
    authorize: async (_, step) => control.deny !== step,
    validate: (v) => !!v,
    verifyReview: async () => true,
    verifyNoEffect: async () => (control.proof ? "verified" : null),
  });
  const baseline: RAGSyncSourceRecord = {
    id: source.id,
    kind: source.kind,
    label: source.label,
    target: source.target,
    status: "idle",
    metadata: { checkpoint: "prior" },
  };
  await adoptRAGSyncSource({
    checkpoint: cp,
    source,
    baseline,
    historical: interrupted ? { ...baseline, status: "running" } : undefined,
    actor: "operator",
    evidence: "review",
    workersStopped: true,
  });
  const manager = () =>
    createRAGSyncManager({
      tenant: "t",
      checkpoint: () => cp,
      sources: [source],
      collection: {
        ingest: async () => {
          control.writes++;
        },
      } as unknown as RAGCollection,
      retryAttempts: 1,
      retryDelayMs: 0,
    });
  const run = () => manager().syncSource!("s");
  return { cp, control, manager, run };
}
test("legacy live snapshots rejected and interrupted migrations held", async () => {
  expect(() =>
    createRAGSyncManager({ sources: [], loadState: () => [] } as never),
  ).toThrow();
  let calls = 0;
  const f = await fixture(
    () => {
      calls++;
      return {};
    },
    undefined,
    true,
  );
  expect(await f.run()).toMatchObject({ ok: false });
  expect(calls).toBe(0);
  expect((await f.cp.read()).pending).toBeDefined();
});
test("one winner across managers, exact lookup after commit acknowledgement loss", async () => {
  let calls = 0;
  const f = await fixture(() => {
    calls++;
    return { metadata: { checkpoint: "done" } };
  });
  f.control.loss = "after";
  const results = await Promise.all([f.run(), f.run()]);
  expect(results.filter((r) => r?.ok)).toHaveLength(1);
  expect(calls).toBe(1);
  expect((await f.cp.read()).accepted.metadata?.checkpoint).toBe("done");
});
test("lost commit keeps prior accepted state across restart, never repeats connector", async () => {
  let calls = 0;
  const f = await fixture(() => {
    calls++;
    return {};
  });
  f.control.loss = "before";
  f.control.proof = true;
  for (let n = 0; n < 2; n++)
    expect(await f.run()).toMatchObject({ ok: false });
  expect(calls).toBe(1);
  expect((await f.cp.read()).accepted.metadata?.checkpoint).toBe("prior");
});
test("only independently verified no effect permits another attempt", async () => {
  for (const proof of [false, true]) {
    let calls = 0;
    const f = await fixture(() => {
      if (++calls === 1) throw Error("private");
      return {};
    });
    f.control.proof = proof;
    const result = await f.run();
    expect(result).toMatchObject({ ok: proof });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(calls).toBe(proof ? 2 : 1);
  }
});
test("recheck permission between email pages", async () => {
  let calls = 0;
  const source = createRAGEmailSyncSource({
    id: "s",
    label: "test",
    client: {
      listMessages: async () => {
        calls++;
        f.control.deny = "page";
        return { messages: [], nextCursor: "next" };
      },
    },
  });
  const f = await fixture(source.sync, source);
  expect(await f.run()).toMatchObject({ ok: false });
  expect(calls).toBe(1);
  expect((await f.cp.read()).pending).toBeDefined();
});
test("revoked index or commit leaves pending work", async () => {
  for (const deny of ["ingest", "complete"]) {
    const f = await fixture(async ({ collection }) => {
      await collection.ingest({ chunks: [] });
      return {};
    });
    f.control.deny = deny;
    expect(await f.run()).toMatchObject({ ok: false });
    expect(f.control.writes).toBe(deny === "ingest" ? 0 : 1);
    expect((await f.cp.read()).pending).toBeDefined();
  }
});

test("aborting a running source prevents the next index change", async () => {
  const abort = new AbortController();
  const f = await fixture(async ({ collection }) => {
    abort.abort();
    await collection.ingest({ chunks: [] });
    return {};
  });
  expect(
    await f.manager().syncSource!("s", { signal: abort.signal }),
  ).toMatchObject({ ok: false });
  expect(f.control.writes).toBe(0);
  expect((await f.cp.read()).pending).toBeDefined();
});

test.skipIf(!process.env.ABS_SYNC_TEST_DATABASE_URL)(
  "independent PostgreSQL managers keep the same claim through restart",
  async () => {
    const db = new SQL(process.env.ABS_SYNC_TEST_DATABASE_URL!, { max: 4 });
    const schema = "rag_sync_" + crypto.randomUUID().replaceAll("-", "");
    try {
      await db.unsafe("CREATE SCHEMA " + schema);
      await db.begin(async (tx) => {
        await tx.unsafe("SET LOCAL search_path TO " + schema);
        await tx.unsafe(syncCheckpointMigration).simple();
      });
      const checkpoint = () =>
        createSyncCheckpoint<RAGSyncSourceRecord>({
          scope,
          authorize: async () => true,
          verifyReview: async () => true,
          validate: (r) => !!r,
          store: createPostgresCheckpointStore({
            // Test framing only. Live hosts supply authenticated encryption.
            codec: {
              seal: async (s) => Buffer.from(s).toString("base64"),
              open: async (s) => Buffer.from(s, "base64").toString(),
            },
            query: async (statement, args) =>
              db.begin(async (tx) => {
                await tx.unsafe("SET LOCAL search_path TO " + schema);
                return await tx.unsafe(statement, args);
              }),
          }),
        });
      let calls = 0;
      const source: RAGSyncSourceDefinition = {
        id: "s",
        kind: "custom",
        label: "test",
        sync: async () => {
          calls++;
          throw Error("unknown");
        },
      };
      await adoptRAGSyncSource({
        checkpoint: checkpoint(),
        source,
        baseline: { kind: "custom", id: "s", label: "test", status: "idle" },
        workersStopped: true,
        actor: "operator",
        evidence: "verified",
      });
      const run = () =>
        createRAGSyncManager({
          tenant: "t",
          checkpoint,
          sources: [source],
          collection: {} as RAGCollection,
        }).syncSource!("s");
      await Promise.all([run(), run()]);
      const held = await checkpoint().read();
      expect(held.pending).toBeDefined();
      expect(await run()).toMatchObject({ ok: false });
      expect(calls).toBe(1);
      await checkpoint().review({
        action: "confirm",
        accepted: { ...held.accepted, status: "completed" },
        workersStopped: true,
        actor: "operator",
        evidence: "exact result",
        expected: held.revision,
        attempt: held.pending!.id,
      });
      expect((await checkpoint().read()).accepted.status).toBe("completed");
    } finally {
      await db.unsafe("DROP SCHEMA " + schema + " CASCADE");
      await db.close();
    }
  },
);

test("lost queue acknowledgement cannot repeat a completed revision", async () => {
  let calls = 0;
  const f = await fixture(() => {
    calls++;
    return {};
  });
  const { revision } = await f.cp.read();
  await runRAGSourceJob(f.manager(), "s", revision);
  await expect(runRAGSourceJob(f.manager(), "s", revision)).rejects.toThrow(
    "Stale",
  );
  expect(calls).toBe(1);
});

const slot = {
  tenant: "t",
  id: "timer",
  configuration: "v1",
  generation: 1,
  key: "one",
  due: 100,
  expires: 200,
};
const dispatch = {
  ...slot,
  signal: new AbortController().signal,
  authorize: async () => {},
};
test("a managed occurrence requires an exact committed checkpoint and reuses its receipt", async () => {
  let calls = 0;
  const f = await fixture(() => {
    calls++;
    return {};
  });
  const task = createManagedRAGTask({
    ...slot,
    sourceId: "s",
    manager: f.manager(),
  });
  const input = await task.prepare(slot);
  const o = { ...dispatch, input };
  expect(await task.lookup(o)).toBe("unknown");
  f.control.loss = "after";
  await task.execute(o);
  await task.execute(o);
  expect(calls).toBe(1);
  expect(await task.lookup(o)).toBe("complete");
  expect(await task.lookup({ ...o, key: "changed" })).toBe("unknown");
  await expect(task.execute({ ...o, tenant: "other" })).rejects.toThrow();
  await expect(task.execute({ ...o, key: "different" })).rejects.toThrow();
  expect(calls).toBe(1);
});
test("queue handoff is held until the verified worker finishes and rechecks live permission", async () => {
  let calls = 0,
    allowed = false;
  const jobs: RAGScheduleJob[] = [];
  const f = await fixture(() => {
    calls++;
    return {};
  });
  const task = createManagedRAGTask({
    ...slot,
    sourceId: "s",
    manager: f.manager(),
    handoff: {
      enqueue: async (job) => {
        jobs.push(job);
      },
      authorizeJob: async (job) => allowed && job.key === slot.key,
      now: () => 150,
    },
  });
  const input = await task.prepare(slot);
  await expect(task.execute({ ...dispatch, input })).rejects.toThrow(
    "Awaiting",
  );
  const job = jobs[0]!;
  expect(await task.lookup(job)).toBe("unknown");
  await expect(task.processJob(job)).rejects.toThrow();
  expect(calls).toBe(0);
  allowed = true;
  await task.processJob(job);
  await task.processJob(job);
  expect(calls).toBe(1);
  expect(await task.lookup(job)).toBe("complete");
});
test("managed schedule cannot advance when source completion is uncertain", async () => {
  const f = await fixture(() => ({}));
  f.control.loss = "before";
  const task = createManagedRAGTask({
    ...slot,
    sourceId: "s",
    manager: f.manager(),
  });
  const o = { ...dispatch, input: await task.prepare(slot) };
  await expect(task.execute(o)).rejects.toThrow();
  expect(await task.lookup(o)).toBe("unknown");
  await expect(task.prepare(slot)).rejects.toThrow();
});
test("local scheduler rejects duplicate timers and skips overlapping starts", async () => {
  const one = { id: "a", intervalMs: 5, runImmediately: true };
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const manager = {
    syncAllSources: async () => {
      calls++;
      await gate.promise;
    },
  };
  expect(() =>
    createRAGSyncScheduler({ manager, schedules: [one, one] }),
  ).toThrow();
  const scheduler = createRAGSyncScheduler({ manager, schedules: [one] });
  try {
    await scheduler.start();
    await Bun.sleep(22);
    expect(calls).toBe(1);
  } finally {
    scheduler.stop();
    gate.resolve();
  }
  await Bun.sleep(12);
  expect(calls).toBe(1);
});
