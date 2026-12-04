import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import { inspectBoundedPDF } from "../src/ingestion/boundedPDF";
const directory = process.env.POPPLER_BIN_DIR;
const fixture = async (run: (path: string) => Promise<void>, pages = 100) => {
  const temp = await mkdtemp(join(tmpdir(), "pdf-boundary-"));
  try {
    const doc = await PDFDocument.create();
    for (let i = 1; i <= pages; i++)
      doc.addPage().drawText(`Business evidence page ${i}`);
    const path = join(temp, "business.pdf");
    await writeFile(path, await doc.save());
    await run(path);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
};
test("100-page business PDFs preserve first and final evidence without OCR", () =>
  fixture(async (path) => {
    const pdf = await inspectBoundedPDF(path, {
      executableDirectory: directory,
    });
    expect(pdf.pages).toBe(100);
    expect(pdf.imagePages).toEqual([]);
    expect((await pdf.readPage(1)).text).toContain("page 1");
    expect((await pdf.readPage(100)).text).toContain("page 100");
    await expect(pdf.readPage(101)).rejects.toThrow("outside");
    const raster = await pdf.renderPage(1);
    expect(raster.byteLength).toBeGreaterThan(0);
  }));
test("input, page, expansion and timeout budgets fail explicitly", () =>
  fixture(async (path) => {
    await expect(inspectBoundedPDF(path, { maxFileBytes: 1 })).rejects.toThrow(
      "file size",
    );
    await expect(
      inspectBoundedPDF(path, { executableDirectory: directory, maxPages: 2 }),
    ).rejects.toThrow("too many pages");
    await expect(
      inspectBoundedPDF(path, {
        executableDirectory: directory,
        maxOutputBytes: 20,
      }),
    ).rejects.toThrow("safe processing limits");
    await expect(
      inspectBoundedPDF(path, { executableDirectory: directory, timeoutMs: 1 }),
    ).rejects.toThrow();
  }));
test("malformed input and cancellation never become successful evidence", () =>
  fixture(async (path) => {
    await expect(
      inspectBoundedPDF(path, { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    await writeFile(path, "not a PDF");
    await expect(inspectBoundedPDF(path)).rejects.toThrow("not a readable PDF");
  }));

test(
  "a 100 MiB PDF is accepted and one extra byte is rejected before parsing",
  () =>
    fixture(async (path) => {
      const original = await readFile(path);
      const offset = original
        .toString()
        .match(/startxref\s+(\d+)\s+%%EOF/)?.[1];
      if (!offset) throw Error("Fixture xref missing");
      const suffix = Buffer.from(`\nstartxref\n${offset}\n%%EOF\n`);
      const size = 100 * 1024 * 1024;
      const padded = Buffer.concat([
        original,
        Buffer.from("\n%"),
        Buffer.alloc(size - original.length - suffix.length - 2, 32),
        suffix,
      ]);
      await writeFile(path, padded);
      const pdf = await inspectBoundedPDF(path, {
        executableDirectory: directory,
      });
      expect((await pdf.readPage(1)).text).toContain("Business evidence");
      await writeFile(path, Buffer.concat([padded, Buffer.from(" ")]));
      await expect(
        inspectBoundedPDF(path, { executableDirectory: directory }),
      ).rejects.toThrow("file size");
    }, 1),
  30000,
);

test("scanned and mixed pages are identified, and rendered images remain bounded", () =>
  fixture(async (path) => {
    const pdf = await PDFDocument.create();
    const image = await pdf.embedPng(
      await Bun.file(
        new URL("./fixtures/scanned-evidence.png", import.meta.url),
      ).arrayBuffer(),
    );
    pdf.addPage().drawText("Native text");
    const mixed = pdf.addPage();
    mixed.drawText("Embedded evidence");
    mixed.drawImage(image, { width: 500, height: 125 });
    pdf.addPage().drawImage(image, { width: 500, height: 125 });
    await writeFile(path, await pdf.save());
    const reader = await inspectBoundedPDF(path, {
      executableDirectory: directory,
    });
    expect(reader.imagePages).toEqual([2, 3]);
    expect((await reader.readPage(1)).needsOCR).toBe(false);
    expect((await reader.readPage(2)).text).toContain("Embedded evidence");
    expect((await reader.readPage(3)).needsOCR).toBe(true);
    const png = Buffer.from(await reader.renderPage(3));
    expect(
      Math.max(png.readUInt32BE(16), png.readUInt32BE(20)),
    ).toBeLessThanOrEqual(1600);
  }));

test("blank pages require no paid OCR but vector-only marks still do", () =>
  fixture(async (path) => {
    const doc = await PDFDocument.create();
    doc.addPage();
    doc.addPage().drawRectangle({ x: 50, y: 50, width: 100, height: 20 });
    await writeFile(path, await doc.save());
    const pdf = await inspectBoundedPDF(path, {
      executableDirectory: directory,
    });
    expect(await pdf.readPage(1)).toEqual({
      page: 1,
      text: "",
      needsOCR: false,
    });
    expect((await pdf.readPage(2)).needsOCR).toBe(true);
  }));

test("unsafe resource configurations fail before spawning", () =>
  fixture(async (path) => {
    for (const value of [0, -1, Infinity, NaN, 1.5]) {
      await expect(
        inspectBoundedPDF(path, { timeoutMs: value }),
      ).rejects.toThrow("positive safe integer");
    }
  }));

test("resource diagnostics contain the failing tool and limits without document text", () =>
  fixture(async (path) => {
    try {
      await inspectBoundedPDF(path, {
        executableDirectory: directory,
        maxOutputBytes: 20,
      });
      throw new Error("Expected bounded output failure");
    } catch (error) {
      expect(error).toHaveProperty("code", "output");
      expect(error).toHaveProperty("diagnostics.tool", "pdfimages");
      expect(error).toHaveProperty("diagnostics.maxOutputBytes", 20);
      expect(JSON.stringify(error)).not.toContain("Business evidence");
      expect(JSON.stringify(error)).not.toContain(path);
    }
  }));

test("password protection has actionable classification without exposing credentials", async () => {
  await expect(
    inspectBoundedPDF(
      new URL("./fixtures/bounded-password.pdf", import.meta.url).pathname,
      { executableDirectory: directory },
    ),
  ).rejects.toMatchObject({ code: "password" });
});

test("highly compressed content is terminated inside the configured process budget", async () => {
  const started = Date.now();
  await expect(
    inspectBoundedPDF(
      new URL("./fixtures/bounded-expanded-content.pdf", import.meta.url)
        .pathname,
      { executableDirectory: directory, timeoutMs: 100 },
    ),
  ).rejects.toMatchObject({ code: "resources" });
  expect(Date.now() - started).toBeLessThan(5000);
}, 10000);
