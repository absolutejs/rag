import {
  type RAGChunkingOptions,
  type RAGChunkingProfile,
  type RAGChunkingProfileInput,
  type RAGChunkingProfileRegistration,
  type RAGChunkingRegistryLike,
  type RAGContentFormat,
  type RAGIngestDocument,
} from "../../types/engine";
import { RAG_MIN_CHUNK_LENGTH_FLOOR } from "../internal/constants";
import { inferFormat, normalizeDocumentText } from "./prepare";
import { codeStructureUnits, isCodeLikeSource } from "./structure/code";
import {
  csvStructureUnits,
  jsonlStructureUnits,
  tsvStructureUnits,
  xmlStructureUnits,
  yamlStructureUnits,
} from "./structure/data";
import { emailStructureUnits } from "./structure/email";
import { htmlStructureUnits } from "./structure/html";
import { markdownStructureUnits } from "./structure/markdown";
import {
  officeHeadingStructureUnits,
  officeNativeStructureUnits,
} from "./structure/office";
import { pdfNativeStructureUnits } from "./structure/pdf";
import { presentationStructureUnits } from "./structure/presentation";
import { spreadsheetStructureUnits } from "./structure/spreadsheet";
import { type StructuredChunkUnit } from "./structure/units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import { join, resolve } from "node:path";

export const DEFAULT_MAX_CHUNK_LENGTH = 900;

const DEFAULT_CHUNK_OVERLAP = 120;

const DEFAULT_MIN_CHUNK_LENGTH = 80;

const DEFAULT_STRATEGY = "paragraphs";

export const createRAGChunkingRegistry = (registry: RAGChunkingRegistryLike) =>
  registry;

const sentenceUnits = (text: string) => {
  const matches = text.match(/[^.!?\n]+(?:[.!?]+|$)/g);
  if (!matches) {
    return [text];
  }

  return matches.map((entry) => entry.trim()).filter(Boolean);
};

export const paragraphUnits = (text: string) => {
  const paragraphs = text
    .split(/\n\n+/)
    .map((entry) => entry.trim())
    .filter(Boolean);

  return paragraphs.length > 0 ? paragraphs : sentenceUnits(text);
};

const fixedUnits = (text: string, maxChunkLength: number) => {
  const units: string[] = [];
  let index = 0;
  while (index < text.length) {
    units.push(text.slice(index, index + maxChunkLength));
    index += maxChunkLength;
  }

  return units;
};

const sourceAwareUnits = (
  document: RAGIngestDocument,
  format: RAGContentFormat,
  normalizedText: string,
): StructuredChunkUnit[] => {
  const resolveStructuredUnits = (sections: StructuredChunkUnit[]) =>
    sections.length > 0
      ? sections
      : paragraphUnits(normalizedText).map((text) => ({ text }));

  switch (format) {
    case "jsonl": {
      const sections = jsonlStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "tsv": {
      const sections = tsvStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "csv": {
      const sections = csvStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "xml": {
      const sections = xmlStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "yaml": {
      const sections = yamlStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "markdown": {
      const sections = markdownStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "html": {
      const sections = htmlStructureUnits(document.text);

      return resolveStructuredUnits(sections);
    }
    case "text":
    default:
      if (document.metadata?.fileKind === "office") {
        const sections = officeNativeStructureUnits(document.metadata);
        if (sections.length > 0) {
          return sections;
        }
      }
      if (document.metadata?.fileKind === "pdf") {
        const sections = pdfNativeStructureUnits(document.metadata);
        if (sections.length > 0) {
          return sections;
        }
      }
      if (document.metadata?.sourceNativeKind === "spreadsheet_sheet") {
        return spreadsheetStructureUnits(normalizedText, document.metadata);
      }
      if (document.metadata?.sourceNativeKind === "presentation_slide") {
        return presentationStructureUnits(normalizedText, document.metadata);
      }
      if (document.metadata?.fileKind === "email") {
        const sections = emailStructureUnits(normalizedText, document.metadata);
        if (sections.length > 0) {
          return sections;
        }
      }
      if (
        document.source?.toLowerCase().endsWith(".docx") ||
        document.source?.toLowerCase().endsWith(".odt")
      ) {
        return officeHeadingStructureUnits(normalizedText);
      }
      if (isCodeLikeSource(document.source)) {
        return codeStructureUnits(document.text);
      }
      return paragraphUnits(normalizedText).map((text) => ({ text }));
  }
};

// The carry text prepended to the next chunk. Two cases used to return the
// WHOLE chunk: an overlap of 0 (which must mean "no carry" — chunkSourceAwareUnit
// passes 0, so every structure-aware chunk carried its full predecessor and the
// document was embedded ~5x over), and a chunk shorter than the overlap (which
// then got embedded twice in full).
const overlapTail = (value: string, overlap: number) => {
  if (overlap <= 0) {
    return "";
  }
  if (value.length <= overlap) {
    return value;
  }

  const candidate = value.slice(-overlap);
  const boundary = candidate.search(/[\s,.;:!?-]/);

  return boundary > 0 ? candidate.slice(boundary).trim() : candidate.trim();
};

const chunkFromUnits = (
  units: string[],
  maxChunkLength: number,
  chunkOverlap: number,
  minChunkLength: number,
) => {
  const chunks: string[] = [];
  let current = "";
  const appendChunk = (chunk: string) => {
    chunks.push(chunk);
  };
  // Folding a runt chunk into its predecessor must not push that predecessor
  // past the limit — the structure-aware path already guards this, this one
  // did not. Unbounded, it also collapsed everything into a single chunk
  // whenever maxChunkLength was configured below minChunkLength (80), because
  // then EVERY chunk counts as small.
  const mergeSmallChunk = (merged: string[], chunk: string) => {
    const last = merged[merged.length - 1];
    if (last === undefined || chunk.length >= minChunkLength) {
      merged.push(chunk);

      return;
    }
    const candidate = normalizeWhitespace(`${last} ${chunk}`);
    if (candidate.length > maxChunkLength) {
      merged.push(chunk);

      return;
    }

    merged[merged.length - 1] = candidate;
  };
  const appendUnitToChunk = (trimmed: string) => {
    if (!current) {
      current = trimmed;

      return;
    }

    const separator =
      current.includes("\n") || trimmed.includes("\n") ? "\n\n" : " ";
    const candidate = `${current}${separator}${trimmed}`;
    if (candidate.length <= maxChunkLength) {
      current = candidate;

      return;
    }

    appendChunk(current);
    const carry = overlapTail(current, chunkOverlap);
    current = carry.length > 0 ? `${carry} ${trimmed}`.trim() : trimmed;
  };

  // A unit can itself exceed maxChunkLength — `paragraphUnits` splits only on
  // BLANK lines, so a PDF/HTML/Office extraction that emits single-newline line
  // breaks is one enormous unit, and `appendUnitToChunk` accepted it whole when
  // `current` was empty. maxChunkLength was silently ignored: a 6,249-char
  // document produced exactly one 6,249-char chunk, blowing embedding limits
  // and destroying retrieval granularity. Split oversized units down by
  // sentence, then by hard slice; both terminate because sentenceUnits returns
  // a single-element array when it cannot split further.
  const explodeOversized = (unit: string): string[] => {
    if (unit.length <= maxChunkLength) return [unit];
    const sentences = sentenceUnits(unit);
    if (sentences.length > 1) return sentences.flatMap(explodeOversized);

    return fixedUnits(unit, maxChunkLength);
  };

  for (const unit of units) {
    for (const piece of explodeOversized(unit.trim())) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      appendUnitToChunk(trimmed);
    }
  }

  if (current) {
    appendChunk(current);
  }

  const normalizedChunks = chunks
    .map((entry) => normalizeWhitespace(entry))
    .filter(Boolean);

  if (normalizedChunks.length <= 1) {
    return normalizedChunks;
  }

  const merged: string[] = [];
  for (const chunk of normalizedChunks) {
    mergeSmallChunk(merged, chunk);
  }

  return merged;
};

const chunkSourceAwareUnit = (
  unit: StructuredChunkUnit,
  options: Required<
    Pick<
      RAGChunkingOptions,
      "chunkOverlap" | "maxChunkLength" | "minChunkLength" | "strategy"
    >
  >,
): StructuredChunkUnit[] => {
  const defaultSourceAwareChunkReason =
    unit.sectionKind === "markdown_heading" ||
    unit.sectionKind === "html_heading" ||
    unit.sectionKind === "office_heading"
      ? "section_boundary"
      : unit.sectionKind
        ? "source_native_unit"
        : unit.sourceAwareChunkReason;
  if (
    unit.officeBlockKind === "table" &&
    typeof unit.officeTableHeaderText === "string" &&
    typeof unit.officeTableBodyRowCount === "number" &&
    unit.officeTableBodyRowCount > 0 &&
    unit.text.length > options.maxChunkLength
  ) {
    const headerLine = unit.officeTableHeaderText;
    const contextText =
      typeof unit.officeTableContextText === "string"
        ? unit.officeTableContextText
        : undefined;
    const followUpText =
      typeof unit.officeTableFollowUpText === "string"
        ? unit.officeTableFollowUpText
        : undefined;
    const bodyRows = unit.text
      .split("\n")
      .map((line) => normalizeWhitespace(line))
      .filter((line) => /^Row \d+\./.test(line))
      .slice(1);
    const slices: Array<{
      bodyRowEnd: number;
      bodyRowStart: number;
      text: string;
    }> = [];
    let currentRows: string[] = [];
    let currentStart = 1;

    const pushSlice = () => {
      if (currentRows.length === 0) {
        return;
      }
      slices.push({
        bodyRowEnd: currentStart + currentRows.length - 1,
        bodyRowStart: currentStart,
        text: normalizeWhitespace(
          [
            ...(typeof contextText === "string" ? [contextText] : []),
            headerLine,
            ...currentRows,
            ...(typeof followUpText === "string" ? [followUpText] : []),
          ].join("\n"),
        ),
      });
      currentStart += currentRows.length;
      currentRows = [];
    };

    for (const row of bodyRows) {
      const candidateRows = [...currentRows, row];
      const candidateText = normalizeWhitespace(
        [
          ...(typeof contextText === "string" ? [contextText] : []),
          headerLine,
          ...candidateRows,
          ...(typeof followUpText === "string" ? [followUpText] : []),
        ].join("\n"),
      );
      if (
        currentRows.length > 0 &&
        candidateText.length > options.maxChunkLength
      ) {
        pushSlice();
      }
      currentRows.push(row);
    }
    pushSlice();

    if (slices.length > 0) {
      return slices.map((slice) => ({
        ...unit,
        officeTableBodyRowCount: slice.bodyRowEnd - slice.bodyRowStart + 1,
        officeTableBodyRowEnd: slice.bodyRowEnd,
        officeTableBodyRowStart: slice.bodyRowStart,
        officeTableChunkKind: slices.length > 1 ? "table_slice" : "full_table",
        officeTableRowCount: slice.bodyRowEnd - slice.bodyRowStart + 2,
        sourceAwareChunkReason:
          slices.length > 1 ? "size_limit" : defaultSourceAwareChunkReason,
        text: slice.text,
      }));
    }
  }
  if (
    unit.pdfTextKind === "table_like" &&
    typeof unit.pdfTableHeaderText === "string" &&
    typeof unit.pdfTableBodyRowCount === "number" &&
    unit.pdfTableBodyRowCount > 0 &&
    unit.text.length > options.maxChunkLength
  ) {
    const headerLine = unit.pdfTableHeaderText;
    const bodyRows = unit.text
      .split("\n")
      .map((line) => normalizeWhitespace(line))
      .filter(Boolean)
      .slice(1);
    const slices: Array<{
      bodyRowEnd: number;
      bodyRowStart: number;
      text: string;
    }> = [];
    let currentRows: string[] = [];
    let currentStart = 1;

    const pushSlice = () => {
      if (currentRows.length === 0) {
        return;
      }
      slices.push({
        bodyRowEnd: currentStart + currentRows.length - 1,
        bodyRowStart: currentStart,
        text: normalizeWhitespace([headerLine, ...currentRows].join("\n")),
      });
      currentStart += currentRows.length;
      currentRows = [];
    };

    for (const row of bodyRows) {
      const candidateRows = [...currentRows, row];
      const candidateText = normalizeWhitespace(
        [headerLine, ...candidateRows].join("\n"),
      );
      if (
        currentRows.length > 0 &&
        candidateText.length > options.maxChunkLength
      ) {
        pushSlice();
      }
      currentRows.push(row);
    }
    pushSlice();

    if (slices.length > 0) {
      return slices.map((slice) => ({
        ...unit,
        pdfTableBodyRowCount: slice.bodyRowEnd - slice.bodyRowStart + 1,
        pdfTableBodyRowEnd: slice.bodyRowEnd,
        pdfTableBodyRowStart: slice.bodyRowStart,
        pdfTableChunkKind: slices.length > 1 ? "table_slice" : "full_table",
        pdfTableRowCount: slice.bodyRowEnd - slice.bodyRowStart + 2,
        sourceAwareChunkReason:
          slices.length > 1 ? "size_limit" : defaultSourceAwareChunkReason,
        text: slice.text,
      }));
    }
  }
  if (unit.text.length <= options.maxChunkLength) {
    return [
      {
        ...unit,
        ...(defaultSourceAwareChunkReason
          ? { sourceAwareChunkReason: defaultSourceAwareChunkReason }
          : {}),
      },
    ];
  }

  const expandOversizedParagraph = (paragraph: string) => {
    if (paragraph.length <= options.maxChunkLength) {
      return [paragraph];
    }

    const isLikelyCodeChunk =
      paragraph.includes("\n") &&
      (/(^|\n)\s{2,}\S/.test(paragraph) ||
        /\b(function|class|const|let|var|import|export|return|if|else|for|while|switch|case|try|catch|interface|type|enum)\b/.test(
          paragraph,
        ) ||
        /[{}();=>]/.test(paragraph));
    if (isLikelyCodeChunk) {
      const codeUnits = paragraph.includes("\n\n")
        ? paragraph.split(/\n{2,}/).filter(Boolean)
        : paragraph.split("\n").filter(Boolean);
      const codeChunks = chunkFromUnits(
        codeUnits,
        options.maxChunkLength,
        0,
        options.minChunkLength,
      );
      if (codeChunks.length > 1) {
        return codeChunks;
      }
    }

    const sentenceChunks = chunkFromUnits(
      sentenceUnits(paragraph),
      options.maxChunkLength,
      0,
      options.minChunkLength,
    );
    if (sentenceChunks.length > 1) {
      return sentenceChunks;
    }

    return chunkFromUnits(
      fixedUnits(paragraph, options.maxChunkLength),
      options.maxChunkLength,
      0,
      options.minChunkLength,
    );
  };

  const stableParagraphs = (
    unit.preferredChunkUnits ?? paragraphUnits(unit.text)
  ).flatMap(expandOversizedParagraph);
  const stableChunks: string[] = [];
  let current = "";

  const pushCurrent = () => {
    if (!current) {
      return;
    }

    stableChunks.push(normalizeWhitespace(current));
    current = "";
  };

  for (const paragraph of stableParagraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      continue;
    }

    if (!current) {
      current = trimmed;
      continue;
    }

    const candidate = `${current}\n\n${trimmed}`;
    if (candidate.length <= options.maxChunkLength) {
      current = candidate;
      continue;
    }

    pushCurrent();
    current = trimmed;
  }

  pushCurrent();

  const merged: string[] = [];
  for (const chunk of stableChunks) {
    const last = merged.at(-1);
    if (
      last &&
      chunk.length < options.minChunkLength &&
      `${last}\n\n${chunk}`.length <= options.maxChunkLength
    ) {
      merged[merged.length - 1] = normalizeWhitespace(`${last}\n\n${chunk}`);
      continue;
    }

    merged.push(chunk);
  }

  const decorateSourceAwareChunkText = (text: string) => {
    if (!unit.preferredChunkUnits || !unit.sectionTitle) {
      return text;
    }

    if (unit.sectionKind === "spreadsheet_rows") {
      if (text.includes(`Sheet ${unit.sectionTitle}`)) {
        return text;
      }
      return normalizeWhitespace(`Sheet ${unit.sectionTitle}\n${text}`);
    }

    if (unit.sectionKind === "presentation_slide") {
      if (text.includes(unit.sectionTitle)) {
        return text;
      }
      return normalizeWhitespace(`${unit.sectionTitle}\n${text}`);
    }

    return text;
  };

  const resolveSpreadsheetChunkRowRange = (text: string) => {
    if (unit.sectionKind !== "spreadsheet_rows") {
      return {};
    }

    const rowNumbers = [...text.matchAll(/^Row (\d+)\./gm)]
      .map((match) => Number(match[1] ?? NaN))
      .filter((value) => Number.isFinite(value));

    if (rowNumbers.length === 0) {
      return {};
    }

    return {
      spreadsheetRowEnd: rowNumbers[rowNumbers.length - 1],
      spreadsheetRowStart: rowNumbers[0],
    };
  };

  return merged.map((text) => {
    const decoratedText = decorateSourceAwareChunkText(text);
    const sourceAwareChunkReason =
      merged.length > 1 ? "size_limit" : defaultSourceAwareChunkReason;

    return {
      ...unit,
      ...(sourceAwareChunkReason ? { sourceAwareChunkReason } : {}),
      ...resolveSpreadsheetChunkRowRange(decoratedText),
      text: decoratedText,
    };
  });
};

const resolveChunkingUnits = (
  text: string,
  options: Required<
    Pick<
      RAGChunkingOptions,
      "chunkOverlap" | "maxChunkLength" | "minChunkLength" | "strategy"
    >
  >,
) => {
  if (options.strategy === "fixed") {
    return fixedUnits(text, options.maxChunkLength);
  }

  if (options.strategy === "sentences") {
    return sentenceUnits(text);
  }

  return paragraphUnits(text);
};

const resolveChunkingProfiles = (
  registry?: RAGChunkingRegistryLike,
): RAGChunkingProfile[] => {
  if (!registry) {
    return [];
  }

  const profiles = Array.isArray(registry) ? registry : registry.profiles;

  return profiles
    .map((profile, index) => normalizeChunkingProfile(profile, index))
    .sort((left, right) => right.priority - left.priority)
    .map(({ profile }) => profile);
};

const normalizeChunkingProfile = (
  profile: RAGChunkingProfile | RAGChunkingProfileRegistration,
  index: number,
) => {
  if ("resolve" in profile) {
    return {
      priority: 0,
      profile,
    };
  }

  const options = normalizeChunkingProfileOptions(profile.profile);
  const sourceSet =
    profile.sources?.filter((value) => typeof value === "string") ?? [];
  const documentIdSet =
    profile.documentIds?.filter((value) => typeof value === "string") ?? [];
  const formatSet =
    profile.formats?.filter((value) => typeof value === "string") ?? [];
  const sourceNativeKindSet =
    profile.sourceNativeKinds?.filter((value) => typeof value === "string") ??
    [];

  return {
    priority: profile.priority ?? 0,
    profile: {
      name:
        profile.name ??
        `chunking_profile_${String(index + 1).padStart(2, "0")}`,
      resolve: (input: RAGChunkingProfileInput) => {
        const documentId =
          input.document.id?.trim() ||
          (typeof input.metadata.documentId === "string"
            ? input.metadata.documentId
            : undefined);
        const source = input.document.source?.trim();
        if (formatSet.length > 0 && !formatSet.includes(input.format)) {
          return undefined;
        }
        if (
          sourceNativeKindSet.length > 0 &&
          (!input.sourceNativeKind ||
            !sourceNativeKindSet.includes(input.sourceNativeKind))
        ) {
          return undefined;
        }
        if (sourceSet.length > 0 && (!source || !sourceSet.includes(source))) {
          return undefined;
        }
        if (
          documentIdSet.length > 0 &&
          (!documentId || !documentIdSet.includes(documentId))
        ) {
          return undefined;
        }

        return options;
      },
    },
  };
};

const normalizeChunkingProfileOptions = (
  profile:
    | Partial<RAGChunkingOptions>
    | {
        options?: Partial<RAGChunkingOptions>;
      },
): Partial<RAGChunkingOptions> =>
  isChunkingProfileOptionsWrapper(profile) ? (profile.options ?? {}) : profile;

const isChunkingProfileOptionsWrapper = (
  profile:
    | Partial<RAGChunkingOptions>
    | {
        options?: Partial<RAGChunkingOptions>;
      },
): profile is { options?: Partial<RAGChunkingOptions> } =>
  Object.prototype.hasOwnProperty.call(profile, "options");

export const resolveChunkingProfileOverrides = ({
  defaults,
  document,
  format,
  normalizedText,
  registry,
}: {
  defaults?: RAGChunkingOptions;
  document: RAGIngestDocument;
  format: RAGContentFormat;
  normalizedText: string;
  registry?: RAGChunkingRegistryLike;
}) => {
  const metadata = document.metadata ?? {};
  const sourceNativeKind =
    typeof metadata.sourceNativeKind === "string"
      ? metadata.sourceNativeKind
      : undefined;

  for (const profile of resolveChunkingProfiles(registry)) {
    const options = profile.resolve({
      defaults,
      document,
      format,
      metadata,
      normalizedText,
      sourceNativeKind,
    });
    if (options) {
      return {
        name: profile.name,
        options,
      };
    }
  }

  return undefined;
};

export const resolveChunkingOptions = (
  document: RAGIngestDocument,
  defaults?: RAGChunkingOptions,
  registry?: RAGChunkingRegistryLike,
  format?: RAGContentFormat,
  normalizedText?: string,
): Required<
  Pick<
    RAGChunkingOptions,
    "chunkOverlap" | "maxChunkLength" | "minChunkLength" | "strategy"
  >
> => {
  const resolvedFormat = format ?? inferFormat(document);
  const resolvedNormalizedText =
    normalizedText ?? normalizeDocumentText(document.text, resolvedFormat);
  const profileOverrides = resolveChunkingProfileOverrides({
    defaults,
    document,
    format: resolvedFormat,
    normalizedText: resolvedNormalizedText,
    registry,
  });
  const maxChunkLength =
    document.chunking?.maxChunkLength ??
    profileOverrides?.options.maxChunkLength ??
    defaults?.maxChunkLength ??
    DEFAULT_MAX_CHUNK_LENGTH;
  const chunkOverlap =
    document.chunking?.chunkOverlap ??
    profileOverrides?.options.chunkOverlap ??
    defaults?.chunkOverlap ??
    DEFAULT_CHUNK_OVERLAP;
  const minChunkLength =
    document.chunking?.minChunkLength ??
    profileOverrides?.options.minChunkLength ??
    defaults?.minChunkLength ??
    DEFAULT_MIN_CHUNK_LENGTH;
  const strategy =
    document.chunking?.strategy ??
    profileOverrides?.options.strategy ??
    defaults?.strategy ??
    DEFAULT_STRATEGY;

  return {
    chunkOverlap: Math.max(0, Math.min(chunkOverlap, maxChunkLength - 1)),
    maxChunkLength: Math.max(RAG_MIN_CHUNK_LENGTH_FLOOR, maxChunkLength),
    minChunkLength: Math.max(1, minChunkLength),
    strategy,
  };
};

export const createChunkEntries = (
  document: RAGIngestDocument,
  format: RAGContentFormat,
  text: string,
  options: Required<
    Pick<
      RAGChunkingOptions,
      "chunkOverlap" | "maxChunkLength" | "minChunkLength" | "strategy"
    >
  >,
): StructuredChunkUnit[] => {
  if (
    text.length <= options.maxChunkLength &&
    options.strategy !== "source_aware"
  ) {
    return [{ text }];
  }

  if (options.strategy === "source_aware") {
    return sourceAwareUnits(document, format, text).flatMap((unit) =>
      chunkSourceAwareUnit(unit, options),
    );
  }

  const units = resolveChunkingUnits(text, options);

  return chunkFromUnits(
    units,
    options.maxChunkLength,
    options.chunkOverlap,
    options.minChunkLength,
  ).map((entry) => ({ text: entry }));
};
