import type {
  RAGEmbeddingFunction,
  RAGEmbeddingInput,
  RAGEmbeddingProvider,
  RAGEmbeddingProviderLike,
} from "../../types/engine";
import type { CreateRAGEmbeddingProviderOptions } from "../../types/retrieval";
import { watchEmbed, claimRAGRecorder } from "../healthLog";

const isEmbeddingProvider = (
  value: RAGEmbeddingProviderLike | undefined,
): value is RAGEmbeddingProvider =>
  typeof value === "object" &&
  value !== null &&
  typeof value.embed === "function";

export const createRAGEmbeddingProvider = (
  options: CreateRAGEmbeddingProviderOptions,
): RAGEmbeddingProvider => ({
  ...options,
  embed: watchEmbed(options),
});

export const resolveRAGEmbeddingProvider = (
  providerLike: RAGEmbeddingProviderLike | undefined,
  fallbackEmbed?: RAGEmbeddingFunction,
  defaultModel?: string,
): RAGEmbeddingProvider => {
  const provider = isEmbeddingProvider(providerLike)
    ? providerLike
    : typeof providerLike === "function"
      ? { embed: providerLike }
      : fallbackEmbed
        ? { embed: fallbackEmbed }
        : null;

  if (!provider) {
    throw new Error(
      "No RAG embedding provider is configured. Pass collection.embedding or use a store that provides embed().",
    );
  }

  const resolvedDefaultModel = provider.defaultModel ?? defaultModel;
  const embed = watchEmbed(provider);

  const resolved = (input: RAGEmbeddingInput) =>
    embed({ ...input, model: input.model ?? resolvedDefaultModel });
  claimRAGRecorder(resolved);
  return {
    cacheNamespace: provider.cacheNamespace,
    defaultModel: resolvedDefaultModel,
    dimensions: provider.dimensions,
    embed: resolved,
  };
};

export const validateRAGEmbeddingDimensions = (
  vector: number[],
  expectedDimensions: number | undefined,
  context: "query" | "chunk",
) => {
  if (
    typeof expectedDimensions === "number" &&
    vector.length !== expectedDimensions
  ) {
    throw new Error(
      `RAG ${context} embedding dimension mismatch. Expected ${expectedDimensions}, received ${vector.length}.`,
    );
  }
};
