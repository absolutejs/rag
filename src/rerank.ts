/** Shared text-only contract for direct adapters and gateway-owned reranking. */
export type RankCandidate = {
  chunkId: string;
  chunkText: string;
  score: number;
};
export type RankInput<T extends RankCandidate> = {
  query: string;
  results: T[];
  topK: number;
  candidateTopK?: number;
  scoreThreshold?: number;
  model?: string;
};

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid rerank request or response");
}
function text(value: string, max: number) {
  requireValid(
    typeof value === "string" &&
      value.length <= max &&
      value.trim() &&
      value.isWellFormed(),
  );
  const size = Buffer.byteLength(value);
  requireValid(size <= max);
  return size;
}
export function prepareRanking<T extends RankCandidate>(
  input: RankInput<T>,
  limit = 1000,
) {
  const { query, results, topK, candidateTopK, scoreThreshold, model } = input;
  requireValid(
    Array.isArray(results) &&
      Number.isSafeInteger(topK) &&
      topK > 0 &&
      Number.isSafeInteger(limit) &&
      limit > 0 &&
      limit <= 1000,
  );
  requireValid(
    candidateTopK === undefined ||
      (Number.isSafeInteger(candidateTopK) && candidateTopK > 0),
  );
  requireValid(scoreThreshold === undefined || Number.isFinite(scoreThreshold));
  const n = Math.min(candidateTopK ?? results.length, results.length);
  requireValid(n <= limit);
  let bytes = text(query, 128000);
  const candidates: T[] = [];
  const documents: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const item = { ...results[i] } as T;
    bytes += text(item.chunkText, 128000) + text(item.chunkId, 4096);
    requireValid(bytes <= 4 * 1024 * 1024);
    candidates.push(item);
    documents.push(item.chunkText);
    ids.push(item.chunkId);
  }
  const topN = Math.min(topK, n);
  function rank(rows: unknown) {
    requireValid(Array.isArray(rows) && rows.length === topN);
    const seen = new Set<number>();
    const ranked = rows.map((row: unknown) => {
      requireValid(
        row &&
          typeof row === "object" &&
          "index" in row &&
          "relevance_score" in row,
      );
      const { index, relevance_score: score } = row;
      requireValid(
        typeof index === "number" &&
          Number.isSafeInteger(index) &&
          index >= 0 &&
          index < n &&
          !seen.has(index) &&
          typeof score === "number" &&
          Number.isFinite(score),
      );
      seen.add(index);
      return { ...candidates[index]!, score };
    });
    return ranked
      .sort((a, b) => b.score - a.score)
      .filter(
        (item) => scoreThreshold === undefined || item.score >= scoreThreshold,
      );
  }
  return { query, model, documents, ids, topN, rank, scoreThreshold };
}
