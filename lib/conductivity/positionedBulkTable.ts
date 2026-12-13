import type { TextSpan } from "../evidence";

export const WIDE_BULK_HEADER = /^[^\n]*\bEntry[ \t]+Ionic[ \t]+liquids[^\n]*\(cP\)[^\n]*mS\s*cm[−⁻-]1[^\n]*$/imu;

export interface PositionedBulkRow {
  entry: string;
  formulation: string;
  table: string;
  conductivity?: string;
  viscosity?: string;
  density?: string;
  densityUnit?: string;
}

type Cell = { text: string; left: number; right: number };
const at = (cell: Cell) => (cell.left + cell.right) / 2;
const positive = (value: string) => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && Number(value) > 0;

function cellText(spans: TextSpan[]) {
  return spans.map((span, i) => `${i > 0 && span.x - (spans[i - 1].x + spans[i - 1].w) > 0.0018 ? " " : ""}${span.str}`).join("").trim();
}

function groupCells(line: TextSpan[], gap: number): Cell[] {
  const groups: TextSpan[][] = [];
  for (const span of line) {
    const previous = groups.at(-1)?.at(-1);
    if (previous && span.x - (previous.x + previous.w) <= gap) groups.at(-1)!.push(span);
    else groups.push([span]);
  }
  return groups.map((group) => ({ text: cellText(group), left: group[0].x, right: Math.max(...group.map((span) => span.x + span.w)) }));
}

/** Narrow, position-aware parser for numbered bulk-property tables with explicit
 * cP and mS cm−1 headings. A number belongs to its geometric column. An empty
 * column cannot shift a thermal, density, or conductivity cell into viscosity.
 * Leave layouts without credible column boundaries to the model/reviewer.
 */
export function readPositionedBulkRows(spans: TextSpan[]): PositionedBulkRow[] {
  const lines: Array<{ y: number; spans: TextSpan[] }> = [];
  const yOf = (span: TextSpan) => span.y + span.h / 2;
  for (const span of spans.filter((item) => item.str.trim()).sort((a, b) => yOf(a) - yOf(b))) {
    const line = lines.at(-1);
    if (line && yOf(span) - line.y <= 0.0032) line.spans.push(span);
    else lines.push({ y: yOf(span), spans: [span] });
  }
  const result: PositionedBulkRow[] = [];
  lines.forEach((line) => line.spans.sort((a, b) => a.x - b.x));
  for (let i = 0; i < lines.length; i += 1) {
    const header = lines[i];
    // Units broken into superscript spans still belong to one heading.
    const columns = groupCells(header.spans, 0.013);
    if (!/^Entry$/i.test(columns[0]?.text ?? "") || !/^Ionic\s+liquids$/i.test(columns[1]?.text ?? "")) continue;
    const eta = columns.findIndex((c) => /\(\s*cP\s*\)/i.test(c.text));
    const sigma = columns.findIndex((c) => /mS\s*cm\s*[−⁻-]\s*[1¹]/i.test(c.text));
    if (eta < 2 || sigma <= eta || columns[sigma].left - columns[eta].right < 0.01) continue;
    const rho = columns.findIndex((c) => /\(\s*g\s*cm\s*[−⁻-]\s*[13¹³]\s*\)/i.test(c.text));
    const densityUnit = rho >= 2 ? columns[rho].text.match(/g\s*cm\s*[−⁻-]\s*[13¹³]/i)?.[0].replace(/([−⁻-])\s+/g, "$1") : undefined;
    const tableLabel = lines.slice(Math.max(0, i - 4), i).reverse().find((line) =>
      /^Table\s+[IVXLC\d]+\.?$/i.test(cellText(line.spans)) && header.y - line.y < 0.085);
    if (!tableLabel) continue;
    const table = cellText(tableLabel.spans).replace(/\.$/, "");
    let expectedEntry = 1;
    for (let j = i + 1; j < lines.length && j - i <= 120; j += 1) {
      const line = lines[j];
      if (line.y - lines[j - 1].y > 0.038) break;
      const cellIndex = (span: TextSpan) => {
        const center = span.x + span.w / 2;
        return columns.findIndex((c, k) => center >= (k ? (at(columns[k - 1]) + at(c)) / 2 : c.left - 0.018)
          && center < (k < columns.length - 1 ? (at(c) + at(columns[k + 1])) / 2 : c.right + 0.025));
      };
      const read = (column: number) => cellText(line.spans.filter((span) => cellIndex(span) === column));
      const entry = read(0);
      if (entry !== String(expectedEntry)) break;
      expectedEntry += 1;
      const formulation = read(1);
      const conductivity = read(sigma);
      const viscosity = read(eta);
      const density = rho >= 2 ? read(rho) : "";
      if (!formulation || (!positive(conductivity) && !positive(viscosity))) continue;
      result.push({
        entry, formulation, table,
        ...(positive(conductivity) ? { conductivity } : {}),
        ...(positive(viscosity) ? { viscosity } : {}),
        ...(densityUnit && positive(density) ? { density, densityUnit } : {}),
      });
    }
  }
  return result;
}
