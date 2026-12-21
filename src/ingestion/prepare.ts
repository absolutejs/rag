import {
  type RAGChunkingOptions,
  type RAGChunkingRegistryLike,
  type RAGContentFormat,
  type RAGDocumentChunk,
  type RAGDocumentIngestInput,
  type RAGDocumentUrlIngestInput,
  type RAGIngestDocument,
  type RAGPreparedDocument,
} from "../../types/engine";
import { RAG_CHUNK_ID_PAD_LENGTH } from "../internal/constants";
import {
  createChunkEntries,
  resolveChunkingOptions,
  resolveChunkingProfileOverrides,
} from "./chunking";
import { loadRAGDocumentsFromURLs } from "./loaders";
import { stripMarkdown } from "./structure/markdown";
import {
  documentIdentity,
  normalizeWhitespace,
  slugify,
  stripHtml,
  stripHtmlTags,
} from "@absolutejs/documents/helpers";
import { join } from "node:path";

export const inferFormat = (document: RAGIngestDocument) => {
  if (document.format) {
    return document.format;
  }

  const source = document.source?.toLowerCase() ?? "";
  if (source.endsWith(".jsonl") || source.endsWith(".ndjson")) {
    return "jsonl";
  }
  if (source.endsWith(".xml")) {
    return "xml";
  }
  if (source.endsWith(".yaml") || source.endsWith(".yml")) {
    return "yaml";
  }
  if (source.endsWith(".csv")) {
    return "csv";
  }
  if (source.endsWith(".tsv")) {
    return "tsv";
  }
  if (source.endsWith(".md") || source.endsWith(".mdx")) {
    return "markdown";
  }
  if (source.endsWith(".html") || source.endsWith(".htm")) {
    return "html";
  }

  return "text";
};

export const normalizeDocumentText = (
  text: string,
  format: RAGContentFormat,
) => {
  switch (format) {
    case "html":
      return stripHtml(text);
    case "xml":
      return normalizeWhitespace(stripHtmlTags(text));
    case "jsonl":
    case "tsv":
    case "csv":
    case "yaml":
      return normalizeWhitespace(
        text
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
          .join("\n\n"),
      );
    case "markdown":
      return stripMarkdown(text);
    case "text":
    default:
      return normalizeWhitespace(text);
  }
};

export const prepareRAGDocument = (
  document: RAGIngestDocument,
  defaultChunking?: RAGChunkingOptions,
  chunkingRegistry?: RAGChunkingRegistryLike,
): RAGPreparedDocument => {
  const format = inferFormat(document);
  const normalizedText = normalizeDocumentText(document.text, format);
  const chunkingProfileOverrides = resolveChunkingProfileOverrides({
    defaults: defaultChunking,
    document,
    format,
    normalizedText,
    registry: chunkingRegistry,
  });
  const chunking = resolveChunkingOptions(
    document,
    defaultChunking,
    chunkingRegistry,
    format,
    normalizedText,
  );
  const documentId =
    document.id?.trim() ||
    documentIdentity(
      document.source || document.title || normalizedText,
      typeof document.metadata?.pageNumber === "number"
        ? document.metadata.pageNumber
        : undefined,
      typeof document.metadata?.regionNumber === "number"
        ? document.metadata.regionNumber
        : undefined,
    );
  const title =
    document.title?.trim() ||
    document.id?.trim() ||
    slugify(document.source || normalizedText);
  let sourceExtension = "txt";
  if (format === "markdown") {
    sourceExtension = "md";
  } else if (format === "html") {
    sourceExtension = "html";
  }

  const source = document.source?.trim() || `${documentId}.${sourceExtension}`;
  const corpusKey =
    document.corpusKey?.trim() ||
    (typeof document.metadata?.corpusKey === "string"
      ? document.metadata.corpusKey.trim()
      : undefined) ||
    undefined;
  const metadata: RAGPreparedDocument["metadata"] = {
    ...(document.metadata ?? {}),
    ...(corpusKey ? { corpusKey } : {}),
    documentId,
    ...(chunkingProfileOverrides?.name
      ? { chunkingProfile: chunkingProfileOverrides.name }
      : {}),
    format,
    source,
    title,
  };
  const chunkEntries = createChunkEntries(
    document,
    format,
    normalizedText,
    chunking,
  );
  const chunks: RAGDocumentChunk[] = chunkEntries.map((entry, index) => {
    const sectionPath = Array.isArray(entry.sectionPath)
      ? entry.sectionPath.filter(
          (value) => typeof value === "string" && value.length > 0,
        )
      : undefined;
    const sectionTitle =
      typeof entry.sectionTitle === "string" && entry.sectionTitle.length > 0
        ? entry.sectionTitle
        : sectionPath?.at(-1);
    const chunkTitle =
      sectionTitle && sectionTitle !== title
        ? `${title} · ${sectionTitle}`
        : title;
    const sectionChunkId =
      sectionPath && sectionPath.length > 0
        ? `${documentId}:section:${slugify(sectionPath.join(" "))}`
        : undefined;
    const sectionSiblingIndexes =
      sectionChunkId === undefined
        ? [index]
        : chunkEntries.reduce<number[]>(
            (indexes, candidate, candidateIndex) => {
              const candidatePath = Array.isArray(candidate.sectionPath)
                ? candidate.sectionPath.filter(
                    (value) => typeof value === "string" && value.length > 0,
                  )
                : undefined;
              const candidateSectionId =
                candidatePath && candidatePath.length > 0
                  ? `${documentId}:section:${slugify(candidatePath.join(" "))}`
                  : undefined;
              if (candidateSectionId === sectionChunkId) {
                indexes.push(candidateIndex);
              }
              return indexes;
            },
            [],
          );
    const sectionChunkIndex = sectionSiblingIndexes.indexOf(index);
    const previousChunkId =
      index > 0
        ? `${documentId}:${String(index).padStart(RAG_CHUNK_ID_PAD_LENGTH, "0")}`
        : undefined;
    const nextChunkId =
      index + 1 < chunkEntries.length
        ? `${documentId}:${String(index + 2).padStart(RAG_CHUNK_ID_PAD_LENGTH, "0")}`
        : undefined;

    return {
      chunkId: `${documentId}:${String(index + 1).padStart(RAG_CHUNK_ID_PAD_LENGTH, "0")}`,
      ...(corpusKey ? { corpusKey } : {}),
      metadata: {
        ...metadata,
        chunkCount: chunkEntries.length,
        chunkIndex: index,
        ...(sectionTitle ? { sectionTitle } : {}),
        ...(sectionPath && sectionPath.length > 0 ? { sectionPath } : {}),
        ...(typeof entry.sectionDepth === "number"
          ? { sectionDepth: entry.sectionDepth }
          : {}),
        ...(Array.isArray(entry.sectionFamilyPath) &&
        entry.sectionFamilyPath.length > 0
          ? { sectionFamilyPath: entry.sectionFamilyPath }
          : {}),
        ...(Array.isArray(entry.sectionOrdinalPath) &&
        entry.sectionOrdinalPath.length > 0
          ? { sectionOrdinalPath: entry.sectionOrdinalPath }
          : {}),
        ...(typeof entry.sectionSiblingFamilyKey === "string"
          ? { sectionSiblingFamilyKey: entry.sectionSiblingFamilyKey }
          : {}),
        ...(typeof entry.sectionSiblingOrdinal === "number"
          ? { sectionSiblingOrdinal: entry.sectionSiblingOrdinal }
          : {}),
        ...(Array.isArray(entry.spreadsheetHeaders) &&
        entry.spreadsheetHeaders.length > 0
          ? { spreadsheetHeaders: entry.spreadsheetHeaders }
          : {}),
        ...(typeof entry.spreadsheetColumnStart === "string"
          ? { spreadsheetColumnStart: entry.spreadsheetColumnStart }
          : {}),
        ...(typeof entry.spreadsheetColumnEnd === "string"
          ? { spreadsheetColumnEnd: entry.spreadsheetColumnEnd }
          : {}),
        ...(typeof entry.spreadsheetTableIndex === "number"
          ? { spreadsheetTableIndex: entry.spreadsheetTableIndex }
          : {}),
        ...(typeof entry.spreadsheetTableCount === "number"
          ? { spreadsheetTableCount: entry.spreadsheetTableCount }
          : {}),
        ...(typeof entry.spreadsheetRowStart === "number"
          ? { spreadsheetRowStart: entry.spreadsheetRowStart }
          : {}),
        ...(typeof entry.spreadsheetRowEnd === "number"
          ? { spreadsheetRowEnd: entry.spreadsheetRowEnd }
          : {}),
        ...(typeof entry.pageNumber === "number"
          ? { pageNumber: entry.pageNumber }
          : {}),
        ...(typeof entry.officeBlockNumber === "number"
          ? { officeBlockNumber: entry.officeBlockNumber }
          : {}),
        ...(entry.officeBlockKind
          ? { officeBlockKind: entry.officeBlockKind }
          : {}),
        ...(Array.isArray(entry.officeFamilyPath) &&
        entry.officeFamilyPath.length > 0
          ? { officeFamilyPath: entry.officeFamilyPath }
          : {}),
        ...(Array.isArray(entry.officeOrdinalPath) &&
        entry.officeOrdinalPath.length > 0
          ? { officeOrdinalPath: entry.officeOrdinalPath }
          : {}),
        ...(typeof entry.officeSiblingFamilyKey === "string"
          ? { officeSiblingFamilyKey: entry.officeSiblingFamilyKey }
          : {}),
        ...(typeof entry.officeSiblingOrdinal === "number"
          ? { officeSiblingOrdinal: entry.officeSiblingOrdinal }
          : {}),
        ...(typeof entry.officeListContextText === "string"
          ? { officeListContextText: entry.officeListContextText }
          : {}),
        ...(typeof entry.officeListGroupItemCount === "number"
          ? {
              officeListGroupItemCount: entry.officeListGroupItemCount,
            }
          : {}),
        ...(typeof entry.officeListLevel === "number"
          ? { officeListLevel: entry.officeListLevel }
          : {}),
        ...(Array.isArray(entry.officeListLevels) &&
        entry.officeListLevels.length > 0
          ? { officeListLevels: entry.officeListLevels }
          : {}),
        ...(typeof entry.officeTableBodyRowCount === "number"
          ? { officeTableBodyRowCount: entry.officeTableBodyRowCount }
          : {}),
        ...(typeof entry.officeTableBodyRowEnd === "number"
          ? { officeTableBodyRowEnd: entry.officeTableBodyRowEnd }
          : {}),
        ...(typeof entry.officeTableBodyRowStart === "number"
          ? { officeTableBodyRowStart: entry.officeTableBodyRowStart }
          : {}),
        ...(entry.officeTableChunkKind
          ? { officeTableChunkKind: entry.officeTableChunkKind }
          : {}),
        ...(typeof entry.officeTableColumnCount === "number"
          ? { officeTableColumnCount: entry.officeTableColumnCount }
          : {}),
        ...(typeof entry.officeTableContextText === "string"
          ? { officeTableContextText: entry.officeTableContextText }
          : {}),
        ...(typeof entry.officeTableFollowUpText === "string"
          ? { officeTableFollowUpText: entry.officeTableFollowUpText }
          : {}),
        ...(typeof entry.officeTableHeaderText === "string"
          ? { officeTableHeaderText: entry.officeTableHeaderText }
          : {}),
        ...(Array.isArray(entry.officeTableHeaders) &&
        entry.officeTableHeaders.length > 0
          ? { officeTableHeaders: entry.officeTableHeaders }
          : {}),
        ...(typeof entry.officeTableRowCount === "number"
          ? { officeTableRowCount: entry.officeTableRowCount }
          : {}),
        ...(typeof entry.officeTableSignature === "string"
          ? { officeTableSignature: entry.officeTableSignature }
          : {}),
        ...(typeof entry.pdfBlockNumber === "number"
          ? { pdfBlockNumber: entry.pdfBlockNumber }
          : {}),
        ...(typeof entry.pdfFigureCaptionBlockNumber === "number"
          ? {
              pdfFigureCaptionBlockNumber: entry.pdfFigureCaptionBlockNumber,
            }
          : {}),
        ...(typeof entry.pdfFigureLabel === "string"
          ? { pdfFigureLabel: entry.pdfFigureLabel }
          : {}),
        ...(entry.pdfSemanticRole
          ? { pdfSemanticRole: entry.pdfSemanticRole }
          : {}),
        ...(typeof entry.pdfTableBodyRowEnd === "number"
          ? { pdfTableBodyRowEnd: entry.pdfTableBodyRowEnd }
          : {}),
        ...(typeof entry.pdfTableBodyRowCount === "number"
          ? { pdfTableBodyRowCount: entry.pdfTableBodyRowCount }
          : {}),
        ...(typeof entry.pdfTableBodyRowStart === "number"
          ? { pdfTableBodyRowStart: entry.pdfTableBodyRowStart }
          : {}),
        ...(entry.pdfTableChunkKind
          ? { pdfTableChunkKind: entry.pdfTableChunkKind }
          : {}),
        ...(typeof entry.pdfTableColumnCount === "number"
          ? { pdfTableColumnCount: entry.pdfTableColumnCount }
          : {}),
        ...(typeof entry.pdfTableHeaderText === "string"
          ? { pdfTableHeaderText: entry.pdfTableHeaderText }
          : {}),
        ...(Array.isArray(entry.pdfTableHeaders) &&
        entry.pdfTableHeaders.length > 0
          ? { pdfTableHeaders: entry.pdfTableHeaders }
          : {}),
        ...(typeof entry.pdfTableRowCount === "number"
          ? { pdfTableRowCount: entry.pdfTableRowCount }
          : {}),
        ...(typeof entry.pdfTableSignature === "string"
          ? { pdfTableSignature: entry.pdfTableSignature }
          : {}),
        ...(entry.pdfTextKind ? { pdfTextKind: entry.pdfTextKind } : {}),
        ...(entry.emailSectionKind
          ? { emailSectionKind: entry.emailSectionKind }
          : {}),
        ...(Array.isArray(entry.emailForwardedBccAddresses) &&
        entry.emailForwardedBccAddresses.length > 0
          ? {
              emailForwardedBccAddresses: entry.emailForwardedBccAddresses,
            }
          : {}),
        ...(Array.isArray(entry.emailForwardedCcAddresses) &&
        entry.emailForwardedCcAddresses.length > 0
          ? {
              emailForwardedCcAddresses: entry.emailForwardedCcAddresses,
            }
          : {}),
        ...(typeof entry.emailForwardedDate === "string"
          ? { emailForwardedDate: entry.emailForwardedDate }
          : {}),
        ...(typeof entry.emailForwardedFromAddress === "string"
          ? {
              emailForwardedFromAddress: entry.emailForwardedFromAddress,
            }
          : {}),
        ...(typeof entry.emailForwardedFromDisplayName === "string"
          ? {
              emailForwardedFromDisplayName:
                entry.emailForwardedFromDisplayName,
            }
          : {}),
        ...(typeof entry.emailForwardedChainCount === "number"
          ? {
              emailForwardedChainCount: entry.emailForwardedChainCount,
            }
          : {}),
        ...(typeof entry.emailForwardedOrdinal === "number"
          ? { emailForwardedOrdinal: entry.emailForwardedOrdinal }
          : {}),
        ...(typeof entry.emailQuotedDepth === "number"
          ? { emailQuotedDepth: entry.emailQuotedDepth }
          : {}),
        ...(entry.emailForwardedHeaderFields
          ? {
              emailForwardedHeaderFields: entry.emailForwardedHeaderFields,
            }
          : {}),
        ...(Array.isArray(entry.emailForwardedParticipantAddresses) &&
        entry.emailForwardedParticipantAddresses.length > 0
          ? {
              emailForwardedParticipantAddresses:
                entry.emailForwardedParticipantAddresses,
            }
          : {}),
        ...(Array.isArray(entry.emailForwardedReplyToAddresses) &&
        entry.emailForwardedReplyToAddresses.length > 0
          ? {
              emailForwardedReplyToAddresses:
                entry.emailForwardedReplyToAddresses,
            }
          : {}),
        ...(typeof entry.emailForwardedSubject === "string"
          ? { emailForwardedSubject: entry.emailForwardedSubject }
          : {}),
        ...(typeof entry.emailForwardedTimestamp === "string"
          ? { emailForwardedTimestamp: entry.emailForwardedTimestamp }
          : {}),
        ...(Array.isArray(entry.emailForwardedToAddresses) &&
        entry.emailForwardedToAddresses.length > 0
          ? {
              emailForwardedToAddresses: entry.emailForwardedToAddresses,
            }
          : {}),
        ...(entry.sectionKind ? { sectionKind: entry.sectionKind } : {}),
        ...(entry.sourceAwareChunkReason
          ? { sourceAwareChunkReason: entry.sourceAwareChunkReason }
          : {}),
        ...(sectionChunkId ? { sectionChunkId } : {}),
        ...(sectionChunkId && sectionChunkIndex >= 0
          ? {
              sectionChunkCount: sectionSiblingIndexes.length,
              sectionChunkIndex,
            }
          : {}),
        ...(previousChunkId ? { previousChunkId } : {}),
        ...(nextChunkId ? { nextChunkId } : {}),
      },
      source,
      text: entry.text,
      title: chunkTitle,
    };
  });

  return {
    ...(corpusKey ? { corpusKey } : {}),
    chunks,
    documentId,
    format,
    metadata,
    normalizedText,
    source,
    title,
  };
};

export const prepareRAGDocuments = (input: RAGDocumentIngestInput) =>
  input.documents.map((document) =>
    prepareRAGDocument(document, input.defaultChunking, input.chunkingRegistry),
  );

export const mergeMetadata = (
  inputMetadata: Record<string, unknown> | undefined,
  extraMetadata: Record<string, unknown> | undefined,
  baseMetadata: Record<string, unknown> | undefined,
) => ({
  ...(baseMetadata ?? {}),
  ...(inputMetadata ?? {}),
  ...(extraMetadata ?? {}),
});

export const buildRAGUpsertInputFromURLs = async (
  input: RAGDocumentUrlIngestInput,
  loader: import("./documentLoader").RAGDocumentURLLoader,
) => ({
  chunks: prepareRAGDocuments(await loadRAGDocumentsFromURLs(input,loader)).flatMap(
    (document) => document.chunks,
  ),
});
