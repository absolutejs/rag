import { expect, test } from "bun:test";
import { resolveRAGEmbeddingProvider } from "../src/retrieval/embedding";
test("gateway adapter cannot be swapped after resolution", async () => {
  const embed = async () => [1];
  Object.defineProperty(
    embed,
    Symbol.for("@absolutejs/rag/embedding-adapter/1"),
    { value: true },
  );
  const provider = { embed };
  const resolved = resolveRAGEmbeddingProvider(provider);
  provider.embed = async () => [2];
  expect(await resolved.embed({ text: "test" })).toEqual([1]);
});
