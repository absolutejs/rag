import {
  pdfCheckpointSchema,
  RAGPDFIncompleteError,
  type RAGPDFCheckpoint,
  type RAGPDFCheckpointStore,
} from "./pdfCheckpoint";
import type {
  RAGExtractedFileDocument,
  RAGFileExtractor,
  RAGOCRProvider,
} from "../../types/engine";

export type RAGPagedPDFExtractorOptions = {
  provider: RAGOCRProvider;
  /** Scope the store to the caller. Provider name must change when OCR semantics change. */
  checkpoints?: RAGPDFCheckpointStore;
  signal?: AbortSignal;
  onProgress?: (progress: {
    page: number;
    pageCount: number;
    mode: "native" | "ocr" | "blank";
  }) => void;
};

/** Preserve page evidence and OCR image-bearing pages individually, including
 * scans inside otherwise readable PDFs. The provider must reject truncated OCR.
 * Nothing is returned until every page has been processed successfully. */
export const createRAGPagedPDFExtractor = (
  options: RAGPagedPDFExtractorOptions,
): RAGFileExtractor => ({
  name: `absolute_pdf_paged:${options.provider.name}`,
  supports: (input) =>
    input.contentType === "application/pdf" ||
    /\.pdf(?:[?#].*)?$/iu.test(input.name ?? input.path ?? input.source ?? ""),
  extract: async (input) => {
    options.signal?.throwIfAborted();
    await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
    const { getDocument, OPS } =
      await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({
      data: Uint8Array.from(input.data),
      disableFontFace: true,
      useSystemFonts: true,
      stopAtErrors: true,
    });
    try {
      const pdf = await task.promise;
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", Uint8Array.from(input.data)),
      );
      const fingerprint = `pdf-v1:${options.provider.name}:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
      const checkpoint: RAGPDFCheckpoint = {
        version: 1,
        fingerprint,
        pageCount: pdf.numPages,
        pages: [],
      };
      const stored = await options.checkpoints?.load(fingerprint);
      if (stored !== undefined && stored !== null) {
        const parsed = pdfCheckpointSchema.parse(stored);
        if (
          parsed.fingerprint !== fingerprint ||
          parsed.pageCount !== pdf.numPages ||
          parsed.pages.some((page, index) => page.page !== index + 1) ||
          parsed.pages.length > pdf.numPages
        )
          throw new Error(
            "PDF checkpoint does not match this document or page sequence.",
          );
        checkpoint.pages.push(...parsed.pages);
      }
      const documents: RAGExtractedFileDocument[] = [];
      const append = (saved: RAGPDFCheckpoint["pages"][number]) => {
        if (!saved.text) return;
        documents.push({
          chunking: input.chunking,
          contentType: "application/pdf",
          format: "text",
          source: input.source ?? input.path ?? input.name ?? "document.pdf",
          title: input.title,
          text: saved.text,
          metadata: {
            ...input.metadata,
            fileKind: "pdf",
            pageNumber: saved.page,
            pageCount: pdf.numPages,
            sourceNativeKind: "pdf_page",
            pdfEvidenceMode: saved.hybrid ? "hybrid" : saved.mode,
            pdfEvidenceOrigin: saved.mode,
            ...(saved.mode === "ocr"
              ? { ocrEngine: options.provider.name }
              : {}),
          },
        });
      };
      let original: import("pdf-lib").PDFDocument | undefined;
      const imageOperators = new Set([
        OPS.paintImageXObject,
        OPS.paintInlineImageXObject,
        OPS.paintImageMaskXObject,
        OPS.paintImageXObjectRepeat,
        OPS.paintImageMaskXObjectRepeat,
        OPS.paintInlineImageXObjectGroup,
        OPS.paintImageMaskXObjectGroup,
      ]);
      for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
        let page: Awaited<ReturnType<typeof pdf.getPage>> | undefined;
        let nativeText = "";
        try {
          options.signal?.throwIfAborted();
          const cached = checkpoint.pages[pageNumber - 1];
          if (cached) {
            append(cached);
            options.onProgress?.({
              page: pageNumber,
              pageCount: pdf.numPages,
              mode: cached.mode,
            });
            continue;
          }
          page = await pdf.getPage(pageNumber);
          const content = await page.getTextContent();
          nativeText = content.items
            .map((item) =>
              "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "",
            )
            .join("")
            .trim();
          const operations = await page.getOperatorList();
          const needsOCR =
            (!nativeText && operations.fnArray.length > 0) ||
            operations.fnArray.some((operation) =>
              imageOperators.has(operation),
            );
          let text = nativeText;
          let mode: "native" | "ocr" | "blank" = nativeText
            ? "native"
            : "blank";
          if (needsOCR) {
            const { PDFDocument } = await import("pdf-lib");
            original ??= await PDFDocument.load(input.data);
            const single = await PDFDocument.create();
            const [copied] = await single.copyPages(original, [pageNumber - 1]);
            single.addPage(copied!);
            const result = await options.provider.extractText({
              ...input,
              contentType: "application/pdf",
              data: await single.save(),
              metadata: {
                ...input.metadata,
                pageNumber,
                pageCount: pdf.numPages,
              },
            });
            // A completed provider result must be checkpointed even when the
            // caller canceled just as it arrived. The next page checks abort.
            const extracted = result.text.trim();
            if (!extracted)
              throw new Error(
                `OCR returned no readable text for PDF page ${pageNumber}.`,
              );
            // Preserve any embedded evidence the OCR response omitted.
            text =
              nativeText && !extracted.includes(nativeText)
                ? `${nativeText}\n\n${extracted}`
                : extracted;
            mode = "ocr";
          }
          const saved = {
            page: pageNumber,
            text,
            mode,
            hybrid: mode === "ocr" && Boolean(nativeText),
          };
          checkpoint.pages.push(saved);
          append(saved);
          await options.checkpoints?.save(structuredClone(checkpoint));
          options.onProgress?.({
            page: pageNumber,
            pageCount: pdf.numPages,
            mode,
          });
        } catch (error) {
          throw new RAGPDFIncompleteError(
            structuredClone(checkpoint),
            pageNumber,
            nativeText,
            error,
          );
        } finally {
          page?.cleanup();
        }
      }
      if (!documents.length)
        throw new Error("No readable text found in this PDF.");
      return documents;
    } finally {
      await task.destroy();
    }
  },
});
