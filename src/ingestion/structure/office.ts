import { paragraphUnits } from "../chunking";
import { type StructuredChunkUnit } from "./units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import { join } from "node:path";

export const officeNativeStructureUnits = (
  metadata?: Record<string, unknown>,
): StructuredChunkUnit[] => {
  const blocks = Array.isArray(metadata?.officeBlocks)
    ? metadata.officeBlocks
    : [];
  const units: StructuredChunkUnit[] = [];
  const headingStack: string[] = [];
  const headingFamilyStack: string[] = [];
  const headingOrdinalStack: number[] = [];
  const headingSiblingCounts = new Map<string, number>();
  let pendingListContextText: string | undefined;
  let pendingTableContextText: string | undefined;
  let consumedOfficeUntil = -1;
  const decorateOfficeSectionText = (
    text: string,
    sectionTitle: string | undefined,
  ) => {
    if (!sectionTitle || text.includes(sectionTitle)) {
      return text;
    }

    return normalizeWhitespace(`${sectionTitle}\n${text}`);
  };
  const getOfficeShortParagraphText = (value: unknown) => {
    if (!value || typeof value !== "object") {
      return undefined;
    }

    const record = value as Record<string, unknown>;
    if (record.blockKind !== "paragraph") {
      return undefined;
    }

    const paragraphText =
      typeof record.text === "string" ? normalizeWhitespace(record.text) : "";
    return paragraphText.length > 0 && paragraphText.length <= 200
      ? paragraphText
      : undefined;
  };
  const isOfficeTableHeadingBlock = (value: unknown) => {
    if (!value || typeof value !== "object") {
      return false;
    }

    const record = value as Record<string, unknown>;
    return (
      record.blockKind === "heading" &&
      typeof record.text === "string" &&
      /\btable\b/i.test(record.text)
    );
  };
  const collectOfficeLeadingParagraphTexts = (
    startIndex: number,
    maxParagraphs = 3,
  ) => {
    const texts: string[] = [];
    let cursor = startIndex;

    while (texts.length < maxParagraphs) {
      const paragraphText = getOfficeShortParagraphText(blocks[cursor]);
      if (!paragraphText) {
        break;
      }
      texts.push(paragraphText);
      cursor += 1;
    }

    return { nextIndex: cursor, texts };
  };
  const hasFollowingOfficeTableFamily = (startIndex: number) => {
    let cursor = startIndex;
    const leadingParagraphs = collectOfficeLeadingParagraphTexts(cursor);
    cursor = leadingParagraphs.nextIndex;

    const sawHeading = isOfficeTableHeadingBlock(blocks[cursor]);
    if (sawHeading) {
      cursor += 1;
    }

    const trailingParagraphs = collectOfficeLeadingParagraphTexts(cursor);
    cursor = trailingParagraphs.nextIndex;

    return (
      (leadingParagraphs.texts.length > 0 ||
        sawHeading ||
        trailingParagraphs.texts.length > 0 ||
        blocks[startIndex]?.blockKind === "table") &&
      blocks[cursor]?.blockKind === "table"
    );
  };
  const collectOfficeTrailingTableParagraphTexts = (startIndex: number) => {
    const trailingParagraphs = collectOfficeLeadingParagraphTexts(
      startIndex,
      5,
    );
    const nextBlock = blocks[trailingParagraphs.nextIndex];
    const nextKind =
      nextBlock && typeof nextBlock === "object"
        ? nextBlock.blockKind
        : undefined;

    if (
      trailingParagraphs.texts.length === 0 ||
      (nextKind !== "heading" && nextKind !== "title" && nextBlock) ||
      (nextBlock && isOfficeTableHeadingBlock(nextBlock))
    ) {
      return { nextIndex: startIndex, texts: [] as string[] };
    }

    return trailingParagraphs;
  };

  for (const [index, block] of blocks.entries()) {
    if (index <= consumedOfficeUntil) {
      continue;
    }

    if (!block || typeof block !== "object") {
      continue;
    }

    const text =
      typeof block.text === "string" ? normalizeWhitespace(block.text) : "";
    if (!text) {
      continue;
    }

    const officeBlockNumber =
      typeof block.blockNumber === "number" &&
      Number.isFinite(block.blockNumber)
        ? block.blockNumber
        : undefined;
    const officeBlockKind =
      block.blockKind === "title" ||
      block.blockKind === "heading" ||
      block.blockKind === "list" ||
      block.blockKind === "table"
        ? block.blockKind
        : "paragraph";
    const headingLevel =
      typeof block.headingLevel === "number" &&
      Number.isFinite(block.headingLevel)
        ? block.headingLevel
        : undefined;
    const officeListLevel =
      typeof block.listLevel === "number" && Number.isFinite(block.listLevel)
        ? block.listLevel
        : undefined;
    const officeTableBodyRowCount =
      typeof block.tableBodyRowCount === "number" &&
      Number.isFinite(block.tableBodyRowCount)
        ? block.tableBodyRowCount
        : undefined;
    const officeTableColumnCount =
      typeof block.tableColumnCount === "number" &&
      Number.isFinite(block.tableColumnCount)
        ? block.tableColumnCount
        : undefined;
    const officeTableHeaderText =
      typeof block.tableHeaderText === "string" &&
      block.tableHeaderText.length > 0
        ? block.tableHeaderText
        : undefined;
    const officeTableHeaders =
      Array.isArray(block.tableHeaders) && block.tableHeaders.length > 0
        ? block.tableHeaders.filter(
            (value: unknown): value is string =>
              typeof value === "string" && value.length > 0,
          )
        : undefined;
    const officeTableRowCount =
      typeof block.tableRowCount === "number" &&
      Number.isFinite(block.tableRowCount)
        ? block.tableRowCount
        : undefined;
    const officeTableSignature =
      typeof block.tableSignature === "string" &&
      block.tableSignature.length > 0
        ? block.tableSignature
        : undefined;

    if (officeBlockKind === "title" || officeBlockKind === "heading") {
      const level = officeBlockKind === "title" ? 1 : (headingLevel ?? 1);
      const parentScope = headingFamilyStack
        .slice(0, Math.max(0, level - 1))
        .join(" > ");
      const parentOrdinalScope = headingOrdinalStack
        .slice(0, Math.max(0, level - 1))
        .join(" > ");
      const headingKey = `${level}:${parentScope}:${parentOrdinalScope}:${text}`;
      const headingCount = (headingSiblingCounts.get(headingKey) ?? 0) + 1;
      headingSiblingCounts.set(headingKey, headingCount);
      const resolvedHeadingText =
        headingCount > 1 ? `${text} (${headingCount})` : text;
      headingStack[level - 1] = resolvedHeadingText;
      headingFamilyStack[level - 1] = text;
      headingOrdinalStack[level - 1] = headingCount;
      headingStack.length = level;
      headingFamilyStack.length = level;
      headingOrdinalStack.length = level;
      const nextBlock = blocks[index + 1];
      const nextKind =
        nextBlock && typeof nextBlock === "object"
          ? nextBlock.blockKind
          : undefined;
      if (
        nextKind === "title" ||
        nextKind === "heading" ||
        nextKind === "list" ||
        nextKind === "table" ||
        !nextBlock
      ) {
        units.push({
          officeBlockKind,
          officeListLevel,
          officeBlockNumber,
          ...(typeof officeTableBodyRowCount === "number"
            ? { officeTableBodyRowCount }
            : {}),
          ...(typeof officeTableColumnCount === "number"
            ? { officeTableColumnCount }
            : {}),
          ...(typeof officeTableHeaderText === "string"
            ? { officeTableHeaderText }
            : {}),
          ...(Array.isArray(officeTableHeaders) && officeTableHeaders.length > 0
            ? { officeTableHeaders }
            : {}),
          ...(typeof officeTableRowCount === "number"
            ? { officeTableRowCount }
            : {}),
          ...(typeof officeTableSignature === "string"
            ? { officeTableSignature }
            : {}),
          ...(headingFamilyStack.length > 0
            ? { officeFamilyPath: [...headingFamilyStack] }
            : {}),
          ...(headingOrdinalStack.length > 0
            ? { officeOrdinalPath: [...headingOrdinalStack] }
            : {}),
          ...(headingFamilyStack.length > 0
            ? { sectionFamilyPath: [...headingFamilyStack] }
            : {}),
          ...(headingOrdinalStack.length > 0
            ? { sectionOrdinalPath: [...headingOrdinalStack] }
            : {}),
          officeSiblingFamilyKey: text,
          officeSiblingOrdinal: headingCount,
          sectionSiblingFamilyKey: text,
          sectionSiblingOrdinal: headingCount,
          sectionDepth: headingStack.length,
          sectionKind: "office_heading",
          sectionPath: [...headingStack],
          sectionTitle: resolvedHeadingText,
          text,
        });
      }
      continue;
    }

    const sectionPath = headingStack.length > 0 ? [...headingStack] : undefined;
    const officeFamilyPath =
      headingFamilyStack.length > 0 ? [...headingFamilyStack] : undefined;
    const officeOrdinalPath =
      headingOrdinalStack.length > 0 ? [...headingOrdinalStack] : undefined;
    const sectionTitle = sectionPath?.at(-1);

    if (officeBlockKind === "list") {
      const runTexts: string[] = [];
      const runLevels: number[] = [];
      let runEnd = index;

      for (; runEnd < blocks.length; runEnd += 1) {
        const runBlock = blocks[runEnd];
        if (!runBlock || typeof runBlock !== "object") {
          break;
        }
        if (runBlock.blockKind !== "list") {
          break;
        }
        const runText =
          typeof runBlock.text === "string"
            ? normalizeWhitespace(runBlock.text)
            : "";
        if (!runText) {
          break;
        }
        runTexts.push(runText);
        if (
          typeof runBlock.listLevel === "number" &&
          Number.isFinite(runBlock.listLevel)
        ) {
          runLevels.push(runBlock.listLevel);
        }
      }
      runEnd -= 1;

      const trailingBridgeParagraphs = collectOfficeLeadingParagraphTexts(
        runEnd + 1,
      );
      const trailingTableBridgeText =
        trailingBridgeParagraphs.texts.length > 0 &&
        hasFollowingOfficeTableFamily(runEnd + 1)
          ? normalizeWhitespace(trailingBridgeParagraphs.texts.join("\n\n"))
          : undefined;
      const officeListContextText = normalizeWhitespace(
        [
          ...(typeof pendingListContextText === "string"
            ? [pendingListContextText]
            : []),
          ...(typeof trailingTableBridgeText === "string"
            ? [trailingTableBridgeText]
            : []),
        ].join("\n\n"),
      );
      const distinctLevels = [...new Set(runLevels)];
      const officeListLevel =
        distinctLevels.length === 1 ? distinctLevels[0] : undefined;
      const groupedListText = normalizeWhitespace(
        [
          ...(officeListContextText ? [officeListContextText] : []),
          ...runTexts,
        ].join("\n\n"),
      );

      if (typeof trailingTableBridgeText === "string") {
        pendingTableContextText = normalizeWhitespace(
          [
            ...(typeof pendingTableContextText === "string"
              ? [pendingTableContextText]
              : []),
            trailingTableBridgeText,
          ].join("\n\n"),
        );
        consumedOfficeUntil = trailingBridgeParagraphs.nextIndex - 1;
      } else {
        consumedOfficeUntil = runEnd;
      }
      pendingListContextText = undefined;

      units.push({
        officeBlockKind,
        ...(officeListContextText ? { officeListContextText } : {}),
        officeListGroupItemCount: runTexts.length,
        ...(typeof officeListLevel === "number" ? { officeListLevel } : {}),
        ...(distinctLevels.length > 0
          ? { officeListLevels: distinctLevels }
          : {}),
        officeBlockNumber,
        ...(officeFamilyPath && officeFamilyPath.length > 0
          ? { officeFamilyPath }
          : {}),
        ...(officeOrdinalPath && officeOrdinalPath.length > 0
          ? { officeOrdinalPath }
          : {}),
        ...(officeFamilyPath && officeFamilyPath.length > 0
          ? { sectionFamilyPath: officeFamilyPath }
          : {}),
        ...(officeOrdinalPath && officeOrdinalPath.length > 0
          ? { sectionOrdinalPath: officeOrdinalPath }
          : {}),
        ...(officeFamilyPath?.at(-1)
          ? { officeSiblingFamilyKey: officeFamilyPath.at(-1) }
          : {}),
        ...(typeof officeOrdinalPath?.at(-1) === "number"
          ? { officeSiblingOrdinal: officeOrdinalPath.at(-1) }
          : {}),
        ...(officeFamilyPath?.at(-1)
          ? { sectionSiblingFamilyKey: officeFamilyPath.at(-1) }
          : {}),
        ...(typeof officeOrdinalPath?.at(-1) === "number"
          ? { sectionSiblingOrdinal: officeOrdinalPath.at(-1) }
          : {}),
        preferredChunkUnits: [
          ...(officeListContextText ? [officeListContextText] : []),
          ...runTexts,
        ],
        sectionDepth: sectionPath?.length,
        sectionKind: "office_block",
        sectionPath,
        sectionTitle,
        text: groupedListText,
      });
      continue;
    }
    const nextBlock = blocks[index + 1];
    const nextKind =
      nextBlock && typeof nextBlock === "object"
        ? nextBlock.blockKind
        : undefined;
    const nextNextBlock = blocks[index + 2];
    const nextNextKind =
      nextNextBlock && typeof nextNextBlock === "object"
        ? nextNextBlock.blockKind
        : undefined;

    if (
      officeBlockKind === "paragraph" &&
      (nextKind === "list" ||
        (nextKind === "paragraph" && nextNextKind === "list")) &&
      text.length <= 200
    ) {
      pendingListContextText = normalizeWhitespace(
        [
          ...(typeof pendingListContextText === "string"
            ? [pendingListContextText]
            : []),
          text,
        ].join("\n\n"),
      );
      continue;
    }

    if (
      officeBlockKind === "paragraph" &&
      hasFollowingOfficeTableFamily(index + 1) &&
      text.length <= 200
    ) {
      pendingTableContextText = normalizeWhitespace(
        [
          ...(typeof pendingTableContextText === "string"
            ? [pendingTableContextText]
            : []),
          text,
        ].join("\n\n"),
      );
      continue;
    }

    const officeListContextText =
      officeBlockKind === "list" ? pendingListContextText : undefined;
    const officeTableContextText =
      officeBlockKind === "table" ? pendingTableContextText : undefined;
    const officeTableFollowUpParagraphs =
      officeBlockKind === "table"
        ? collectOfficeTrailingTableParagraphTexts(index + 1)
        : { nextIndex: index + 1, texts: [] as string[] };
    const officeTableFollowUpText =
      officeBlockKind === "table" &&
      officeTableFollowUpParagraphs.texts.length > 0
        ? normalizeWhitespace(officeTableFollowUpParagraphs.texts.join("\n\n"))
        : undefined;
    if (officeBlockKind !== "list" || nextKind !== "list") {
      pendingListContextText = undefined;
    }
    pendingTableContextText = undefined;
    if (
      officeBlockKind === "table" &&
      typeof officeTableFollowUpText === "string"
    ) {
      consumedOfficeUntil = officeTableFollowUpParagraphs.nextIndex - 1;
    }

    units.push({
      officeBlockKind,
      officeListLevel,
      officeBlockNumber,
      ...(officeFamilyPath && officeFamilyPath.length > 0
        ? { officeFamilyPath }
        : {}),
      ...(officeOrdinalPath && officeOrdinalPath.length > 0
        ? { officeOrdinalPath }
        : {}),
      ...(officeFamilyPath && officeFamilyPath.length > 0
        ? { sectionFamilyPath: officeFamilyPath }
        : {}),
      ...(officeOrdinalPath && officeOrdinalPath.length > 0
        ? { sectionOrdinalPath: officeOrdinalPath }
        : {}),
      ...(officeFamilyPath?.at(-1)
        ? { officeSiblingFamilyKey: officeFamilyPath.at(-1) }
        : {}),
      ...(typeof officeOrdinalPath?.at(-1) === "number"
        ? { officeSiblingOrdinal: officeOrdinalPath.at(-1) }
        : {}),
      ...(officeFamilyPath?.at(-1)
        ? { sectionSiblingFamilyKey: officeFamilyPath.at(-1) }
        : {}),
      ...(typeof officeOrdinalPath?.at(-1) === "number"
        ? { sectionSiblingOrdinal: officeOrdinalPath.at(-1) }
        : {}),
      ...(typeof officeListContextText === "string"
        ? { officeListContextText }
        : {}),
      ...(typeof officeTableContextText === "string"
        ? { officeTableContextText }
        : {}),
      ...(typeof officeTableFollowUpText === "string"
        ? { officeTableFollowUpText }
        : {}),
      ...(typeof officeTableBodyRowCount === "number"
        ? { officeTableBodyRowCount }
        : {}),
      ...(typeof officeTableColumnCount === "number"
        ? { officeTableColumnCount }
        : {}),
      ...(typeof officeTableHeaderText === "string"
        ? { officeTableHeaderText }
        : {}),
      ...(Array.isArray(officeTableHeaders) && officeTableHeaders.length > 0
        ? { officeTableHeaders }
        : {}),
      ...(typeof officeTableRowCount === "number"
        ? { officeTableRowCount }
        : {}),
      ...(typeof officeTableSignature === "string"
        ? { officeTableSignature }
        : {}),
      preferredChunkUnits:
        officeBlockKind === "table"
          ? [
              ...(typeof officeTableContextText === "string"
                ? [officeTableContextText]
                : []),
              ...text.split("\n").filter(Boolean),
              ...(typeof officeTableFollowUpText === "string"
                ? [officeTableFollowUpText]
                : []),
            ]
          : officeBlockKind === "list"
            ? [
                ...(typeof officeListContextText === "string"
                  ? [officeListContextText]
                  : []),
                text,
              ]
            : undefined,
      sectionDepth: sectionPath?.length,
      sectionKind:
        officeBlockKind === "paragraph" ? "office_heading" : "office_block",
      sectionPath,
      sectionTitle,
      text:
        officeBlockKind === "table" &&
        typeof officeTableContextText === "string"
          ? normalizeWhitespace(
              [
                officeTableContextText,
                text,
                ...(typeof officeTableFollowUpText === "string"
                  ? [officeTableFollowUpText]
                  : []),
              ].join("\n\n"),
            )
          : officeBlockKind === "table" &&
              typeof officeTableFollowUpText === "string"
            ? normalizeWhitespace(`${text}\n\n${officeTableFollowUpText}`)
            : officeBlockKind === "list" &&
                typeof officeListContextText === "string"
              ? normalizeWhitespace(`${officeListContextText}\n\n${text}`)
              : officeBlockKind === "paragraph"
                ? decorateOfficeSectionText(text, sectionTitle)
                : text,
    });
  }

  return units;
};

const isLikelyOfficeHeadingParagraph = (value: string) => {
  const normalized = normalizeWhitespace(value);
  if (!normalized || normalized.length > 80) {
    return false;
  }

  if (/[.!?]$/.test(normalized)) {
    return false;
  }

  const words = normalized.split(/\s+/);
  if (words.length > 8) {
    return false;
  }

  const headingLikeWords = words.filter((word) => {
    const stripped = word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (!stripped) {
      return false;
    }

    return /^[A-Z0-9]/.test(stripped);
  }).length;

  return headingLikeWords / words.length >= 0.6;
};

export const officeHeadingStructureUnits = (
  value: string,
): StructuredChunkUnit[] => {
  const paragraphs = paragraphUnits(value);
  const sections: StructuredChunkUnit[] = [];
  let currentHeading: string | undefined;
  let currentParagraphs: string[] = [];

  const flush = () => {
    if (!currentHeading && currentParagraphs.length === 0) {
      return;
    }

    const text = normalizeWhitespace(
      [currentHeading, ...currentParagraphs].filter(Boolean).join("\n\n"),
    );
    if (!text) {
      currentHeading = undefined;
      currentParagraphs = [];
      return;
    }

    sections.push({
      sectionDepth: currentHeading ? 1 : undefined,
      sectionKind: currentHeading ? "office_heading" : undefined,
      sectionPath: currentHeading ? [currentHeading] : undefined,
      sectionTitle: currentHeading,
      text,
    });
    currentHeading = undefined;
    currentParagraphs = [];
  };

  for (const paragraph of paragraphs) {
    if (isLikelyOfficeHeadingParagraph(paragraph)) {
      flush();
      currentHeading = paragraph;
      continue;
    }

    currentParagraphs.push(paragraph);
  }

  flush();

  return sections.length > 0
    ? sections
    : [{ text: normalizeWhitespace(value) }];
};
