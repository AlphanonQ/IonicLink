import { getSource } from "../db";
import { pagesToTaggedText, pdfPageTextSpans } from "../pdf";
import { getSourcePdf } from "../sources";
import type { Paper } from "../schema";
import { collectConductivitySourceEvidence } from "./extract";
import { readPositionedBulkRows, WIDE_BULK_HEADER, type PositionedBulkRow } from "./positionedBulkTable";
import type { ConductivityExtractedFields } from "./schema";

export async function loadConductivitySourceEvidence(sourceId: string, modelPaper?: Paper): Promise<ConductivityExtractedFields[]> {
  const source = getSource("conductivity", sourceId);
  if (!source?.pages?.length) return [];
  const positioned = new Map<number, PositionedBulkRow[]>();
  const tablePages = source.pages.filter((page) => WIDE_BULK_HEADER.test(page.text)).slice(0, 6);
  if (tablePages.length) {
    try {
      const pdf = await getSourcePdf("conductivity", sourceId);
      if (pdf) for (const page of tablePages) {
        const rows = readPositionedBulkRows(await pdfPageTextSpans(pdf, page.page));
        if (rows.length) positioned.set(page.page, rows);
      }
    } catch {
      // A layout failure is not permission to infer positions from collapsed cells.
      // The model and explicit text/table evidence can still be used.
    }
  }
  return collectConductivitySourceEvidence(pagesToTaggedText(source.pages), {
    title: modelPaper?.title?.trim() || source.filename,
    journal: modelPaper?.journal,
    year: modelPaper?.year,
    doi: source.doi ?? modelPaper?.doi,
  }, positioned);
}
