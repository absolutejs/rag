import {
  type RAGChunkingOptions,
  type RAGDocumentChunk,
  type RAGIngestDocument,
  type RAGPreparedDocument,
  type RAGChunkingRegistryLike,
  type RAGDirectoryIngestInput,
  type RAGDocumentFileInput,
  type RAGDocumentIngestInput,
  type RAGDocumentUploadIngestInput,
  type RAGDocumentUploadInput,
  type RAGDocumentUrlIngestInput,
  type RAGDocumentUrlInput,
  type RAGFileExtractor,
  type RAGFileExtractorRegistryLike,
} from "../../types/engine";
import {
  mergeMetadata,
  prepareRAGDocument,
  prepareRAGDocuments,
} from "./prepare";
import {
  decodeUploadContent,
  inferFormatFromContentType,
  inferFormatFromUrl,
  parseMaildirMetadata,
  reconcileLoadedEmailThreads,
} from "@absolutejs/documents/helpers";
import {
  extractRAGFileDocuments,
  getFirstExtractedDocument,
  loadExtractedDocuments,
} from "./extraction";
import { readFile, readdir } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";

// Opportunistic HTTP/2 multiplexing for outbound HTTPS (Bun 1.3.14+).
// URL-source ingestion may receive a batch of same-origin URLs;
// multiplexing eliminates per-request handshake. The `protocol` option
// lands in @types/bun 1.3.14; widen locally for now. Hard-skip on
// non-HTTPS — Bun's h2 client throws HTTP2Unsupported on h2c.
type H2Init = RequestInit & { protocol?: "http2" };

const h2IfHttps = (url: string): H2Init =>
  url.startsWith("https://") ? { protocol: "http2" } : {};

export const loadRAGDocumentFile = async (
  input: RAGDocumentFileInput,
): Promise<RAGIngestDocument> => {
  const data = await readFile(input.path);
  const documents = await extractRAGFileDocuments(
    {
      chunking: input.chunking,
      contentType: input.contentType,
      data,
      extractorRegistry: input.extractorRegistry,
      format: input.format,
      metadata: input.metadata,
      path: input.path,
      source: input.source,
      title: input.title,
    },
    input.extractors,
    input.extractorRegistry,
  );

  return getFirstExtractedDocument(documents, "for file input");
};

export const loadRAGDocumentFromURL = async (
  input: RAGDocumentUrlInput,
  fetchURL: (url: string) => Promise<Response> = (url) =>
    fetch(url, h2IfHttps(url)),
): Promise<RAGIngestDocument> => {
  const url = input.url.trim();
  if (!url) {
    throw new Error("RAG URL is required");
  }

  const response = await fetchURL(url);
  if (!response.ok) {
    throw new Error(
      `Failed to fetch RAG URL ${url}: ${response.status} ${response.statusText}`,
    );
  }

  const data = new Uint8Array(await response.arrayBuffer());
  const documents = await extractRAGFileDocuments(
    {
      chunking: input.chunking,
      contentType:
        input.contentType ?? response.headers.get("content-type") ?? undefined,
      data,
      extractorRegistry: input.extractorRegistry,
      format:
        input.format ??
        inferFormatFromContentType(
          input.contentType ?? response.headers.get("content-type"),
        ) ??
        inferFormatFromUrl(url),
      metadata: input.metadata,
      name: basename(new URL(url).pathname),
      source: input.source ?? url,
      title: input.title,
    },
    input.extractors,
    input.extractorRegistry,
  );

  return getFirstExtractedDocument(documents, "for URL input");
};

export const loadRAGDocumentsFromUploads = async (
  input: RAGDocumentUploadIngestInput,
) => {
  const documents = await Promise.all(
    input.uploads.map(async (upload) => {
      const loaded = await loadExtractedDocuments(
        {
          chunking: upload.chunking,
          contentType: upload.contentType,
          data: decodeUploadContent(upload),
          extractorRegistry: input.extractorRegistry,
          format: upload.format,
          metadata: upload.metadata,
          name: upload.name,
          source: upload.source ?? upload.name,
          title: upload.title,
        },
        input.extractors,
        input.extractorRegistry,
      );

      return loaded.map((document) => ({
        ...document,
        metadata: mergeMetadata(
          document.metadata,
          { uploadFile: upload.name },
          input.baseMetadata,
        ),
      }));
    }),
  );

  return {
    defaultChunking: input.defaultChunking,
    chunkingRegistry: input.chunkingRegistry,
    documents: reconcileLoadedEmailThreads<RAGIngestDocument>(documents.flat()),
  };
};

export const loadRAGDocumentsFromURLs = async (
  input: RAGDocumentUrlIngestInput,
) => {
  const documents = await Promise.all(
    input.urls.map(async (urlInput) => {
      const url = urlInput.url.trim();
      if (!url) {
        throw new Error("RAG URL is required");
      }

      const response = await fetch(url, h2IfHttps(url));
      if (!response.ok) {
        throw new Error(
          `Failed to fetch RAG URL ${url}: ${response.status} ${response.statusText}`,
        );
      }

      const data = new Uint8Array(await response.arrayBuffer());
      const loaded = await loadExtractedDocuments(
        {
          chunking: urlInput.chunking,
          contentType:
            urlInput.contentType ??
            response.headers.get("content-type") ??
            undefined,
          data,
          extractorRegistry:
            urlInput.extractorRegistry ?? input.extractorRegistry,
          format:
            urlInput.format ??
            inferFormatFromContentType(
              urlInput.contentType ?? response.headers.get("content-type"),
            ) ??
            inferFormatFromUrl(url),
          metadata: urlInput.metadata,
          name: basename(new URL(url).pathname),
          source: urlInput.source ?? url,
          title: urlInput.title,
        },
        urlInput.extractors ?? input.extractors,
        urlInput.extractorRegistry ?? input.extractorRegistry,
      );

      return loaded.map((document) => ({
        ...document,
        metadata: mergeMetadata(
          document.metadata,
          { sourceUrl: urlInput.url },
          input.baseMetadata,
        ),
      }));
    }),
  );

  return {
    defaultChunking: input.defaultChunking,
    chunkingRegistry: input.chunkingRegistry,
    documents: reconcileLoadedEmailThreads<RAGIngestDocument>(documents.flat()),
  };
};

export const loadRAGDocumentUpload = async (
  input: RAGDocumentUploadInput & {
    extractors?: RAGFileExtractor[];
    extractorRegistry?: RAGFileExtractorRegistryLike;
  },
): Promise<RAGIngestDocument> => {
  const documents = await extractRAGFileDocuments(
    {
      chunking: input.chunking,
      contentType: input.contentType,
      data: decodeUploadContent(input),
      extractorRegistry: input.extractorRegistry,
      format: input.format,
      metadata: input.metadata,
      name: input.name,
      source: input.source ?? input.name,
      title: input.title,
    },
    input.extractors,
    input.extractorRegistry,
  );

  return getFirstExtractedDocument(documents, "for upload input");
};

export const prepareRAGDocumentFile = async (
  input: RAGDocumentFileInput,
  defaultChunking?: RAGChunkingOptions,
  chunkingRegistry?: RAGChunkingRegistryLike,
): Promise<RAGPreparedDocument> =>
  prepareRAGDocument(
    await loadRAGDocumentFile(input),
    defaultChunking,
    chunkingRegistry,
  );

const DEFAULT_DIRECTORY_EXTENSIONS = [
  ".txt",
  ".md",
  ".mdx",
  ".html",
  ".htm",
  ".json",
  ".csv",
  ".xml",
  ".yaml",
  ".yml",
  ".pdf",
  ".eml",
  ".emlx",
  ".mbox",
  ".mbx",
];

const collectDirectoryFiles = async (
  directory: string,
  recursive: boolean,
  includeExtensions: Set<string> | null,
) => {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  const collectNestedDirectoryFiles = (fullPath: string) =>
    collectDirectoryFiles(fullPath, recursive, includeExtensions);
  const shouldIncludeDirectoryFile = (
    entryName: string,
    sourcePath?: string,
  ) => {
    if (includeExtensions === null) {
      return true;
    }

    const extension = extname(entryName).toLowerCase();
    if (parseMaildirMetadata(sourcePath ?? entryName)) {
      return true;
    }

    return includeExtensions.has(extension);
  };
  const appendNestedDirectoryFiles = async (fullPath: string) => {
    if (!recursive) {
      return;
    }

    files.push(...(await collectNestedDirectoryFiles(fullPath)));
  };
  const processDirectoryEntry = async (
    entry: (typeof entries)[number],
    fullPath: string,
  ) => {
    if (entry.isDirectory()) {
      await appendNestedDirectoryFiles(fullPath);

      return true;
    }

    if (!entry.isFile()) {
      return true;
    }

    if (!shouldIncludeDirectoryFile(entry.name, fullPath)) {
      return true;
    }

    files.push(fullPath);

    return true;
  };

  await Promise.all(
    entries.map(async (entry) => {
      const fullPath = join(directory, entry.name);
      await processDirectoryEntry(entry, fullPath);
    }),
  );

  return files.sort();
};

export const buildRAGUpsertInputFromDirectory = async (
  input: RAGDirectoryIngestInput,
): Promise<{ chunks: RAGDocumentChunk[] }> =>
  buildRAGUpsertInputFromDocuments(await loadRAGDocumentsFromDirectory(input));

export const buildRAGUpsertInputFromDocuments = (
  input: RAGDocumentIngestInput,
): { chunks: RAGDocumentChunk[] } => ({
  chunks: prepareRAGDocuments(input).flatMap((document) => document.chunks),
});

export const buildRAGUpsertInputFromUploads = async (
  input: RAGDocumentUploadIngestInput,
): Promise<{ chunks: RAGDocumentChunk[] }> => ({
  chunks: prepareRAGDocuments(await loadRAGDocumentsFromUploads(input)).flatMap(
    (document) => document.chunks,
  ),
});

export const loadRAGDocumentsFromDirectory = async (
  input: RAGDirectoryIngestInput,
) => {
  const root = resolve(input.directory);
  const includeExtensions =
    input.includeExtensions === undefined &&
    (input.extractors?.length || input.extractorRegistry)
      ? null
      : new Set(
          (input.includeExtensions ?? DEFAULT_DIRECTORY_EXTENSIONS).map(
            (entry) =>
              entry.startsWith(".")
                ? entry.toLowerCase()
                : `.${entry.toLowerCase()}`,
          ),
        );
  const files = await collectDirectoryFiles(
    root,
    input.recursive !== false,
    includeExtensions,
  );

  const documents = await Promise.all(
    files.map(async (path) => {
      const source = relative(root, path).replace(/\\/g, "/");
      const data = await readFile(path);
      const loaded = await loadExtractedDocuments(
        {
          chunking: input.defaultChunking,
          data,
          extractorRegistry: input.extractorRegistry,
          metadata: {
            fileName: basename(path),
            relativePath: source,
          },
          path,
          source,
        },
        input.extractors,
        input.extractorRegistry,
      );

      return loaded.map((document) => ({
        ...document,
        metadata: mergeMetadata(
          document.metadata,
          undefined,
          input.baseMetadata,
        ),
      }));
    }),
  );

  return {
    defaultChunking: input.defaultChunking,
    chunkingRegistry: input.chunkingRegistry,
    documents: reconcileLoadedEmailThreads<RAGIngestDocument>(documents.flat()),
  };
};

export const prepareRAGDirectoryDocuments = async (
  input: RAGDirectoryIngestInput,
): Promise<RAGPreparedDocument[]> =>
  prepareRAGDocuments(await loadRAGDocumentsFromDirectory(input));
