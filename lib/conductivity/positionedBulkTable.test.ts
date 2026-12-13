import assert from "node:assert/strict";
import type { TextSpan } from "../evidence";
import { readPositionedBulkRows } from "./positionedBulkTable";

function cell(str: string, x: number, y: number, w = 0.025): TextSpan { return { str, x, y, w, h: 0.008 }; }
const page = [
  cell("Table 3", 0.05, 0.11, 0.04),
  cell("Entry", 0.063, 0.15), cell("Ionic liquids", 0.13, 0.15, 0.064),
  cell("Tm (°C)", 0.39, 0.15, 0.06), cell("Density (g cm−3)", 0.545, 0.15, 0.095),
  cell("Viscosity (cP)", 0.67, 0.15, 0.09), cell("σ (mS cm−1)", 0.80, 0.15, 0.11),
  cell("1", 0.072, 0.17, 0.008), cell("[EMIM][FSI]", 0.13, 0.17, 0.077), cell("18", 0.418, 0.17), cell("1.35", 0.58, 0.17), cell("2.73", 0.84, 0.17),
  cell("2", 0.072, 0.19, 0.008), cell("[BMIM][FSI]", 0.13, 0.19, 0.08), cell("9", 0.418, 0.19), cell("67", 0.703, 0.19),
  cell("3", 0.072, 0.21, 0.008), cell("[PMIM][FSI]", 0.13, 0.21, 0.08), cell("84", 0.418, 0.21),
];
assert.deepEqual(readPositionedBulkRows(page), [
  { entry: "1", formulation: "[EMIM][FSI]", table: "Table 3", conductivity: "2.73", density: "1.35", densityUnit: "g cm−3" },
  { entry: "2", formulation: "[BMIM][FSI]", table: "Table 3", viscosity: "67" },
]);
assert.deepEqual(readPositionedBulkRows(page.filter((item) => !item.str.startsWith("Table"))), [], "require a real labelled table");
console.log("Positioned bulk-table blank-cell and column-shift tests passed");
