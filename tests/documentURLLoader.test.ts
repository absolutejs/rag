import { Elysia } from "elysia";
import { ragChat } from "../src/chat/chat";
import { createInMemoryRAGStore } from "../src/adapters/inMemory";
import { createRAGCollection } from "../src/retrieval/collection";
import { test, expect } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { request } from "node:https";
import {
  registerDocumentReader,
  buildDocumentLoader,
  createRAGDocumentURLLoader,
} from "../src/ingestion/documentLoader";
import {
  loadRAGDocumentFromURL as one,
  loadRAGDocumentsFromURLs as batch,
} from "../src/ingestion/loaders";
import { createDiscoveryTransport } from "../src/sync/discoveryTransport";
const site = "https://files.invalid",
  url = site + "/object?opaque=PRIVATE";
test("missing or serialized host loaders cannot issue document requests", async () => {
  const loader = createRAGDocumentURLLoader({ allowedOrigins: [site] });
  for (const fake of [
    undefined,
    JSON.parse(JSON.stringify(loader)),
    fetch,
    {},
  ]) {
    await expect(one({ url }, fake)).rejects.toThrow("Configure");
    await expect(batch({ urls: [{ url }] }, fake)).rejects.toThrow("Configure");
  }
  for (const bad of [
    "*",
    "https://*.invalid",
    site + "/",
    site + "/path",
    "http://files.invalid",
  ]) {
    expect(() =>
      createRAGDocumentURLLoader({ allowedOrigins: [bad] }),
    ).toThrow();
  }
});
test("one exact origin per URL, pinned GET only and no redirects", async () => {
  const seen: string[] = [];
  const resolved: string[] = [];
  let status = 200;
  const origins = [site, "https://archive.invalid:8443"];
  const fake = ((
    raw: string,
    options: { method: string },
    callback: (res: PassThrough) => void,
  ) => {
    seen.push(options.method);
    const out = Object.assign(new EventEmitter(), {
      end() {
        const response = Object.assign(new PassThrough(), {
          statusCode: status,
          rawHeaders: [
            "content-type",
            "text/plain",
            "location",
            site + "/next",
          ],
        });
        callback(response);
        response.end("demo");
        out.emit("close");
      },
    });
    return out;
  }) as unknown as typeof request;
  const loader = buildDocumentLoader(
    { allowedOrigins: origins, maxResponseBytes: 8 },
    async (host) => {
      resolved.push(host);
      return ["8.8.8.8"];
    },
    fake,
  );
  origins.push("https://new.invalid");
  for (const bad of [
    "https://new.invalid",
    "https://files.invalid:8443/file",
    "https://archive.invalid/file",
    "https://user@files.invalid/path",
    "http://files.invalid/path",
  ]) {
    await expect(one({ url: bad }, loader)).rejects.toThrow();
  }
  expect(resolved).toHaveLength(0);
  const single = await one({ url }, loader);
  expect(single.text).toBe("demo");
  const docs = await batch({ urls: [{ url }] }, loader);
  expect(JSON.stringify([single, docs])).not.toContain("PRIVATE");
  status = 302;
  await expect(one({ url }, loader)).rejects.toThrow("Failed to fetch RAG URL");
  expect(seen).toEqual(["GET", "GET", "GET"]);
});
test("public discovery refuses unsolicited origins before a second fetch", async () => {
  let calls = 0;
  const transport = createDiscoveryTransport(async (url) => {
    calls++;
    return {
      url,
      status: 302,
      body: new Uint8Array(),
      headers: { location: site },
    };
  });
  await expect(
    transport.get("https://public.example/docs"),
  ).rejects.toMatchObject({ code: "blocked_url" });
  expect(calls).toBe(1);
});

test("chat and collection use only a server-configured loader", async () => {
  let calls = 0;
  const reader = registerDocumentReader(async () => {
    calls++;
    return new Response("public docs");
  });
  for (const enabled of [false, true]) {
    const ragStore = createInMemoryRAGStore({ dimensions: 8 });
    const documentURLLoader = enabled ? reader : undefined;
    const app = new Elysia().use(
      ragChat({
        path: "/rag",
        provider: () => ({ async *stream() {} }),
        ragStore,
        documentURLLoader,
      }),
    );
    const response = await app.handle(
      new Request("http://localhost/rag/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          urls: [{ url }],
          documentURLLoader: { allowedOrigins: [site] },
        }),
      }),
    );
    const body = await response.text();
    expect(body).not.toContain("PRIVATE");
    if (!enabled) expect(body).toContain("URL imports are disabled");
    expect(response.status).toBe(enabled ? 200 : 400);
    const collection = createRAGCollection({
      store: ragStore,
      documentURLLoader,
    });
    const ingest = collection.ingestSource({ sourceId: "docs", url: { url } });
    if (enabled) await ingest;
    else await expect(ingest).rejects.toThrow("URL imports are disabled");
    expect(calls).toBe(enabled ? 2 : 0);
  }
});
