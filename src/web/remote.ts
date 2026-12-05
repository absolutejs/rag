// The remote reader client lives in @absolutejs/search; rag re-exports it.
export {
  createWebpageReaderClient,
  createWebsiteReaderClient,
  parseWebsiteServiceResult,
} from "@absolutejs/search/web";
export type { WebsiteServiceResult } from "@absolutejs/search/web";
