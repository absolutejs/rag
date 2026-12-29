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
function inspectRag(review, { absent, unknown }) {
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
