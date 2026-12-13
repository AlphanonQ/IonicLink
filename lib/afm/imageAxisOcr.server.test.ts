import assert from "node:assert/strict";
import { inferAfmAxisFrameFromImage, parseAfmAxisFrameOcr, parseAfmAxisOcr, terminateAfmAxisOcrWorker } from "./imageAxisOcr.server";

const header = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
const words = [
  [64, 208, 12, 12, 95, "0"], [134, 208, 12, 12, 95, "2"], [204, 208, 12, 12, 95, "4"], [274, 208, 12, 12, 95, "6"],
  [38, 194, 24, 12, 95, "-1.0"], [44, 139, 18, 12, 95, "0.0"], [44, 83, 18, 12, 95, "1.0"], [44, 28, 18, 12, 95, "2.0"],
].map(([left, top, width, height, confidence, text], index) => `5\t1\t1\t1\t1\t${index + 1}\t${left}\t${top}\t${width}\t${height}\t${confidence}\t${text}`);
const result = parseAfmAxisOcr({
  text: "Normal Force [nN] Separation [nm]",
  tsv: [header, ...words].join("\n"),
  width: 320,
  height: 240,
  plotBox: { left: 70, top: 34, right: 280, bottom: 200 },
});
assert.equal(result.status, "auto-calibrated");
assert.deepEqual(result.axes, { xMin: 0, xMax: 6, yMin: -1, yMax: 2, xUnit: "nm", yUnit: "nN" });

const shorthand = parseAfmAxisOcr({
  text: "F (nN) s (nm)",
  tsv: [header, ...words].join("\n"),
  width: 320,
  height: 240,
  plotBox: { left: 70, top: 34, right: 280, bottom: 200 },
});
assert.equal(shorthand.status, "auto-calibrated");
assert.equal(shorthand.axes?.xUnit, "nm");
assert.equal(shorthand.axes?.yUnit, "nN");

for (const label of ["F/R [mN/m]", "F / R (mN m-1)"]) {
  const normalized = parseAfmAxisOcr({ text: `${label} Apparent separation [nm]`, tsv: [header, ...words].join("\n"), width: 320, height: 240, plotBox: { left: 70, top: 34, right: 280, bottom: 200 } });
  assert.equal(normalized.status, "auto-calibrated");
  assert.equal(normalized.axes?.yUnit, "mN/m");
  assert.notEqual(normalized.axes?.yUnit, "nN");
}

const partial = parseAfmAxisOcr({
  text: "s (nm)",
  tsv: [header, ...words.slice(0, 4)].join("\n"),
  width: 320,
  height: 240,
  plotBox: { left: 70, top: 34, right: 280, bottom: 200 },
});
assert.equal(partial.status, "relative-only");
assert.equal(partial.partialAxes?.xMin, 0);
assert.equal(partial.partialAxes?.xMax, 6);
assert.equal(partial.partialAxes?.xUnit, "nm");

console.log("AFM figure-axis OCR parser tests passed");

const positionedFrame = parseAfmAxisFrameOcr({ text: "F/R [mN/m] Apparent separation [nm]", tsv: [header, ...words].join("\n"), width: 320, height: 240 });
assert.ok(positionedFrame);
assert.deepEqual(positionedFrame.plotBox, { left: 70, right: 280, top: 34, bottom: 200 });
assert.equal(positionedFrame.calibration.status, "auto-calibrated");
assert.equal(positionedFrame.calibration.axes?.yUnit, "mN/m");
assert.equal(parseAfmAxisFrameOcr({ text: "F (nN) s (nm)", tsv: [header, ...words.slice(0, 2), ...words.slice(4, 6)].join("\n"), width: 320, height: 240 }), null);
const missingUnitsFrame = parseAfmAxisFrameOcr({ text: "", tsv: [header, ...words].join("\n"), width: 320, height: 240 });
assert.equal(missingUnitsFrame?.calibration.status, "relative-only");

const frameWords = [
  ...[0, 2, 4, 6, 8, 10].map((value, index) => [94 + index * 90, 280, 12, 16, 96, String(value)]),
  ...[10, 8, 6, 4, 2, 0].map((value, index) => [72, 22 + index * 44, 12, 16, 96, String(value)]),
  // A complete inset inside the panel must not replace the main axes.
  ...[0, 1, 2].map((value, index) => [334 + index * 70, 125, 12, 12, 96, String(value)]),
  ...[5, 3, 1].map((value, index) => [314, 22 + index * 35, 12, 12, 96, String(value)]),
  // An off-scale reading aligned to a tick column is rejected as an outlier.
  [72, 130, 12, 16, 96, "98"],
].map(([left, top, width, height, confidence, text], index) => `5\t1\t1\t1\t1\t${index + 1}\t${left}\t${top}\t${width}\t${height}\t${confidence}\t${text}`);
const mainWithInset = parseAfmAxisFrameOcr({ text: "F/R [mN/m] Apparent separation [nm]", tsv: [header, ...frameWords].join("\n"), width: 600, height: 360 });
assert.deepEqual(mainWithInset?.plotBox, { left: 100, right: 550, top: 30, bottom: 250 });
assert.deepEqual(mainWithInset?.calibration.axes, { xMin: 0, xMax: 10, yMin: 0, yMax: 10, xUnit: "nm", yUnit: "mN/m" });
const flippedYWords = words.map((word, index) => index < 4 ? word : word.replace(/\t(-?\d+(?:\.\d+)?)$/, (_whole, value) => `\t${-Number(value)}`));
assert.equal(parseAfmAxisFrameOcr({ text: "F (nN) s (nm)", tsv: [header, ...flippedYWords].join("\n"), width: 320, height: 240 }), null);

// Optional actual-image integration diagnostic; normal unit tests remain fast/offline.
if (process.env.AFM_OCR_FRAME_TEST_IMAGE) {
  void (async () => {
    const { readFile } = await import("node:fs/promises");
    const { loadImage } = await import("@napi-rs/canvas");
    const bytes = await readFile(process.env.AFM_OCR_FRAME_TEST_IMAGE!);
    const source = await loadImage(bytes);
    try { console.log(JSON.stringify({ image: process.env.AFM_OCR_FRAME_TEST_IMAGE, frame: await inferAfmAxisFrameFromImage(bytes, { width: source.width, height: source.height }) }, null, 2)); }
    finally { await terminateAfmAxisOcrWorker(); }
  })().catch((error) => { console.error(error); process.exitCode = 1; });
}
