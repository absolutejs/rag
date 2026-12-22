/**
 * `@absolutejs/rag/health` — retrieval's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createRAGHealthChecks() });
 *
 * Nothing to wire: collections, providers, syncs, the web index and research
 * record as they run. Quiet is never broken, and a document that can't be
 * read or a website that is down never counts against the app.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  ragHealthEvents,
  ragJobs,
  ragRuns,
  type RAGFailureKind,
  type RAGHealthEvent,
  type RAGHealthJob,
  type RAGHealthSeries,
  type RAGJobState,
  standInEmbeddingAt,
} from "./healthLog";

export {
  clearRAGHealthLog,
  RAG_FAILURE,
  ragFailure,
  ragFailureKind,
  recordRAGFailure,
  recordRAGSuccess,
  watchRAG,
  type RAGFailureKind,
  type RAGHealthEvent,
  type RAGHealthSeries,
} from "./healthLog";

export type RAGHealthCheckName =
  | "rag_search"
  | "rag_answers"
  | "rag_indexing"
  | "rag_embeddings"
  | "rag_embedding_cache"
  | "rag_reranking"
  | "rag_store"
  | "rag_extraction"
  | "rag_sources"
  | "rag_web_index"
  | "rag_research"
  | "rag_saved_state";

export type RAGHealthOptions = {
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  Refused credentials, spent credit, an unknown model and vectors of the
   *  wrong size fail at once. */
  failAfter?: number;
  /** A source sync or crawl still running after this long warns. Default 1 h. */
  stuckAfterMs?: number;
  /** A failed sync or crawl that hasn't run again for this long stops
   *  counting, unless its saved state still says it failed. Default 24 h. */
  forgetAfterMs?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly RAGHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<RAGHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/rag";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_FORGET_MS = 24 * HOUR;

/* These last until someone acts, so one is enough. */
const BLOCKING: Partial<Record<RAGFailureKind, string>> = {
  allowance: "the account is out of credit",
  credentials: "the app's credentials are refused",
  dimensions:
    "the embeddings aren't the size the index was built for, so nothing can be searched or added",
  model: "the configured model doesn't exist",
  schema: "its tables, extension or index are missing",
};

const REASONS: Partial<Record<RAGFailureKind, string>> = {
  ...BLOCKING,
  busy: "it is locked or out of connections",
  full: "it is out of space",
  invalid: "it returns data that can't be used",
  "rate-limit": "the provider is limiting requests",
  readonly: "it only accepts reads",
  unreachable: "it can't be reached",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly RAGHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** Why everything in the row failed, when it all failed the same way. */
const reason = (kinds: readonly (string | undefined)[]) => {
  const known = Object.entries(REASONS).find(([kind]) =>
    kinds.every((each) => each === kind),
  );

  return known ? `: ${known[1]}` : "";
};

export const createRAGHealthChecks = (options: RAGHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const stuckAfterMs = options.stuckAfterMs ?? HOUR;
  const forgetAfterMs = options.forgetAfterMs ?? DEFAULT_FORGET_MS;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const minutes = `${windowMs / MINUTE} min`;
  const inWindow = (series: RAGHealthSeries) =>
    ragHealthEvents(series).filter((event) => event.at >= now() - windowMs);

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: RAGHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    checks.push({
      check: async () => graced(await check()),
      describe: {
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each provider, store and step is judged by itself, so one that always
   * fails can't hide behind the others. */
  const judge = (
    series: RAGHealthSeries,
    words: { failed: string; working: string },
    worst: HealthStatus = "fail",
  ) => {
    const events = inWindow(series);
    const failures = events.filter((event) => !event.ok);
    const rows = [...new Set(events.map((event) => event.key))]
      .map((key) => failuresInRow(events.filter((event) => event.key === key)))
      .toSorted((left, right) => right.length - left.length);
    const observed = {
      failures: failures.length,
      failuresInRow: rows[0]?.length ?? 0,
      successes: events.length - failures.length,
      windowMs,
    };
    if (failures.length === 0) return verdict("pass", words.working, observed);
    const blocked = rows
      .map((row) => row.at(-1))
      .find((event) => event && event.kind in BLOCKING);
    if (blocked)
      return verdict(worst, `${words.failed}${reason([blocked.kind])}`, {
        ...observed,
        blockedBy: blocked.kind,
      });
    const down = rows.find((row) => row.length >= failAfter);
    if (down)
      return verdict(
        worst,
        `${words.failed} ${plural(down.length, "time")} in a row${reason(
          down.map((event) => event.kind),
        )}`,
        observed,
      );

    // A store or provider built again for every request has a new key each
    // time, so no row grows. Nothing working at all says the same.
    const nothingWorks =
      observed.successes === 0 && failures.length >= failAfter;

    return verdict(
      nothingWorks ? worst : "warn",
      `${words.failed} ${plural(failures.length, "time")} in the last ${minutes}${
        nothingWorks
          ? `, and never worked${reason(failures.map((event) => event.kind))}`
          : ""
      }`,
      observed,
    );
  };

  /* A failed run still counts until it runs again. An old one is dropped,
   * because another instance may have taken the work over; where the state is
   * saved, that is asked instead. */
  const stillFailing = async (state: RAGJobState) => {
    if (state.failuresInRow === 0) return false;
    if (state.stopped) return true;
    if (!state.recovered) return state.at >= now() - forgetAfterMs;
    try {
      return !(await state.recovered(state.at));
    } catch {
      // The saved state can't be read, which `rag_saved_state` reports.
      return true;
    }
  };

  const failingJobs = async (job: RAGHealthJob) => {
    const states = ragJobs(job);
    const failing = await Promise.all(states.map(stillFailing));

    return {
      failed: states.filter((_state, index) => failing[index]),
      total: states.length,
    };
  };

  const stuckRuns = (job: RAGHealthJob) =>
    ragRuns(job).filter((run) => now() - run.startedAt >= stuckAfterMs).length;

  const stuckFor = `over ${plural(Math.round(stuckAfterMs / MINUTE), "minute")}`;

  add(
    "rag_search",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Searching the app's content returns an error.",
      title: "Search",
    },
    () =>
      judge("searches", {
        failed: "Searches failed",
        working: "Searches are working",
      }),
  );

  add(
    "rag_answers",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Questions about the app's content go unanswered, or answers are lost when the page reloads.",
      title: "Answers from your content",
    },
    () =>
      judge("answers", {
        failed: "Answering failed",
        working: "Questions are being answered",
      }),
  );

  add(
    "rag_indexing",
    {
      audience: "public",
      impact: "degraded",
      summary: "New and changed content can't be found by searching yet.",
      title: "Adding content to search",
    },
    () =>
      judge("indexing", {
        failed: "Adding content to search failed",
        working: "Content is being added to search",
      }),
  );

  add(
    "rag_embeddings",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "The embedding provider isn't answering, so searches by meaning fail and nothing new is indexed.",
      title: "Embedding provider",
    },
    () => {
      const result = judge("embeddings", {
        failed: "Embedding text failed",
        working: "Text is being embedded",
      });
      const standInAt = standInEmbeddingAt();
      // A store with no embedding provider embeds with letter counts, so
      // searches by meaning return noise without anything failing.
      if (
        result.status === "pass" &&
        standInAt !== undefined &&
        now() - standInAt < windowMs
      )
        return verdict(
          "warn",
          "Text is embedded with the stand-in, which counts letters instead of reading meaning: configure an embedding provider",
          { ...result.observed, standIn: true },
        );
      return result;
    },
  );

  add(
    "rag_embedding_cache",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Saved embeddings can't be read or stored. Everything still works, but text that hasn't changed is paid for again.",
      title: "Embedding cache",
    },
    () =>
      judge(
        "embedding-cache",
        {
          failed: "Using the embedding cache failed",
          working: "The embedding cache is working",
        },
        "warn",
      ),
  );

  add(
    "rag_reranking",
    {
      audience: "team",
      impact: "partial_outage",
      summary: "The reranker isn't answering, and searches that use it fail.",
      title: "Reranking",
    },
    () =>
      judge("reranking", {
        failed: "Reranking results failed",
        working: "Results are being reranked",
      }),
  );

  add(
    "rag_store",
    {
      audience: "team",
      impact: "partial_outage",
      summary:
        "The search index's database fails: content can't be searched, added or removed. Removed content may still be found.",
      title: "Search index",
    },
    () =>
      judge("store", {
        failed: "The search index failed",
        working: "The search index is working",
      }),
  );

  add(
    "rag_extraction",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Scans and images can't be read, or recordings can't be transcribed, so they can't be added to search.",
      title: "Reading scans and recordings",
    },
    () =>
      judge("extraction", {
        failed: "Reading scans or recordings failed",
        working: "Scans and recordings are being read",
      }),
  );

  add(
    "rag_sources",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Connected sources aren't being synced, so search works from old content.",
      title: "Source syncs",
    },
    async () => {
      const { failed, total } = await failingJobs("source");
      const schedules = (await failingJobs("schedule")).failed;
      const prunes = (await failingJobs("prune")).failed;
      const stuck = stuckRuns("source");
      const longest = Math.max(
        0,
        ...failed.map((state) => state.failuresInRow),
      );
      const observed = {
        failedPrunes: prunes.length,
        failedSchedules: schedules.length,
        failedSources: failed.length,
        failuresInRow: longest,
        sources: total,
        stuck,
      };
      // One source can be down, or one person's account disconnected. All of
      // them failing, again and again, is the app.
      if (
        failed.length > 0 &&
        failed.length === total &&
        failed.every((state) => state.failuresInRow >= failAfter)
      )
        return verdict(
          "fail",
          `${total === 1 ? "The source" : `All ${total} sources`} failed to sync ${plural(longest, "time")} in a row${reason(
            failed.map((state) => state.kind),
          )}`,
          observed,
        );
      if (schedules.some((state) => state.failuresInRow >= failAfter))
        return verdict("fail", "Scheduled syncs aren't running", observed);
      if (failed.length > 0)
        return verdict(
          "warn",
          `${failed.length} of ${plural(total, "source")} failed to sync${reason(
            failed.map((state) => state.kind),
          )}`,
          observed,
        );
      if (schedules.length > 0)
        return verdict("warn", "A scheduled sync didn't run", observed);
      if (stuck > 0)
        return verdict(
          "warn",
          `${plural(stuck, "sync")} running for ${stuckFor}, which holds back the next one`,
          observed,
        );
      if (prunes.length > 0)
        return verdict(
          "warn",
          "Old search traces aren't being removed, so they keep piling up",
          observed,
        );

      return verdict("pass", "Sources are being synced", observed);
    },
  );

  add(
    "rag_web_index",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Websites aren't being crawled, so web search works from old pages.",
      title: "Web index",
    },
    async () => {
      const { failed } = await failingJobs("web-index");
      const stopped = failed.some((state) => state.stopped);
      const worst = failed.toSorted(
        (left, right) => right.failuresInRow - left.failuresInRow,
      )[0];
      const stuck = stuckRuns("web-index");
      const observed = {
        failedIndexes: failed.length,
        failuresInRow: worst?.failuresInRow ?? 0,
        stopped,
        stuck,
      };
      if (stopped)
        return verdict(
          "fail",
          "Crawling stopped after an error and won't start again until the app restarts",
          observed,
        );
      if (
        worst &&
        (worst.failuresInRow >= failAfter ||
          (worst.kind && worst.kind in BLOCKING))
      )
        return verdict(
          "fail",
          `Crawling failed ${plural(worst.failuresInRow, "time")} in a row${reason([worst.kind])}`,
          observed,
        );
      if (worst)
        return verdict(
          "warn",
          `Crawling failed${reason([worst.kind])}`,
          observed,
        );
      if (stuck > 0)
        return verdict("warn", `A crawl is running for ${stuckFor}`, observed);

      return verdict("pass", "Websites are being crawled", observed);
    },
  );

  add(
    "rag_research",
    {
      audience: "public",
      impact: "partial_outage",
      summary: "Research stops partway or comes back without results.",
      title: "Research",
    },
    () =>
      judge("research", {
        failed: "Research failed",
        working: "Research is working",
      }),
  );

  add(
    "rag_saved_state",
    {
      audience: "team",
      impact: "degraded",
      summary:
        "Sync progress, job history or search traces can't be saved or read. After a restart, syncs may repeat and history is missing.",
      title: "Search job history",
    },
    () =>
      judge("state", {
        failed: "Saving or reading job history failed",
        working: "Job history is being saved",
      }),
  );

  return checks;
};
