import { type StructuredChunkUnit } from "./units";
import {
  extractPDFFigureLabel,
  inferPDFBlockHeading,
  normalizeWhitespace,
} from "@absolutejs/documents/helpers";
import type { PDFNativeStructureBlockEntry } from "@absolutejs/documents/helpers";
import { join } from "node:path";

const findNearestPDFContextHeading = (
  blockEntries: PDFNativeStructureBlockEntry[],
  pageNumber: number | undefined,
) => {
  if (typeof pageNumber !== "number") {
    return undefined;
  }

  for (let index = blockEntries.length - 1; index >= 0; index -= 1) {
    const entry = blockEntries[index];
    if (!entry || entry.pageNumber !== pageNumber) {
      if (
        entry &&
        typeof entry.pageNumber === "number" &&
        entry.pageNumber < pageNumber
      ) {
        break;
      }
      continue;
    }
    if (entry.pdfSemanticRole || entry.pdfTextKind !== "paragraph") {
      continue;
    }
    const heading = inferPDFBlockHeading(entry.text);
    if (heading) {
      return heading;
    }
  }

  return undefined;
};

const getPDFTableHeaders = (text: string) => {
  const lines = text
    .split("\n")
    .map((line) => normalizeWhitespace(line))
    .filter(Boolean);
  const headerLine = lines[0];
  if (!headerLine || !headerLine.includes(" | ")) {
    return undefined;
  }

  const headers = headerLine
    .split(" | ")
    .map((entry) => normalizeWhitespace(entry))
    .filter(Boolean);
  return headers.length >= 2 ? headers : undefined;
};

export const pdfNativeStructureUnits = (
  metadata?: Record<string, unknown>,
): StructuredChunkUnit[] => {
  const blocks = Array.isArray(metadata?.pdfTextBlocks)
    ? metadata.pdfTextBlocks
    : [];
  const blockEntries: PDFNativeStructureBlockEntry[] = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") {
      continue;
    }

    const rawText = typeof block.text === "string" ? block.text : "";
    const pdfTextKind =
      block.textKind === "table_like" ? "table_like" : "paragraph";
    const text =
      pdfTextKind === "table_like"
        ? rawText
            .split("\n")
            .map((line: string) => normalizeWhitespace(line))
            .filter(Boolean)
            .join("\n")
        : normalizeWhitespace(rawText);
    if (!text) {
      continue;
    }

    const pageNumber =
      typeof block.pageNumber === "number" && Number.isFinite(block.pageNumber)
        ? block.pageNumber
        : undefined;
    const pdfBlockNumber =
      typeof block.blockNumber === "number" &&
      Number.isFinite(block.blockNumber)
        ? block.blockNumber
        : undefined;
    const previousBlock = blockEntries.at(-1);
    const previousFigureCaption =
      previousBlock &&
      previousBlock.pageNumber === pageNumber &&
      previousBlock.pdfSemanticRole === "figure_caption"
        ? previousBlock
        : undefined;
    const pdfSemanticRole =
      block.semanticRole === "figure_caption"
        ? "figure_caption"
        : block.semanticRole === "figure_body"
          ? "figure_body"
          : pdfTextKind === "paragraph" &&
              previousFigureCaption &&
              !inferPDFBlockHeading(text)
            ? "figure_body"
            : undefined;
    const currentBlockHeading =
      pdfTextKind === "paragraph" && !pdfSemanticRole
        ? inferPDFBlockHeading(text)
        : undefined;
    const contextualHeading =
      pdfTextKind === "table_like"
        ? findNearestPDFContextHeading(blockEntries, pageNumber)
        : undefined;
    const contextualTableTitle =
      contextualHeading && pdfTextKind === "table_like"
        ? /\btable\b/i.test(contextualHeading)
          ? contextualHeading
          : `${contextualHeading} Table`
        : undefined;
    const pdfTableHeaders =
      pdfTextKind === "table_like" ? getPDFTableHeaders(text) : undefined;
    const pdfTableHeaderText =
      pdfTextKind === "table_like"
        ? text
            .split("\n")
            .map((line: string) => normalizeWhitespace(line))
            .filter(Boolean)[0]
        : undefined;
    const pdfTableRowCount =
      pdfTextKind === "table_like"
        ? text
            .split("\n")
            .map((line: string) => normalizeWhitespace(line))
            .filter(Boolean).length
        : undefined;
    const pdfTableBodyRowCount =
      typeof pdfTableRowCount === "number"
        ? Math.max(0, pdfTableRowCount - 1)
        : undefined;
    const pdfTableBodyRowStart =
      typeof pdfTableBodyRowCount === "number" && pdfTableBodyRowCount > 0
        ? 1
        : undefined;
    const pdfTableBodyRowEnd =
      typeof pdfTableBodyRowCount === "number" && pdfTableBodyRowCount > 0
        ? pdfTableBodyRowCount
        : undefined;
    const pdfTableColumnCount = Array.isArray(pdfTableHeaders)
      ? pdfTableHeaders.length
      : undefined;
    const pdfTableSignature =
      Array.isArray(pdfTableHeaders) && pdfTableHeaders.length > 0
        ? pdfTableHeaders.join(" | ")
        : undefined;
    const pdfFigureLabel =
      pdfSemanticRole === "figure_caption"
        ? extractPDFFigureLabel(text)
        : previousFigureCaption?.pdfFigureLabel;
    const pdfFigureCaptionBlockNumber =
      pdfSemanticRole === "figure_caption"
        ? pdfBlockNumber
        : previousFigureCaption?.pdfFigureCaptionBlockNumber;
    const baseSectionTitle =
      pdfSemanticRole === "figure_caption"
        ? pageNumber
          ? `Page ${pageNumber} Figure Caption`
          : "Figure Caption"
        : pdfSemanticRole === "figure_body"
          ? pdfFigureLabel
            ? `${pdfFigureLabel} Body`
            : pageNumber
              ? `Page ${pageNumber} Figure Body`
              : "Figure Body"
          : currentBlockHeading
            ? currentBlockHeading
            : contextualTableTitle
              ? contextualTableTitle
              : pageNumber
                ? pdfTextKind === "table_like"
                  ? `Page ${pageNumber} Table Block`
                  : `Page ${pageNumber} Text Block`
                : pdfTextKind === "table_like"
                  ? "Table Block"
                  : "Text Block";

    blockEntries.push({
      baseSectionTitle,
      pageNumber,
      pdfBlockNumber,
      ...(typeof pdfFigureCaptionBlockNumber === "number"
        ? { pdfFigureCaptionBlockNumber }
        : {}),
      ...(pdfFigureLabel ? { pdfFigureLabel } : {}),
      ...(pdfSemanticRole ? { pdfSemanticRole } : {}),
      ...(typeof pdfTableBodyRowEnd === "number" ? { pdfTableBodyRowEnd } : {}),
      ...(typeof pdfTableBodyRowCount === "number"
        ? { pdfTableBodyRowCount }
        : {}),
      ...(typeof pdfTableBodyRowStart === "number"
        ? { pdfTableBodyRowStart }
        : {}),
      ...(pdfTextKind === "table_like"
        ? { pdfTableChunkKind: "full_table" }
        : {}),
      ...(typeof pdfTableColumnCount === "number"
        ? { pdfTableColumnCount }
        : {}),
      ...(typeof pdfTableHeaderText === "string" ? { pdfTableHeaderText } : {}),
      ...(Array.isArray(pdfTableHeaders) && pdfTableHeaders.length > 0
        ? { pdfTableHeaders }
        : {}),
      ...(typeof pdfTableRowCount === "number" ? { pdfTableRowCount } : {}),
      ...(pdfTableSignature ? { pdfTableSignature } : {}),
      pdfTextKind,
      text,
    });
  }
  const titleCounts = new Map<string, number>();
  for (const block of blockEntries) {
    titleCounts.set(
      block.baseSectionTitle,
      (titleCounts.get(block.baseSectionTitle) ?? 0) + 1,
    );
  }
  const units: StructuredChunkUnit[] = [];

  for (const block of blockEntries) {
    const sectionTitle =
      (titleCounts.get(block.baseSectionTitle) ?? 0) > 1 &&
      typeof block.pdfBlockNumber === "number"
        ? `${block.baseSectionTitle} ${block.pdfBlockNumber}`
        : block.baseSectionTitle;

    units.push({
      pageNumber: block.pageNumber,
      pdfBlockNumber: block.pdfBlockNumber,
      ...(typeof block.pdfFigureCaptionBlockNumber === "number"
        ? {
            pdfFigureCaptionBlockNumber: block.pdfFigureCaptionBlockNumber,
          }
        : {}),
      ...(block.pdfFigureLabel ? { pdfFigureLabel: block.pdfFigureLabel } : {}),
      ...(block.pdfSemanticRole
        ? { pdfSemanticRole: block.pdfSemanticRole }
        : {}),
      ...(typeof block.pdfTableBodyRowEnd === "number"
        ? { pdfTableBodyRowEnd: block.pdfTableBodyRowEnd }
        : {}),
      ...(typeof block.pdfTableBodyRowCount === "number"
        ? { pdfTableBodyRowCount: block.pdfTableBodyRowCount }
        : {}),
      ...(typeof block.pdfTableBodyRowStart === "number"
        ? { pdfTableBodyRowStart: block.pdfTableBodyRowStart }
        : {}),
      ...(block.pdfTableChunkKind
        ? { pdfTableChunkKind: block.pdfTableChunkKind }
        : {}),
      ...(typeof block.pdfTableColumnCount === "number"
        ? { pdfTableColumnCount: block.pdfTableColumnCount }
        : {}),
      ...(typeof block.pdfTableHeaderText === "string"
        ? { pdfTableHeaderText: block.pdfTableHeaderText }
        : {}),
      ...(Array.isArray(block.pdfTableHeaders) &&
      block.pdfTableHeaders.length > 0
        ? { pdfTableHeaders: block.pdfTableHeaders }
        : {}),
      ...(typeof block.pdfTableRowCount === "number"
        ? { pdfTableRowCount: block.pdfTableRowCount }
        : {}),
      ...(block.pdfTableSignature
        ? { pdfTableSignature: block.pdfTableSignature }
        : {}),
      pdfTextKind: block.pdfTextKind,
      preferredChunkUnits:
        block.pdfTextKind === "table_like"
          ? block.text.split("\n").filter(Boolean)
          : undefined,
      sectionDepth: 1,
      sectionKind: "pdf_block",
      sectionPath: [sectionTitle],
      sectionTitle,
      text: block.text,
    });
  }

  return units;
};
