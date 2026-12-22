export async function readBoundedJson(response: Response, signal: AbortSignal) {
  const limit = 1024 * 1024;
  if (!response.body) throw Error();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (
      signal.aborted ||
      response.status !== 200 ||
      response.redirected ||
      Number(response.headers.get("content-length")) > limit
    )
      throw Error();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let bytes = 0,
      body = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw Error();
      body += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) throw Error();
    return JSON.parse(body + decoder.decode()) as Record<string, unknown>;
  } catch {
    cancel();
    throw Error();
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
