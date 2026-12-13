import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import { AFM_CURVE_DATASET } from "./afmCurves";
import { afmCurveFileStem, afmCurveSegmentStarts, appendAfmCurveTracePath, buildAfmCurveCsv, buildAfmCurveJson } from "./exportCurve";

const curve = AFM_CURVE_DATASET.curves.find((record) => record.id === "AFM-26-07-28-05-C002");
assert.ok(curve);

const csv = buildAfmCurveCsv(curve);
assert.match(csv, /# IonicLink AFM force-curve export/);
assert.match(csv, /# ionic_liquid/);
assert.match(csv, /# digitization,Digitized from figure/);
assert.match(csv, new RegExp(`separation_${curve.xUnit},force_${curve.yUnit}`));
const numericRows = csv.split(`separation_${curve.xUnit},force_${curve.yUnit}\r\n`)[1].trim().split("\r\n");
assert.equal(numericRows.length, curve.pointCount);
for (const [x, y] of curve.points.slice(0, 3)) assert.match(csv, new RegExp(`${x},${y}`));

const json = JSON.parse(buildAfmCurveJson(curve));
const normalizedForce = { ...curve, yUnit: "mN/m" };
assert.match(buildAfmCurveCsv(normalizedForce), /separation_nm,force_per_radius_mN\/m/);
assert.equal(JSON.parse(buildAfmCurveJson(normalizedForce)).curve.axes.y.quantity, "force_per_radius");
assert.equal(JSON.parse(buildAfmCurveJson(normalizedForce)).curve.axes.y.unit, "mN/m");
assert.equal(json.schema, "ioniclink.afm-force-curve");
assert.equal(json.curve.id, curve.id);
assert.equal(json.points.length, curve.pointCount);
assert.deepEqual(json.points[0], { separation: curve.points[0][0], force: curve.points[0][1] });
assert.ok(json.conditions.ionicLiquid);
assert.ok(json.conditions.probe);
assert.ok(json.conditions.substrate);
assert.ok(json.conditions.contactInterface);
assert.ok(json.conditions.externalFactors);
assert.equal(json.digitization.quality, curve.digitization.quality);
const trustedCurve = AFM_CURVE_DATASET.curves.find((record) => record.id === "AFM-REVIEW-20261201-EAN-F3A")!;
const trustedExport = JSON.parse(buildAfmCurveJson(trustedCurve));
assert.equal(trustedExport.trust.status, "trusted");
assert.equal(trustedExport.trust.basis, "user-confirmed");
assert.equal(trustedExport.digitization.quality, "partial");
assert.equal(trustedExport.digitization.modelEligible, false);
assert.equal(trustedExport.curve.axes.y.unit, "mN/m");
assert.deepEqual(trustedExport.points.map((point: { separation: number; force: number }) => [point.separation, point.force]), trustedCurve.points);
assert.match(buildAfmCurveCsv(trustedCurve), /# library_trust,trusted/);
assert.match(buildAfmCurveCsv(trustedCurve), /# trust_basis,user-confirmed/);
assert.match(afmCurveFileStem(curve), /^ioniclink-afm-/);
assert.doesNotMatch(afmCurveFileStem(curve), /\s/);

const segmentedCurve = {
  ...curve,
  points: [[0, 4], [1, 3], [1.5, 2], [2, 1], [3, 0]] as Array<[number, number]>,
  pointCount: 5,
  segmentStarts: [0, 2, 4],
};
const segmentedCsv = buildAfmCurveCsv(segmentedCurve);
assert.match(segmentedCsv, /# segment_starts_json,"\[0,2,4\]"/);
assert.match(segmentedCsv, /# segment_start_index_basis,Zero-based numeric point-row offsets/);
const segmentedRows = segmentedCsv.split(`separation_${curve.xUnit},force_${curve.yUnit}\r\n`)[1].trim().split("\r\n");
assert.deepEqual(segmentedRows, ["0,4", "1,3", "1.5,2", "2,1", "3,0"]);
const segmentedJson = JSON.parse(buildAfmCurveJson(segmentedCurve));
assert.deepEqual(segmentedJson.segmentStarts, [0, 2, 4]);
assert.deepEqual(segmentedJson.points, segmentedCurve.points.map(([separation, force]) => ({ separation, force })));
assert.deepEqual(afmCurveSegmentStarts(segmentedCurve.points, [4, 2, 2, -1, 5, 1.5, Number.NaN]), [0, 2, 4]);
assert.deepEqual(afmCurveSegmentStarts([], [0]), []);
assert.deepEqual(afmCurveSegmentStarts(segmentedCurve.points), [0]);

// The PNG exporter uses this path helper: each gap must issue moveTo, not lineTo.
const pathCommands: Array<[string, number, number]> = [];
appendAfmCurveTracePath({
  moveTo: (x, y) => { pathCommands.push(["moveTo", x, y]); },
  lineTo: (x, y) => { pathCommands.push(["lineTo", x, y]); },
}, segmentedCurve.points, segmentedCurve.segmentStarts);
assert.deepEqual(pathCommands, [
  ["moveTo", 0, 4], ["lineTo", 1, 3],
  ["moveTo", 1.5, 2], ["lineTo", 2, 1],
  ["moveTo", 3, 0],
]);

const pngCanvas = createCanvas(100, 30);
const pngContext = pngCanvas.getContext("2d");
pngContext.lineWidth = 2;
pngContext.strokeStyle = "#0d9488";
pngContext.beginPath();
appendAfmCurveTracePath(pngContext, [[10, 15], [30, 15], [70, 15], [90, 15]], [0, 2]);
pngContext.stroke();
assert.ok(pngContext.getImageData(20, 15, 1, 1).data[3] > 0, "First segment must be visible");
assert.ok(pngContext.getImageData(80, 15, 1, 1).data[3] > 0, "Second segment must be visible");
assert.equal(pngContext.getImageData(50, 15, 1, 1).data[3], 0, "Digitization gap must not be bridged in the PNG");

console.log("AFM curve export tests passed");
