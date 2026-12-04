import { z } from "zod";

const pageSchema = z.object({
  page: z.number().int().positive(),
  text: z.string(),
  mode: z.enum(["native", "ocr", "blank"]),
  hybrid: z.boolean(),
});
export const pdfCheckpointSchema = z.object({
  version: z.literal(1),
  fingerprint: z.string(),
  pageCount: z.number().int().positive(),
  pages: z.array(pageSchema),
});
export type RAGPDFCheckpoint = z.infer<typeof pdfCheckpointSchema>;
export type RAGPDFCheckpointStore = {
  load: (fingerprint: string) => Promise<unknown>;
  save: (checkpoint: RAGPDFCheckpoint) => Promise<void>;
};
/** A failed extraction remains a failure, but completed evidence is recoverable. */
export class RAGPDFIncompleteError extends Error {
  constructor(
    readonly checkpoint: RAGPDFCheckpoint,
    readonly failedPage: number,
    readonly nativeText: string,
    cause: unknown,
  ) {
    super(
      `Could not completely read PDF page ${failedPage}: ${cause instanceof Error ? cause.message : "extraction failed"}. ${checkpoint.pages.length} of ${checkpoint.pageCount} pages completed.`,
      { cause },
    );
    this.name = "RAGPDFIncompleteError";
  }
}
