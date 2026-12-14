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

// Let fetch negotiate the transport. Bun's explicit http2 option rejects
// HTTPS origins that only serve HTTP/1.1, including some signed object URLs.
const documentSource = (url: string) => {
  const parsed = new URL(url);
  if (
    !parsed.username &&
    !parsed.password &&
    !Array.from(parsed.searchParams.keys()).some((key) =>
      /^(?:x-amz-.+|x-goog-.+|signature|sig|token|access_token|api_key|key-pair-id)$/i.test(
        key,
      ),
    )
  )
    return url;
  return parsed.origin + parsed.pathname;
};

const readDocument = async (
  url: string,
  request: (url: string) => Promise<Response> = (target) => fetch(target),
) => {
  const source = documentSource(url);
  const failure = "Failed to fetch RAG URL " + source;
  const onFailure = (error: unknown): never => {
    // Runtime errors may include the full presigned URL, even in the cause.
    if (source === url) throw error;
    throw new Error(failure);
  };
  const response = await Promise.resolve()
    .then(() => request(url))
    .catch(onFailure);
  if (!response.ok) throw new Error(failure + ": " + response.status);
  const data = new Uint8Array(await response.arrayBuffer().catch(onFailure));
  return { response, data, source };
};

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
  fetchURL?: (url: string) => Promise<Response>,
): Promise<RAGIngestDocument> => {
  const url = input.url.trim();
  if (!url) {
    throw new Error("RAG URL is required");
  }

  const { response, data, source } = await readDocument(url, fetchURL);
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
      source: input.source ?? source,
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

      const { response, data, source } = await readDocument(url);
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
          source: urlInput.source ?? source,
          title: urlInput.title,
        },
        urlInput.extractors ?? input.extractors,
        urlInput.extractorRegistry ?? input.extractorRegistry,
      );

      return loaded.map((document) => ({
        ...document,
        metadata: mergeMetadata(
          document.metadata,
          { sourceUrl: source },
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
