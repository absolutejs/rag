import { registerDocumentReader, documentSource } from "../src/ingestion/documentLoader";
import { expect, test } from "bun:test";
import {
  loadRAGDocumentFromURL,
  loadRAGDocumentsFromURLs,
} from "../src/ingestion/ingestion";

const url = "https://storage.invalid/doc.txt?X-Amz-Signature=private-token";
test("single and batch loads allow HTTPS over HTTP/1.1 without reissuing signed requests", async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = Object.assign(
    async (input: string, init?: RequestInit) => {
      calls.push(input);
      if (init && "protocol" in init && init.protocol === "http2")
        throw new Error("HTTP2Unsupported");
      return new Response("Public example document");
    },
    { preconnect: original.preconnect },
  ) as typeof fetch;
  try {
    const single = await loadRAGDocumentFromURL({ url }, registerDocumentReader(fetch));
    const batch = await loadRAGDocumentsFromURLs({
      urls: [{ url, source: "doc" }],
    },registerDocumentReader(fetch));
    expect(calls).toEqual([url, url]);
    expect(single.text).toContain("Public example");
    expect(batch.documents[0]?.source).toBe("doc");
    expect(JSON.stringify([single, batch])).not.toContain("private-token");
  } finally {
    globalThis.fetch = original;
  }
});
test("signed fetch failures exclude credentials and never retry a denial", async () => {
  let calls = 0;
  const denied = await loadRAGDocumentFromURL({ url }, registerDocumentReader(async () => {
    calls++;
    return new Response(null, { status: 403, statusText: "private-token" });
  })).catch((error: Error) => error.message);
  expect(calls).toBe(1);
  expect(denied).toContain("403");
  expect(denied).not.toContain("private-token");
  await expect(
    loadRAGDocumentFromURL({ url }, registerDocumentReader(async () => {
      throw new Error("fetch failed " + url);
    })),
  ).rejects.toThrow(
    /^Failed to fetch RAG URL$/,
  );
});
test("ordinary query strings still distinguish public sources", async () => {
  const publicUrl = "https://docs.invalid/doc.txt?page=2";
  const doc = await loadRAGDocumentFromURL(
    { url: publicUrl },
    registerDocumentReader(async () => new Response("page two")),
  );
  expect(doc.source).not.toContain("?");
  expect(doc.source).not.toBe(documentSource(publicUrl+"0"));
});
