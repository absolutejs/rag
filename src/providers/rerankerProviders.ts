import { createRAGReranker } from "../retrieval/reranking";
import type {
  RAGQueryResult,
  RAGRerankerInput,
  RAGRerankerProvider,
} from "../../types/engine";
import type { CrossEncoderRerankerConfig } from "../../types/providers";

import { prepareRanking } from "../rerank";

async function readRanking(response: Response, signal: AbortSignal) {
  const limit = 1024 * 1024;
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (
      signal.aborted ||
      response.status !== 200 ||
      response.redirected ||
      Number(response.headers.get("content-length")) > limit
    )
      throw Error();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0,
      body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw Error();
      body += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) throw Error();
    return JSON.parse(body + decoder.decode()) as Record<string, unknown>;
  } catch {
    cancel();
    throw Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
type HttpCrossEncoderRerankerOptions = {
  config: CrossEncoderRerankerConfig;
  providerName: string;
  fallbackModel: string;
  endpoint: string;
  buildBody: (params: {
    model: string;
    query: string;
    documents: string[];
    topN: number;
  }) => Record<string, unknown>;
};

const createHttpCrossEncoderReranker = (
  options: HttpCrossEncoderRerankerOptions,
): RAGRerankerProvider => {
  const fetchImpl = options.config.fetch ?? fetch;
  const defaultModel = options.config.defaultModel ?? options.fallbackModel;

  const target = new URL(options.endpoint);
  if (
    target.protocol !== "https:" ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  )
    throw Error("Reranking requires a trusted HTTPS endpoint");
  const headers = new Headers(options.config.headers);
  headers.set("authorization", "Bearer " + options.config.apiKey);
  headers.set("content-type", "application/json");
  const timeout = options.config.timeoutMs ?? 30000;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000)
    throw Error("Invalid rerank timeout");
  return createRAGReranker({
    defaultModel,
    providerName: options.providerName,
    rerank: async (input: RAGRerankerInput): Promise<RAGQueryResult[]> => {
      const {
        query,
        model = defaultModel,
        documents,
        topN,
        rank,
      } = prepareRanking(input);
      if (!topN) return [];
      if (typeof model !== "string" || !model.trim() || model.length > 256)
        throw Error("Invalid rerank model");
      const body = JSON.stringify(
        options.buildBody({ documents, model, query, topN }),
      );
      if (Buffer.byteLength(body) > 4194304)
        throw Error("Rerank body too large");
      const controller = new AbortController();
      const { signal } = controller;
      let status = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Error());
        }, timeout);
      });
      try {
        return await Promise.race([
          deadline,
          (async () => {
            const response = await fetchImpl(target.href, {
              body,
              headers: new Headers(headers),
              method: "POST",
              redirect: "error",
              signal,
            });
            if (
              Number.isInteger(response.status) &&
              response.status >= 400 &&
              response.status <= 599
            )
              status = response.status;
            const payload = await readRanking(response, signal);
            if (
              (payload.model !== undefined && payload.model !== model) ||
              payload.error != null
            )
              throw Error();
            return rank(
              options.providerName === "voyage"
                ? payload.data
                : payload.results,
            );
          })(),
        ]);
      } catch {
        throw Error(
          options.providerName +
            " rerank failed" +
            (status ? ": HTTP " + status : ""),
        );
      } finally {
        clearTimeout(timer);
      }
    },
  });
};

export const createCohereRAGReranker = (
  config: CrossEncoderRerankerConfig,
): RAGRerankerProvider =>
  createHttpCrossEncoderReranker({
    buildBody: ({ model, query, documents, topN }) => ({
      documents,
      model,
      query,
      top_n: topN,
    }),
    config,
    endpoint: `${config.baseUrl ?? "https://api.cohere.com"}/v2/rerank`,
    fallbackModel: "rerank-v3.5",
    providerName: "cohere",
  });

export const createVoyageRAGReranker = (
  config: CrossEncoderRerankerConfig,
): RAGRerankerProvider =>
  createHttpCrossEncoderReranker({
    buildBody: ({ model, query, documents, topN }) => ({
      documents,
      model,
      query,
      top_k: topN,
      truncation: false,
      return_documents: false,
    }),
    config,
    endpoint: `${config.baseUrl ?? "https://api.voyageai.com"}/v1/rerank`,
    fallbackModel: "rerank-2",
    providerName: "voyage",
  });

export const createJinaRAGReranker = (
  config: CrossEncoderRerankerConfig,
): RAGRerankerProvider =>
  createHttpCrossEncoderReranker({
    buildBody: ({ model, query, documents, topN }) => ({
      documents,
      model,
      query,
      top_n: topN,
    }),
    config,
    endpoint: `${config.baseUrl ?? "https://api.jina.ai"}/v1/rerank`,
    fallbackModel: "jina-reranker-v2-base-multilingual",
    providerName: "jina",
  });
