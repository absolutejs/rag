import {
  createEgressFetch,
  createEgressPolicy,
  createPinnedHttpsTransport,
  resolvePublicDns,
} from "@absolutejs/egress";
import { createRedirectPolicy } from "@absolutejs/egress/transport";
import { createHash } from "node:crypto";

declare const brand: unique symbol;
/** Server-only capability. Never hydrate this from a request. */
export type RAGDocumentURLLoader = { readonly [brand]: true };
export type RAGDocumentURLLoaderOptions = {
  allowedOrigins: readonly string[];
  maxResponseBytes?: number;
  timeoutMs?: number;
};
type Reader = (url: string) => Promise<Response>;
const readers = new WeakMap<RAGDocumentURLLoader, Reader>();
// Internal test seam and capability registration. Only the pinned factory
// is exposed by the package.
export function registerDocumentReader(reader: Reader): RAGDocumentURLLoader {
  const key = Object.freeze({}) as RAGDocumentURLLoader;
  readers.set(key, reader);
  return key;
}
export function requireDocumentReader(loader?: RAGDocumentURLLoader): Reader {
  const reader = loader && readers.get(loader);
  if (!reader)
    throw new Error(
      "Configure createRAGDocumentURLLoader on the server before importing URLs",
    );
  return reader;
}
export function createRAGDocumentURLLoader(
  options: RAGDocumentURLLoaderOptions,
): RAGDocumentURLLoader {
  return buildDocumentLoader(options, resolvePublicDns);
}
export function buildDocumentLoader(
  {
    allowedOrigins,
    maxResponseBytes = 10485760,
    timeoutMs = 30000,
  }: RAGDocumentURLLoaderOptions,
  resolver: typeof resolvePublicDns,
  request?: typeof import("node:https").request,
): RAGDocumentURLLoader {
  if (!Array.isArray(allowedOrigins) || !allowedOrigins.length)
    throw new Error("Expected explicit HTTPS document origins");
  // Reuse the Egress exact-origin parser and snapshot the approved set.
  const origins = new Set<string>(allowedOrigins);
  createRedirectPolicy([...origins]);
  const urls = [...origins].map((value) => new URL(value));
  if (urls.some((url) => url.hostname.includes("*")))
    throw new Error("Expected explicit HTTPS document origins");
  const send = createEgressFetch({
    policy: createEgressPolicy({
      allowedHosts: urls.map((u) => u.hostname),
      allowedPorts: urls.map((u) => Number(u.port || 443)),
      allowedMethods: ["GET"],
      resolver,
    }),
    maxResponseBytes,
    timeoutMs,
    maxRedirects: 0,
    transport: createPinnedHttpsTransport({ maxResponseBytes, request }),
  });
  return registerDocumentReader(async (raw) => {
    const url = parseDocumentURL(raw);
    if (!origins.has(url.origin)) throw new Error("Document origin denied");
    return send(url, {
      method: "GET",
      headers: { "accept-encoding": "identity" },
    });
  });
}
function parseDocumentURL(raw: string) {
  if (!URL.canParse(raw)) throw new Error("Invalid document URL");
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new Error(
      "Expected an HTTPS document URL without credentials or fragment",
    );
  return url;
}
// Preserve existing plain public source identifiers. Query URLs get an
// opaque stable identifier so signatures and opaque paths stay private.
export function documentSource(raw: string) {
  if (!URL.canParse(raw)) throw new Error("Invalid document URL");
  const url = new URL(raw);
  if (url.username || url.password || url.hash || url.search)
    return (
      url.origin +
      "/.document/" +
      createHash("sha256").update(url.href).digest("hex")
    );
  return raw;
}

export async function mapDocumentURLs<T, U>(
  items: readonly T[],
  load: (item: T) => Promise<U>,
) {
  const results: U[] = [];
  for (let offset = 0; offset < items.length; offset += 4) {
    results.push(
      ...(await Promise.all(items.slice(offset, offset + 4).map(load))),
    );
  }
  return results;
}
