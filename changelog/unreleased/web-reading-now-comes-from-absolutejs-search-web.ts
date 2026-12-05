import type * as Api from '../../src/index';
import type { Change } from '@absolutejs/changelog';

export const change: Change<typeof Api> = {
	kind: "changed",
	summary: "Web reading now comes from @absolutejs/search/web. readRAGWebpage, readRAGWebsite and every other @absolutejs/rag/web export keep their names; the rag versions add readRAGWebDocument so PDFs and other documents a URL returns are still read with rag's loaders. Use @absolutejs/search/web directly when you only need to read the web.",
	symbols: ["readRAGWebpage", "readRAGWebsite"]
};
