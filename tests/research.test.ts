import { describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { Elysia, t } from "elysia";
import { Type as ModernType } from "typebox";
import { checkResearchValue } from "../src/research/schema";
import {
  createResearch,
  researchReadLimitation,
} from "../src/research/runtime";
import {
  bindResearchReview,
  researchLeaves,
  researchPassages,
  resolveResearchPassages,
} from "../src/research/evidence";
import { researchPlugin, renderResearchResult } from "../src/research/plugin";
import { createResearchClient } from "../src/client/research";
import type { AIProviderConfig } from "@absolutejs/ai";
import type { SearchProvider } from "@absolutejs/search";
import type { ResearchResult, ResearchRuntime } from "../src/research/types";
const source = {
  id: "external-id",
  url: "https://example.com/news",
  title: "Example",
  excerpts: ["Example announced its launch in 2026."],
  retrievedAt: "2026-09-24T00:00:00Z",
};
const search = (calls: string[] = []): SearchProvider => ({
  name: "fixture",
  version: "1",
  search: async (input) => {
    calls.push(input.query);
    return {
      provider: "fixture",
      version: "1",
      query: input.query,
      status: "ok",
      sources: [source],
      attempts: [],
      limitations: [],
    };
  },
});
const model = (
  outputs: unknown[],
  calls: unknown[] = [],
): AIProviderConfig => ({
  name: "fixture",
  async *stream(input) {
    calls.push(input);
    const output = outputs.shift();
    if (!output) throw new Error("Unexpected model call");
    yield {
      type: "tool_use",
      id: "1",
      name: input.tools![0]!.name,
      input: output as Record<string, unknown>,
    };
    yield { type: "done" };
  },
});
const empty: ResearchResult = {
  id: "1",
  status: "empty",
  data: null,
  fields: [],
  sources: [],
  searches: [],
  operations: [],
  generatedAt: "",
  limitations: [],
};
const citation = {
  sourceId: "s1",
  quote: "Example announced its launch in 2026.",
};
const review = {
  fields: [
    {
      path: "/name",
      verdict: "supported",
      citations: [citation],
      reason: "Explicit source statement",
      checks: {
        answersQuestion: true,
        correctEntity: true,
        correctTime: true,
        preservesScope: true,
      },
    },
  ],
};
const modelReview = {
  fields: review.fields.map((field) => ({
    ...field,
    citations: [{ passageId: "s1:0" }],
  })),
};
const plan = { queries: [], urls: [], done: true };

describe("research runtime", () => {
  test("configured schema extraction reviews every field and disables hidden retries", async () => {
    const calls: any[] = [];
    const runtime = createResearch({
      search: search(),
      provider: model([plan, { name: "Example" }, modelReview], calls),
      model: "fixture",
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example launch" },
    );
    expect(result.status).toBe("reviewed");
    expect(result.data).toEqual({ name: "Example" });
    expect(result.fields[0]!.citations).toEqual([citation]);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.maxRetries === 0)).toBe(true);
  });
  test("follows up and reads only retrieved URLs within limits", async () => {
    const calls: string[] = [];
    const reads: string[] = [];
    const runtime = createResearch({
      search: search(calls),
      provider: model([
        {
          queries: ["followup", "extra"],
          urls: [source.url, "http://localhost/secret"],
          done: false,
        },
        { name: "Example" },
        modelReview,
      ]),
      model: "fixture",
      limits: { rounds: 1, searches: 2, reads: 1 },
      reader: async (options) => {
        reads.push(options.url);
        return {
          status: "ok",
          url: options.url,
          finalUrl: options.url,
          text: source.excerpts[0]!,
          title: "Example",
          method: "http",
          truncated: false,
          fetchedAt: "",
          attempts: [],
          redirects: [],
          limitations: [],
          evidence: { links: [], images: [], media: [], canonicalUrl: null },
        };
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "initial" },
    );
    expect(calls).toEqual(["initial", "followup"]);
    expect(reads).toEqual([source.url]);
    expect(result.status).toBe("partial");
  });
  test("invalid and duplicate reviews cannot promote unsupported facts", () => {
    const leaves = researchLeaves({ "a/b": true, count: 3, nil: null });
    expect(leaves.map((leaf) => leaf.path)).toEqual([
      "/a~1b",
      "/count",
      "/nil",
    ]);
    const fields = bindResearchReview(
      leaves,
      [
        {
          path: "/count",
          verdict: "supported",
          citations: [{ sourceId: "s1", quote: "made up citation" }],
          reason: "",
        },
      ],
      [{ ...source, id: "s1" }],
    );
    expect(fields.every((field) => field.verdict === "unknown")).toBe(true);
  });
  test("denied budget makes no provider call", async () => {
    const calls: string[] = [];
    const runtime = createResearch({
      search: search(calls),
      provider: model([]),
      model: "fixture",
      admit: async () => false,
    });
    const result = await runtime.run({ query: "test" });
    expect(result.status).toBe("unavailable");
    expect(calls).toEqual([]);
  });
  test("failed operation settles unknown and does not retry", async () => {
    const outcomes: string[] = [];
    const runtime = createResearch({
      search: {
        ...search(),
        search: async () => {
          throw new Error("network");
        },
      },
      provider: model([]),
      model: "fixture",
      admit: async () => ({
        settle: async (outcome) => {
          outcomes.push(outcome.status);
        },
      }),
    });
    expect((await runtime.run({ query: "test" })).status).toBe("unavailable");
    expect(outcomes).toEqual(["unknown"]);
  });
  test("caller cancellation propagates", async () => {
    const controller = new AbortController();
    controller.abort();
    const runtime = createResearch({
      search: search(),
      provider: model([]),
      model: "fixture",
    });
    await expect(
      runtime.run({ query: "test", signal: controller.signal }),
    ).rejects.toThrow();
  });
});

describe("plugin and clients", () => {
  test("JSON, HTML, and streaming routes authorize before any paid work", async () => {
    let calls = 0;
    const runtime: ResearchRuntime = {
      run: async () => {
        calls++;
        return empty;
      },
      extract: async () => empty as any,
    };
    const app = new Elysia().use(
      researchPlugin({
        runtime,
        authorize: (request) =>
          request.headers.get("authorization") === "fixture",
      }),
    );
    for (const suffix of ["", "/html", "/stream"]) {
      const request = (auth?: string) =>
        new Request(`http://localhost/research${suffix}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(auth ? { authorization: auth } : {}),
          },
          body: JSON.stringify({ query: "test" }),
        });
      expect((await app.handle(request())).status).toBe(403);
      const response = await app.handle(request("fixture"));
      expect(response.status).toBe(200);
      await response.text();
    }
    expect(calls).toBe(3);
    const response = await app.handle(
      new Request("http://localhost/research", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "fixture",
          origin: "https://attacker.example",
        },
        body: JSON.stringify({ query: "test" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(calls).toBe(3);
  });
  test("HTMX output escapes model content", () => {
    const html = renderResearchResult({
      ...empty,
      fields: [
        {
          path: "/x",
          value: "<script>alert(1)</script>",
          verdict: "unknown",
          citations: [],
          reason: "",
        },
      ],
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
  test("browser streams progress and completes through real plugin", async () => {
    const runtime: ResearchRuntime = {
      run: async (input) => {
        input.onProgress?.({ phase: "search", completed: 0, limit: 1 });
        return empty;
      },
      extract: async () => empty as any,
    };
    const app = new Elysia().use(
      researchPlugin({ runtime, authorize: () => true }),
    );
    const client = createResearchClient({
      path: "http://localhost/research",
      fetch: ((url: string, init: RequestInit) =>
        app.handle(new Request(url, init))) as typeof fetch,
    });
    const statuses: string[] = [];
    client.subscribe(() => statuses.push(client.getSnapshot().status));
    expect((await client.run({ query: "test" })).status).toBe("empty");
    expect(client.getSnapshot().status).toBe("complete");
    expect(statuses).toContain("running");
    client.dispose();
  });
  test("reset fences a late response from a cancelled request", async () => {
    let release!: (response: Response) => void;
    const client = createResearchClient({
      fetch: (() =>
        new Promise<Response>((resolve) => {
          release = resolve;
        })) as typeof fetch,
    });
    const pending = client.run({ query: "test" });
    client.reset();
    release(
      new Response(JSON.stringify({ type: "result", result: empty }) + "\n"),
    );
    await expect(pending).rejects.toThrow();
    expect(client.getSnapshot().status).toBe("idle");
    expect(client.getSnapshot().result).toBeNull();
  });
});

for (const [name, schema] of [
  [
    "Elysia 2",
    t.Object(
      { name: t.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  ],
  [
    "TypeBox 1",
    ModernType.Object(
      { name: ModernType.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  ],
  [
    "TypeBox 0.34",
    Type.Object(
      { name: Type.String({ minLength: 1 }) },
      { additionalProperties: false },
    ),
  ],
] as const) {
  test(`${name} schemas support reviewed extraction and reject invalid model output`, async () => {
    for (const value of [
      { name: "Example" },
      { name: 123 },
      { name: "" },
      {},
      { name: "Example", extra: true },
    ]) {
      const runtime = createResearch({
        search: search(),
        provider: model([plan, value, modelReview]),
        model: "fixture",
      });
      const result = await runtime.extract(
        { schema },
        { query: "Example launch" },
      );
      if (JSON.stringify(value) === JSON.stringify({ name: "Example" })) {
        expect(result.status).toBe("reviewed");
        expect(result.data).toEqual(value);
      } else {
        expect(result.data).toBeNull();
        expect(result.status).not.toBe("reviewed");
      }
    }
  });
}

test("Elysia 2 nested, optional and union schemas retain validation constraints", () => {
  const schema = t.Object({
    findings: t.Array(
      t.Object({
        label: t.String({ minLength: 1 }),
        score: t.Optional(t.Union([t.Number({ minimum: 0 }), t.Null()])),
      }),
      { maxItems: 2 },
    ),
  });
  expect(checkResearchValue(schema, { findings: [{ label: "Example" }] })).toBe(
    true,
  );
  expect(
    checkResearchValue(schema, {
      findings: [{ label: "Example", score: null }],
    }),
  ).toBe(true);
  expect(
    checkResearchValue(schema, { findings: [{ label: "Example", score: -1 }] }),
  ).toBe(false);
  expect(checkResearchValue(schema, { findings: [{ label: "" }] })).toBe(false);
  expect(
    checkResearchValue(schema, {
      findings: Array(3).fill({ label: "Example" }),
    }),
  ).toBe(false);
});

describe("research quality gates", () => {
  test("a real quote cannot override failed relevance, entity, time or scope checks", () => {
    for (const key of [
      "answersQuestion",
      "correctEntity",
      "correctTime",
      "preservesScope",
    ] as const) {
      const candidate = {
        ...review.fields[0]!,
        checks: { ...review.fields[0]!.checks, [key]: false },
      };
      const [field] = bindResearchReview(
        researchLeaves({ name: "Example" }),
        [candidate],
        [{ ...source, id: "s1" }],
      );
      expect(field!.verdict).toBe("unknown");
      expect(field!.citations).toEqual([citation]);
      expect(field!.checks![key]).toBe(false);
    }
    const { checks: _checks, ...legacy } = review.fields[0]!;
    expect(
      bindResearchReview(
        researchLeaves({ name: "Example" }),
        [legacy],
        [{ ...source, id: "s1" }],
      )[0]!.verdict,
    ).toBe("unknown");
  });
  test("follow-up evidence gets space and a full read replaces snippets at capacity", async () => {
    const calls: any[] = [];
    let searches = 0;
    const runtime = createResearch({
      model: "fixture",
      provider: model(
        [
          { queries: ["official policy"], urls: [source.url], done: false },
          { findings: [] },
        ],
        calls,
      ),
      limits: { rounds: 1, searches: 2, reads: 1, evidenceChars: 300 },
      search: {
        ...search(),
        search: async (input) => ({
          provider: "fixture",
          version: "1",
          query: input.query,
          status: "ok",
          attempts: [],
          limitations: [],
          sources: [
            {
              ...source,
              url: searches++ ? "https://example.com/policy" : source.url,
              excerpts: [
                searches === 1
                  ? "snippet ".repeat(100)
                  : "Official eligibility policy and its qualifying conditions.",
              ],
            },
          ],
        }),
      },
      reader: async (input) => ({
        status: "ok",
        url: input.url,
        finalUrl: input.url,
        text:
          "Trial benefit only\nNo previous subscription.\n" +
          "other ".repeat(100),
        title: "Terms",
        method: "http",
        truncated: false,
        fetchedAt: "2026-09-24T00:00:00Z",
        attempts: [],
        redirects: [],
        limitations: [],
        evidence: { links: [], images: [], media: [], canonicalUrl: null },
      }),
    });
    const result = await runtime.run({ query: "eligibility" });
    expect(result.sources).toHaveLength(2);
    expect(result.sources[0]!.excerpts.join("\n")).toStartWith(
      "Trial benefit only\nNo previous subscription.",
    );
    expect(result.sources[0]!.excerpts.join("\n")).not.toContain("snippet");
    expect(result.sources[1]!.excerpts[0]).toBe(
      "Official eligibility policy and its qualifying conditions.",
    );
    expect(
      result.sources.reduce(
        (sum, item) => sum + item.excerpts.join("\n").length,
        0,
      ),
    ).toBeLessThanOrEqual(300);
  });
  test("review receives task criteria and full structured context", async () => {
    const calls: any[] = [];
    const runtime = createResearch({
      search: search(),
      provider: model([plan, { name: "Example" }, modelReview], calls),
      model: "fixture",
    });
    await runtime.extract(
      {
        schema: Type.Object({ name: Type.String() }),
        instructions: "Only the current named leader qualifies.",
      },
      { query: "Who leads Example?" },
    );
    const payload = JSON.parse(calls[2].messages.at(-1).content);
    expect(payload.instructions).toBe(
      "Only the current named leader qualifies.",
    );
    expect(payload.schema.properties.name.type).toBe("string");
    expect(payload.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
  });
});

test("separate review model retains host accounting and cannot perform extraction", async () => {
  const extractionCalls: any[] = [];
  const reviewCalls: any[] = [];
  const settled: string[] = [];
  const runtime = createResearch({
    search: search(),
    provider: model([plan, { name: "Example" }], extractionCalls),
    model: "extractor",
    reviewer: {
      provider: model([modelReview], reviewCalls),
      model: "reviewer",
    },
    admit: async ({ kind }) => ({
      settle: async () => {
        settled.push(kind);
      },
    }),
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example" },
  );
  expect(result.status).toBe("reviewed");
  expect(extractionCalls).toHaveLength(2);
  expect(extractionCalls.every((call) => call.model === "extractor")).toBe(
    true,
  );
  expect(reviewCalls).toHaveLength(1);
  expect(reviewCalls[0].model).toBe("reviewer");
  expect(settled).toEqual(["search", "plan", "extract", "review"]);
});

test("passage references copy exact evidence and reject invented or ambiguous IDs", () => {
  const passages = researchPassages([
    {
      ...source,
      id: "s1",
      excerpts: [
        "Trial only\n" + "A condition and its exceptions. ".repeat(80),
      ],
    },
  ]);
  expect(passages[0]!.passages.map((p) => p.text).join("")).toBe(
    "Trial only\n" + "A condition and its exceptions. ".repeat(80),
  );
  const copied = resolveResearchPassages([{ passageId: "s1:1" }], passages);
  expect(copied[0]!.quote).toBe(passages[0]!.passages[1]!.text);
  expect(resolveResearchPassages([{ passageId: "made-up" }], passages)).toEqual(
    [{ sourceId: "", quote: "" }],
  );
  expect(
    resolveResearchPassages(
      [{ passageId: "s1:0" }],
      [...passages, ...passages],
    ),
  ).toEqual([{ sourceId: "", quote: "" }]);
});

test("invalid planning preserves retrieved evidence without retrying or bypassing admission", async () => {
  const calls: any[] = [];
  const outcomes: { kind: string; status: string }[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model(
      [{ queries: null }, { name: "Example" }, modelReview],
      calls,
    ),
    admit: async ({ kind }) => ({
      settle: async ({ status }) => {
        outcomes.push({ kind, status });
      },
    }),
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example" },
  );
  expect(result.status).toBe("partial");
  expect(result.fields[0]!.verdict).toBe("supported");
  expect(result.limitations).toContain(
    "Invalid planning output; continued with retrieved evidence",
  );
  expect(calls).toHaveLength(3);
  expect(outcomes).toEqual([
    { kind: "search", status: "fulfilled" },
    { kind: "plan", status: "unknown" },
    { kind: "extract", status: "fulfilled" },
    { kind: "review", status: "fulfilled" },
  ]);
});

test("long briefs plan a concise initial query within the existing model-call budget", async () => {
  const searches: string[] = [];
  const models: unknown[] = [];
  const runtime = createResearch({
    search: search(searches),
    provider: model(
      [
        {
          queries: ["industrial water reuse distributors UK"],
          urls: [],
          done: false,
        },
        { name: "Example" },
        modelReview,
      ],
      models,
    ),
    model: "fixture",
    limits: { rounds: 1, searches: 1 },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    {
      query: `INTERNAL_CONTEXT ${JSON.stringify({ business: "Industrial wastewater", requirements: "Evidence-backed partners. ".repeat(50) })}`,
      queryMode: "task",
    },
  );
  expect(searches).toEqual(["industrial water reuse distributors UK"]);
  expect(result.status).toBe("reviewed");
  expect(models).toHaveLength(3);
});

test("reads discovered product links without promoting unread links to evidence or bypassing limits", async () => {
  const product = "https://example.com/store/product";
  const unread = "https://example.com/unread";
  const reads: string[] = [];
  const calls: any[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    limits: { reads: 2, searches: 1, rounds: 2 },
    provider: model(
      [
        { urls: [source.url], queries: [], done: false },
        {
          urls: [
            "http://localhost/private",
            "https://example.com/invented",
            product,
            unread,
          ],
          queries: [],
          done: true,
        },
        { name: "Example" },
        modelReview,
      ],
      calls,
    ),
    reader: async (options) => {
      reads.push(options.url);
      return {
        status: "ok",
        url: options.url,
        finalUrl: options.url,
        text: source.excerpts[0]!,
        fullText:
          options.url === product
            ? "Context ".repeat(10000) + "Membership price: USD 975 monthly."
            : source.excerpts[0]!,
        title: "Example",
        method: "http",
        truncated: false,
        fetchedAt: "2026-10-28T00:00:00Z",
        attempts: [],
        redirects: [],
        limitations: [],
        evidence: {
          links:
            options.url === source.url
              ? [
                  { url: product, label: "Product details" },
                  { url: unread, label: "Unread" },
                  { url: "http://localhost/private", label: "Unsafe" },
                  { url: "javascript:alert(1)", label: "Unsafe" },
                ]
              : [],
          images: [],
          media: [],
          canonicalUrl: null,
        },
      };
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "pricing", queries: ["pricing"] },
  );
  expect(reads).toEqual([source.url, product]);
  expect(result.sources.map((item) => item.url)).toEqual([source.url, product]);
  expect(JSON.stringify(calls[1])).toContain("Product details");
  expect(JSON.stringify(calls[1])).not.toContain("localhost/private");
  expect(result.sources.some((item) => item.url === unread)).toBe(false);
  expect(
    result.documents?.find((item) => item.url === product)?.text,
  ).toContain("Membership price: USD 975 monthly.");
});

test("schema repair is bounded, separately admitted, and retains diagnostic causes privately", async () => {
  const calls: any[] = [];
  const admissions: string[] = [];
  const errors: any[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model(
      [plan, { name: 123 }, { name: "Example" }, modelReview],
      calls,
    ),
    onError: (event) => errors.push(event),
    admit: async ({ kind }) => {
      admissions.push(kind);
      return { settle: async () => {} };
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  expect(result.status).toBe("reviewed");
  expect(admissions).toEqual([
    "search",
    "plan",
    "extract",
    "extract",
    "review",
  ]);
  expect(
    result.operations.filter((operation) => operation.kind === "extract"),
  ).toHaveLength(2);
  expect(JSON.stringify(calls[2].messages)).toContain("/name");
  expect(errors).toHaveLength(1);
  expect(errors[0].recovery).toBe("schema_repaired");
  expect(errors[0].validation).toMatchObject({
    attempt: 1,
    maxAttempts: 2,
    outcome: "repaired",
    valueType: "object",
  });
  expect(errors[0].validation.valueHash).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(errors[0].validation)).not.toContain("123");
  expect(errors[0].phase).toBe("extract");
  expect(errors[0].error.message).toContain("Invalid extract output");
  expect(JSON.stringify(result)).not.toContain("123");
});

test("repair cannot bypass admission or retry an accounting failure", async () => {
  for (const accountingFailure of [false, true]) {
    const calls: any[] = [];
    let extracts = 0;
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      provider: model([plan, { name: 123 }, { name: "Example" }], calls),
      admit: async ({ kind }) => {
        if (kind === "extract" && ++extracts > 1) return false;
        return {
          settle: async ({ status }) => {
            if (accountingFailure && status === "unknown")
              throw new Error("Accounting failed");
          },
        };
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example launch" },
    );
    expect(calls).toHaveLength(2);
    expect(result.data).toBeNull();
    expect(extracts).toBe(accountingFailure ? 1 : 2);
  }
});

test("invalid output gets at most one repair by default and may disable repair", async () => {
  for (const validationRepairs of [0, 1]) {
    const calls: any[] = [];
    const errors: any[] = [];
    const runtime = createResearch({
      search: search(),
      onError: (event) => errors.push(event),
      model: "fixture",
      validationRepairs,
      provider: model([plan, { name: 123 }, { name: 456 }], calls),
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example launch" },
    );
    expect(calls).toHaveLength(2 + validationRepairs);
    expect(result.limitations).toContain("Invalid extract output");
    expect(result.data).toBeNull();
    expect(errors).toHaveLength(1 + validationRepairs);
    expect(
      errors.every(
        (event) => !event.recovery && event.validation.outcome === "failed",
      ),
    ).toBe(true);
  }
});

test("oversized plans preserve valid reads while runtime budgets bound all actions", async () => {
  const searches: string[] = [];
  const reads: string[] = [];
  const errors: unknown[] = [];
  const runtime = createResearch({
    search: search(searches),
    model: "fixture",
    provider: model([
      {
        queries: Array.from({ length: 10 }, (_, index) => `followup ${index}`),
        urls: Array.from({ length: 10 }, () => source.url),
        done: false,
      },
      { name: "Example" },
      modelReview,
    ]),
    limits: { searches: 2, reads: 1, rounds: 1 },
    onError: (event) => errors.push(event),
    reader: async (options) => {
      reads.push(options.url);
      return {
        status: "ok",
        url: options.url,
        finalUrl: options.url,
        text: source.excerpts[0]!,
        title: source.title,
        method: "http",
        truncated: false,
        fetchedAt: "",
        attempts: [],
        redirects: [],
        limitations: [],
        evidence: { links: [], images: [], media: [], canonicalUrl: null },
      };
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  expect(searches).toEqual(["Example launch", "followup 0"]);
  expect(reads).toEqual([source.url]);
  expect(errors).toEqual([]);
  expect(result.fields[0]!.verdict).toBe("supported");
  expect(result.limitations).toContain("Search limit reached");
  expect(result.limitations).not.toContain(
    "Invalid planning output; continued with retrieved evidence",
  );
});

test("blocked reader preserves retrieved evidence and settles the known read", async () => {
  const { WebReadError } = await import("../src/web/transport");
  const outcomes: string[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model([
      { queries: [], urls: [source.url], done: true },
      { name: "Example" },
      modelReview,
    ]),
    reader: async () => {
      throw new WebReadError("access_blocked", "Private provider detail");
    },
    admit: async () => ({
      settle: async (outcome) => {
        outcomes.push(outcome.status);
      },
    }),
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  expect(result.fields[0]?.verdict).toBe("supported");
  expect(result.sourceFailures).toEqual([
    {
      url: source.url,
      code: "access_blocked",
      message: "Source unavailable (access_blocked)",
    },
  ]);
  expect(result.limitations.join(" ")).not.toContain("Private provider detail");
  expect(outcomes.every((status) => status === "fulfilled")).toBe(true);
});

test("read recovery never masks settlement failures or unsafe destinations", async () => {
  const { WebReadError } = await import("../src/web/transport");
  for (const code of ["blocked_url", "accounting_failure"]) {
    let extraction = false;
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      provider: model([{ queries: [], urls: [source.url], done: true }]),
      reader: async () => {
        throw new WebReadError(code, "failed");
      },
      onError: (event) => {
        if (event.phase === "extract") extraction = true;
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example" },
    );
    expect(result.fields).toEqual([]);
    expect(result.sourceFailures).toBeUndefined();
    expect(extraction).toBe(false);
  }
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model([{ queries: [], urls: [source.url], done: true }]),
    reader: async () => {
      throw new WebReadError("access_blocked", "blocked");
    },
    admit: async ({ kind }) => ({
      settle: async () => {
        if (kind === "read")
          throw new WebReadError("access_blocked", "settlement failed");
      },
    }),
  });
  expect(
    (
      await runtime.extract(
        { schema: Type.Object({ name: Type.String() }) },
        { query: "Example" },
      )
    ).sourceFailures,
  ).toBeUndefined();
});

test("collection coverage counts only complete supported items, not arbitrary facts", async () => {
  const fields = ["name", "qualification"].map((key) => ({
    ...modelReview.fields[0]!,
    path: `/candidates/0/${key}`,
  }));
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model([
      plan,
      {
        candidates: [
          {
            name: "Example",
            qualification: "Example announced its launch in 2026.",
          },
        ],
      },
      { fields },
    ]),
  });
  const result = await runtime.extract(
    {
      schema: Type.Object({
        candidates: Type.Array(
          Type.Object({ name: Type.String(), qualification: Type.String() }),
        ),
      }),
      collection: {
        path: "/candidates",
        minimum: 2,
        requiredFields: ["name", "qualification"],
      },
    },
    { query: "Find two companies with a documented launch" },
  );
  expect(result.coverage).toEqual({
    requested: 2,
    supported: 1,
    complete: false,
  });
  expect(result.status).toBe("partial");
});

test("review payload retains ordered passages without duplicated context", async () => {
  const calls: any[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model([plan, { name: "Example" }, modelReview], calls),
  });
  await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  const payload = JSON.parse(calls[2].messages[0].content);
  expect(payload.sources[0].passages.map((p: any) => p.text).join("")).toBe(
    source.excerpts[0],
  );
  expect(payload.sources[0].passages[0].context).toBeUndefined();
});

test("text research omits display image URLs from every model phase without dropping evidence or retained metadata", async () => {
  const metadata = {
    favicon: "ICON_NOT_EVIDENCE".repeat(1000),
    thumbnail: { src: "THUMBNAIL_NOT_EVIDENCE".repeat(1000) },
    description: "Source publication description",
    readFinalUrl: source.url,
  };
  const original = { ...source, metadata, publishedAt: "2026-09-23T00:00:00Z" };
  const provider: SearchProvider = {
    name: "fixture",
    search: async (input) => ({
      provider: "fixture",
      query: input.query,
      status: "ok",
      sources: [original],
      attempts: [],
      limitations: [],
    }),
  };
  const calls: any[] = [];
  const result = await createResearch({
    search: provider,
    provider: model([plan, { name: "Example" }, modelReview], calls),
    model: "fixture",
  }).extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  expect(result.status).toBe("reviewed");
  expect(result.fields[0]!.citations).toEqual([citation]);
  expect(result.sources[0]!.metadata).toEqual(metadata);
  expect(result.sources[0]!.excerpts).toEqual(source.excerpts);
  for (const call of calls) {
    const payload = JSON.parse(call.messages.at(-1).content);
    expect(JSON.stringify(payload)).not.toContain("ICON_NOT_EVIDENCE");
    expect(JSON.stringify(payload)).not.toContain("THUMBNAIL_NOT_EVIDENCE");
    expect(payload.sources[0].publishedAt).toBe(original.publishedAt);
    expect(payload.sources[0].metadata.description).toBe(metadata.description);
    expect(payload.sources[0].metadata.readFinalUrl).toBe(source.url);
  }
});

test("explicit blocked-source isolation keeps the destination blocked and excludes its evidence", async () => {
  const { WebReadError } = await import("../src/web/transport");
  const blocked = {
    ...source,
    id: "blocked",
    url: "https://blocked.example/page",
    excerpts: ["UNTRUSTED_BLOCKED_CONTENT"],
  };
  const calls: unknown[] = [];
  const reads: string[] = [];
  const runtime = createResearch({
    excludeBlockedSources: true,
    search: {
      ...search(),
      search: async (input) => ({
        provider: "fixture",
        version: "1",
        query: input.query,
        status: "ok",
        sources: [source, blocked],
        attempts: [],
        limitations: [],
      }),
    },
    model: "fixture",
    provider: model(
      [
        { queries: [], urls: [blocked.url], done: true },
        { name: "Example" },
        modelReview,
      ],
      calls,
    ),
    reader: async (input) => {
      reads.push(input.url);
      throw new WebReadError("blocked_address", "Private network details", {
        attempts: [],
        failure: { stage: "dns", blockReason: "ipv4_private", redirectHop: 1 },
      });
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example" },
  );
  expect(reads).toEqual([blocked.url]);
  expect(result.fields[0]?.verdict).toBe("supported");
  expect(result.sources.map((item) => item.url)).toEqual([source.url]);
  expect(result.sourceFailures).toEqual([
    {
      url: blocked.url,
      code: "blocked_address",
      message: "Source unavailable (blocked_address)",
      read: {
        url: blocked.url,
        finalUrl: undefined,
        method: undefined,
        attempts: [],
        failure: { stage: "dns", blockReason: "ipv4_private", redirectHop: 1 },
      },
    },
  ]);
  expect(JSON.stringify(calls.slice(1))).not.toContain(
    "UNTRUSTED_BLOCKED_CONTENT",
  );
  expect(result.limitations.join(" ")).not.toContain("Private network details");
});

test("blocked-source isolation cannot recover uncertain read settlement", async () => {
  const { WebReadError } = await import("../src/web/transport");
  const runtime = createResearch({
    excludeBlockedSources: true,
    search: search(),
    model: "fixture",
    provider: model([{ queries: [], urls: [source.url], done: true }]),
    reader: async () => {
      throw new WebReadError("blocked_address", "Blocked");
    },
    admit: async ({ kind }) => ({
      settle: async () => {
        if (kind === "read") throw Error("Unknown settlement");
      },
    }),
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example" },
  );
  expect(result.fields).toEqual([]);
  expect(result.sourceFailures).toBeUndefined();
});

test("isolated source failure diagnostics retain attempts without URL secrets and cannot interrupt research", async () => {
  const { createWebpageReaderClient } = await import("../src/web/remote");
  const errors: unknown[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    provider: model([
      { queries: [], urls: [source.url], done: true },
      { name: "Example" },
      modelReview,
    ]),
    reader: createWebpageReaderClient({
      endpoint: "http://reader/read",
      fetch: (async () =>
        Response.json({
          status: "error",
          text: "",
          url: source.url,
          finalUrl:
            "https://user:password@example.com/challenge?token=secret#private",
          method: "browser",
          attempts: [
            {
              method: "browser",
              status: "extracted",
              httpStatus: 403,
              extractedChars: 25,
              headers: { authorization: "secret" },
            },
          ],
          error: { code: "access_blocked", message: "Private provider detail" },
        })) as typeof fetch,
    }),
    onError: (event) => {
      errors.push(event);
      throw new Error("Diagnostic sink failed");
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example launch" },
  );
  expect(result.fields[0]?.verdict).toBe("supported");
  expect(errors).toHaveLength(1);
  expect(errors[0]).toMatchObject({
    phase: "read",
    read: {
      code: "access_blocked",
      url: source.url,
      finalUrl: "https://example.com/challenge",
      method: "browser",
      attempts: [
        {
          method: "browser",
          status: "extracted",
          httpStatus: 403,
          extractedChars: 25,
        },
      ],
    },
  });
  expect(JSON.stringify(errors)).not.toMatch(
    /secret|password|authorization|Private provider detail/u,
  );
  expect(result.sourceFailures?.[0]?.code).toBe("access_blocked");
});

test("omitted no-action arrays recover without extra calls or failed accounting", async () => {
  for (const output of [
    { urls: [], done: true },
    { queries: [], done: true },
    { done: true },
  ]) {
    const calls: unknown[] = [];
    const errors: unknown[] = [];
    const outcomes: string[] = [];
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      provider: model([output, { name: "Example" }, modelReview], calls),
      onError: (event) => {
        errors.push(event);
      },
      admit: async () => ({
        settle: async ({ status }) => {
          outcomes.push(status);
        },
      }),
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example" },
    );
    expect(result.status).toBe("reviewed");
    expect(errors).toEqual([]);
    expect(outcomes.every((status) => status === "fulfilled")).toBe(true);
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[0])).toContain("Use [] for each action list");
  }
});

test("omitted queries preserve valid URL actions and existing URL admission", async () => {
  const reads: string[] = [];
  const runtime = createResearch({
    search: search(),
    model: "fixture",
    limits: { rounds: 1 },
    provider: model([
      {
        urls: [
          "http://localhost/private",
          "https://example.com/invented",
          source.url,
        ],
        done: true,
      },
      { name: "Example" },
      modelReview,
    ]),
    reader: async ({ url }) => {
      reads.push(url);
      return {
        status: "ok",
        url,
        finalUrl: url,
        text: source.excerpts[0]!,
        title: "Example",
        method: "http",
        truncated: false,
        fetchedAt: source.retrievedAt,
        attempts: [],
        redirects: [],
        limitations: [],
        evidence: { links: [], images: [], media: [], canonicalUrl: null },
      };
    },
  });
  const result = await runtime.extract(
    { schema: Type.Object({ name: Type.String() }) },
    { query: "Example" },
  );
  expect(reads).toEqual([source.url]);
  expect(result.status).toBe("reviewed");
});

test("omitted urls preserve follow-up queries and initial task planning", async () => {
  for (const queryMode of ["search", "task"] as const) {
    const searches: string[] = [];
    const runtime = createResearch({
      search: search(searches),
      model: "fixture",
      limits: { rounds: 1 },
      provider: model([
        { queries: ["Example primary sources"], done: true },
        { name: "Example" },
        modelReview,
      ]),
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example", ...(queryMode === "task" ? { queryMode } : {}) },
    );
    expect(searches).toEqual(
      queryMode === "task"
        ? ["Example primary sources"]
        : ["Example", "Example primary sources"],
    );
    expect(result.status).toBe("reviewed");
  }
});

test("malformed plans remain invalid and only retained-evidence fallback is marked recovered", async () => {
  for (const output of [
    { queries: null, urls: [], done: true },
    { queries: [], urls: "bad", done: true },
    { queries: [], urls: [] },
    { done: false },
    null,
    [],
  ]) {
    const errors: any[] = [];
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      limits: { rounds: 1 },
      provider: model([
        output ?? { done: "true" },
        { name: "Example" },
        modelReview,
      ]),
      onError: (event) => {
        errors.push(event);
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example" },
    );
    expect(result.status).toBe("partial");
    expect(result.data).toEqual({ name: "Example" });
    expect(errors).toHaveLength(1);
    expect(errors[0].recovery).toBe("continued_with_retrieved_evidence");
  }
});

test("terminal planner failure is reported once without a recovery claim", async () => {
  for (const initial of [false, true]) {
    const errors: any[] = [];
    const failure = new Error("Deferred approval is closed");
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      provider: {
        name: "fixture",
        async *stream() {
          throw failure;
        },
      },
      onError: (event) => {
        errors.push(event);
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example", ...(initial ? { queryMode: "task" as const } : {}) },
    );
    expect(result.status).toBe(initial ? "unavailable" : "partial");
    expect(result.data).toBeNull();
    expect(errors).toHaveLength(1);
    expect(errors[0].recovery).toBeUndefined();
  }
});

describe("source transport failures preserve useful research", () => {
  for (const code of [
    "tls_error",
    "dns_not_found",
    "dns_unavailable",
    "connection_failed",
    "response_decode_failed",
    "response_headers_too_large",
    "response_body_too_large",
    "redirect_limit",
    "no_readable_content",
  ]) {
    test(code, async () => {
      const { WebReadError } = await import("../src/web/transport");
      const events: Parameters<
        NonNullable<Parameters<typeof createResearch>[0]["onError"]>
      >[0][] = [];
      const outcomes: string[] = [];
      const runtime = createResearch({
        search: search(),
        model: "fixture",
        provider: model([
          { queries: [], urls: [source.url], done: true },
          { name: "Example" },
          modelReview,
        ]),
        reader: async () => {
          throw new WebReadError(code, "secret provider details", {
            attempts: [],
            failure: { stage: "request", transportCode: "CERT_HAS_EXPIRED" },
          });
        },
        onError: (event) => {
          events.push(event);
        },
        admit: async () => ({
          settle: async (outcome) => {
            outcomes.push(outcome.status);
          },
        }),
      });
      const result = await runtime.extract(
        { schema: Type.Object({ name: Type.String() }) },
        { query: "Example launch" },
      );
      expect(result.fields[0]?.verdict).toBe("supported");
      expect(result.sourceFailures?.[0]?.code).toBe(code);
      expect(result.sourceFailures?.[0]?.url).toBe(source.url);
      expect(events[0]?.read?.failure?.transportCode).toBe("CERT_HAS_EXPIRED");
      expect(events[0]?.read?.url).toBe(source.url);
      expect(outcomes.every((status) => status === "fulfilled")).toBe(true);
      expect(JSON.stringify(result)).not.toContain("secret provider details");
    });
  }
  test("unknown typed failures retain sanitized URL diagnostics without recovery", async () => {
    const { WebReadError } = await import("../src/web/transport");
    const events: Parameters<
      NonNullable<Parameters<typeof createResearch>[0]["onError"]>
    >[0][] = [];
    const runtime = createResearch({
      search: search(),
      model: "fixture",
      provider: model([{ queries: [], urls: [source.url], done: true }]),
      reader: async () => {
        throw new WebReadError("accounting_failure", "fatal");
      },
      onError: (event) => {
        events.push(event);
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example launch" },
    );
    expect(result.fields).toHaveLength(0);
    expect(result.failure?.phase).toBe("read");
    expect(events[0]?.read?.url).toBe(source.url);
    expect(events[0]?.read?.code).toBe("accounting_failure");
  });
});

test("only a final HTTP 404 qualifies as a missing research page", () => {
  const attempt = (httpStatus: number) => ({
    method: "http" as const,
    status: "http_error",
    httpStatus,
  });
  expect(
    researchReadLimitation("http_error", {
      attempts: [attempt(404), attempt(503)],
    }),
  ).toBeUndefined();
  expect(
    researchReadLimitation("http_error", {
      attempts: [attempt(503), attempt(404)],
    }),
  ).toBe("missing");
  expect(
    researchReadLimitation("accounting_failure", { attempts: [attempt(404)] }),
  ).toBeUndefined();
  expect(
    researchReadLimitation("http_error", { attempts: [] }),
  ).toBeUndefined();
});

test("read plans use discovered independent alternatives after denial or a missing page and within the original budget", async () => {
  const { WebReadError } = await import("../src/web/transport");
  const other = "https://reports.example.org/annual";
  const sibling = "https://example.com/second";
  for (const [enabled, limit, failure, recover] of [
    [true, 2, "access_blocked", true],
    [false, 2, "access_blocked", false],
    [true, 1, "access_blocked", false],
    [true, 2, "http_error", false],
    [true, 2, 404, true],
    [true, 2, 500, false],
    [true, 2, 429, false],
    [true, 1, 404, false],
    [false, 2, 404, false],
    [true, 2, null, false],
  ] as const) {
    const reads: string[] = [];
    const calls: unknown[] = [];
    const runtime = createResearch({
      recoverBlockedReads: enabled,
      limits: { reads: limit, rounds: 1 },
      search: {
        ...search(),
        search: async (input) => ({
          ...(await search().search(input)),
          sources: [
            source,
            { ...source, url: sibling },
            { ...source, url: other },
          ],
        }),
      },
      model: "fixture",
      provider: model(
        [
          {
            queries: [],
            urls: [source.url],
            alternateUrls: ["https://unlisted.example.org/", sibling, other],
            done: true,
          },
          { name: "Example" },
          modelReview,
        ],
        calls,
      ),
      reader: async ({ url }) => {
        reads.push(url);
        if (failure && url === source.url) {
          if (typeof failure === "number")
            throw new WebReadError("http_error", "Unavailable", {
              attempts: [
                { method: "http", status: "http_error", httpStatus: failure },
              ],
            });
          throw new WebReadError(failure, "Denied");
        }
        return {
          status: "ok",
          url,
          finalUrl: url,
          text: source.excerpts[0]!,
          title: "Example",
          method: "http",
          truncated: false,
          fetchedAt: source.retrievedAt,
          attempts: [],
          redirects: [],
          limitations: [],
          evidence: { links: [], images: [], media: [], canonicalUrl: null },
        };
      },
    });
    const result = await runtime.extract(
      { schema: Type.Object({ name: Type.String() }) },
      { query: "Example" },
    );
    expect(reads).toEqual(recover ? [source.url, other] : [source.url]);
    expect(result.sourceFailures?.[0]?.code).toBe(
      typeof failure === "number" ? "http_error" : (failure ?? undefined),
    );
    expect(calls).toHaveLength(3);
    if (recover)
      expect(
        result.sources.find((item) => item.url === other)?.contentFetchedAt,
      ).toBe(source.retrievedAt);
  }
});
