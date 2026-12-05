/* Web reading lives in @absolutejs/search. rag keeps its names and adds the
 * one thing search leaves to the host: reading PDFs and other documents a URL
 * returns, through rag's own document loader. */
import {
  readWebpage,
  readWebsite,
  type ReadWebpageOptions,
  type WebDocumentReader,
} from "@absolutejs/search/web";
import {
  loadRAGDocumentUpload,
  prepareRAGDocument,
} from "../ingestion/ingestion";

export {
  createWebpageReaderClient,
  createWebsiteReaderClient,
  extractWebpage,
  fetchPublicWebResource,
  isPublicWebAddress,
  isWebReadError,
  mapWebsite,
  parseWebsiteServiceResult,
  readWebpage,
  readWebsite,
  validatePublicWebUrl,
  WebReadError,
  webReadDiagnostics,
  webReadFailureDetails,
  webTransportFailure,
} from "@absolutejs/search/web";
export type {
  ExtractWebpageOptions,
  ExtractWebpageResult,
  MapWebsiteOptions,
  MapWebsiteResult,
  ReadWebpageOptions,
  WebDocumentReader,
  WebEvidence,
  WebExtractor,
  WebFetchOptions,
  WebFetchResult,
  WebImage,
  WebLink,
  WebMedia,
  WebReadAttempt,
  WebReadDiagnostics,
  WebReadFailureDetails,
  WebReadResult,
  WebRedirect,
  WebRenderer,
  WebsiteServiceResult,
} from "@absolutejs/search/web";

/** Reads a document response with rag's loaders (PDF, Office, and the rest). */
export const readRAGWebDocument: WebDocumentReader = async ({
  body,
  contentType,
  url,
}) => {
  const doc = await loadRAGDocumentUpload({
    content: Buffer.from(body).toString("base64"),
    contentType,
    encoding: "base64",
    name: new URL(url).pathname,
    source: url,
  });
  return { text: prepareRAGDocument(doc).normalizedText, title: doc.title ?? null };
};

/** Read prepared evidence, escalating thin HTML shells to a host-supplied browser. */
export const readRAGWebpage = (options: ReadWebpageOptions) =>
  readWebpage({ readDocument: readRAGWebDocument, ...options });

/** Bounded company research: preserve citations and follow relevant same-origin links. */
export const readRAGWebsite = (
  options: ReadWebpageOptions & { maxPages?: number },
) => readWebsite({ readDocument: readRAGWebDocument, ...options });
