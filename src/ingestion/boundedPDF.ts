import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** PDF parsing runs in killable Linux processes with no application credentials.
 * Poppler and util-linux prlimit must be installed by the host. No unsafe fallback. */
export type BoundedPDFOptions = {
  signal?: AbortSignal;
  maxFileBytes?: number;
  maxPages?: number;
  maxOutputBytes?: number;
  memoryBytes?: number;
  timeoutMs?: number;
  executableDirectory?: string;
};
export class RAGPDFSafetyError extends Error {
  diagnostics?: {
    tool: string;
    exitCode?: number;
    elapsedMs: number;
    timedOut: boolean;
    memoryBytes: number;
    maxOutputBytes: number;
  };
  constructor(
    readonly code:
      | "size"
      | "pages"
      | "password"
      | "invalid"
      | "resources"
      | "output",
    message: string,
  ) {
    super(message);
    this.name = "RAGPDFSafetyError";
  }
}
const MIB = 1024 * 1024;
export const inspectBoundedPDF = async (
  path: string,
  options: BoundedPDFOptions = {},
) => {
  for (const [name, value] of Object.entries(options)) {
    if (
      [
        "maxFileBytes",
        "maxPages",
        "maxOutputBytes",
        "memoryBytes",
        "timeoutMs",
      ].includes(name) &&
      (!Number.isSafeInteger(value) || Number(value) <= 0)
    )
      throw new RangeError(`PDF ${name} must be a positive safe integer`);
  }
  options.signal?.throwIfAborted();
  const source = resolve(path);
  const size = (await stat(source)).size;
  if (size > (options.maxFileBytes ?? 100 * MIB))
    throw new RAGPDFSafetyError(
      "size",
      "This PDF exceeds the supported file size. Export a smaller PDF or split it into relevant documents.",
    );
  const header = await Bun.file(source).slice(0, 1024).text();
  if (!header.includes("%PDF-"))
    throw new RAGPDFSafetyError(
      "invalid",
      "This file is not a readable PDF. Export it as PDF again.",
    );
  const run = async (
    tool: string,
    args: string[],
    maxBytes = options.maxOutputBytes ?? 4 * MIB,
  ) => {
    options.signal?.throwIfAborted();
    const started = Date.now();
    let exitCode: number | undefined;
    const executable = options.executableDirectory
      ? join(options.executableDirectory, tool)
      : tool;
    const child = Bun.spawn(
      [
        "/usr/bin/prlimit",
        `--as=${options.memoryBytes ?? 512 * MIB}`,
        "--cpu=30",
        "--fsize=16777216",
        "--nofile=64",
        "--",
        executable,
        ...args,
      ],
      {
        env: { PATH: process.env.PATH, LANG: "C", LC_ALL: "C" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const controller = new AbortController();
    const signal = AbortSignal.any([
      ...(options.signal ? [options.signal] : []),
      controller.signal,
    ]);
    const kill = () => child.kill("SIGKILL");
    signal.addEventListener("abort", kill, { once: true });
    const timer = setTimeout(
      () => controller.abort(),
      options.timeoutMs ?? 30_000,
    );
    const collect = async (
      stream: ReadableStream<Uint8Array>,
      limit: number,
    ) => {
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > limit) {
            kill();
            throw new RAGPDFSafetyError(
              "output",
              "This PDF expands beyond safe processing limits. Export a simpler PDF or split it into relevant documents.",
            );
          }
          chunks.push(part.value);
        }
        return Buffer.concat(chunks);
      } finally {
        reader.releaseLock();
      }
    };
    try {
      if (signal.aborted) kill();
      const [stdout, stderr, exit] = await Promise.all([
        collect(child.stdout, maxBytes),
        collect(child.stderr, 64 * 1024),
        child.exited,
      ]);
      exitCode = exit;
      options.signal?.throwIfAborted();
      if (controller.signal.aborted)
        throw new RAGPDFSafetyError(
          "resources",
          "This PDF exceeded its processing time limit. Export a simpler PDF or split it into relevant documents.",
        );
      if (exit !== 0) {
        if (/password|encrypted/i.test(stderr.toString()))
          throw new RAGPDFSafetyError(
            "password",
            "This PDF is password-protected. Upload an unlocked copy.",
          );
        throw new RAGPDFSafetyError(
          "resources",
          "This PDF could not be processed safely. Export it as a new PDF or split it into relevant documents.",
        );
      }
      return stdout;
    } catch (error) {
      if (error instanceof RAGPDFSafetyError)
        error.diagnostics = {
          tool,
          exitCode,
          elapsedMs: Date.now() - started,
          timedOut: controller.signal.aborted,
          memoryBytes: options.memoryBytes ?? 512 * MIB,
          maxOutputBytes: maxBytes,
        };
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      kill();
      await child.exited;
    }
  };
  const info = (await run("pdfinfo", [source], 64 * 1024)).toString();
  const pages = Number(info.match(/^Pages:\s+(\d+)$/m)?.[1]);
  if (!Number.isSafeInteger(pages) || pages < 1)
    throw new RAGPDFSafetyError(
      "invalid",
      "No readable pages were found in this PDF.",
    );
  if (pages > (options.maxPages ?? 10_000))
    throw new RAGPDFSafetyError(
      "pages",
      "This PDF contains too many pages for one intake document. Split it into relevant documents.",
    );
  const imageList = (await run("pdfimages", ["-list", source])).toString();
  const imagePages = new Set(
    imageList.split("\n").flatMap((line) => {
      const match = line.match(/^\s*(\d+)\s+\d+\s+(?:image|mask|smask)\s/);
      return match ? [Number(match[1])] : [];
    }),
  );
  const readPage = async (page: number) => {
    if (!Number.isInteger(page) || page < 1 || page > pages)
      throw new RangeError("PDF page is outside this document");
    const text = (
      await run("pdftotext", [
        "-f",
        String(page),
        "-l",
        String(page),
        "-layout",
        "-enc",
        "UTF-8",
        source,
        "-",
      ])
    )
      .toString()
      .replaceAll("\f", "")
      .trim();
    let needsOCR = imagePages.has(page) || !text;
    if (!text) {
      // An exactly white raster is blank, not a paid OCR request. Do not infer
      // that vector-only pages are empty: outlined text has no text layer.
      const directory = await mkdtemp(join(tmpdir(), "rag-pdf-blank-"));
      try {
        const output = join(directory, "page");
        await run("pdftoppm", [
          "-f",
          String(page),
          "-l",
          String(page),
          "-singlefile",
          "-scale-to",
          "1600",
          "-gray",
          source,
          output,
        ]);
        const file = `${output}.pgm`;
        if ((await stat(file)).size > 4 * MIB)
          throw new RAGPDFSafetyError(
            "output",
            "The rendered page exceeds safe processing limits.",
          );
        const raster = await readFile(file);
        const header = raster
          .subarray(0, 100)
          .toString("ascii")
          .match(/^P5\n(\d+) (\d+)\n255\n/);
        if (
          !header ||
          raster.length !==
            header[0].length + Number(header[1]) * Number(header[2])
        )
          throw new RAGPDFSafetyError(
            "invalid",
            "This PDF page could not be inspected safely.",
          );
        needsOCR = !raster
          .subarray(header[0].length)
          .every((pixel) => pixel === 255);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
    return { page, text, needsOCR };
  };
  const renderPage = async (page: number) => {
    if (!Number.isInteger(page) || page < 1 || page > pages)
      throw new RangeError("PDF page is outside this document");
    const directory = await mkdtemp(join(tmpdir(), "rag-pdf-page-"));
    try {
      const output = join(directory, "page");
      await run("pdftoppm", [
        "-f",
        String(page),
        "-l",
        String(page),
        "-singlefile",
        "-scale-to",
        "1600",
        "-png",
        source,
        output,
      ]);
      const file = `${output}.png`;
      if ((await stat(file)).size > 16 * MIB)
        throw new RAGPDFSafetyError(
          "output",
          "The rendered page exceeds safe processing limits.",
        );
      return new Uint8Array(await readFile(file));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return { pages, imagePages: [...imagePages], readPage, renderPage };
};
