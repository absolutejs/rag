// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createCohereRAGReranker",
    from: "@absolutejs/rag",
    fields: {
      timeoutMs: "number",
      apiKey: "string",
      defaultModel: "string",
      baseUrl: "string",
      fetch: "function",
    },
  },
  {
    name: "createHeuristicRAGReranker",
    from: "@absolutejs/rag",
    fields: { defaultModel: "string", providerName: "string" },
  },
  {
    name: "createInMemoryRAGStore",
    from: "@absolutejs/rag",
    fields: { dimensions: "number", mockEmbedding: "function" },
  },
  {
    name: "createJinaRAGReranker",
    from: "@absolutejs/rag",
    fields: {
      timeoutMs: "number",
      apiKey: "string",
      defaultModel: "string",
      baseUrl: "string",
      fetch: "function",
    },
  },
  {
    name: "createManagedRAGTask",
    from: "@absolutejs/rag",
    fields: {
      sourceId: "string",
      id: "string",
      configuration: "string",
      tenant: "string",
    },
  },
  {
    name: "createRAGLinkedConnectorSyncSource",
    from: "@absolutejs/rag",
    fields: {
      id: "string",
      label: "string",
      ownerRef: "string",
      bindingId: "string",
      externalAccountId: "string",
      minValidityMs: "number",
      description: "string",
      maxItemsPerRun: "number",
      retryAttempts: "number",
      retryDelayMs: "number",
    },
  },
  {
    name: "createRAGLinkedGmailEmailSyncClient",
    from: "@absolutejs/rag",
    fields: {
      tenant: "string",
      ownerRef: "string",
      bindingId: "string",
      externalAccountId: "string",
      minValidityMs: "number",
      userId: "string",
      query: "string",
      includeSpamTrash: "boolean",
      maxResults: "number",
    },
  },
  {
    name: "createRAGSourceSchedule",
    from: "@absolutejs/rag",
    fields: {
      name: "string",
      pattern: "string",
      sourceId: "string",
      enqueue: "function",
    },
  },
  {
    name: "createRAGSyncManager",
    from: "@absolutejs/rag",
    fields: {
      deleteDocument: "function",
      listDocuments: "function",
      backgroundByDefault: "boolean",
      continueOnError: "boolean",
      retryAttempts: "number",
      retryDelayMs: "number",
      synthetic: "boolean",
    },
  },
  {
    name: "createVoyageRAGReranker",
    from: "@absolutejs/rag",
    fields: {
      timeoutMs: "number",
      apiKey: "string",
      defaultModel: "string",
      baseUrl: "string",
      fetch: "function",
    },
  },
];
function inspectFields(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (["apiKey"].includes(key) && !(value.trim().length > 0))
      errors.add("Use nonblank text for " + key);
    if (
      ["dimensions", "timeoutMs"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
  }

  if (
    review.prod &&
    target.fields.synthetic &&
    call.literal("synthetic") === true
  )
    review.warnings.add("Review synthetic rag wiring in production");
}
const from = "@absolutejs/rag";
const memory = targets.find((t) => t.name === "createInMemoryRAGStore");
memory.methods = [
  "embed",
  "query",
  "queryLexical",
  "upsert",
  "count",
  "delete",
  "clear",
];
for (const t of targets)
  if (t.name.endsWith("RAGReranker")) t.methods = ["rerank"];
targets.push(
  {
    from,
    name: "createRAGCollection",
    methods: [
      "search",
      "searchWithTrace",
      "ingest",
      "ingestSource",
      "removeSource",
      "clear",
    ],
  },
  { from, name: "createRAGEmbeddingProvider", methods: ["embed"] },
  { from, name: "createRAGReranker", methods: ["rerank"] },
  { from, name: "createRAGQueryTransform" },
  { from: from + "/client", name: "createRAGClient", methods: ["search"] },
  { from: from + "/rerank", name: "prepareRanking" },
  { from: from + "/health", name: "createRAGHealthChecks" },
);
function inspectRag(r, { absent, unknown }) {
  const { call: c, get, errors, pending, warnings } = r;
  const m = c.method;
  const text = (v) => typeof v === "string" && v.trim().length > 0;
  function check(v, key, test = text, optional = false) {
    if (optional && v === absent) return;
    if (v === unknown) pending.add(key);
    else if (!test(v)) errors.add("Check " + key);
  }
  const opt = (key, test) => check(get(key), key, test, true);
  function list(key, optional = false) {
    if (optional && get(key) === absent) return;
    const items = c.members(key, "list");
    if (!items) {
      if (get(key) === unknown && !r.structured(key)) pending.add(key);
      else errors.add("Provide a list for " + key);
    }
    return items;
  }
  function vector(items) {
    if (!items) return;
    if (!items.length) errors.add("Provide a nonempty vector");
    for (const v of items)
      check(v.literal("$self"), "vector entry", Number.isFinite);
  }
  function search() {
    r.text("query");
    r.limit("topK");
    r.limit("candidateTopK");
    opt("scoreThreshold", Number.isFinite);
    r.limit("nativeQueryMultiplier");
    r.limit("nativeCandidateLimit");
    r.limit("nativeMaxBackfills", 0);
    r.limit("nativeMinResults", 0);
    opt("nativeQueryProfile", (v) =>
      ["latency", "balanced", "recall"].includes(v),
    );
    opt("nativeFillPolicy", (v) =>
      ["strict_topk", "satisfy_min_results"].includes(v),
    );
  }
  function ranking() {
    search();
    r.required("topK");
    const results = list("results");
    const seen = new Set();
    for (const row of results ?? []) {
      const id = row.literal("chunkId");
      check(id, "chunkId");
      check(row.literal("chunkText"), "chunkText");
      check(row.literal("score"), "score", Number.isFinite);
      if (text(id) && seen.has(id))
        errors.add("Supply unique ranking candidate IDs");
      seen.add(id);
    }
    if (c.name === "prepareRanking") {
      const limit = c.argumentLiteral(1);
      check(
        limit,
        "candidate limit",
        (v) => Number.isSafeInteger(v) && v > 0 && v <= 1000,
        true,
      );
      const n = get("candidateTopK");
      if (
        results &&
        typeof limit === "number" &&
        n !== unknown &&
        Math.min(n === absent ? results.length : n, results.length) > limit
      )
        errors.add("Reduce the rerank candidate count");
    }
  }
  function checkChunks() {
    const seen = new Set();
    r.limit("embeddingConcurrency");
    r.limit("upsertBatchSize");
    for (const item of list("chunks") ?? []) {
      const id = item.literal("chunkId");
      check(id, "chunkId");
      check(item.literal("text"), "chunk text");
      if (text(id) && seen.has(id)) errors.add("Use distinct chunk IDs");
      seen.add(id);
      if (item.literal("embedding") !== absent) {
        const values = item.items("embedding");
        if (!values) check(item.literal("embedding"), "embedding", () => false);
        else vector(values);
      }
    }
  }
  function keys() {
    for (const item of list("chunkIds", true) ?? [])
      check(item.literal("$self"), "chunk ID");
  }
  if (m) {
    switch (m) {
      case "query":
      case "queryLexical":
        r.required("topK");
        r.limit("topK", 0);
        if (m === "query") vector(list("queryVector"));
        else r.text("query");
        break;
      case "embed":
        r.text("text");
        opt("kind", (v) => ["query", "passage"].includes(v));
        break;
      case "search":
      case "searchWithTrace":
        search();
        break;
      case "upsert":
      case "ingest":
        checkChunks();
        break;
      case "count":
      case "delete":
        keys();
        if (get("filter") !== absent) r.object("filter");
        if (
          m === "delete" &&
          c.members("chunkIds", "list")?.length &&
          c.members("filter", "registry")?.length
        )
          warnings.add(
            "Deletion matches IDs or the filter. Each selector can remove chunks independently",
          );
        break;
      case "ingestSource": {
        r.text("sourceId");
        const inputs = ["document", "upload", "url"].filter(
          (k) => get(k) !== absent,
        );
        if (inputs.length !== 1) {
          if (inputs.some((k) => get(k) === unknown && !r.structured(k)))
            pending.add("source input");
          else errors.add("Supply one document, upload or URL");
        }
        for (const k of inputs)
          if (r.object(k)) {
            if (k === "document") r.text("document.text");
            if (k === "upload") {
              r.text("upload.name");
              r.text("upload.content");
            }
            if (k === "url") {
              r.text("url.url");
              r.endpoint("url.url");
            }
          }
        r.limit("chunking.maxChunkLength");
        r.limit("chunking.chunkOverlap", 0);
        const max = get("chunking.maxChunkLength"),
          overlap = get("chunking.chunkOverlap");
        if (
          typeof max === "number" &&
          typeof overlap === "number" &&
          overlap >= max
        )
          errors.add("Keep chunkOverlap below maxChunkLength");
        r.limit("previousChunkCount", 0);
        r.limit("embeddingConcurrency");
        r.limit("upsertBatchSize");
        opt("replace", (v) => typeof v === "boolean");
        break;
      }
      case "removeSource":
        r.text("sourceId");
        r.limit("chunkCount", 0);
        keys();
        break;
      case "clear":
        if (r.prod)
          warnings.add("Confirm this store can be cleared in production");
        break;
      case "rerank":
        ranking();
        break;
    }
    return;
  }
  const target = targets.find((t) => t.name === c.name && t.from === c.from);
  if (target.fields) inspectFields(r, { absent, unknown });
  switch (c.name) {
    case "createInMemoryRAGStore":
      if (r.prod)
        warnings.add(
          "Memory storage is temporary. Use a persistent store and an approved embedding provider",
        );
      break;
    case "createRAGCollection": {
      const factory = c.factory("store");
      if (factory?.from !== from || factory.name !== "createInMemoryRAGStore")
        r.methods("store", "query", "embed", "upsert");
      r.limit("defaultTopK");
      r.limit("defaultCandidateMultiplier");
      r.optionalText("defaultModel");
      for (const [key, method] of [
        ["embedding", "embed"],
        ["rerank", "rerank"],
        ["queryTransform", "transform"],
      ]) {
        if (
          get(key) !== absent &&
          c.callback(key) !== true &&
          c.factory(key)?.from !== from
        )
          r.methods(key, method);
      }
      break;
    }
    case "createRAGEmbeddingProvider":
      r.callback("embed");
      r.limit("dimensions");
      r.optionalText("cacheNamespace");
      r.optionalText("defaultModel");
      break;
    case "createRAGQueryTransform":
      r.callback("transform");
      r.optionalText("providerName");
      break;
    case "createRAGReranker":
      r.callback("rerank");
      r.optionalText("providerName");
      break;
    case "createHeuristicRAGReranker":
      r.optionalText("defaultModel");
      r.optionalText("providerName");
      break;
    case "createCohereRAGReranker":
    case "createJinaRAGReranker":
    case "createVoyageRAGReranker": {
      r.text("apiKey");
      r.optionalText("defaultModel");
      r.range("timeoutMs", 60000);
      if (r.prod && text(get("apiKey")))
        warnings.add("Keep apiKey outside source");
      if (text(get("baseUrl"))) {
        try {
          const u = new URL(get("baseUrl"));
          if (
            u.protocol !== "https:" ||
            u.username ||
            u.password ||
            u.hash ||
            u.search
          )
            throw Error();
        } catch {
          errors.add(
            "Use a credential-free HTTPS baseUrl without a query or fragment",
          );
        }
      } else r.optionalText("baseUrl");
      break;
    }
    case "prepareRanking":
      ranking();
      break;
    case "createRAGClient":
      r.text("path");
      r.callback("fetch", true);
      if (
        typeof get("path") === "string" &&
        /^[a-z][a-z0-9+.-]*:|^\/\//i.test(get("path"))
      )
        r.endpoint("path");
      break;
    case "createRAGSourceSchedule":
      for (const key of ["name", "pattern", "sourceId"]) r.text(key);
      r.callback("enqueue");
      break;
    case "createManagedRAGTask": {
      for (const key of ["sourceId", "id", "configuration", "tenant"])
        r.text(key);
      const manager = c.factory("manager");
      if (manager?.from !== from || manager.name !== "createRAGSyncManager")
        r.methods("manager", "syncSource");
      if (get("handoff") !== absent)
        r.methods("handoff", "enqueue", "authorizeJob");
      break;
    }
    case "createRAGSyncManager": {
      const collection = c.factory("collection");
      if (
        collection?.from !== from ||
        collection.name !== "createRAGCollection"
      )
        r.methods("collection", "search", "ingest");
      r.limit("retryAttempts", 0);
      r.limit("retryDelayMs", 0);
      if (get("synthetic") === true) {
        if (get("tenant") !== absent || get("checkpoint") !== absent)
          errors.add(
            "Keep synthetic sources separate from managed checkpoints",
          );
        r.callback("loadState", true);
        r.callback("saveState", true);
      } else if (get("synthetic") !== unknown) {
        r.text("tenant");
        r.callback("checkpoint");
        if (get("loadState") !== absent || get("saveState") !== absent)
          errors.add("Use durable checkpoints for managed sync");
      }
      const seen = new Set();
      for (const source of list("sources") ?? []) {
        const id = source.literal("id");
        check(id, "source ID");
        check(source.literal("label"), "source label");
        check(source.callback("sync"), "sync callback", (v) => v === true);
        if (text(id) && seen.has(id))
          errors.add("Use distinct sync source IDs");
        seen.add(id);
      }
      break;
    }
    case "createRAGLinkedGmailEmailSyncClient":
    case "createRAGLinkedConnectorSyncSource":
      r.text("ownerRef");
      r.methods("resolver", "resolveCredential");
      r.limit("minValidityMs", 0);
      r.optionalText("bindingId");
      r.optionalText("externalAccountId");
      if (c.name === "createRAGLinkedGmailEmailSyncClient") {
        r.text("tenant");
        r.callback("authorize");
        r.limit("maxResults");
        if (get("externalAccountId") === absent && get("bindingId") === absent)
          errors.add("Provide a mailbox bindingId or externalAccountId");
      } else {
        r.text("id");
        r.text("label");
        r.methods("runtime", "sync", "requiredScopes");
        r.limit("maxItemsPerRun");
        r.limit("retryAttempts", 0);
        r.limit("retryDelayMs", 0);
      }
      break;
    case "createRAGHealthChecks":
      r.optionalText("group");
      r.callback("now", true);
      r.limit("graceMs", 0);
      for (const k of [
        "windowMs",
        "failAfter",
        "stuckAfterMs",
        "forgetAfterMs",
      ])
        r.limit(k);
      break;
  }
}

export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "rag diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectRag);
  },
};
