import { type StructuredChunkUnit } from "./units";
import {
  extractMainHtmlContent,
  normalizeWhitespace,
  stripHtmlTags,
} from "@absolutejs/documents/helpers";
import { join } from "node:path";

const joinHtmlHeadingSection = (headings: string[], content: string) => {
  const normalizedHeadings = headings.map((heading) =>
    normalizeWhitespace(heading),
  );
  const combined = [...normalizedHeadings, content].filter(Boolean).join("\n");

  return normalizeWhitespace(combined);
};

export const htmlStructureUnits = (value: string): StructuredChunkUnit[] => {
  const focused = extractMainHtmlContent(value);
  const headingPattern = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
  const sections: StructuredChunkUnit[] = [];
  const headingStack: string[] = [];
  let cursor = 0;
  let currentContentStart = 0;
  let activeHeadings: string[] = [];

  const flushSection = (end: number) => {
    const content = normalizeWhitespace(
      stripHtmlTags(focused.slice(currentContentStart, end)),
    );
    if (!content) {
      return;
    }

    const section = joinHtmlHeadingSection(activeHeadings, content);
    if (section) {
      sections.push({
        sectionDepth:
          activeHeadings.length > 0 ? activeHeadings.length : undefined,
        sectionKind: activeHeadings.length > 0 ? "html_heading" : undefined,
        sectionPath:
          activeHeadings.length > 0 ? [...activeHeadings] : undefined,
        sectionTitle: activeHeadings.at(-1),
        text: section,
      });
    }
  };

  for (const match of focused.matchAll(headingPattern)) {
    const fullMatch = match[0];
    const start = match.index ?? cursor;
    flushSection(start);

    const level = Number.parseInt(match[1] ?? "1", 10);
    const headingText = normalizeWhitespace(stripHtmlTags(match[2] ?? ""));
    if (headingText) {
      headingStack[level - 1] = headingText;
      headingStack.length = level;
      activeHeadings = [...headingStack];
    }

    cursor = start + fullMatch.length;
    currentContentStart = cursor;
  }

  flushSection(focused.length);

  if (sections.length > 0) {
    return sections;
  }

  return [{ text: normalizeWhitespace(stripHtmlTags(focused)) }].filter(
    (section) => Boolean(section.text),
  );
};
