import { spendCall } from "@absolutejs/billing/spend";
/* Reading files is @absolutejs/documents' job. rag adds one thing: each
 * document keeps its chunking settings, an extractor's own or else the
 * input's, which documents doesn't know about. */
import {
  extractDocuments,
  getFirstExtractedDocument as firstDocument,
} from "@absolutejs/documents/helpers";
import type {
  RAGArchiveExpander,
  RAGChunkingOptions,
  RAGFileExtractionInput,
  RAGFileExtractor,
  RAGFileExtractorRegistryInput,
  RAGFileExtractorRegistryLike,
  RAGIngestDocument,
  RAGMediaTranscriber,
  RAGOCRProvider,
} from "../../types/engine";
import { watchRAG } from "../healthLog";

const ownChunking = (document: object): RAGChunkingOptions | undefined => {
  const chunking: unknown = Reflect.get(document, "chunking");

  return chunking && typeof chunking === "object" ? chunking : undefined;
};

export const extractRAGFileDocuments = async (
  input: RAGFileExtractionInput,
  extractors?: RAGFileExtractor[],
  registry?: RAGFileExtractorRegistryLike,
): Promise<RAGIngestDocument[]> =>
  (await extractDocuments(input, extractors, registry)).map((document) => ({
    ...document,
    chunking: ownChunking(document) ?? input.chunking,
  }));

export const loadExtractedDocuments = extractRAGFileDocuments;

export const getFirstExtractedDocument = (
  documents: RAGIngestDocument[],
  label: string,
): RAGIngestDocument => firstDocument(documents, label);

/* Typed helpers for writing your own pieces against rag's types (whose
 * inputs carry chunking). */
export const createRAGArchiveExpander = (expander: RAGArchiveExpander) =>
  expander;
export const createRAGFileExtractor = (extractor: RAGFileExtractor) =>
  extractor;
export const createRAGFileExtractorRegistry = (
  registry: RAGFileExtractorRegistryLike,
) => registry;
export const createRAGMediaTranscriber = (
  transcriber: RAGMediaTranscriber,
): RAGMediaTranscriber => ({
  ...transcriber,
  name: transcriber.name,
  transcribe: (input) =>
    watchRAG("extraction", `${transcriber.name}:transcribe`, () =>
      spendCall(
        { kind: "extraction", route: transcriber.name + "/transcribe", input },
        async () => transcriber.transcribe(input),
      ),
    ),
});
export const createRAGOCRProvider = (
  provider: RAGOCRProvider,
): RAGOCRProvider => ({
  ...provider,
  extractText: (input) =>
    watchRAG("extraction", `${provider.name}:ocr`, () =>
      spendCall(
        { kind: "extraction", route: provider.name + "/extractText", input },
        async () => provider.extractText(input),
      ),
    ),
  name: provider.name,
});
export type { RAGFileExtractorRegistryInput };

// The gateway owns the run. Do not reserve the same page in a second spendCall.
export function createManagedRAGPDFExtractor<G>(options: {
  gateway: {
    extract(
      grant: G,
      input: { data: Uint8Array },
    ): Promise<{ text: string; pages: number }>;
  };
  authorize: (sha256: string) => Promise<G>;
}): RAGFileExtractor {
  return {
    name: "managed-pdf",
    supports: (input) =>
      input.contentType === "application/pdf" ||
      (!input.contentType && /\.pdf$/i.test(input.name ?? input.path ?? "")),
    async extract(input) {
      if (!input.data.byteLength || input.data.byteLength > 16 * 1024 * 1024)
        throw Error("Invalid managed PDF size");
      const data = new Uint8Array(input.data);
      const grant = await options.authorize(
        new Bun.CryptoHasher("sha256").update(data).digest("hex"),
      );
      const { text, pages } = await options.gateway.extract(grant, { data });
      return {
        text,
        source: input.source,
        title: input.name,
        metadata: { ...input.metadata, pages },
        extractor: "managed-pdf",
      };
    },
  };
}
