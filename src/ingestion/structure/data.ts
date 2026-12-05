import { type StructuredChunkUnit } from "./units";
import {
  normalizeWhitespace,
  stripHtmlTags,
} from "@absolutejs/documents/helpers";
import { join } from "node:path";

const formatJSONLValue = (value: unknown, prefix?: string): string[] => {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return prefix ? [`${prefix}: []`] : ["[]"];
    }

    const primitiveValues = value.filter(
      (entry) =>
        entry === null ||
        typeof entry === "string" ||
        typeof entry === "number" ||
        typeof entry === "boolean",
    );
    if (primitiveValues.length === value.length) {
      const joined = primitiveValues.map((entry) => String(entry)).join(", ");
      return prefix ? [`${prefix}: ${joined}`] : [joined];
    }

    return value.flatMap((entry, index) =>
      formatJSONLValue(
        entry,
        prefix ? `${prefix}[${index + 1}]` : `[${index + 1}]`,
      ),
    );
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return prefix ? [`${prefix}: {}`] : ["{}"];
    }

    return entries.flatMap(([key, entryValue]) =>
      formatJSONLValue(entryValue, prefix ? `${prefix}.${key}` : key),
    );
  }

  const rendered =
    value === null
      ? "null"
      : typeof value === "string"
        ? value
        : typeof value === "number" || typeof value === "boolean"
          ? String(value)
          : "";
  if (!rendered) {
    return [];
  }

  return prefix ? [`${prefix}: ${rendered}`] : [rendered];
};

export const jsonlStructureUnits = (value: string): StructuredChunkUnit[] => {
  const units: StructuredChunkUnit[] = [];
  const lines = value.split("\n");

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }

    let text = trimmed;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const formatted = formatJSONLValue(parsed);
      if (formatted.length > 0) {
        text = normalizeWhitespace(formatted.join("\n"));
      }
    } catch {
      text = normalizeWhitespace(trimmed);
    }

    if (!text) {
      continue;
    }

    const recordLabel = `Record ${units.length + 1}`;
    units.push({
      preferredChunkUnits: text.split("\n").filter(Boolean),
      sectionDepth: 1,
      sectionKind: "jsonl_record",
      sectionPath: [recordLabel],
      sectionTitle: recordLabel,
      sourceAwareChunkReason: "source_native_unit",
      text: normalizeWhitespace(`${recordLabel}.\n${text}`),
    });
  }

  return units;
};

const parseDelimitedLine = (line: string, delimiter: string) => {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    const next = index + 1 < line.length ? line[index + 1] : "";
    if (char === '"') {
      if (inQuotes && next === '"') {
        current += '"';
        index += 1;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (char === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }

  cells.push(current.trim());
  return cells;
};

const formatDelimitedValue = (headers: string[], cells: string[]) => {
  const pairs = cells
    .map((value, index) => {
      const normalizedValue = normalizeWhitespace(value);
      if (!normalizedValue) {
        return undefined;
      }

      const header = normalizeWhitespace(headers[index] ?? "");
      return header
        ? `${header}: ${normalizedValue}`
        : `${String.fromCharCode(65 + index)}: ${normalizedValue}`;
    })
    .filter((value): value is string => Boolean(value));

  return pairs.length > 0 ? pairs.join(" | ") : undefined;
};

const delimitedStructureUnits = ({
  delimiter,
  rowKind,
  value,
}: {
  delimiter: string;
  rowKind: "tsv_row" | "csv_row";
  value: string;
}): StructuredChunkUnit[] => {
  const lines = value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return [];
  }

  const headers = parseDelimitedLine(lines[0] ?? "", delimiter).map((entry) =>
    normalizeWhitespace(entry),
  );
  const dataLines =
    headers.length > 0 && lines.length > 1 ? lines.slice(1) : lines;
  const units: StructuredChunkUnit[] = [];

  for (const [index, line] of dataLines.entries()) {
    const cells = parseDelimitedLine(line, delimiter);
    const rowText = formatDelimitedValue(headers, cells);
    if (!rowText) {
      continue;
    }

    const rowLabel = `Row ${index + 1}`;
    units.push({
      preferredChunkUnits: rowText.split(" | "),
      sectionDepth: 1,
      sectionKind: rowKind,
      sectionPath: [rowLabel],
      sectionTitle: rowLabel,
      sourceAwareChunkReason: "source_native_unit",
      text: normalizeWhitespace(`${rowLabel}.\n${rowText}`),
    });
  }

  return units;
};

export const tsvStructureUnits = (value: string) =>
  delimitedStructureUnits({
    delimiter: "\t",
    rowKind: "tsv_row",
    value,
  });

export const csvStructureUnits = (value: string) =>
  delimitedStructureUnits({
    delimiter: ",",
    rowKind: "csv_row",
    value,
  });

export const xmlStructureUnits = (value: string): StructuredChunkUnit[] => {
  const normalized = value.replace(/\r\n?/g, "\n");
  const units: StructuredChunkUnit[] = [];
  const body = normalized
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .trim();

  const rootMatch = body.match(/^<([A-Za-z_][\w:.-]*)\b[^>]*>([\s\S]*)<\/\1>$/);
  const inner = rootMatch?.[2] ?? body;
  const nodePattern =
    /<([A-Za-z_][\w:.-]*)\b[^>]*>([\s\S]*?)<\/\1>|<([A-Za-z_][\w:.-]*)\b[^>]*\/>/g;

  for (const match of inner.matchAll(nodePattern)) {
    const tagName = match[1] ?? match[3];
    if (!tagName) {
      continue;
    }
    const raw = match[0] ?? "";
    const text = normalizeWhitespace(stripHtmlTags(raw));
    if (!text) {
      continue;
    }

    const label = tagName.replace(/^.*:/, "");
    units.push({
      preferredChunkUnits: text.split("\n").filter(Boolean),
      sectionDepth: 1,
      sectionKind: "xml_node",
      sectionPath: [label],
      sectionTitle: label,
      sourceAwareChunkReason: "source_native_unit",
      text: normalizeWhitespace(`${label}\n${text}`),
    });
  }

  return units;
};

export const yamlStructureUnits = (value: string): StructuredChunkUnit[] => {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const units: StructuredChunkUnit[] = [];
  let currentTitle: string | undefined;
  let currentLines: string[] = [];

  const flush = () => {
    if (!currentTitle && currentLines.length === 0) {
      return;
    }
    const text = normalizeWhitespace(currentLines.join("\n"));
    if (!text) {
      currentTitle = undefined;
      currentLines = [];
      return;
    }
    const title = currentTitle ?? `Section ${units.length + 1}`;
    units.push({
      preferredChunkUnits: currentLines
        .map((entry) => normalizeWhitespace(entry))
        .filter(Boolean),
      sectionDepth: 1,
      sectionKind: "yaml_section",
      sectionPath: [title],
      sectionTitle: title,
      sourceAwareChunkReason: "source_native_unit",
      text: normalizeWhitespace(`${title}\n${text}`),
    });
    currentTitle = undefined;
    currentLines = [];
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) {
      continue;
    }
    const topLevelKey = line.match(/^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/);
    const topLevelList = line.match(/^-+\s+(.+)$/);
    if (topLevelKey && !line.startsWith(" ")) {
      flush();
      currentTitle = normalizeWhitespace(topLevelKey[1] ?? "");
      currentLines = [line];
      continue;
    }
    if (topLevelList && !line.startsWith(" ")) {
      if (!currentTitle) {
        currentTitle = "items";
      }
      currentLines.push(line);
      continue;
    }
    currentLines.push(line);
  }

  flush();
  return units;
};
