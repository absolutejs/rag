import { DEFAULT_MAX_CHUNK_LENGTH } from "../chunking";
import { type StructuredChunkUnit } from "./units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import type {
  SpreadsheetTableColumnRange,
  SpreadsheetTableHeaders,
} from "@absolutejs/documents/helpers";
import { join } from "node:path";

export const spreadsheetStructureUnits = (
  value: string,
  metadata?: Record<string, unknown>,
): StructuredChunkUnit[] => {
  const lines = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => normalizeWhitespace(line))
    .filter(Boolean);
  if (lines.length === 0) {
    return [];
  }

  const sheetName =
    (typeof metadata?.sheetName === "string" && metadata.sheetName) ||
    lines[0]!.replace(/^Sheet\s+/i, "");
  const spreadsheetHeaders = Array.isArray(metadata?.sheetHeaders)
    ? metadata.sheetHeaders.filter(
        (value): value is string =>
          typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const spreadsheetColumnStart =
    typeof metadata?.sheetColumnStart === "string" &&
    metadata.sheetColumnStart.trim().length > 0
      ? metadata.sheetColumnStart.trim().toUpperCase()
      : undefined;
  const spreadsheetColumnEnd =
    typeof metadata?.sheetColumnEnd === "string" &&
    metadata.sheetColumnEnd.trim().length > 0
      ? metadata.sheetColumnEnd.trim().toUpperCase()
      : undefined;
  const repeatedHeaderRowNumbers = Array.isArray(
    metadata?.repeatedHeaderRowNumbers,
  )
    ? metadata.repeatedHeaderRowNumbers.filter(
        (value): value is number =>
          typeof value === "number" && Number.isFinite(value),
      )
    : [];
  const spreadsheetTableCount =
    typeof metadata?.sheetTableCount === "number" &&
    Number.isFinite(metadata.sheetTableCount)
      ? metadata.sheetTableCount
      : Math.max(repeatedHeaderRowNumbers.length + 1, 1);
  const sheetTableColumnRanges = Array.isArray(metadata?.sheetTableColumnRanges)
    ? metadata.sheetTableColumnRanges.filter(
        (value): value is SpreadsheetTableColumnRange =>
          Boolean(value) &&
          typeof value === "object" &&
          typeof value.tableIndex === "number" &&
          Number.isFinite(value.tableIndex),
      )
    : [];
  const sheetTableHeaders = Array.isArray(metadata?.sheetTableHeaders)
    ? metadata.sheetTableHeaders.filter(
        (value): value is SpreadsheetTableHeaders =>
          Boolean(value) &&
          typeof value === "object" &&
          typeof value.tableIndex === "number" &&
          Number.isFinite(value.tableIndex) &&
          Array.isArray(value.spreadsheetHeaders),
      )
    : [];
  const rowLines = lines.filter((line) => /^Row \d+\./.test(line));
  if (rowLines.length === 0) {
    return [
      {
        sectionDepth: 1,
        sectionKind: "spreadsheet_rows",
        sectionFamilyPath: [sheetName, "Spreadsheet Table"],
        sectionOrdinalPath: [1, 1],
        sectionSiblingFamilyKey: "Spreadsheet Table",
        sectionSiblingOrdinal: 1,
        ...(spreadsheetHeaders.length > 0 ? { spreadsheetHeaders } : {}),
        ...(typeof spreadsheetColumnStart === "string"
          ? { spreadsheetColumnStart }
          : {}),
        ...(typeof spreadsheetColumnEnd === "string"
          ? { spreadsheetColumnEnd }
          : {}),
        ...(spreadsheetTableCount > 1
          ? { spreadsheetTableCount, spreadsheetTableIndex: 1 }
          : {}),
        sectionPath: [sheetName],
        sectionTitle: sheetName,
        text: normalizeWhitespace(lines.join("\n")),
      },
    ];
  }

  const tableSegments: { rows: string[]; tableIndex: number }[] = [];
  let currentTableRows: string[] = [];
  let tableIndex = 1;
  for (const row of rowLines) {
    const rowNumber = Number(row.match(/^Row (\d+)\./)?.[1] ?? NaN);
    if (
      currentTableRows.length > 0 &&
      Number.isFinite(rowNumber) &&
      repeatedHeaderRowNumbers.includes(rowNumber)
    ) {
      tableSegments.push({ rows: currentTableRows, tableIndex });
      currentTableRows = [row];
      tableIndex += 1;
      continue;
    }

    currentTableRows.push(row);
  }
  if (currentTableRows.length > 0) {
    tableSegments.push({ rows: currentTableRows, tableIndex });
  }

  const groups: Array<{
    rows: string[];
    tableIndex: number;
  }> = [];
  for (const segment of tableSegments) {
    let current: string[] = [];
    for (const row of segment.rows) {
      const candidate = [...current, row].join("\n");
      if (current.length > 0 && candidate.length > DEFAULT_MAX_CHUNK_LENGTH) {
        groups.push({ rows: current, tableIndex: segment.tableIndex });
        current = [row];
        continue;
      }

      current.push(row);
    }
    if (current.length > 0) {
      groups.push({ rows: current, tableIndex: segment.tableIndex });
    }
  }

  return groups.map(({ rows, tableIndex }) => {
    const rowNumbers = rows
      .map((row) => Number(row.match(/^Row (\d+)\./)?.[1] ?? NaN))
      .filter((value) => Number.isFinite(value));
    const tableColumnRange = sheetTableColumnRanges.find(
      (entry) => entry.tableIndex === tableIndex,
    );
    const tableHeaders = sheetTableHeaders.find(
      (entry) => entry.tableIndex === tableIndex,
    );
    const tableSpreadsheetColumnStart =
      typeof tableColumnRange?.spreadsheetColumnStart === "string"
        ? tableColumnRange.spreadsheetColumnStart
        : spreadsheetColumnStart;
    const tableSpreadsheetColumnEnd =
      typeof tableColumnRange?.spreadsheetColumnEnd === "string"
        ? tableColumnRange.spreadsheetColumnEnd
        : spreadsheetColumnEnd;
    const tableSpreadsheetHeaders =
      Array.isArray(tableHeaders?.spreadsheetHeaders) &&
      tableHeaders.spreadsheetHeaders.length > 0
        ? tableHeaders.spreadsheetHeaders
        : spreadsheetHeaders;

    return {
      preferredChunkUnits: rows,
      sectionDepth: 1,
      sectionKind: "spreadsheet_rows" as const,
      sectionFamilyPath: [sheetName, "Spreadsheet Table"],
      sectionOrdinalPath: [1, tableIndex],
      sectionSiblingFamilyKey: "Spreadsheet Table",
      sectionSiblingOrdinal: tableIndex,
      sectionPath: [sheetName],
      sectionTitle: sheetName,
      ...(tableSpreadsheetHeaders.length > 0
        ? { spreadsheetHeaders: tableSpreadsheetHeaders }
        : {}),
      ...(typeof tableSpreadsheetColumnStart === "string"
        ? { spreadsheetColumnStart: tableSpreadsheetColumnStart }
        : {}),
      ...(typeof tableSpreadsheetColumnEnd === "string"
        ? { spreadsheetColumnEnd: tableSpreadsheetColumnEnd }
        : {}),
      ...(spreadsheetTableCount > 1
        ? { spreadsheetTableCount, spreadsheetTableIndex: tableIndex }
        : {}),
      ...(rowNumbers.length > 0
        ? {
            spreadsheetRowEnd: rowNumbers[rowNumbers.length - 1],
            spreadsheetRowStart: rowNumbers[0],
          }
        : {}),
      text: normalizeWhitespace([`Sheet ${sheetName}`, ...rows].join("\n")),
    };
  });
};
