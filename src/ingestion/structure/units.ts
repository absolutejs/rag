import type { EmailBodySection } from "@absolutejs/documents/helpers";

export type StructuredChunkUnit = {
  text: string;
  sourceAwareChunkReason?:
    | "section_boundary"
    | "size_limit"
    | "source_native_unit";
  sectionTitle?: string;
  sectionPath?: string[];
  sectionDepth?: number;
  sectionFamilyPath?: string[];
  sectionOrdinalPath?: number[];
  sectionSiblingFamilyKey?: string;
  sectionSiblingOrdinal?: number;
  spreadsheetHeaders?: string[];
  spreadsheetColumnStart?: string;
  spreadsheetColumnEnd?: string;
  spreadsheetTableCount?: number;
  spreadsheetTableIndex?: number;
  spreadsheetRowEnd?: number;
  spreadsheetRowStart?: number;
  officeBlockNumber?: number;
  officeBlockKind?: "title" | "heading" | "paragraph" | "list" | "table";
  officeFamilyPath?: string[];
  officeOrdinalPath?: number[];
  officeSiblingFamilyKey?: string;
  officeSiblingOrdinal?: number;
  officeListContextText?: string;
  officeListGroupItemCount?: number;
  officeListLevel?: number;
  officeListLevels?: number[];
  officeTableBodyRowEnd?: number;
  officeTableBodyRowCount?: number;
  officeTableBodyRowStart?: number;
  officeTableChunkKind?: "full_table" | "table_slice";
  officeTableColumnCount?: number;
  officeTableContextText?: string;
  officeTableFollowUpText?: string;
  officeTableHeaderText?: string;
  officeTableHeaders?: string[];
  officeTableRowCount?: number;
  officeTableSignature?: string;
  pageNumber?: number;
  pdfBlockNumber?: number;
  pdfFigureCaptionBlockNumber?: number;
  pdfFigureLabel?: string;
  pdfSemanticRole?: "figure_caption" | "figure_body";
  pdfTableBodyRowEnd?: number;
  pdfTableBodyRowCount?: number;
  pdfTableBodyRowStart?: number;
  pdfTableChunkKind?: "full_table" | "table_slice";
  pdfTableColumnCount?: number;
  pdfTableHeaderText?: string;
  pdfTableHeaders?: string[];
  pdfTableRowCount?: number;
  pdfTableSignature?: string;
  pdfTextKind?: "paragraph" | "table_like";
  emailSectionKind?: EmailBodySection["kind"];
  emailForwardedBccAddresses?: string[];
  emailForwardedCcAddresses?: string[];
  emailForwardedDate?: string;
  emailForwardedFromAddress?: string;
  emailForwardedFromDisplayName?: string;
  emailForwardedChainCount?: number;
  emailForwardedOrdinal?: number;
  emailQuotedDepth?: number;
  emailForwardedHeaderFields?: Record<string, string>;
  emailForwardedParticipantAddresses?: string[];
  emailForwardedReplyToAddresses?: string[];
  emailForwardedSubject?: string;
  emailForwardedTimestamp?: string;
  emailForwardedToAddresses?: string[];
  sectionKind?:
    | "markdown_heading"
    | "html_heading"
    | "jsonl_record"
    | "tsv_row"
    | "csv_row"
    | "xml_node"
    | "yaml_section"
    | "office_heading"
    | "office_block"
    | "code_block"
    | "spreadsheet_rows"
    | "presentation_slide"
    | "pdf_block"
    | "email_block";
  preferredChunkUnits?: string[];
};
