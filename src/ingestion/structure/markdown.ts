import { EXCLUDE_LAST_OFFSET } from "../../internal/constants";
import { type StructuredChunkUnit } from "./units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import { join } from "node:path";

export const stripMarkdown = (value: string) => {
  const withoutCodeBlocks = value.replace(/```[\s\S]*?```/g, (block) => {
    const lines = block.split("\n").slice(1, EXCLUDE_LAST_OFFSET);

    return lines.join("\n");
  });

  const stripped = withoutCodeBlocks
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^>\s?/gm, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*+]\s+/gm, "")
    .replace(/^\d+\.\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/^---+$/gm, "\n")
    .replace(/^===+$/gm, "\n");

  return normalizeWhitespace(stripped);
};

const stripMarkdownFence = (value: string) => {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length >= 2 && /^```/.test(lines[0] ?? "")) {
    lines.shift();
  }
  if (lines.length >= 1 && /^```/.test(lines[lines.length - 1] ?? "")) {
    lines.pop();
  }

  return lines.join("\n").trim();
};

const splitMarkdownPreferredChunkUnits = (value: string) => {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const units: string[] = [];
  let proseBuffer: string[] = [];
  let fenceBuffer: string[] | undefined;

  const flushProse = () => {
    if (proseBuffer.length === 0) {
      return;
    }

    const text = stripMarkdown(proseBuffer.join("\n"));
    if (text) {
      units.push(text);
    }
    proseBuffer = [];
  };

  const flushFence = () => {
    if (!fenceBuffer || fenceBuffer.length === 0) {
      fenceBuffer = undefined;
      return;
    }

    const text = stripMarkdownFence(fenceBuffer.join("\n"));
    if (text) {
      units.push(text);
    }
    fenceBuffer = undefined;
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      if (fenceBuffer) {
        fenceBuffer.push(line);
        flushFence();
        continue;
      }

      flushProse();
      fenceBuffer = [line];
      continue;
    }

    if (fenceBuffer) {
      fenceBuffer.push(line);
      continue;
    }

    if (line.trim().length === 0) {
      flushProse();
      continue;
    }

    proseBuffer.push(line);
  }

  flushProse();
  flushFence();

  return units;
};

export const markdownStructureUnits = (
  value: string,
): StructuredChunkUnit[] => {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const sections: Array<{ lines: string[]; sectionPath: string[] }> = [];
  let current: string[] = [];
  let currentPath: string[] = [];
  const headingStack: string[] = [];
  const flushCurrentSection = () => {
    if (current.length === 0) {
      return;
    }

    sections.push({
      lines: current,
      sectionPath: [...currentPath],
    });
    current = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      if (current.length > 0) {
        flushCurrentSection();
      }
      const depth = headingMatch[1]?.length ?? 1;
      const headingText = normalizeWhitespace(headingMatch[2] ?? "");
      if (headingText) {
        headingStack[depth - 1] = headingText;
        headingStack.length = depth;
        currentPath = [...headingStack];
      }
    }

    current.push(line);
  }

  flushCurrentSection();

  return sections
    .map(({ lines: sectionLines, sectionPath }) => {
      const sectionText = normalizeWhitespace(
        stripMarkdown(sectionLines.join("\n")),
      );
      const preferredChunkUnits = splitMarkdownPreferredChunkUnits(
        sectionLines.join("\n"),
      );

      return {
        ...(preferredChunkUnits.length > 0 ? { preferredChunkUnits } : {}),
        sectionDepth: sectionPath.length > 0 ? sectionPath.length : undefined,
        sectionKind:
          sectionPath.length > 0 ? ("markdown_heading" as const) : undefined,
        sectionPath: sectionPath.length > 0 ? sectionPath : undefined,
        sectionTitle: sectionPath.at(-1),
        text: sectionText,
      };
    })
    .filter((section) => Boolean(section.text));
};
