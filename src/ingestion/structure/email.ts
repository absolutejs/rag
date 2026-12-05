import { paragraphUnits } from "../chunking";
import { type StructuredChunkUnit } from "./units";
import { normalizeWhitespace } from "@absolutejs/documents/helpers";
import type { EmailBodySection } from "@absolutejs/documents/helpers";

export const emailStructureUnits = (
  value: string,
  metadata?: Record<string, unknown>,
): StructuredChunkUnit[] => {
  const emailKind =
    typeof metadata?.emailKind === "string" ? metadata.emailKind : undefined;
  if (emailKind !== "message") {
    return [];
  }

  const threadTopic =
    typeof metadata?.threadTopic === "string" && metadata.threadTopic.trim()
      ? metadata.threadTopic.trim()
      : undefined;
  const from =
    typeof metadata?.from === "string" && metadata.from.trim()
      ? metadata.from.trim()
      : undefined;
  const sections = Array.isArray(metadata?.emailBodySections)
    ? metadata.emailBodySections
    : [];
  const normalizedSections: EmailBodySection[] = sections
    .map((section) => {
      if (!section || typeof section !== "object") {
        return undefined;
      }
      const kind =
        section.kind === "authored_text" ||
        section.kind === "forwarded_headers" ||
        section.kind === "quoted_history"
          ? section.kind
          : undefined;
      const text =
        typeof section.text === "string"
          ? normalizeWhitespace(section.text)
          : "";
      if (!kind || !text) {
        return undefined;
      }
      return {
        ...(Array.isArray(section.forwardedBccAddresses) &&
        section.forwardedBccAddresses.length > 0
          ? { forwardedBccAddresses: section.forwardedBccAddresses }
          : {}),
        ...(Array.isArray(section.forwardedCcAddresses) &&
        section.forwardedCcAddresses.length > 0
          ? { forwardedCcAddresses: section.forwardedCcAddresses }
          : {}),
        ...(typeof section.forwardedDate === "string"
          ? { forwardedDate: section.forwardedDate }
          : {}),
        ...(typeof section.forwardedFromAddress === "string"
          ? { forwardedFromAddress: section.forwardedFromAddress }
          : {}),
        ...(typeof section.forwardedFromDisplayName === "string"
          ? {
              forwardedFromDisplayName: section.forwardedFromDisplayName,
            }
          : {}),
        ...(section.forwardedHeaderFields &&
        typeof section.forwardedHeaderFields === "object"
          ? {
              forwardedHeaderFields: section.forwardedHeaderFields as Record<
                string,
                string
              >,
            }
          : {}),
        ...(Array.isArray(section.forwardedParticipantAddresses) &&
        section.forwardedParticipantAddresses.length > 0
          ? {
              forwardedParticipantAddresses:
                section.forwardedParticipantAddresses,
            }
          : {}),
        ...(Array.isArray(section.forwardedReplyToAddresses) &&
        section.forwardedReplyToAddresses.length > 0
          ? {
              forwardedReplyToAddresses: section.forwardedReplyToAddresses,
            }
          : {}),
        ...(typeof section.forwardedSubject === "string"
          ? { forwardedSubject: section.forwardedSubject }
          : {}),
        ...(typeof section.forwardedTimestamp === "string"
          ? { forwardedTimestamp: section.forwardedTimestamp }
          : {}),
        ...(Array.isArray(section.forwardedToAddresses) &&
        section.forwardedToAddresses.length > 0
          ? { forwardedToAddresses: section.forwardedToAddresses }
          : {}),
        ...(typeof section.quotedDepth === "number"
          ? { quotedDepth: section.quotedDepth }
          : {}),
        kind,
        text,
      };
    })
    .filter((section): section is EmailBodySection => Boolean(section));
  if (normalizedSections.length === 0) {
    return [];
  }

  const labelForSection = (kind: EmailBodySection["kind"]) => {
    switch (kind) {
      case "authored_text":
        return "Authored Text";
      case "forwarded_headers":
        return "Forwarded Headers";
      case "quoted_history":
        return "Quoted History";
      case "signature":
        return "Signature";
    }
  };

  const familyKeyBase = threadTopic || from || "Email Message";
  const pathRoot =
    threadTopic || (from ? `Message from ${from}` : "Email Message");
  const forwardedChainCount = normalizedSections.filter(
    (section) => section.kind === "forwarded_headers",
  ).length;
  let forwardedOrdinal = 0;

  return normalizedSections.map((section, index) => {
    const sectionTitle = labelForSection(section.kind);
    const sectionForwardedOrdinal =
      section.kind === "forwarded_headers"
        ? (forwardedOrdinal += 1)
        : undefined;
    return {
      ...(Array.isArray(section.forwardedBccAddresses) &&
      section.forwardedBccAddresses.length > 0
        ? {
            emailForwardedBccAddresses: section.forwardedBccAddresses,
          }
        : {}),
      ...(Array.isArray(section.forwardedCcAddresses) &&
      section.forwardedCcAddresses.length > 0
        ? {
            emailForwardedCcAddresses: section.forwardedCcAddresses,
          }
        : {}),
      ...(typeof section.forwardedDate === "string"
        ? { emailForwardedDate: section.forwardedDate }
        : {}),
      ...(typeof section.forwardedFromAddress === "string"
        ? {
            emailForwardedFromAddress: section.forwardedFromAddress,
          }
        : {}),
      ...(typeof section.forwardedFromDisplayName === "string"
        ? {
            emailForwardedFromDisplayName: section.forwardedFromDisplayName,
          }
        : {}),
      ...(typeof sectionForwardedOrdinal === "number"
        ? { emailForwardedChainCount: forwardedChainCount }
        : {}),
      ...(typeof section.quotedDepth === "number"
        ? { emailQuotedDepth: section.quotedDepth }
        : {}),
      ...(section.forwardedHeaderFields
        ? { emailForwardedHeaderFields: section.forwardedHeaderFields }
        : {}),
      ...(Array.isArray(section.forwardedParticipantAddresses) &&
      section.forwardedParticipantAddresses.length > 0
        ? {
            emailForwardedParticipantAddresses:
              section.forwardedParticipantAddresses,
          }
        : {}),
      ...(Array.isArray(section.forwardedReplyToAddresses) &&
      section.forwardedReplyToAddresses.length > 0
        ? {
            emailForwardedReplyToAddresses: section.forwardedReplyToAddresses,
          }
        : {}),
      ...(typeof section.forwardedSubject === "string"
        ? { emailForwardedSubject: section.forwardedSubject }
        : {}),
      ...(typeof section.forwardedTimestamp === "string"
        ? { emailForwardedTimestamp: section.forwardedTimestamp }
        : {}),
      ...(Array.isArray(section.forwardedToAddresses) &&
      section.forwardedToAddresses.length > 0
        ? {
            emailForwardedToAddresses: section.forwardedToAddresses,
          }
        : {}),
      ...(typeof sectionForwardedOrdinal === "number"
        ? { emailForwardedOrdinal: sectionForwardedOrdinal }
        : {}),
      emailSectionKind: section.kind,
      preferredChunkUnits: paragraphUnits(section.text),
      sectionDepth: 1,
      sectionKind: "email_block",
      sectionFamilyPath: [familyKeyBase, section.kind],
      sectionOrdinalPath: [1, index + 1],
      sectionSiblingFamilyKey: section.kind,
      sectionSiblingOrdinal: index + 1,
      sectionPath: [pathRoot, sectionTitle],
      sectionTitle,
      text: normalizeWhitespace(`${sectionTitle}\n${section.text}`),
    };
  });
};
