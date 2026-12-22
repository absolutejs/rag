import { spendCall } from "@absolutejs/billing/spend";
// What the package saw while it ran, for the checks in
// `@absolutejs/rag/health`: searches, embedding and reranking calls, store
// operations, indexing, OCR and transcription, source syncs, web index and
// research runs, and the state it saves for itself.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No queries, document text,
// source names or error text are kept: those can hold customer data.

export type RAGHealthSeries =
  | "answers"
  | "embedding-cache"
  | "embeddings"
  | "extraction"
  | "indexing"
  | "reranking"
  | "research"
  | "searches"
  | "state"
  | "store";

/** A failure's meaning. The first four last until someone acts. */
export type RAGFailureKind =
  | "allowance"
  | "credentials"
  | "dimensions"
  | "model"
  | "rate-limit"
  | "unreachable"
  /** The store's tables, extension or index are missing. Lasts. */
  | "schema"
  /** The store is locked or out of connections. */
  | "busy"
  /** The store only accepts reads. */
  | "readonly"
  /** The store is out of space. */
  | "full"
  /** The store returned data rag can't use (a corrupt row). */
  | "invalid"
  | "error";

export type RAGHealthEvent = {
  at: number;
  /** The provider, store or step, so each is judged by itself. */
  key: string;
  kind: RAGFailureKind | "success";
  ok: boolean;
};

/** Work that repeats on its own schedule, judged on its latest runs because
 *  hours can pass between them. */
export type RAGHealthJob = "prune" | "schedule" | "source" | "web-index";

export type RAGJobState = {
  at: number;
  failuresInRow: number;
  job: RAGHealthJob;
  key: string;
  kind?: RAGFailureKind;
  /** Reads the result another instance may have saved since. */
  recovered?: (failedAt: number) => Promise<boolean>;
  /** It stopped and nothing in this process will start it again. */
  stopped?: boolean;
};

type Running = { job: RAGHealthJob; startedAt: number };

type RAGHealthLog = {
  ids: WeakMap<object, string>;
  jobs: Map<string, RAGJobState>;
  lastSuccess: Map<string, number>;
  nextId: number;
  /** Embedding functions that record for themselves. */
  recorders: WeakSet<object>;
  running: Map<symbol, Running>;
  series: Map<RAGHealthSeries, RAGHealthEvent[]>;
  /** When text was last embedded with the stand-in (`createRAGVector`). */
  standInAt?: number;
};

const RETENTION_MS = 60 * 60_000;
const MAX_EVENTS = 500;
const MAX_JOBS = 2_000;
const SUCCESS_SPACING_MS = 1_000;
const MAX_CAUSES = 5;
const HTTP_UNAUTHORIZED = 401;
const HTTP_PAYMENT_REQUIRED = 402;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_TIMEOUT = 408;
const HTTP_TOO_MANY = 429;
const HTTP_SERVER_ERROR = 500;
const HTTP_CALLER = new Set([400, 409, 410, 411, 413, 414, 415, 416, 422, 451]);
const STATE = Symbol.for("@absolutejs/rag/health-log");

const isLog = (value: unknown): value is RAGHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "jobs") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: RAGHealthLog = {
    ids: new WeakMap(),
    jobs: new Map(),
    lastSuccess: new Map(),
    nextId: 1,
    recorders: new WeakSet(),
    running: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
};

const log = sharedLog();

const append = (series: RAGHealthSeries, event: RAGHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Successes are spaced a second apart, but the first one after a failure is
 *  always kept: "in a row" must mean nothing worked in between. */
export const recordRAGSuccess = (
  series: RAGHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  append(series, { at: when, key, kind: "success", ok: true });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

/** The HTTP status an error carries, or the one rag's providers write into
 *  their messages. */
const statusOf = (error: unknown, text: string) => {
  const own = read(error, "status") ?? read(error, "statusCode");
  if (typeof own === "number") return own;
  const written =
    /(?:API error|HTTP|failed with status) (\d{3})\b/u.exec(text) ??
    /: (\d{3})(?: [A-Z][A-Za-z ]+)?(?: \(|$)/u.exec(text);

  return written ? Number(written[1]) : undefined;
};

const ALLOWANCE =
  /insufficient_quota|billing hard limit|monthly|allowance|credit balance|payment required|(?:quota|token limit)[^]*RESOURCE_EXHAUSTED|RESOURCE_EXHAUSTED[^]*(?:quota|token limit)/iu;
const CREDENTIALS =
  /(?:invalid|incorrect|missing|expired|revoked|no) (?:api[ _-]?key|(?:access |auth )?token|credentials?)|api[ _-]?key (?:not valid|expired)|invalid_(?:grant|api_key)|unauthenticated|password authentication failed|no linked .* credential/iu;
const MODEL =
  /model[^.]{0,80}(?:not found|does not exist|not supported|not exist|deprecated|decommissioned)|require a model|model_not_found/iu;
const UNREACHABLE =
  /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|ConnectionClosed|CONNECTION_(?:CLOSED|ENDED|DESTROYED|CONNECT_TIMEOUT)|TimeoutError|fetch failed|unable to connect|connection (?:terminated|refused|closed|timeout)|socket (?:hang up|connection was closed)|timed out|too many (?:clients|connections)/iu;
/* The caller's own doing: a document no reader takes, text a model can't, an
 * address research may not open. */
const CALLER =
  /unsafe_url|blocked_address|blocked_url|invalid_url|Research (?:budget denied|output \w+ limit)|did not contain text|missing text|too long|maximum context|context length|not supported for|unsupported (?:file|media|image|format)|No RAG file extractor|requires? (?:a non-empty|one of upload)/iu;

const FAILURE_KINDS: ReadonlySet<string> = new Set<RAGFailureKind>([
  "allowance",
  "busy",
  "credentials",
  "dimensions",
  "error",
  "full",
  "invalid",
  "model",
  "rate-limit",
  "readonly",
  "schema",
  "unreachable",
]);

/** The property a store or provider sets on an error (or its cause) to say
 *  what kind of failure it is, when only it knows: an index that doesn't
 *  exist is "schema", not an unknown model. */
export const RAG_FAILURE = "ragFailure";

/**
 * An error that says its kind, for an adapter to throw (or pass as `cause`).
 * Only the name and the kind are read; the message never reaches the log.
 */
export const ragFailure = (
  kind: RAGFailureKind,
  message = "RAG operation failed",
  options: { cause?: unknown; name?: string } = {},
): Error & { ragFailure: RAGFailureKind } => {
  const error = new Error(
    message,
    options.cause === undefined ? undefined : { cause: options.cause },
  );
  if (options.name) error.name = options.name;
  return Object.assign(error, { ragFailure: kind });
};

/* Postgres SQLSTATEs (postgres.js `code`, Bun SQL `errno`) and SQLite result
 * codes, which mean the same in every store. */
const storeKind = (
  error: unknown,
  text: string,
): RAGFailureKind | undefined => {
  const state = String(read(error, "errno") ?? read(error, "code") ?? "");
  if (
    /^(?:42P01|42703|42704|3F000|58P01)$/u.test(state) ||
    /relation .* does not exist|type "vector" does not exist|no such (?:table|column|module)/iu.test(
      text,
    )
  )
    return "schema";
  if (state === "25006" || /SQLITE_READONLY|read-only transaction/u.test(text))
    return "readonly";
  if (state === "53100" || /SQLITE_FULL|ENOSPC|No space left/u.test(text))
    return "full";
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|malformed/u.test(text)) return "invalid";
  if (
    /^(?:53300|55P03|40001|40P01)$/u.test(state) ||
    /SQLITE_BUSY|SQLITE_LOCKED|database is locked/u.test(text)
  )
    return "busy";

  return undefined;
};

const ownKind = (error: unknown): RAGFailureKind | null | undefined => {
  const kind = read(error, "embeddingErrorKind");
  if (kind === "allowance") return "allowance";
  if (kind === "rate_limit") return "rate-limit";
  if (kind === "transient") return "unreachable";
  if (kind === "input") return null;

  return undefined;
};

const byStatus = (status: number): RAGFailureKind | null | undefined => {
  if (status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN)
    return "credentials";
  if (status === HTTP_PAYMENT_REQUIRED) return "allowance";
  if (status === HTTP_TOO_MANY) return "rate-limit";
  if (status === HTTP_TIMEOUT || status >= HTTP_SERVER_ERROR)
    return "unreachable";

  return HTTP_CALLER.has(status) ? null : undefined;
};

/** What a failure means, or null when the caller brought it about. Follows
 *  `cause`, where wrappers put the real answer. */
export const ragFailureKind = (
  error: unknown,
  depth = 0,
): RAGFailureKind | null => {
  const hinted = read(error, RAG_FAILURE);
  if (typeof hinted === "string" && FAILURE_KINDS.has(hinted))
    return hinted as RAGFailureKind;
  const text = ["name", "code", "errno", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  if (read(error, "name") === "AbortError") return null;
  const stored = storeKind(error, text);
  if (stored !== undefined) return stored;
  if (/embedding dimension mismatch/u.test(text)) return "dimensions";
  if (ALLOWANCE.test(text)) return "allowance";
  if (CREDENTIALS.test(text)) return "credentials";
  if (MODEL.test(text)) return "model";
  const status = statusOf(error, text);
  const answered = status === undefined ? undefined : byStatus(status);
  if (answered !== undefined) return answered;
  // A provider that has never heard of the path or model answers 404.
  if (status === HTTP_NOT_FOUND) return "model";
  const own = ownKind(error);
  if (own !== undefined) return own;
  if (CALLER.test(text)) return null;
  if (UNREACHABLE.test(text)) return "unreachable";
  const cause = read(error, "cause");

  return cause === undefined ||
    cause === null ||
    cause === error ||
    depth >= MAX_CAUSES
    ? "error"
    : ragFailureKind(cause, depth + 1);
};

export const recordRAGFailure = (
  series: RAGHealthSeries,
  key: string,
  error: unknown,
  when = Date.now(),
) => {
  const kind = ragFailureKind(error);
  if (kind === null) return;
  log.lastSuccess.delete(`${series}:${key}`);
  append(series, { at: when, key, kind, ok: false });
};

/** Run something and record whether it worked. Work its caller cancelled says
 *  nothing either way. */
export const watchRAG = async <Value>(
  series: RAGHealthSeries,
  key: string,
  run: () => Promise<Value> | Value,
  signal?: AbortSignal,
) => {
  try {
    const value = await run();
    recordRAGSuccess(series, key);

    return value;
  } catch (error) {
    if (!signal?.aborted) recordRAGFailure(series, key, error);
    throw error;
  }
};

/** A name for an object that lasts as long as it does, without saying
 *  anything about it. */
export const ragObjectId = (value: object) => {
  const known = log.ids.get(value);
  if (known) return known;
  const id = `#${log.nextId}`;
  log.nextId += 1;
  log.ids.set(value, id);

  return id;
};

type StoreLike = { getStatus?: () => unknown };

/** The same store under the same key, also when an app builds it again for
 *  every request. */
export const ragStoreKey = (store: StoreLike) => {
  try {
    const status = store.getStatus?.();
    const backend = read(status, "backend");
    const table = read(read(status, "native"), "tableName");
    if (typeof backend === "string" && typeof table === "string")
      return `${backend}:${table}`;
  } catch {
    // A store that can't describe itself still gets a key.
  }

  return ragObjectId(store);
};

/** The provider and model without its address, which can name a customer. */
export const ragProviderKey = (
  namespace: string | undefined,
  owner: object,
  model?: string,
) => {
  const provider = namespace?.split(":")[0];

  return `${provider ?? ragObjectId(owner)}:${model ?? "default"}`;
};

type Embedder<Input> = {
  cacheNamespace?: string;
  defaultModel?: string;
  embed: (input: Input) => Promise<number[]>;
};

/** An embedding function that records how its calls go. One that already does
 *  comes back as it is, so nothing is counted twice. */
export const watchEmbed = <
  Input extends { model?: string; signal?: AbortSignal },
>(
  provider: Embedder<Input>,
): Embedder<Input>["embed"] => {
  if (log.recorders.has(provider.embed)) return provider.embed;
  // Only gateway adapters opt in. Bind admission to the same function we call,
  // even if a host mutates the provider while reservation is in progress.
  const binding = Symbol.for("@absolutejs/rag/embedding-adapter/1");
  const adapter = provider.embed;
  const guarded = Reflect.get(adapter, binding) === true;
  const watched: Embedder<Input>["embed"] = (input) =>
    watchRAG(
      "embeddings",
      ragProviderKey(
        provider.cacheNamespace,
        provider.embed,
        input.model ?? provider.defaultModel,
      ),
      () =>
        spendCall(
          {
            kind: "embedding",
            route: input.model ?? provider.defaultModel ?? "custom",
            input: guarded
              ? Object.defineProperty({ ...input }, binding, { value: adapter })
              : input,
          },
          () =>
            guarded ? adapter.call(provider, input) : provider.embed(input),
        ),
      input.signal,
    );
  log.recorders.add(watched);

  return watched;
};

/** The function records for itself from now on. */
export const claimRAGRecorder = (recorder: object) => {
  log.recorders.add(recorder);
};

export const recordRAGJobSuccess = (
  job: RAGHealthJob,
  key: string,
  when = Date.now(),
) => {
  const name = `${job}:${key}`;
  log.jobs.delete(name);
  log.jobs.set(name, { at: when, failuresInRow: 0, job, key });
  const [oldest] = log.jobs.keys();
  if (log.jobs.size > MAX_JOBS && oldest !== undefined) log.jobs.delete(oldest);
};

export const recordRAGJobFailure = (
  job: RAGHealthJob,
  key: string,
  error: unknown,
  options: {
    at?: number;
    /** What a saved record says, when this process hasn't seen the runs. */
    failuresInRow?: number;
    recovered?: RAGJobState["recovered"];
    stopped?: boolean;
  } = {},
) => {
  const name = `${job}:${key}`;
  const before = log.jobs.get(name);
  log.jobs.delete(name);
  log.jobs.set(name, {
    at: options.at ?? Date.now(),
    failuresInRow: options.failuresInRow ?? (before?.failuresInRow ?? 0) + 1,
    job,
    key,
    // A document a reader refuses still leaves the run failed.
    kind: ragFailureKind(error) ?? "error",
    ...(options.recovered && { recovered: options.recovered }),
    ...(options.stopped && { stopped: true }),
  });
  const [oldest] = log.jobs.keys();
  if (log.jobs.size > MAX_JOBS && oldest !== undefined) log.jobs.delete(oldest);
};

/** The job is gone on purpose, so its last result no longer matters. */
export const forgetRAGJob = (job: RAGHealthJob, key: string) => {
  log.jobs.delete(`${job}:${key}`);
};

/** Marks a run as going; call the result when it ends. */
export const startRAGRun = (job: RAGHealthJob) => {
  const run = Symbol(job);
  log.running.set(run, { job, startedAt: Date.now() });

  return () => {
    log.running.delete(run);
  };
};

export const ragJobs = (job: RAGHealthJob) =>
  [...log.jobs.values()].filter((state) => state.job === job);

export const ragRuns = (job: RAGHealthJob) =>
  [...log.running.values()].filter((run) => run.job === job);

export const ragHealthEvents = (series: RAGHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;

  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
/** Text was embedded with the stand-in, which counts letters instead of
 *  reading meaning: no embedding provider is configured. */
export const recordStandInEmbedding = (when = Date.now()) => {
  log.standInAt = when;
};
export const standInEmbeddingAt = () => log.standInAt;

export const clearRAGHealthLog = () => {
  log.standInAt = undefined;
  log.jobs.clear();
  log.lastSuccess.clear();
  log.running.clear();
  log.series.clear();
};
