import { paragraphUnits } from "../chunking";
import { type StructuredChunkUnit } from "./units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import { join } from "node:path";

export const presentationStructureUnits = (
  value: string,
  metadata?: Record<string, unknown>,
): StructuredChunkUnit[] => {
  const slideNumber =
    typeof metadata?.slideNumber === "number"
      ? metadata.slideNumber
      : typeof metadata?.slideIndex === "number"
        ? metadata.slideIndex + 1
        : undefined;
  const slideTitle =
    typeof metadata?.slideTitle === "string" && metadata.slideTitle.trim()
      ? metadata.slideTitle.trim()
      : undefined;
  const slideBodyText =
    typeof metadata?.slideBodyText === "string" && metadata.slideBodyText.trim()
      ? metadata.slideBodyText.trim()
      : undefined;
  const slideNotesText =
    typeof metadata?.slideNotesText === "string" &&
    metadata.slideNotesText.trim()
      ? metadata.slideNotesText.trim()
      : undefined;
  const slideLabel =
    slideTitle || (slideNumber ? `Slide ${slideNumber}` : "Slide");
  const paragraphs = [
    slideTitle,
    slideBodyText,
    slideNotesText ? `Speaker notes: ${slideNotesText}` : undefined,
  ]
    .filter((entry): entry is string => Boolean(entry))
    .flatMap((entry) => paragraphUnits(entry));

  return [
    {
      preferredChunkUnits: paragraphs,
      sectionDepth: 1,
      sectionKind: "presentation_slide",
      sectionFamilyPath: [slideTitle || "Slide"],
      sectionOrdinalPath: [slideNumber ?? 1],
      sectionSiblingFamilyKey: slideTitle || "Slide",
      sectionSiblingOrdinal: slideNumber ?? 1,
      sectionPath: [slideLabel],
      sectionTitle: slideLabel,
      text: normalizeWhitespace([slideLabel, ...paragraphs].join("\n\n")),
    },
  ];
};
