import assert from "node:assert/strict";
import { reconcileConductivitySourceEvidence } from "./reconcileSourceEvidence";
import type { ConductivityExtractedFields as Fields } from "./schema";

const neat: Fields = {
  paper: { title: "Structured electrolyte audit" }, cation: "[Pyr1,3]", anion: "[FSI]",
  temperature: "25 °C", surface: "bulk liquid", conductivity: "3.2 mS/cm", viscosity: "73 cP",
  provenance: [{ field: "conductivity", table: "Table 1", section: "Row 3", page: 4, basis: "direct" }],
};
const mixed: Fields = { ...neat, conductivity: "0.27 mS/cm", viscosity: undefined, concentration: "LiFSI–[Pyr1,3][FSI] (1:1)", flexible: [{ key: "Added salt", value: "LiFSI" }] };
const equivalent: Fields = { ...neat, cation: "[C3C1pyrr]", anion: "[FSA]", conductivity: "0.32 S/m", viscosity: undefined, temperature: "298.15 K" };
const result = reconcileConductivitySourceEvidence([equivalent], [neat, mixed]);
assert.equal(result.model.length, 1);
assert.equal(result.model[0].viscosity, "73 cP");
assert.equal(result.model[0].conductivity, "0.32 S/m");
assert.equal(equivalent.viscosity, undefined, "model inputs are not mutated");
assert.deepEqual(result.added, [mixed], "the same base ions do not collapse distinct salt formulations");

const conflict = reconcileConductivitySourceEvidence([{ ...equivalent, conductivity: "32 mS/cm" }], [neat]);
assert.equal(conflict.model[0].conductivity, "32 mS/cm", "keep the original extraction visible for review");
assert.equal(conflict.added.length, 0, "do not create an apparent replicate when the same sample conflicts");
assert.deepEqual(conflict.model[0].flexible, [{ key: "Source evidence conflict", value: "conductivity: 3.2 mS/cm", note: "Table 1 · Row 3 · PDF p. 4" }]);

const differentTemperature = reconcileConductivitySourceEvidence([{ ...equivalent, temperature: "323.15 K" }], [neat]);
assert.equal(differentTemperature.added.length, 1, "numeric equality does not make different temperatures the same measurement");
assert.equal(differentTemperature.model[0].viscosity, undefined);
const differentAnion = reconcileConductivitySourceEvidence([{ ...equivalent, anion: "[TFSI]" }], [neat]);
assert.equal(differentAnion.added.length, 1, "numeric equality does not make different anions the same measurement");
assert.equal(differentAnion.model[0].viscosity, undefined);

const windowBase: Fields = {
  paper: neat.paper, cation: neat.cation, anion: neat.anion, temperature: neat.temperature,
  surface: "glassy carbon", electrochemicalWindow: "5.0 V",
};
const windowEvidence: Fields = {
  ...windowBase, pressure: "1 bar", waterContent: "50 ppm", cellConfiguration: "three-electrode",
  cellSetup: "standard three-electrode cell", workingElectrode: "glassy carbon", counterElectrode: "Pt wire",
  referenceElectrode: "Ag/AgCl", potentialReference: "Fc+/Fc", electrodePotential: "0.1 V",
  flexible: [{ key: "Atmosphere", value: "argon" }, { key: "Scan rate", value: "50", unit: "mV/s" }, { key: "Cut-off current density", value: "1", unit: "mA/cm²" }],
  provenance: [{ field: "electrochemicalWindow", table: "Table 2", page: 6, basis: "direct" }, { field: "waterContent", page: 3, basis: "direct" }, { field: "referenceElectrode", page: 2, basis: "direct" }],
};
const filled = reconcileConductivitySourceEvidence([{ ...windowBase, flexible: [{ key: "scan-rate", value: "50 mV/s" }] }], [windowEvidence]).model[0];
assert.equal(filled.pressure, "1 bar");
assert.equal(filled.waterContent, "50 ppm");
assert.equal(filled.cellConfiguration, "three-electrode");
assert.equal(filled.cellSetup, "standard three-electrode cell");
assert.equal(filled.referenceElectrode, "Ag/AgCl");
assert.equal(filled.potentialReference, "Fc+/Fc");
assert.equal(filled.electrodePotential, "0.1 V");
assert.equal(filled.flexible?.find((item) => item.key === "Atmosphere")?.value, "argon");
assert.equal(filled.flexible?.filter((item) => /scan[- ]rate/i.test(item.key)).length, 1);
assert.equal(filled.provenance?.find((item) => item.field === "waterContent")?.page, 3);

const mismatched = reconcileConductivitySourceEvidence([{
  ...windowBase, potentialReference: "Ag/AgCl", cellConfiguration: "two-electrode",
  flexible: [{ key: "Scan rate", value: "50", unit: "V/s" }, { key: "cutoff current density", value: "1", unit: "A/cm²" }, { key: "WE", value: "gold" }],
}], [windowEvidence]);
assert.equal(mismatched.added.length, 0, "incompatible model/source context goes to review, not an apparent replicate");
assert.equal(mismatched.model[0].waterContent, undefined, "do not mix conditions when one guard disagrees");
assert.equal(mismatched.model[0].cellConfiguration, "two-electrode");
const conflictMessage = mismatched.model[0].flexible?.find((item) => item.key === "Source evidence conflict")?.value ?? "";
for (const detail of ["potentialReference: Fc+/Fc", "cellConfiguration: three-electrode", "workingElectrode: glassy carbon", "Scan rate: 50 mV/s", "Cut-off current density: 1 mA/cm2"]) {
  assert.ok(conflictMessage.includes(detail), `missing conflict: ${detail}`);
}

const environmentMismatch = reconcileConductivitySourceEvidence([{ ...windowBase, waterContent: "1 ppm" }], [windowEvidence]).model[0];
assert.equal(environmentMismatch.waterContent, "1 ppm", "do not silently overwrite model-reported moisture");
assert.equal(environmentMismatch.flexible?.find((item) => item.key === "Source evidence conflict")?.note, "PDF p. 3");

const alternateRate = { ...windowEvidence, flexible: [{ key: "Scan rate", value: "100", unit: "mV/s" }] };
const distinct = reconcileConductivitySourceEvidence([], [windowEvidence, alternateRate]);
assert.equal(distinct.added.length, 2, "identical measured numbers at different reported scan rates are not deduplicated");

const eis: Fields = { paper: neat.paper, cation: neat.cation, anion: neat.anion, temperature: neat.temperature, surface: "Pt", chargeTransferResistance: "100 Ω", capacitance: "20 µF" };
const eisMatched = reconcileConductivitySourceEvidence([{ ...eis, chargeTransferResistance: "0.1 kΩ", capacitance: undefined }], [eis]);
assert.equal(eisMatched.added.length, 0);
assert.equal(eisMatched.model[0].capacitance, "20 µF", "EIS evidence augments matching resistance rows without duplicate records");

console.log("Conductivity source reconciliation, condition separation and conflict tests passed");
