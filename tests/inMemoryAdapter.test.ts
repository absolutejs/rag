import { describe, expect, it } from "bun:test";
import { createInMemoryRAGStore } from "../src/adapters/inMemory";

describe("createInMemoryRAGStore", () => {
  it("counts chunks with filters and chunk-id inputs", async () => {
    const store = createInMemoryRAGStore({
      mockEmbedding: async (text) =>
        text === "alpha" ? [1, 0] : text === "beta" ? [0, 1] : [0.5, 0.5],
    });

    await store.upsert({
      chunks: [
        {
          chunkId: "a",
          metadata: { tenant: "acme", labels: ["release"] },
          text: "alpha",
        },
        { chunkId: "b", metadata: { tenant: "acme" }, text: "beta" },
        { chunkId: "c", metadata: { tenant: "beta" }, text: "gamma" },
      ],
    });

    expect(await store.count?.()).toBe(3);
    expect(await store.count?.({ filter: { tenant: "acme" } })).toBe(2);
    expect(await store.count?.({ chunkIds: ["a", "c"] })).toBe(2);
    expect(
      await store.count?.({
        filter: { tenant: "acme" },
        chunkIds: ["c"],
      }),
    ).toBe(3);
    expect(await store.count?.({ chunkIds: ["missing"] })).toBe(0);
    expect(await store.count?.({ filter: {} })).toBe(3);
  });

  it("deletes chunks by filter, ids, and unioned criteria", async () => {
    const store = createInMemoryRAGStore({
      mockEmbedding: async (text) =>
        text === "alpha" ? [1, 0] : text === "beta" ? [0, 1] : [0.5, 0.5],
    });

    await store.upsert({
      chunks: [
        {
          chunkId: "a",
          metadata: { tenant: "acme", labels: ["release"] },
          text: "alpha",
        },
        {
          chunkId: "b",
          metadata: { tenant: "acme" },
          text: "beta",
        },
        {
          chunkId: "c",
          metadata: { tenant: "beta" },
          text: "gamma",
        },
      ],
    });

    expect(await store.delete?.()).toBe(0);
    expect(await store.delete?.({ chunkIds: ["a", "a", "missing"] })).toBe(1);
    expect(await store.count?.()).toBe(2);

    expect(await store.delete?.({ filter: { tenant: "acme" } })).toBe(1);
    expect(await store.count?.()).toBe(1);

    expect(
      await store.delete?.({
        filter: { labels: "release" },
        chunkIds: ["c"],
      }),
    ).toBe(1);
    expect(await store.count?.()).toBe(0);
  });
});

describe("memory store boundaries", () => {
  it("does not start an already canceled embedding or batch", async () => {
    const signal = AbortSignal.abort(new Error("stopped"));
    let calls = 0;
    const store = createInMemoryRAGStore({
      mockEmbedding: async () => {
        calls++;
        return [1];
      },
    });
    await expect(
      store.upsert({ chunks: [{ chunkId: "a", text: "a" }], signal }),
    ).rejects.toThrow("stopped");
    await expect(store.embed({ text: "a", signal })).rejects.toThrow("stopped");
    expect(calls).toBe(0);
    expect(await store.count?.()).toBe(0);
  });
  it("cancellation during embedding leaves an existing batch intact", async () => {
    const controller = new AbortController();
    const store = createInMemoryRAGStore({
      mockEmbedding: async () => {
        controller.abort(new Error("stopped"));
        return [1];
      },
    });
    await store.upsert({
      chunks: [{ chunkId: "a", text: "original", embedding: [1] }],
    });
    await expect(
      store.upsert({
        chunks: [
          { chunkId: "a", text: "changed" },
          { chunkId: "b", text: "new", embedding: [1] },
        ],
        signal: controller.signal,
      }),
    ).rejects.toThrow("stopped");
    expect(
      (await store.query({ queryVector: [1], topK: 5 })).map(
        (item) => item.chunkText,
      ),
    ).toEqual(["original"]);
  });
  it("keeps input and result metadata and embeddings independent", async () => {
    const store = createInMemoryRAGStore();
    const metadata = { tenant: "alpha", labels: ["tag"] };
    await store.upsert({
      chunks: [{ chunkId: "a", text: "alpha", embedding: [1], metadata }],
    });
    metadata.tenant = "edited";
    const [match] = await store.query({ queryVector: [1], topK: 1 });
    expect(match?.metadata?.tenant).toBe("alpha");
    (match!.metadata!.labels as string[]).push("edited");
    match!.embedding![0] = 0;
    const [lexical] = await store.queryLexical!({ query: "alpha", topK: 1 });
    expect(lexical?.metadata?.labels).toEqual(["tag"]);
    lexical!.metadata!.tenant = "changed";
    const [again] = await store.query({
      queryVector: [1],
      topK: 1,
      filter: { tenant: "alpha" },
    });
    expect(again?.score).toBe(1);
  });
  it("rejects invalid retrieval limits before slicing", async () => {
    const store = createInMemoryRAGStore();
    for (const topK of [-1, 1.5, Infinity]) {
      await expect(store.query({ queryVector: [1], topK })).rejects.toThrow(
        RangeError,
      );
      await expect(
        store.queryLexical!({ query: "alpha", topK }),
      ).rejects.toThrow(RangeError);
    }
  });
});
