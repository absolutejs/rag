import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { recordRAGFailure } from "../healthLog";
import { readRAGStateFile, writeFileAtomic } from "./atomicWrite";
import type {
  RAGAdminActionRecord,
  RAGAdminJobRecord,
  RAGIngestJobRecord,
  RAGJobStateStore,
} from "../../types/engine";

const noJobState = () => ({
  adminActions: [],
  adminJobs: [],
  ingestJobs: [],
  syncJobs: [],
});

const parseJobState = (content: string) => {
  try {
    const parsed = JSON.parse(content) as {
      adminActions?: RAGAdminActionRecord[];
      adminJobs?: RAGAdminJobRecord[];
      ingestJobs?: RAGIngestJobRecord[];
      syncJobs?: RAGAdminJobRecord[];
    };
    return {
      adminActions: Array.isArray(parsed.adminActions)
        ? parsed.adminActions
        : [],
      adminJobs: Array.isArray(parsed.adminJobs) ? parsed.adminJobs : [],
      ingestJobs: Array.isArray(parsed.ingestJobs) ? parsed.ingestJobs : [],
      syncJobs: Array.isArray(parsed.syncJobs) ? parsed.syncJobs : [],
    };
  } catch (error) {
    recordRAGFailure("state", "jobs-file", error);

    return noJobState();
  }
};

export const createRAGFileJobStateStore = (path: string): RAGJobStateStore => {
  const resolvedPath = resolve(path);

  return {
    load: async () => {
      const content = await readRAGStateFile(resolvedPath);

      return content === null ? noJobState() : parseJobState(content);
    },
    save: async (state) => {
      await mkdir(dirname(resolvedPath), { recursive: true });
      await writeFileAtomic(
        resolvedPath,
        JSON.stringify(state, null, 2),
        "utf8",
      );
    },
  };
};
