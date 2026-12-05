// Web transport lives in @absolutejs/search; rag re-exports it unchanged.
export {
  fetchPublicWebResource,
  isPublicWebAddress,
  isWebReadError,
  validatePublicWebUrl,
  WebReadError,
  webReadDiagnostics,
  webReadFailureDetails,
  webTransportFailure,
} from "@absolutejs/search/web";
export type {
  WebFetchOptions,
  WebFetchResult,
  WebReadDiagnostics,
  WebReadFailureDetails,
  WebRedirect,
} from "@absolutejs/search/web";
