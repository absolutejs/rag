import assert from "node:assert/strict";
import { withZeroCostSpend } from "@absolutejs/billing/spend";
import {
  createRAGEmbeddingProvider,
  resolveRAGEmbeddingProvider,
  createRAGMediaTranscriber,
  createRAGOCRProvider,
  createRAGReranker,
  applyRAGReranking,
} from "../dist/index.js";
let sent = 0;
const embed = resolveRAGEmbeddingProvider(
  createRAGEmbeddingProvider({
    defaultModel: "fixture",
    embed: async () => {
      sent++;
      return [1];
    },
  }),
);
const reranker = createRAGReranker({
  rerank: async () => {
    sent++;
    return [];
  },
});
const ocr = createRAGOCRProvider({
  name: "fixture",
  extractText: async () => {
    sent++;
    return "ok";
  },
});
const audio = createRAGMediaTranscriber({
  name: "fixture",
  transcribe: async () => {
    sent++;
    return "ok";
  },
});
const calls = [
  () => embed.embed({ text: "test" }),
  () =>
    applyRAGReranking({
      input: { query: "test", results: [], topK: 1 },
      reranker,
    }),
  () => ocr.extractText({}),
  () => audio.transcribe({}),
];
for (const call of calls)
  await assert.rejects(Promise.resolve().then(call), /policy/);
assert.equal(sent, 0);
const seen = [];
await withZeroCostSpend(
  {
    kind: "synthetic",
    maxMicros: 0,
    allow: (a) => {
      seen.push(a.kind);
      return true;
    },
  },
  async () => {
    for (const call of calls) await call();
  },
);
assert.deepEqual(seen, ["embedding", "rerank", "extraction", "extraction"]);
assert.equal(sent, 4);
