import { resolveIonStructure, type IonKind } from "../ionStructures";
import { parseQuantity, type Dimension } from "../units";
import { promoteElectrodeFields } from "./electrodes";
import type { ConductivityExtractedFields as Fields } from "./schema";

const DIMENSION = {
  conductivity: "conductivity", viscosity: "viscosity", electrochemicalWindow: "potential",
  chargeTransferResistance: "resistance", capacitance: "capacitance", electricField: "electricField",
} as const satisfies Partial<Record<keyof Fields, Dimension>>;
const METRICS = Object.keys(DIMENSION) as Array<keyof typeof DIMENSION>;
const ELECTRODE_KEYS = ["cellConfiguration", "cellSetup", "workingElectrode", "counterElectrode", "referenceElectrode", "positiveElectrode", "negativeElectrode"] as const;
const CONDITION_KEYS = ["electrodePotential", "potentialReference", "pressure", "waterContent", "cellConstant"] as const;
const clean = (value?: string | null) => (value ?? "").normalize("NFKC").trim().toLowerCase();
const textValue = (value?: string) => (value ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
const ion = (value: string | undefined, kind: IonKind) => resolveIonStructure(value, kind)?.smiles
  ?? clean(value).replace(/[\[\]\s]/g, "").replace(/(\d),(?=\d)/g, "$1.");
const pair = (record: Fields) => `${ion(record.cation, "cation")}\n${ion(record.anion, "anion")}`;
const temp = (record: Fields) => /\d/.test(record.temperature ?? "") ? parseQuantity(record.temperature, "temperature")?.std : undefined;
const surface = (record: Fields) => clean(record.surface).replace(/\s+electrode$/, "").replace(/^gce$/, "glassy carbon");
const recipe = (record: Fields) => clean(record.concentration).replace(/\s/g, "");
const isNeat = (key: string) => /^(?:neat|pure)(?:il|ionicliquid|liquid|electrolyte)?$/.test(key);
const sharedMetrics = (a: Fields, b: Fields) => METRICS.filter((field) => a[field] && b[field]);

function matchingValue(a: Fields, b: Fields, field: typeof METRICS[number]) {
  return matchingQuantity(a[field], b[field], DIMENSION[field]);
}

function matchingQuantity(a: string | undefined, b: string | undefined, dimension: Dimension) {
  if (textValue(a) === textValue(b)) return true;
  const x = parseQuantity(a, dimension);
  const y = parseQuantity(b, dimension);
  // A bound/range or uncertainty cannot be equated with the same scalar.
  return x?.std != null && y?.std != null && x.stdUnit === y.stdUnit
    && !x.approx && !y.approx && !x.range && !y.range
    && !/[~≈<>≤≥±–—]/.test(x.raw + y.raw)
    && Math.abs(x.std - y.std) <= 1e-8 * Math.max(Math.abs(x.std), Math.abs(y.std), 1e-12);
}

function sameMeasurementFamily(a: Fields, b: Fields) {
  if (pair(a) !== pair(b) || Boolean(a.electrochemicalWindow) !== Boolean(b.electrochemicalWindow)) return false;
  const t1 = temp(a), t2 = temp(b);
  if (t1 != null && t2 != null && Math.abs(t1 - t2) > 0.11) return false;
  const x = surface(a), y = surface(b);
  if (x && y && x !== y) return false;
  return true;
}

function recipeMatch(a: Fields, b: Fields) {
  const x = recipe(a), y = recipe(b);
  return x === y || (!x || isNeat(x)) && (!y || isNeat(y));
}

type Conflict = { field: string; value: string };

const flexKey = (label: string) => clean(label).replace(/[\s_-]/g, "");
const guardedFlexKeys = new Set(["cutoffcurrentdensity", "scanrate", "lithiumconcentration", "atmosphere", "gasatmosphere", "oxygencontent", "waterintheglovebox", "atmospherich2o", "frequency", "conductivityfrequency"]);

function conditionConflicts(a: Fields, b: Fields): Conflict[] {
  const conflicts: Conflict[] = [];
  for (const field of CONDITION_KEYS) {
    const x = a[field]?.trim(), y = b[field]?.trim();
    if (!x || !y) continue;
    const matches = field === "pressure" || field === "electrodePotential"
      ? matchingQuantity(x, y, field === "pressure" ? "pressure" : "potential")
      : field === "potentialReference" ? clean(x).replace(/\s/g, "") === clean(y).replace(/\s/g, "")
        : textValue(x).replace(/\s/g, "") === textValue(y).replace(/\s/g, "");
    if (!matches) conflicts.push({ field, value: y });
  }
  // Compare typed and legacy catch-all electrode fields before any source fields
  // are copied. The actual reference electrode is separate from the voltage scale.
  const aCell = promoteElectrodeFields(a, a.flexible ?? []);
  const bCell = promoteElectrodeFields(b, b.flexible ?? []);
  const electrodeValue = (value: string) => clean(value).replace(/\s+electrode$/, "").replace(/^gce$/, "glassy carbon").replace(/^platinum\b/, "pt").replace(/\s*\/\s*/g, "/");
  for (const field of ELECTRODE_KEYS) {
    const x = aCell[field], y = bCell[field];
    if (x && y && electrodeValue(x) !== electrodeValue(y)) conflicts.push({ field, value: y });
  }
  for (const item of b.flexible ?? []) {
    const key = flexKey(item.key);
    if (!guardedFlexKeys.has(key)) continue;
    const existing = a.flexible?.find((candidate) => flexKey(candidate.key) === key);
    if (!existing?.value.trim() || !item.value.trim()) continue;
    // Compare combined value + unit, so a split "50", "mV/s" matches
    // "50 mV/s" but not a measurement at 50 V/s or of an unknown unit.
    const full = (value: string, unit?: string) => textValue(`${value} ${unit ?? ""}`);
    const x = full(existing.value, existing.unit), y = full(item.value, item.unit);
    const normalize = (raw: string) => (key.endsWith("atmosphere") ? raw.toLowerCase() : raw).replace(/\u2212/g, "-").replace(/\s/g, "");
    if (normalize(x) !== normalize(y)) conflicts.push({ field: item.key, value: y });
  }
  return conflicts;
}

export function reconcileConductivitySourceEvidence(model: Fields[], evidence: Fields[]): { model: Fields[]; added: Fields[] } {
  const records = [...model];
  const added: Fields[] = [];
  for (const row of evidence) {
    const possible = records.flatMap((current, index) => {
      const fields = sharedMetrics(current, row);
      if (!fields.length || !sameMeasurementFamily(current, row)) return [];
      const agrees = fields.some((field) => matchingValue(current, row, field));
      const exactRecipe = recipeMatch(current, row);
      const incompatible = conditionConflicts(current, row);
      // Do not treat a value already matched to an explicitly different source
      // formulation or condition set as a competitor to this row.
      const knownOther = (!exactRecipe || incompatible.length > 0) && evidence.some((other) => other !== row && recipeMatch(current, other)
        && sameMeasurementFamily(current, other) && !conditionConflicts(current, other).length
        && sharedMetrics(current, other).some((field) => matchingValue(current, other, field)));
      if (knownOther && (!agrees || incompatible.length > 0)) return [];
      return [{ current, index, fields, agrees, exactRecipe, incompatible }];
    });
    const matches = possible.filter((candidate) => candidate.agrees && candidate.exactRecipe && !candidate.incompatible.length);
    if (matches.length === 1) {
      const { current, index, fields } = matches[0];
      if (!fields.every((field) => matchingValue(current, row, field))) {
        records[index] = withConflict(current, row);
        continue;
      }
      const filled: Fields = { ...current };
      const supplied = new Set<string>();
      for (const key of [...METRICS, ...CONDITION_KEYS, ...ELECTRODE_KEYS, "temperature", "surface", "method", "density", "performanceFigure"] as const) {
        const value = filled[key];
        if ((!value || typeof value === "string" && !value.trim()) && row[key]) { Object.assign(filled, { [key]: row[key] }); supplied.add(key); }
      }
      const populated = (current.flexible ?? []).filter((item) => item.value.trim());
      const keys = new Set(populated.map((item) => flexKey(item.key)));
      filled.flexible = [...populated, ...(row.flexible ?? []).filter((item) => !keys.has(flexKey(item.key)))];
      const existingProvenance = new Set(current.provenance?.map((item) => item.field));
      filled.provenance = [...(current.provenance ?? []), ...(row.provenance ?? []).filter((item) => supplied.has(item.field) || !existingProvenance.has(item.field))];
      records[index] = filled;
    } else if (possible.length === 0 && !added.some((other) => sameMeasurementFamily(other, row)
      && recipeMatch(other, row) && !conditionConflicts(other, row).length && sharedMetrics(other, row).some((field) => matchingValue(other, row, field)))) {
      added.push(row);
    } else if (possible.length === 1 && possible[0].exactRecipe && (possible[0].agrees || !possible[0].incompatible.length)) {
      const { current, index, incompatible } = possible[0];
      records[index] = withConflict(current, row, incompatible);
    }
  }
  return { model: records, added };
}

function withConflict(current: Fields, row: Fields, conditions: Conflict[] = []): Fields {
  const changes = [...sharedMetrics(current, row).filter((field) => !matchingValue(current, row, field)).map((field) => ({ field, value: row[field] ?? "" })), ...conditions];
  if (!changes.length) return current;
  const reported = changes.map(({ field, value }) => `${field}: ${value}`).join("; ");
  const cited = changes.map(({ field }) => row.provenance?.find((p) => p.field === field) ?? row.provenance?.[0]);
  const note = [...new Set(cited.map((evidence) => [evidence?.table, evidence?.section, evidence?.page ? `PDF p. ${evidence.page}` : null].filter(Boolean).join(" · ")).filter(Boolean))].join("; ");
  const prior = current.flexible ?? [];
  return prior.some((item) => item.key === "Source evidence conflict" && item.value === reported && item.note === note)
    ? current : { ...current, flexible: [...prior, { key: "Source evidence conflict", value: reported, note }] };
}
