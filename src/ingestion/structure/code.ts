import { type StructuredChunkUnit } from "./units";
import { extname, join } from "node:path";

const CODE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".go",
  ".java",
  ".rb",
  ".rs",
  ".php",
]);

export const isCodeLikeSource = (source?: string) => {
  if (!source) {
    return false;
  }

  return CODE_FILE_EXTENSIONS.has(extname(source).toLowerCase());
};

const countBraceDelta = (value: string) => {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const previous = index > 0 ? value[index - 1] : "";
    if (char === "'" && !inDouble && !inTemplate && previous !== "\\") {
      inSingle = !inSingle;
      continue;
    }
    if (char === '"' && !inSingle && !inTemplate && previous !== "\\") {
      inDouble = !inDouble;
      continue;
    }
    if (char === "`" && !inSingle && !inDouble && previous !== "\\") {
      inTemplate = !inTemplate;
      continue;
    }
    if (inSingle || inDouble || inTemplate) {
      continue;
    }
    if (char === "{") {
      delta += 1;
    } else if (char === "}") {
      delta -= 1;
    }
  }

  return delta;
};

const extractCodeSectionTitle = (line: string) => {
  const normalized = line.trim();
  const patterns = [
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?enum\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=/,
    /^(?:export\s+)?let\s+([A-Za-z_$][\w$]*)\s*=/,
    /^(?:export\s+)?var\s+([A-Za-z_$][\w$]*)\s*=/,
    /^import\s+.+?\s+from\s+['"][^'"]+['"]/,
    /^export\s+\{.+\}/,
  ];

  for (const pattern of patterns) {
    const match = normalized.match(pattern);
    if (!match) {
      continue;
    }
    if (match[1]) {
      return match[1];
    }
    return normalized;
  }

  return undefined;
};

export const codeStructureUnits = (value: string): StructuredChunkUnit[] => {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const units: StructuredChunkUnit[] = [];
  let currentLines: string[] = [];
  let currentTitle: string | undefined;
  let braceDepth = 0;

  const flush = () => {
    const raw = currentLines.join("\n").trim();
    if (!raw) {
      currentLines = [];
      currentTitle = undefined;
      braceDepth = 0;
      return;
    }

    const preferredChunkUnits = raw
      .split(/\n{2,}/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    units.push({
      ...(preferredChunkUnits.length > 0 ? { preferredChunkUnits } : {}),
      sectionDepth: 1,
      sectionKind: "code_block",
      ...(currentTitle
        ? {
            sectionPath: [currentTitle],
            sectionTitle: currentTitle,
          }
        : {}),
      text: raw,
    });
    currentLines = [];
    currentTitle = undefined;
    braceDepth = 0;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const nextTitle =
      braceDepth <= 0 ? extractCodeSectionTitle(trimmed) : undefined;
    if (nextTitle && currentLines.length > 0) {
      flush();
    }

    if (!currentTitle && nextTitle) {
      currentTitle = nextTitle;
    }

    currentLines.push(line);
    braceDepth += countBraceDelta(line);
    if (braceDepth < 0) {
      braceDepth = 0;
    }
  }

  flush();

  return units.length > 0
    ? units
    : [{ sectionDepth: 1, sectionKind: "code_block", text: value.trim() }];
};
