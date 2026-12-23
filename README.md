# @absolutejs/rag

A standalone RAG runtime for Bun and Elysia applications covering document ingestion, chunking, embeddings, hybrid retrieval, reranking, source synchronization, evaluation, client primitives, and framework bindings.

## Installation

```sh
bun add @absolutejs/rag @absolutejs/sync@4.5.0
```

## Quick start

```ts
import {
	createInMemoryRAGStore,
	createRAGCollection,
	ingestRAGDocuments,
	openaiEmbeddings,
	searchDocuments
} from '@absolutejs/rag';

const collection = createRAGCollection({
	embedding: openaiEmbeddings({
		apiKey: process.env.OPENAI_API_KEY ?? '',
		defaultModel: 'text-embedding-3-small'
	}),
	store: createInMemoryRAGStore()
});

await ingestRAGDocuments(collection, {
	documents: [{ id: 'intro', text: 'AbsoluteJS ships typed Bun primitives.' }]
});

const results = await searchDocuments(collection, {
	query: 'What does AbsoluteJS ship?',
	topK: 3
});
```

## Retrieval and storage

The built-in memory store supports development and tests. Published adapters provide PostgreSQL with pgvector, SQLite with optional vec0 acceleration, and Pinecone behind the same `RAGVectorStore` contract. Lexical and vector results can be fused, transformed, and reranked with provider or heuristic rerankers.

### Retrieval channel requirements

Lexical and hybrid retrieval require a store implementing `queryLexical`.
A backend without that capability raises an actionable error before vector
embedding/search instead of silently returning vector-only or empty results.
Explicit vector retrieval remains supported on vector-only backends. Configure
a lexical-capable adapter before requesting hybrid retrieval; a mode flag does
not add a missing backend capability.

The built-in heuristic strategy preserves the requested retrieval mode when a
query is scoped by source or document ID. Scope narrows the searchable corpus;
it does not remove the need for exact keyword matches within that corpus.

## Ingestion and source sync

The ingestion pipeline handles files, directories, uploads, URLs, PDFs, office documents, archives, images, and media transcripts. Scheduled connectors can keep collections synchronized from email, GitHub, sitemaps, feeds, directories, and S3-compatible storage.

Feed, sitemap and site-discovery sync sources use the bounded, DNS-pinned public
web transport through final document ingestion. Private addresses and unsafe
redirect destinations are rejected. Site discovery identifies itself as
`AbsoluteJSReader/1.0`, respects agent-specific robots rules, `Allow`, wildcards
and query paths, and checks each page redirect against its destination's policy.
A robots 4xx response permits crawling except 429; network errors, 429 and 5xx
abort the sync before reconciliation, preserving previously indexed documents.
Robots policies are cached only within one sync run. A trusted host can inject
`fetchResource` for isolated readers or deterministic tests; that adapter must
preserve DNS pinning, response bounds and redirect validation. Direct URL and
GitHub sync behavior is unchanged. Durable scheduling and corpus-wide crawl
budgets remain separate from these source-level protections.

PDF uploads use the built-in PDF.js reader to decode compressed streams and
font encodings, with page numbers retained in native text blocks for citations.
The reader processes pages sequentially and does not impose an application
intake page count or character limit. Upload/storage budgets and model context
budgets belong to their respective layers; RAG chunks the extracted text for
retrieval rather than sending the whole PDF to a model.

Scanned or image-only PDFs need an explicitly configured OCR provider through
`createRAGPDFOCRExtractor({ provider })`. Empty text layers fail clearly in the
default extractor. Invalid or password-protected documents propagate reader
errors; they are not indexed from raw PDF operators. The PDF worker is included
in the server bundle, including compiled Bun applications.

## Quality and evaluation

`@absolutejs/rag/quality` evaluates retrieval relevance and answer grounding, compares strategies and rerankers, and records runs against a baseline so retrieval changes can be tested before release.

## Health checks

`@absolutejs/rag/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createRAGHealthChecks } from "@absolutejs/rag/health";

const checker = createHealthChecker({
  checks: createRAGHealthChecks({ group: "Search" }),
});
```

There is nothing to wire: collections, providers, syncs, the web index and
research record as they run.

| Check                 | Audience | Warns                                                                                                                    | Fails                                                                                                       |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `rag_search`          | public   | a search failed                                                                                                          | searches fail 3 times in a row                                                                              |
| `rag_answers`         | public   | an answer failed or wasn't saved                                                                                         | 3 in a row                                                                                                  |
| `rag_indexing`        | public   | adding content failed                                                                                                    | 3 in a row                                                                                                  |
| `rag_embeddings`      | team     | a call failed, or text was embedded with the stand-in (no embedding provider configured)                                 | 3 in a row, or at once for refused credentials, spent credit, an unknown model or vectors of the wrong size |
| `rag_embedding_cache` | team     | the cache can't be read or written                                                                                       | never: text is only paid for again                                                                          |
| `rag_reranking`       | team     | a call failed                                                                                                            | 3 in a row, or at once as above                                                                             |
| `rag_store`           | team     | a query, write or removal failed                                                                                         | 3 in a row for one operation                                                                                |
| `rag_extraction`      | team     | OCR or transcription failed                                                                                              | 3 in a row, or at once as above                                                                             |
| `rag_sources`         | team     | a source's last sync failed, a sync has run for over an hour, a schedule didn't run, or old search traces aren't removed | every source fails 3 syncs in a row, or a schedule can't run                                                |
| `rag_web_index`       | team     | a crawl failed or has run for over an hour                                                                               | 3 crawls in a row fail, or the worker stopped for good                                                      |
| `rag_research`        | public   | a run failed                                                                                                             | 3 in a row, or at once as above                                                                             |
| `rag_saved_state`     | team     | sync progress, job history or search traces can't be saved or read                                                       | 3 in a row                                                                                                  |

Quiet is never broken. These never count against the app: a document no reader
can open, a scan without words, a few websites being down, a denied research
budget, and work its caller cancelled. Each provider, index and operation is
judged by itself, so one that always fails can't hide behind the others.
Messages never hold queries, document text, source names or a provider's
answer.

Syncs and crawls can be hours apart, so their last result counts until they run
again. One that hasn't run again in 24 hours (`forgetAfterMs`) is dropped,
unless the manager has `loadState`: then the saved record decides, also when
another instance ran the sync since.

Store adapters say what kind of failure an error is with
`ragFailure("schema", message, { cause })` from `@absolutejs/rag/health`, which
also exports `watchRAG`, `recordRAGSuccess` and `recordRAGFailure`. Without a
hint, Postgres SQLSTATEs and SQLite result codes are read: missing tables or
extension (fails at once), locked or out of connections, read-only, out of
space and corrupt data. A store with no embedding provider embeds with
`createRAGVector`, which counts letters, so `rag_embeddings` warns while it is
used.

Options: `windowMs` (5 min), `failAfter` (3), `stuckAfterMs` (1 h),
`forgetAfterMs` (24 h), `graceMs` (2 min after start, while a failing check
passes with `observed.wouldBe`), `exclude` and `describe`. The log is per
process: each instance reports what it saw itself. A collection or embedding
function you write yourself is recorded when it goes through
`createRAGCollection`; OCR and transcription go through `createRAGOCRProvider`
and `createRAGMediaTranscriber`. The chat model's own calls are in
`@absolutejs/ai/health`.

## Client and framework entry points

- `@absolutejs/rag/client` and `/client/ui` provide browser-side primitives.
- `@absolutejs/rag/react`, `/vue`, `/svelte`, and `/angular` provide framework bindings.
- `@absolutejs/rag/adapter-kit` exposes the contracts used by vector-store adapters.
- `@absolutejs/rag/ui` exposes presentation-neutral UI contracts.

Pair the retrieval runtime with `@absolutejs/ai` when retrieved context should feed a model or streaming assistant.

### Verbatim original text evidence

Use `chunkRAGOriginalText({ sourceId, version, text }, options)` when citations
must resolve against an immutable text original. This opt-in path preserves
whitespace and Unicode instead of normalizing or extracting document formats.
Each chunk includes `metadata.sourceLocator` with the source ID, immutable
version and UTF-16 `start`/`end` offsets. `readRAGOriginalText` validates identity,
version and range before returning the exact original slice. Store and authorize
the original separately; a locator is not an access grant.

`createRAGOriginalTextTools({ collection, filter, loadSource, budget })` provides
`search_text_source` and `read_text_source` AI tools. It requests real hybrid
retrieval with diversity and verifies evidence against originals. `filter` is a
server-owned scope; `loadSource(id, version)` must reauthorize every read and
return `null` for inaccessible/deleted versions. The tools require
`budget: { maxTokens, countTokens }` using the model tokenizer and a budget
reserved by the AI context policy. Whole passages are selected within that
budget; omitted passages are flagged rather than silently truncated. Add the
final tools/instructions before budgeting the model request. Search traces are
available through `onTrace`; they contain retrieval metadata and should not be
copied wholesale into public logs. Servers may set `searchTopK` to an integer
from 1 to 48 (default 12) for a smaller initial evidence lookup. Candidate ranking
still considers up to 48 matches; authorization and token-budget checks are
unchanged. A small initial result set does not establish that other facts are
absent: retain broader search/read tools for missing or ambiguous evidence.

Keyword matching uses Unicode word segmentation and canonical normalization.
English suffix rules only apply to ASCII words. This improves multilingual exact
matches; it does not replace evaluation of the selected embedding model.

#### AI context policy compatibility

With the AI 0.1 context-policy release, RAG chat validates the final assembled
retrieval context before every model request. Its `contextPolicy` config is
forwarded to both WebSocket and SSE generation. Use a working token target or a
saved-source recovery callback when appropriate. Providers without capacity
support require an explicit `contextPolicy: false` raw opt-out. Older supported
AI peers retain their previous behavior; upgrading RAG alone does not add the AI
0.1 capacity policy. No model-capacity numbers are defined in RAG.

### Reversible quote references

`createRAGQuoteReferences()` creates a request-scoped registry for compressing
already-verified original-text tool results. `encodeToolResult(json)` replaces
passage text with sentence entries `{ citation, text }`; `resolve(citation)`
restores the exact registered sentence. Repeated sentences reuse a reference,
and unknown references throw. Search and single-range read envelopes are
supported; unrecognized tool results pass through unchanged.

Keep the registry alive across prefetch, lookups and completion, then discard
it. Only encode server-owned original-text tool results. References are not
access controls or durable source IDs: reauthorize and validate restored quotes
against the originals before saving a result. This is opt-in; it does not change
the original-text tools, stored originals or their existing result format.

### Migration to 0.30

Construct the document loader once from trusted server configuration. Authorize
each requested object separately. Only include origins whose paths are safe for
the caller to read. The loader permits exact HTTPS origins, pins public DNS
answers, rejects redirects and defaults to 10 MiB per response and 30 seconds.
Batch imports fetch up to four documents at once. Limit total batch sizes at
the host as the returned documents still consume memory.

```ts
import { createRAGDocumentURLLoader, loadRAGDocumentFromURL } from '@absolutejs/rag';

const documentURLLoader = createRAGDocumentURLLoader({
  allowedOrigins: ['https://files.example.com'],
});
const doc = await loadRAGDocumentFromURL(
  { url: 'https://files.example.com/guide.pdf' },
  documentURLLoader,
);
```

Pass the loader as the second argument to `loadRAGDocumentsFromURLs` and
`buildRAGUpsertInputFromURLs` too. Set `documentURLLoader` in `ragChat`,
`createRAGCollection`, URL sync and GitHub sync to enable URL imports.
For GitHub downloads include the exact raw file origin, typically
`https://raw.githubusercontent.com`. Keep GitHub API configuration server-side.
The contents API no longer follows redirects.

Read private objects with the authorized storage SDK and supply the bytes
through `loadRAGDocumentUpload` or `loadRAGDocumentsFromUploads`. Keep secrets
out of paths, source IDs, titles and custom metadata. Query-bearing URLs now
derive opaque source identifiers. Rotating the query changes that identifier.
Review existing sync identities before resyncing and use stable object IDs with
private uploads.

Public feeds, sitemaps and site discovery use Search with robots checks.
Cross-origin redirects need a server-configured `allowedRedirectOrigins` list
of exact HTTPS destinations. Review the same setting for public web readers.

### Public websites and JavaScript rendering

`loadRAGDocumentFromURL` loads a document; use `prepareRAGDocument(doc).normalizedText`
for readable text. URL loading now honors response MIME types on extensionless URLs.
For public websites, `@absolutejs/rag/web` provides `readRAGWebpage` with bounded
responses, timeouts, prepared text, final URL, title, truncation and per-attempt
retrieval diagnostics. It tries static HTML first and requests a browser for thin
or empty application shells. A missing renderer returns `rendering_required`,
not a claim that the website contains no information.

```ts
import { readRAGWebpage } from '@absolutejs/rag/web';
import { createPlaywrightWebRenderer } from '@absolutejs/rag/web/playwright';

const browser = createPlaywrightWebRenderer();
try {
  const page = await readRAGWebpage({
    url: 'https://example.com',
    render: browser.render,
  });
  // Check page.status and page.error before treating page.text as complete evidence.
} finally {
  await browser.close();
}
```

The browser adapter requires the optional `playwright-core` peer and an installed
Chromium browser (`playwright-core install --with-deps chromium`). Hosts should
run it in a separate unprivileged process, limit concurrency, and apply memory
limits. Contexts do not share cookies; service workers and WebSockets are blocked.
HTTP resources and redirect hops use validated public destinations with the DNS
answer pinned to each connection. Browser resource counts and response sizes are
bounded. The reader does not bypass login, CAPTCHA or access restrictions, and
reports these failures separately from incomplete rendering. A page read is not
a crawl of every page on a domain. Host-supplied renderers/fetch implementations
must enforce equivalent network controls.

### Research related website pages with attributable evidence

`readRAGWebsite` from `@absolutejs/rag/web` reads up to eight pages by default, balancing
same-origin customer, service and company pages so service details are not
starved by large case-study archives. The configurable ceiling is twelve pages;
the overall deadline remains 75 seconds and default text budget is 48,000 characters. Pass the
optional Playwright renderer as for `readRAGWebpage`. `maxPages: 1` retains a
single-page read; `mode: "browser"` retries content missed by static extraction.
Results attribute text to exact page URLs and retain per-page redirects,
retrieval attempts, semantic image labels, link destinations, media URLs and
available caption text. Coverage includes unvisited relevant links and deadline
limits. `incompleteReads` identifies failed, partial or truncated page reads;
unvisited links and successful browser fallback are not failed reads.
`stopReason` distinguishes a page limit, deadline and exhausted relevant links.
A per-call limit is not a reason to stop research when a material question remains:
use targeted follow-up reads. Present business answers first and keep technical
diagnostics for explicit debugging requests. HTTP redirects carry their actual status; client navigation is labeled
separately. Empty image labels are not proof of an absent client list, and media
URLs are not proof that a video was watched. Consumers must cite source URLs,
distinguish extracted evidence from inference, and finish the requested research
without treating a successful page fetch as complete company coverage.

Website results also lead with a `sources` array containing each readable page's
`title`, `url` and ready-to-use Markdown `citation`, repeated next to that page's
evidence text. Failed pages and unvisited links are not citable source entries.
`citationRequirements` asks consumers to place links beside supported claims,
avoid unsupported exclusions or ownership relationships, and keep verified brand
changes brief. Host applications still control their generated final answers.

`kind: "website_evidence"` identifies a website research result. `documents`
binds each bounded text excerpt to a source ID, while source entries provide
compact numbered `inlineCitation` links. This lets adapters present source-local
evidence without dumping raw retrieval metadata into a model's response context.
The combined document text respects `maxChars`; truncated excerpts are marked.

### Scanned and mixed PDFs

`createRAGPagedPDFExtractor({ provider, signal, onProgress })` preserves native
text pages and sends image-bearing pages individually to a configured
`RAGOCRProvider`. It also handles pages with visible drawing operations but no
extractable text. This catches scans inside otherwise readable documents; a
long embedded header does not cause a scanned body to be skipped. Page numbers
and native/OCR provenance remain attached to each extracted document. Native
text omitted by OCR is retained alongside the transcription.

The provider receives a valid one-page PDF plus its original `pageNumber` and
`pageCount` in metadata. The host owns credentials, metering, and model output
limits; providers must reject truncated responses. Page failures reject the
whole extraction instead of reporting an incomplete document as complete.
`signal` is checked between pages and after OCR; pass the same signal into the
provider to cancel its in-flight request. `onProgress` reports completed pages.
Blank pages are skipped; an entirely unreadable document is rejected.

`createWebsiteReaderClient` from `@absolutejs/rag/web` connects to a trusted host-managed reader service and validates its status, text, source URLs and limitations. Configure the service endpoint and inject a static fallback. The client reserves fallback time within one total deadline, propagates caller cancellation, and keeps service saturation retryable. RAG's public HTTP/HTTPS reader shares the low-level pinned transport with `@absolutejs/egress/transport`; egress still enforces its own allowlisted HTTPS policy.

## Web research workflows

See [RESEARCH.md](./RESEARCH.md) for the research plugin, six framework flows, schema extraction, field evidence review, company discovery, durable batches, monitoring, spending policy, agent tools, and evaluation.


### Bounded PDF inspection (Bun on Linux)

`inspectBoundedPDF(path, options)` reads a stored PDF through Poppler subprocesses,
not an in-process JavaScript PDF parser. Install `poppler-utils` and `util-linux`
(`/usr/bin/prlimit`) on the host. Missing tools fail explicitly; there is no
unbounded fallback. Subprocesses receive only PATH and locale settings.

Defaults: 100 MiB input, 10,000 pages, 512 MiB address space per process,
30 seconds wall time and CPU time per command, 4 MiB captured output, and
16 MiB output files. `renderPage` produces a PNG at most 1600 pixels on its
longest side. `readPage` returns native text and `needsOCR`; exactly white
pages do not require OCR, while image-bearing or vector-only content does.
These are processing safeguards, not a claim that every file below the size
limit is valid or inexpensive.

Hosts must bound concurrent invocations and total extracted text, preserve the
original, checkpoint completed pages, and obtain any required spending approval
before OCR. Pass an `AbortSignal` to stop parsing on cancellation or deadline.
`RAGPDFSafetyError` exposes a classification and sanitized command/limit/timing
diagnostics without raw document content, filesystem paths or tool stderr.

```ts
const pdf = await inspectBoundedPDF(savedPath, { signal });
const first = await pdf.readPage(1);
// Preserve native text. If needsOCR, obtain approval before paid processing.
```

### Indexing committed chat history

Use createRAGSnapshotSyncSource with a stable ID per linked account. Bind readDocuments to a complete, authorized store snapshot. Listing and deletion must be enabled on the index so redacted or removed messages disappear. A failed or partial read must throw before returning a snapshot. The host supplies the access-controlled collection used for retrieval.

```ts
const source = createRAGSnapshotSyncSource({
  id: JSON.stringify([account.provider, account.connectionId]),
  label: "Chat history",
  readDocuments: async () => (await store.listMessages(account)).flatMap(message =>
    message.text ? [{
      id: JSON.stringify([message.conversationId, message.id]),
      text: message.text,
      metadata: { conversationId: message.conversationId, sentAt: message.sentAt.toISOString() },
    }] : []
  ),
});
```

Register createRAGSourceSchedule({name, pattern, sourceId, enqueue}) with Sync. The enqueue callback submits the source ID to the host queue. Its worker calls runRAGSourceJob(manager, sourceId), which waits for ingestion and propagates failures. Standalone hosts can keep using createRAGSyncScheduler.

## Migrating to 0.33

Install [Billing 0.27](https://github.com/absolutejs/billing/blob/main/docs/spend.md) and use AI 0.13 for generation. Wrap indexing, queries and stream consumption in the same authorized run. Embedding, reranking, OCR and transcription each require admission, including custom provider factories. Use an explicit trusted local policy for offline providers. Bind the exact provider, model, destination and request at the enforcing gateway. Treat arbitrary chargeable callbacks outside these factories as paid tools and wrap them with `paidTool`. Configure a fresh authorization after reviewed recovery.

## Migrating rerankers to 0.34

Use trusted HTTPS base URLs without credentials, query strings or fragments. Replace mock and proxy responses with the vendor shape. Voyage returns data, Cohere and Jina return results. Return exactly the requested number of distinct, in-range integer indices with finite numeric relevance_score fields. Remove reliance on score aliases, partial results or HTTP response text. Failures retain the vendor name and HTTP error status when available. Keep detailed diagnostics with the provider.

Submit a nonblank query and nonblank chunk text, each up to 128,000 UTF-8 bytes. Supply a nonblank chunkId up to 4,096 bytes. Use positive integer topK and candidateTopK, at most 1,000 selected candidates and a 4 MiB request budget. Responses are limited to 1 MiB. The total timeout defaults to 30 seconds. Set timeoutMs from 1 to 60,000. Voyage truncation is disabled, so chunk oversized documents before ranking.

Direct adapters still require an independent Billing policy for paid work. For managed Voyage rerank-2 use the provider returned by AI Gateway's createRerankGateway. Keep that provider inside its authorized run. Cohere and Jina have no managed paid route. The pure prepareRanking helper is exported from @absolutejs/rag/rerank for bounded input snapshots and strict response mapping.

### Migrating OCR to 0.35

Upgrade to Documents 0.2. Only use `trust: "local"` with trusted local implementations in image, PDF and paged extractors. Plaintext local checkpoints do not prevent duplicate remote submissions. Protect or remove old checkpoints according to host policy.

For paid PDF extraction, pass `createManagedRAGPDFExtractor({gateway, authorize})` in your extractors. Construct an [OCR gateway](https://github.com/absolutejs/ai-gateway#managed-pdf-recognition) per authenticated tenant and mode. The trusted authorize callback receives the SHA-256 of a private input snapshot and must return a fresh, narrowly bounded grant for that document. The gateway owns the spend run. Use gateway.resume for read-only recovery. Authorize additional work only after review. Protect the downstream index, metadata and extracted text as sensitive data.

Direct OCR clients remain outside managed Gateway spend. They still use RAG's Billing hook. Use explicit defaultModel values. The supported hosted set is claude-sonnet-5-5, gemini-3.8-flash, gpt-5.4-mini-2026-03-17 and gpt-4.1-mini on their respective providers. Review [Claude retirements](https://platform.claude.com/docs/en/about-claude/model-deprecations) and [Gemini redirects](https://ai.google.dev/gemini-api/docs/deprecations) before changing pins. Compatible endpoints and Ollama require host-verified model IDs. Requests require HTTPS except loopback Ollama. Limits are 8 MiB input, 12 MiB JSON request, 2,048 generated tokens, 1 MiB response and 30 seconds. Clients require explicit completion and reject truncation. Never retry ambiguous provider failures blindly.

### Recorded media in 0.36

Use createManagedRAGMediaExtractor with a tenant-scoped upload gateway from AI Gateway 0.5 and an authorize(sha256) callback issuing a new file grant. Run extraction outside an existing spend run. Only normalized audio is sent. Returned timestamps are chunk boundaries, with no inferred speakers. Use gateway.resume to recover protected output. Treat unverified replies and lost transcripts as review cases. Local createRAGMediaFileExtractor now requires trust set to local.

Direct clients remain under the host Billing hook with a 24 MB file cap, 1 MiB JSON reply cap and 30-second deadline. OpenAI uses [gpt-transcribe with JSON](https://developers.openai.com/api/docs/guides/speech-to-text). Compatible servers and [Ollama](https://docs.ollama.com/api/audio-transcriptions) require explicit audio model IDs and multipart transcription support. Use HTTPS except for loopback Ollama. Treat timeouts as uncertain.

## Email migration in 0.38

Live Gmail, Graph and IMAP readers take access from Email 0.15. Remove raw passwords and tokens. Bind tenant, mailbox and provider to a trusted broker that issues fresh expiring leases and checks the exact target before each provider request. Linked Gmail requires tenant, authorize, ownerRef and either bindingId or externalAccountId. Return expiresAt in epoch milliseconds and grantedScopes on every lease. Reauthorize every page and attachment. Errors report a sanitized category. IMAP raw search expressions are retired. Reconcile old cursors offline before reindexing. Keep durable mailbox acceptance separate from indexing and use a transactional outbox when connecting the two.

## Migrating linked accounts

Supply a trusted ScopedLinkedResolver from @absolutejs/linked-providers 0.1 for each tenant, owner, grant, binding, external account and purpose. Set exact scopes and a lease ceiling longer than the requested minimum validity. Recheck permissions on every lease. Stop old workers and adopt existing accounts offline through reviewLinkedAccount. Reauthorize any uncertain account. Pending rotations require reviewed recovery. Only offline test doubles may specify mode "synthetic".

Meta connectors require the broker to lease the page token. Credential metadata no longer supplies tokens. Meta and Google People calls require their official HTTPS origin and reject redirects.

## Breaking sync migration in 0.40

Install Sync 4.5.0 or newer within 4.x for every RAG entry point. Stop all
old workers. Keep file snapshots for offline inspection only. The former
loadState and saveState manager is restricted to explicit synthetic fixtures
with no live providers or external effects.

- Provision the Sync PostgreSQL tables and a protected codec as described in
  Sync's polling migration. Use one stable source ID per tenant. Bind each
  source to the verified destination index, account and configuration revision.
  Derive the binding from trusted configuration. Rotate the revision whenever
  filters, credentials, scope or source definitions change.
- Construct a Sync checkpoint of RAGSyncSourceRecord per source. Validate record
  identity, status and connector-specific metadata. Independently verify the
  baseline and review evidence. Use adoptRAGSyncSource with source, checkpoint,
  baseline, historical snapshot if present, actor, evidence and workersStopped.
  Only idle, completed or disabled baselines are valid. For missing history,
  rebuild a verified baseline. Failed or running imports remain held.
- Pass tenant and a checkpoint(source) factory to createRAGSyncManager.
  Inspect listSyncSources for pendingAttemptId. A pending claim may be active
  or interrupted. No age-based takeover is allowed. Use attemptId to correlate
  effects. For custom connectors, await authorize("page") on every internal
  page and before hidden provider or index operations, honor signal and await
  all work. Use managed collection methods. Direct store access is unavailable.
- Only independent verifyNoEffect proof covering every index write and charge
  allows retries (0–10 attempts beyond the first, delay 0–60000 ms).
  After uncertainty stop workers and review the current revision and attempt.
  Confirm a verified completed record or repair after proving no effect.
  A stopped scheduler cannot undo dispatched operations. A successful run
  commits a new checkpoint. A later scheduled run starts from that checkpoint.
- For queued work, persist the accepted checkpoint revision at enqueue. Use
  `runRAGSourceJob(manager, sourceId, expectedRevision)` and keep the same
  revision on redelivery. Reconcile stale jobs against the ledger before
  issuing a new job. Direct syncSource calls without expectedRevision request
  a new run.

## Managed scheduling in 0.40.1

Use createManagedRAGTask with Queue 0.14.1 createManagedScheduler. Supply
a live createRAGSyncManager, sourceId, tenant, schedule id and configuration
matching the checkpoint scope. Use opaque identifiers. Each scheduled task
prepares the original source revision before dispatch. The accepted source
record must contain the exact scheduleReceipt before Queue can close the
occurrence. Include that field in checkpoint validators and preserve it
during review. Never infer completion from a higher revision alone.

The default path runs inline. For a separate worker provide handoff.enqueue
and handoff.authorizeJob. Persist the exact job and deduplicate by occurrence
key. A successful enqueue is still pending until the worker calls
task.processJob(job, signal) and Queue verifies the source record. In
authorizeJob re-read the authoritative schedule. Match tenant, id, generation,
configuration, key, due, expires and input against the active started or held
occurrence. Require enabled, unexpired, uncancelled work and live permission.
Treat an unavailable or superseded receipt as unknown and reconcile before
scheduling more work. A job queue acknowledgement alone cannot authorize work.

Stop legacy timers and reconcile pending work before cutover. Local
createRAGSyncScheduler rejects duplicate IDs and suppresses overlapping
timer callbacks inside a scheduler. A background callback can return before
its work ends. Local timers and createRAGSourceSchedule provide no ownership
across replicas. Use the managed task for that guarantee.
