import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import type { AIProviderConfig } from "@absolutejs/ai";
import { Elysia } from "elysia";
import { createInMemoryRAGStore } from "../src/adapters/inMemory";
import { ragChat } from "../src/chat/chat";
import {
  clearRAGHealthLog,
  createRAGHealthChecks,
  type RAGHealthCheckName,
  type RAGHealthOptions,
} from "../src/health";
import { ragFailureKind } from "../src/healthLog";
import { createRAGOCRProvider } from "../src/ingestion/extraction";
import { createRAGFileJobStateStore } from "../src/internal/jobState";
import { openaiEmbeddings } from "../src/providers/embeddingProviders";
import { openaiOCR } from "../src/providers/extractorProviders";
import { createCohereRAGReranker } from "../src/providers/rerankerProviders";
import { createResearch } from "../src/research";
import { createRAGCollection } from "../src/retrieval/collection";
import { withEmbeddingBudget } from "../src/retrieval/embeddingBudget";
import {
  createRAGFileSyncStateStore,
  createRAGSyncManager,
  createRAGSyncScheduler,
} from "../src/sync/sync";
import { createWebIndex, startWebIndexWorker } from "../src/web-index";
import type { WebIndexOptions, WebIndexStore } from "../src/web-index/types";
import type {
  RAGSyncSourceDefinition,
  RAGSyncSourceRecord,
  RAGVectorStore,
} from "../types/engine";

const MINUTE = 60_000;
const run = async (
  name: RAGHealthCheckName,
  options: RAGHealthOptions = {},
) => {
  const check = createRAGHealthChecks({ graceMs: 0, ...options }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);

  return check.check();
};
const quietly = async (count: number, work: () => unknown) => {
  for (let index = 0; index < count; index += 1)
    await Promise.resolve()
      .then(work)
      .catch(() => undefined);
};
const answering = (status: number, body: unknown) =>
  (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
    })) as unknown as typeof fetch;
const embeddings = (status: number, body: unknown) =>
  openaiEmbeddings({
    apiKey: "sk-secret",
    defaultModel: "small",
    fetch: answering(status, body),
  });
const vector = { data: [{ embedding: [1, 0] }] };
const memoryStore = (overrides: Partial<RAGVectorStore> = {}) => ({
  ...createInMemoryRAGStore({ dimensions: 2 }),
  ...overrides,
});
const down = () =>
  Promise.reject(
    Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:5432"), {
      code: "ECONNREFUSED",
    }),
  );

beforeEach(clearRAGHealthLog);
afterEach(clearRAGHealthLog);

describe("rag health checks", () => {
  test("pass when nothing has run", async () => {
    for (const check of createRAGHealthChecks({ graceMs: 0 }))
      expect((await check.check()).status).toBe("pass");
  });

  test("describe themselves, with a group on public ones only", () => {
    const checks = createRAGHealthChecks({
      describe: { rag_search: { title: "Find a document" } },
      exclude: ["rag_web_index"],
      group: "Documents",
    });
    const described = new Map(checks.map((c) => [c.name, c.describe]));

    expect(described.has("rag_web_index")).toBe(false);
    expect(described.get("rag_search")).toMatchObject({
      audience: "public",
      group: "Documents",
      source: "@absolutejs/rag",
      title: "Find a document",
    });
    expect(described.get("rag_store")?.group).toBeUndefined();
    for (const description of described.values())
      expect(description?.summary).toBeTruthy();
  });

  test("a failing check passes during the grace period and says so", async () => {
    await quietly(3, () =>
      createRAGCollection({
        embedding: async () => [1, 0],
        store: memoryStore({ query: down }),
      }).search({ query: "q" }),
    );
    let now = Date.now();
    const check = createRAGHealthChecks({ now: () => now }).find(
      (candidate) => candidate.name === "rag_search",
    );

    expect(await check?.check()).toMatchObject({
      observed: { wouldBe: "fail" },
      status: "pass",
    });
    now += 3 * MINUTE;
    expect((await check?.check())?.status).toBe("fail");
  });
});

describe("failure kinds", () => {
  const kinds: [string, unknown, string | null][] = [
    [
      "a refused key",
      new Error("OpenAI embeddings API error 401: bad"),
      "credentials",
    ],
    [
      "a refused reranker",
      new Error("cohere rerank failed: HTTP 403"),
      "credentials",
    ],
    [
      "spent credit",
      new Error("API error 429: insufficient_quota"),
      "allowance",
    ],
    [
      "too many requests",
      new Error("jina rerank failed: HTTP 429: slow down"),
      "rate-limit",
    ],
    [
      "a provider outage",
      new Error("Gemini OCR API error 503: overloaded"),
      "unreachable",
    ],
    ["an unknown model", new Error("API error 404: no such thing"), "model"],
    [
      "a document it won't take",
      new Error("OpenAI OCR API error 413: big"),
      null,
    ],
    [
      "a scan without words",
      new Error("OCR provider response did not contain text."),
      null,
    ],
    ["cancelled work", new DOMException("stop", "AbortError"), null],
    [
      "a deadline",
      new DOMException("The operation timed out", "TimeoutError"),
      "unreachable",
    ],
    [
      "a wrapped outage",
      new Error("query failed", {
        cause: Object.assign(new Error("x"), { code: "ECONNRESET" }),
      }),
      "unreachable",
    ],
    ["anything else", new Error("column does not exist"), "error"],
  ];
  for (const [name, error, kind] of kinds)
    test(`${name} is ${kind ?? "the caller's doing"}`, () => {
      expect(ragFailureKind(error)).toBe(kind as never);
    });
});

describe("search, store and indexing", () => {
  test("a broken store fails search and the index, without naming it", async () => {
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore({ query: down }),
    });
    await quietly(1, () => collection.search({ query: "my diagnosis" }));
    expect((await run("rag_search")).status).toBe("warn");
    await quietly(2, () => collection.search({ query: "my diagnosis" }));
    for (const name of ["rag_search", "rag_store"] as const) {
      const result = await run(name);
      expect(result.status).toBe("fail");
      expect(result.message).toContain("can't be reached");
      expect(JSON.stringify(result)).not.toMatch(/10\.0\.0\.9|diagnosis/u);
    }
    expect((await run("rag_embeddings")).status).toBe("pass");
  });

  test("one search that works breaks the row", async () => {
    let broken = true;
    const store = memoryStore();
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      store: { ...store, query: (i) => (broken ? down() : store.query(i)) },
    });
    await quietly(2, () => collection.search({ query: "q" }));
    broken = false;
    await collection.search({ query: "q" });
    broken = true;
    await quietly(2, () => collection.search({ query: "q" }));
    expect((await run("rag_search")).status).toBe("warn");
  });

  test("one working index can't hide another that always fails", async () => {
    const works = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore(),
    });
    const fails = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore({ query: down }),
    });
    for (let index = 0; index < 3; index += 1) {
      await quietly(1, () => fails.search({ query: "q" }));
      await works.search({ query: "q" });
    }
    expect((await run("rag_search")).status).toBe("fail");
  });

  test("a search its caller cancels says nothing", async () => {
    const controller = new AbortController();
    const collection = createRAGCollection({
      embedding: async () => {
        controller.abort();
        throw new Error("socket closed");
      },
      store: memoryStore(),
    });
    await quietly(3, () =>
      collection.search({ query: "q", signal: controller.signal }),
    );
    expect((await run("rag_search")).observed).toMatchObject({ failures: 0 });
    expect((await run("rag_embeddings")).observed).toMatchObject({
      failures: 0,
    });
  });

  test("content that can't be stored fails indexing", async () => {
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore({ upsert: down }),
    });
    await quietly(3, () =>
      collection.ingest({ chunks: [{ chunkId: "a", text: "a" }] }),
    );
    expect((await run("rag_indexing")).status).toBe("fail");
    expect((await run("rag_search")).status).toBe("pass");
  });

  test("a removal that removed nothing is a failure; a covered one isn't", async () => {
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore({
        delete: async (input) => {
          if (input?.filter) throw new Error("filters aren't supported here");

          return 1;
        },
      }),
    });
    await collection.removeSource({ chunkCount: 1, sourceId: "s" });
    expect((await run("rag_store")).status).toBe("pass");
    await collection.removeSource({ sourceId: "s" });
    expect((await run("rag_store")).status).toBe("warn");
  });

  test("a failed query doesn't leave its variants' rejections unhandled", async () => {
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", note);
    const collection = createRAGCollection({
      embedding: async ({ text }) => {
        if (text !== "q") await Bun.sleep(5);
        throw new Error("fetch failed");
      },
      queryTransform: () => ({ query: "q", variants: ["r", "s"] }),
      store: memoryStore(),
    });
    await quietly(1, () => collection.search({ query: "q" }));
    await Bun.sleep(30);
    process.off("unhandledRejection", note);
    expect(unhandled).toEqual([]);
  });
});

describe("embeddings", () => {
  test("a refused key fails at once, without the provider's words", async () => {
    await quietly(1, () =>
      embeddings(401, "Incorrect API key sk-secret").embed({ text: "t" }),
    );
    const result = await run("rag_embeddings");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Embedding text failed: the app's credentials are refused",
    );
  });

  test("text the model won't take is the caller's", async () => {
    await quietly(3, () =>
      embeddings(400, "input is too long").embed({ text: "t" }),
    );
    expect((await run("rag_embeddings")).status).toBe("pass");
  });

  test("vectors of the wrong size fail until they fit", async () => {
    const store = memoryStore();
    const search = (dimensions: number) =>
      createRAGCollection({
        embedding: { ...embeddings(200, vector), dimensions },
        store,
      }).search({ query: "q" });
    await quietly(1, () => search(3));
    const result = await run("rag_embeddings");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("aren't the size");
    await search(2);
    expect((await run("rag_embeddings")).status).toBe("warn");
  });

  test("a call is counted once, however it is wrapped", async () => {
    const collection = createRAGCollection({
      embedding: withEmbeddingBudget(embeddings(503, "down")),
      store: memoryStore(),
    });
    await quietly(2, () => collection.search({ query: "q" }));
    expect((await run("rag_embeddings")).observed).toMatchObject({
      failures: 2,
    });
  });

  test("cached answers don't hide a provider that is down", async () => {
    const saved = new Map<string, number[]>();
    let status = 200;
    const budget = withEmbeddingBudget(
      openaiEmbeddings({
        apiKey: "k",
        defaultModel: "small",
        fetch: (async () =>
          Response.json(vector, { status })) as unknown as typeof fetch,
      }),
      {
        cache: {
          get: (key) => saved.get(key) ?? null,
          set: (key, value) => void saved.set(key, value),
        },
      },
    );
    await budget.embed({ text: "known" });
    status = 503;
    for (const text of ["a", "b", "c"]) {
      await quietly(1, () => budget.embed({ text }));
      await budget.embed({ text: "known" });
    }
    expect((await run("rag_embeddings")).status).toBe("fail");
    expect((await run("rag_embedding_cache")).status).toBe("pass");
  });

  test("a broken cache only warns", async () => {
    const budget = withEmbeddingBudget(async () => [1, 0], {
      cache: { get: down, set: down },
    });
    for (const text of ["a", "b", "c", "d"]) await budget.embed({ text });
    expect((await run("rag_embedding_cache")).status).toBe("warn");
    expect((await run("rag_embeddings")).status).toBe("pass");
  });

  test("a provider object keeps its own `this`", async () => {
    class Provider {
      size = [1, 0];
      async embed() {
        return this.size;
      }
    }
    const collection = createRAGCollection({
      embedding: new Provider(),
      store: memoryStore(),
    });
    expect(await collection.search({ query: "q" })).toEqual([]);
  });
});

describe("reranking and extraction", () => {
  test("a reranker out of credit fails at once", async () => {
    const store = memoryStore();
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      rerank: createCohereRAGReranker({
        apiKey: "k",
        fetch: answering(402, "pay"),
      }),
      store,
    });
    await collection.ingest({ chunks: [{ chunkId: "a", text: "a" }] });
    await quietly(1, () => collection.search({ query: "a" }));
    expect(await run("rag_reranking")).toMatchObject({
      observed: { blockedBy: "allowance" },
      status: "fail",
    });
  });

  test("OCR outages count, and a blank scan doesn't", async () => {
    const input = { contentType: "image/png", data: new Uint8Array([1]) };
    const blank = openaiOCR({
      defaultModel: "gpt-4.1-mini",
      apiKey: "k",
      fetch: answering(200, { status: "completed", output: [] }),
    });
    await quietly(3, () => blank.extractText(input));
    expect((await run("rag_extraction")).status).toBe("pass");
    const broken = openaiOCR({
      defaultModel: "gpt-4.1-mini",
      apiKey: "k",
      fetch: answering(500, "x"),
    });
    await quietly(3, () => broken.extractText(input));
    expect((await run("rag_extraction")).status).toBe("fail");
  });

  test("an app's own OCR provider is seen too", async () => {
    const own = createRAGOCRProvider({ extractText: down, name: "own" });
    await quietly(3, () => own.extractText({ data: new Uint8Array() }));
    expect((await run("rag_extraction")).status).toBe("fail");
  });
});

const source = (
  id: string,
  sync: RAGSyncSourceDefinition["sync"],
): RAGSyncSourceDefinition => ({
  id,
  kind: "custom",
  label: "Ana's mail",
  sync,
});
const synced = async () => ({ chunkCount: 1, documentCount: 1 });
const collectionOf = () =>
  createRAGCollection({ embedding: async () => [1, 0], store: memoryStore() });

describe("source syncs", () => {
  test("one source failing warns; every source failing in a row fails", async () => {
    let works = true;
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      sources: [
        source("a", down),
        source("b", () => (works ? synced() : down())),
      ],
    });
    for (let index = 0; index < 4; index += 1) await manager.syncAllSources?.();
    const one = await run("rag_sources");
    expect(one.status).toBe("warn");
    expect(one.message).toContain("1 of 2 sources");
    expect(JSON.stringify(one)).not.toContain("Ana");
    works = false;
    for (let index = 0; index < 3; index += 1) await manager.syncAllSources?.();
    expect((await run("rag_sources")).status).toBe("fail");
  });

  test("failures hours apart still count, and a success clears them", async () => {
    let works = false;
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      sources: [source("a", () => (works ? synced() : down()))],
    });
    for (let index = 0; index < 3; index += 1) await manager.syncSource?.("a");
    const later = { now: () => Date.now() + 20 * 60 * MINUTE };
    expect((await run("rag_sources", later)).status).toBe("fail");
    const muchLater = { now: () => Date.now() + 25 * 60 * MINUTE };
    expect((await run("rag_sources", muchLater)).status).toBe("pass");
    works = true;
    await manager.syncSource?.("a");
    expect((await run("rag_sources", later)).status).toBe("pass");
  });

  test("saved state is asked whether another instance recovered", async () => {
    let saved: RAGSyncSourceRecord[] = [];
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      loadState: async () => saved,
      saveState: async (records) => {
        saved = records;
      },
      sources: [source("a", down)],
    });
    for (let index = 0; index < 3; index += 1) await manager.syncSource?.("a");
    const days = { now: () => Date.now() + 72 * 60 * MINUTE };
    expect((await run("rag_sources", days)).status).toBe("fail");
    saved = saved.map((record) => ({
      ...record,
      lastSuccessfulSyncAt: Date.now() + 1_000,
    }));
    expect((await run("rag_sources", days)).status).toBe("pass");
  });

  test("failures from before a restart are known after it", async () => {
    const state: RAGSyncSourceRecord[] = [
      {
        consecutiveFailures: 4,
        id: "a",
        kind: "custom",
        label: "a",
        lastError: "API error 401",
        lastSyncedAt: Date.now() - MINUTE,
        status: "failed",
      },
    ];
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      loadState: async () => state,
      sources: [source("a", synced)],
    });
    await manager.listSyncSources?.();
    const result = await run("rag_sources");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("credentials are refused");
  });

  test("a sync that never ends warns", async () => {
    let end: () => void = () => undefined;
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      sources: [
        source("a", async () => {
          await new Promise<void>((resolve) => {
            end = resolve;
          });

          return synced();
        }),
      ],
    });
    const running = manager.syncSource?.("a");
    await Bun.sleep(5);
    const later = { now: () => Date.now() + 61 * MINUTE };
    expect((await run("rag_sources")).status).toBe("pass");
    expect((await run("rag_sources", later)).status).toBe("warn");
    end();
    await running;
    expect((await run("rag_sources", later)).status).toBe("pass");
  });

  test("a schedule naming a missing source fails, and stopping forgets it", async () => {
    const scheduler = createRAGSyncScheduler({
      manager: createRAGSyncManager({ synthetic: true,
        collection: collectionOf(),
        sources: [],
      }),
      schedules: [{ id: "s", intervalMs: 5, sourceIds: ["gone"] }],
    });
    await scheduler.start();
    await Bun.sleep(60);
    expect(await run("rag_sources")).toMatchObject({
      message: "Scheduled syncs aren't running",
      status: "fail",
    });
    scheduler.stop();
    expect((await run("rag_sources")).status).toBe("pass");
  });
});

describe("saved state", () => {
  test("a store that can't save doesn't crash background syncs, and is reported", async () => {
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", note);
    const manager = createRAGSyncManager({ synthetic: true,
      backgroundByDefault: true,
      collection: collectionOf(),
      saveState: down,
      sources: [source("a", synced)],
    });
    await quietly(1, () => manager.syncAllSources?.());
    await Bun.sleep(20);
    process.off("unhandledRejection", note);
    expect(unhandled).toEqual([]);
    expect((await run("rag_saved_state")).status).not.toBe("pass");
  });

  test("a state store that was down once works again", async () => {
    let broken = true;
    const manager = createRAGSyncManager({ synthetic: true,
      collection: collectionOf(),
      loadState: async () => (broken ? down() : []),
      sources: [source("a", synced)],
    });
    await quietly(1, () => manager.syncSource?.("a"));
    broken = false;
    expect(await manager.syncSource?.("a")).toMatchObject({ ok: true });
  });

  test("state files: missing is new, damaged is reported, unreadable isn't overwritten", async () => {
    const directory = await mkdtemp(join(tmpdir(), "rag-health-"));
    try {
      const jobs = createRAGFileJobStateStore(join(directory, "jobs.json"));
      expect(await jobs.load()).toMatchObject({ ingestJobs: [] });
      expect((await run("rag_saved_state")).status).toBe("pass");
      const path = join(directory, "sync.json");
      await writeFile(path, "{ not json");
      expect(await createRAGFileSyncStateStore(path).load()).toEqual([]);
      expect((await run("rag_saved_state")).status).toBe("warn");
      await expect(
        Promise.resolve(createRAGFileSyncStateStore(directory).load()),
      ).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe("{ not json");
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});

describe("the chat plugin", () => {
  const provider: AIProviderConfig = {
    name: "fixture",
    async *stream() {
      yield { content: "hi", type: "text" as const };
      yield { type: "done" as const };
    },
  } as never;
  const post = (
    app: { handle: (r: Request) => unknown },
    path: string,
    body: unknown,
  ) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
        method: "POST",
      }),
    ) as Promise<Response>;

  test("a trace that can't be saved doesn't lose the search", async () => {
    const app = new Elysia().use(
      ragChat({
        collection: collectionOf(),
        path: "/rag",
        provider: () => provider,
        searchTraceStore: { listTraces: async () => [], saveTrace: down },
      }),
    );
    const response = await post(app, "/rag/search", {
      includeTrace: true,
      persistTrace: true,
      query: "q",
    });
    expect(await response.json()).toMatchObject({ ok: true });
    expect((await run("rag_saved_state")).status).toBe("warn");
    expect((await run("rag_search")).status).toBe("pass");
  });

  test("uploads through the plugin count as indexing", async () => {
    const app = new Elysia().use(
      ragChat({
        path: "/rag",
        provider: () => provider,
        ragStore: memoryStore({ upsert: down }),
      }),
    );
    for (let index = 0; index < 3; index += 1)
      await post(app, "/rag/ingest", {
        chunks: [{ chunkId: "a", text: "a" }],
      });
    expect((await run("rag_indexing")).status).toBe("fail");
    expect((await run("rag_store")).status).toBe("fail");
  });

  test("job history that can't be saved is reported, not thrown", async () => {
    const unhandled: unknown[] = [];
    const note = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", note);
    const app = new Elysia().use(
      ragChat({
        jobStateStore: { load: async () => null, save: down } as never,
        path: "/rag",
        provider: () => provider,
        ragStore: memoryStore(),
      }),
    );
    for (let index = 0; index < 3; index += 1)
      await quietly(1, () =>
        post(app, "/rag/ingest", { chunks: [{ chunkId: "a", text: "a" }] }),
      );
    await Bun.sleep(10);
    process.off("unhandledRejection", note);
    expect(unhandled).toEqual([]);
    expect((await run("rag_saved_state")).status).toBe("fail");
  });

  test("questions that can't be answered fail", async () => {
    const app = new Elysia().use(
      ragChat({
        collection: createRAGCollection({
          embedding: async () => [1, 0],
          store: memoryStore({ query: down }),
        }),
        path: "/rag",
        provider: () => provider,
      }),
    );
    app.listen(0);
    const port = app.server?.port;
    const ask = () =>
      new Promise<string>((resolve) => {
        const socket = new WebSocket(`ws://localhost:${port}/rag`);
        socket.onopen = () =>
          socket.send(JSON.stringify({ content: "hi", type: "message" }));
        socket.onmessage = ({ data }) => {
          if (!String(data).includes('"error"')) return;
          socket.close();
          resolve(String(data));
        };
      });
    for (let index = 0; index < 3; index += 1) await ask();
    await app.stop(true);
    expect((await run("rag_answers")).status).toBe("fail");
  });
});

const lease = (url: string) => ({
  attempts: 0,
  depth: 0,
  document: null,
  token: "t",
  url,
});
const indexStore = (
  pages: number,
  overrides: Partial<WebIndexStore> = {},
): WebIndexStore => {
  let left = pages;

  return {
    active: async () => "one",
    claim: async () => {
      if (left === 0) {
        left = pages;

        return null;
      }
      left -= 1;

      return lease(`https://example.com/${left}`);
    },
    deferOrigin: async () => undefined,
    enqueue: async () => 0,
    fail: async () => true,
    finish: async () => true,
    gateOrigin: async () => 0,
    register: async () => undefined,
    releaseOrigins: async () => undefined,
    ...overrides,
  } as unknown as WebIndexStore;
};
const webIndex = (
  store: WebIndexStore,
  overrides: Partial<WebIndexOptions> = {},
) =>
  createWebIndex({
    fetchResource: async (url) => ({
      body: new TextEncoder().encode(
        "<html><head><title>T</title></head><body><main><h1>Trial</h1><p>Approved customers receive a trial benefit, subject to approval.</p></main></body></html>",
      ),
      headers: { "content-type": "text/html" },
      status: url.endsWith("/robots.txt") ? 404 : 200,
      url,
    }),
    generations: [
      {
        collection: collectionOf(),
        embedding: { dimensions: 2, model: "m", provider: "p" },
        id: "one",
      },
    ],
    index: "sites",
    limits: {
      maxBytesPerRun: 1_000_000,
      maxChunksPerPage: 5,
      maxDepth: 0,
      maxPagesPerRun: 10,
      maxUrls: 20,
    },
    originDelayMs: 0,
    origins: ["https://example.com"],
    store,
    tenant: "t",
    ...overrides,
  } as WebIndexOptions);

describe("web index", () => {
  test("crawls that work, or find nothing due, pass", async () => {
    const report = await webIndex(indexStore(1)).run();
    expect(report).toMatchObject({ failures: 0, pages: 1 });
    await webIndex(indexStore(0)).run();
    expect((await run("rag_web_index")).status).toBe("pass");
  });

  test("a few websites being down is theirs; every page failing is ours", async () => {
    const offline = { fetchResource: down } as Partial<WebIndexOptions>;
    await webIndex(indexStore(2), offline).run();
    expect((await run("rag_web_index")).status).toBe("pass");
    for (let index = 0; index < 3; index += 1)
      await webIndex(indexStore(5), offline).run();
    expect((await run("rag_web_index")).status).toBe("fail");
  });

  test("pages that can't be saved fail, and so does a database that is down", async () => {
    const collection = createRAGCollection({
      embedding: async () => [1, 0],
      store: memoryStore({ upsert: down }),
    });
    await webIndex(indexStore(1), {
      generations: [
        {
          collection,
          embedding: { dimensions: 2, model: "m", provider: "p" },
          id: "one",
        },
      ],
    } as Partial<WebIndexOptions>).run();
    expect((await run("rag_web_index")).status).toBe("warn");
    const broken = webIndex(indexStore(1, { claim: down }));
    await quietly(2, () => broken.run());
    expect((await run("rag_web_index")).status).toBe("fail");
    const search = await broken.search({ query: "q" });
    expect(search.status).toBe("unavailable");
    expect((await run("rag_search")).status).not.toBe("pass");
  });

  test("a worker that stopped for good fails; one that was stopped doesn't", async () => {
    const worker = startWebIndexWorker({
      intervalMs: 100,
      onError: () => {
        throw new Error("logger broke");
      },
      runtime: webIndex(indexStore(1, { claim: down })),
    });
    await Bun.sleep(30);
    expect(worker.stopped).toBe(true);
    const result = await run("rag_web_index");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("won't start again");
    await worker.stop();
    expect((await run("rag_web_index")).message).not.toContain(
      "won't start again",
    );
  });
});

describe("research", () => {
  const research = (
    generateObject: () => Promise<never>,
    admit?: () => Promise<false>,
  ) =>
    createResearch({
      admit,
      generateObject,
      model: "m",
      provider: {} as never,
      search: {
        name: "s",
        search: async () => ({
          attempts: [],
          limitations: [],
          provider: "s",
          query: "",
          sources: [],
          status: "empty",
          version: "1",
        }),
        version: "1",
      },
    } as never);
  const ask = (runtime: ReturnType<typeof createResearch>) =>
    runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "secret plan" },
    );

  test("a model that is down fails it", async () => {
    const runtime = research(down);
    await quietly(3, () => ask(runtime));
    const result = await run("rag_research");
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("secret plan");
  });

  test("a denied budget doesn't", async () => {
    const runtime = research(down, async () => false);
    await quietly(3, () => ask(runtime));
    expect((await run("rag_research")).status).toBe("pass");
  });
});

describe("store kinds, hints and the stand-in embedding", () => {
  test("SQLSTATEs, SQLite codes and hints say what broke", async () => {
    const { ragFailure, ragFailureKind } = await import("../src/health");
    expect(ragFailureKind({ errno: "42P01", message: "x" })).toBe("schema");
    expect(
      ragFailureKind({ code: "SQLITE_BUSY", message: "database is locked" }),
    ).toBe("busy");
    expect(ragFailureKind({ code: "SQLITE_READONLY" })).toBe("readonly");
    expect(ragFailureKind({ code: "53100" })).toBe("full");
    expect(
      ragFailureKind(
        ragFailure("schema", "index missing", { cause: { status: 404 } }),
      ),
    ).toBe("schema");
  });

  test("embedding with the stand-in warns rag_embeddings", async () => {
    const { clearRAGHealthLog, createRAGHealthChecks } =
      await import("../src/health");
    const { createRAGVector } = await import("../src/adapters/utils");
    clearRAGHealthLog();
    const check = () =>
      createRAGHealthChecks({ graceMs: 0 })
        .find((entry) => entry.name === "rag_embeddings")
        ?.check();
    expect((await check())?.status).toBe("pass");
    createRAGVector("hello");
    const result = await check();
    expect(result?.status).toBe("warn");
    expect(result?.message).toContain("stand-in");
    clearRAGHealthLog();
  });
});
