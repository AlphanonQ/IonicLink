import assert from "node:assert/strict";
import { digitizeAfmRgba, digitizeAfmSeriesRgba, type AfmDigitizationAnalysis } from "./digitizeCurve";
import { detectAfmInsetBoxes } from "./traceSeparation";

type RGB = readonly [number, number, number];
const red: RGB = [195, 35, 45];
const green: RGB = [32, 147, 70];
const black: RGB = [35, 35, 35];
const width = 480; const height = 320;
const box = { left: 40, top: 22, right: 450, bottom: 284 };

function canvas() {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const paint = (x: number, y: number, rgb: RGB) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 4;
    data[offset] = rgb[0]; data[offset + 1] = rgb[1]; data[offset + 2] = rgb[2];
  };
  const line = (a: readonly [number, number], b: readonly [number, number], rgb: RGB, radius = 1) => {
    const count = Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), 1);
    for (let step = 0; step <= count; step += 1) {
      const x = Math.round(a[0] + (b[0] - a[0]) * step / count); const y = Math.round(a[1] + (b[1] - a[1]) * step / count);
      for (let dy = -radius; dy <= radius; dy += 1) for (let dx = -radius; dx <= radius; dx += 1) paint(x + dx, y + dy, rgb);
    }
  };
  const path = (points: Array<readonly [number, number]>, rgb: RGB, radius = 1) => {
    for (let index = 1; index < points.length; index += 1) line(points[index - 1], points[index], rgb, radius);
  };
  const glyphs = (x: number, y: number, rgb: RGB) => {
    // A varied glyph row: H I L, in ordinary source pixels rather than a
    // hand-authored exclusion mask supplied to the recognizer.
    line([x, y], [x, y + 8], rgb, 0); line([x + 5, y], [x + 5, y + 8], rgb, 0); line([x, y + 4], [x + 5, y + 4], rgb, 0);
    line([x + 10, y], [x + 10, y + 8], rgb, 0);
    line([x + 16, y], [x + 16, y + 8], rgb, 0); line([x + 16, y + 8], [x + 21, y + 8], rgb, 0);
  };
  const frame = () => path([[box.left, box.top], [box.right, box.top], [box.right, box.bottom], [box.left, box.bottom], [box.left, box.top]], black);
  return { data, paint, line, path, glyphs, frame, source: { width, height, data } };
}

function pixels(analysis: AfmDigitizationAnalysis) {
  return analysis.normalizedPoints.map((point) => ({ x: analysis.plotBox.left + point.x * (analysis.plotBox.right - analysis.plotBox.left), y: analysis.plotBox.bottom - point.y * (analysis.plotBox.bottom - analysis.plotBox.top) }));
}

function assertSourceSupported(analysis: AfmDigitizationAnalysis, data: Uint8ClampedArray, color: RGB) {
  for (const point of pixels(analysis)) {
    assert.ok(Math.abs(Math.round(point.x) - point.x) < 1e-7 && Math.abs(Math.round(point.y) - point.y) < 1e-7, `off-source fractional pixel ${JSON.stringify(point)}`);
    const offset = (Math.round(point.y) * width + Math.round(point.x)) * 4;
    assert.deepEqual([...data.slice(offset, offset + 3)], [...color], `unsupported ${JSON.stringify(point)}`);
  }
}

const multi = canvas();
multi.frame();
multi.path([[72, 42], [72, 142], [120, 142], [120, 174], [180, 174], [180, 198], [260, 198], [260, 215], [420, 215]], red);
multi.path([[88, 65], [88, 160], [137, 160], [137, 189], [206, 189], [206, 224], [290, 224], [290, 243], [420, 243]], green);
multi.path([[106, 91], [106, 178], [155, 178], [155, 212], [231, 212], [231, 241], [345, 241], [345, 261], [420, 261]], black);
for (let x = 180; x < 430; x += 18) {
  multi.line([x, 110], [x + 10, 110], red);
  multi.line([x, 70], [x + 10, 70], black);
  multi.line([x, 32 + Math.round((x - 180) * 0.24)], [x + 10, 32 + Math.round((x - 170) * 0.24)], green);
}
multi.glyphs(225, 48, red); multi.glyphs(275, 90, green);
multi.line([350, 45], [380, 45], red); multi.glyphs(390, 41, black);
multi.line([350, 87], [380, 87], green); multi.glyphs(390, 83, black);
const series = digitizeAfmSeriesRgba(multi.source, { plotBox: box });
assert.equal(series.length, 3, `independent auto colours ${series.map((trace) => trace.traceColor?.hex)}`);
for (const color of [red, green, black]) {
  const trace = series.find((candidate) => candidate.traceColor?.r === color[0] && candidate.traceColor.g === color[1] && candidate.traceColor.b === color[2]);
  assert.ok(trace, `missing colour ${color}`);
  assert.equal(trace.isLikelyCurve, true, `${color}: ${trace.rejectionReasons}`);
  assertSourceSupported(trace, multi.data, color);
  const kept = pixels(trace);
  assert.ok(kept.some((point) => point.y < (color === red ? 55 : color === green ? 80 : 105)), `lost contact branch ${color}`);
  assert.ok(kept.some((point) => point.x > 400), `lost force tail ${color}`);
  assert.ok(!kept.some((point) => point.x > 170 && point.y < (color === red ? 120 : color === green ? 105 : 80)), `guide/text/legend kept for ${color}: ${JSON.stringify(kept.filter((point) => point.x > 170 && point.y < (color === red ? 120 : color === green ? 105 : 80)).slice(0, 25))}`);
  assert.ok(kept.every((point) => point.x > box.left + 2 && point.x < box.right - 2 && point.y > box.top + 2 && point.y < box.bottom - 2), `frame kept for ${color}`);
}

// Native white occlusion: neither a short gap nor the hidden data is filled in.
const gap = canvas(); gap.frame();
gap.path([[55, 42], [55, 175], [165, 175], [165, 210], [420, 210]], red);
for (let y = 200; y <= 220; y += 1) for (let x = 245; x <= 250; x += 1) gap.paint(x, y, [255, 255, 255]);
const gapTrace = digitizeAfmSeriesRgba(gap.source, { plotBox: box }).find((candidate) => candidate.traceColor?.r === red[0]);
assert.ok(gapTrace);
assert.ok(gapTrace.segmentStarts.length >= 2, `native gap lost ${gapTrace.segmentStarts}`);
assert.ok(pixels(gapTrace).some((point) => point.x === 55 && point.y < 60), "near-frame genuine contact must survive");
assert.ok(!pixels(gapTrace).some((point) => point.x >= 245 && point.x <= 250));
assertSourceSupported(gapTrace, gap.data, red);
for (let index = 1; index < gapTrace.normalizedPoints.length; index += 1) {
  if (gapTrace.segmentStarts.includes(index)) continue;
  const a = pixels(gapTrace)[index - 1]; const b = pixels(gapTrace)[index];
  assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 1.5, "a native component path cannot bridge a gap");
}

// Measured coloured markers are not replaced by an attractive continuous black
// fitted line when the caption/legend supplies its role.
const marker = canvas(); marker.frame();
for (let index = 0; index < 12; index += 1) {
  const x = 75 + index * 28; const y = 75 + Math.round(140 * (1 - Math.exp(-index / 3)));
  for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) if (dx * dx + dy * dy <= 5) marker.paint(x + dx, y + dy, red);
}
marker.path(Array.from({ length: 335 }, (_, index) => [70 + index, 75 + Math.round(140 * (1 - Math.exp(-index / 84)))] as const), black, 0);
const measured = digitizeAfmSeriesRgba(marker.source, { plotBox: box, blackTraceRole: "fit" });
assert.equal(measured.length, 1);
assert.ok(measured[0].traceColor && measured[0].traceColor.r > measured[0].traceColor.g);
assert.equal(measured[0].isLikelyCurve, true, measured[0].rejectionReasons.join("; "));
assert.ok(measured[0].segmentStarts.length >= 8);
assertSourceSupported(measured[0], marker.data, red);
assert.ok(measured[0].confidence < 1, "no confidence/status promotion");

// A coloured frame alone must not be resurrected by the legacy fallback.
const emptyFrame = canvas();
emptyFrame.path([[42, 24], [448, 24], [448, 282], [42, 282], [42, 24]], red);
const noCurve = digitizeAfmSeriesRgba(emptyFrame.source, { plotBox: box });
assert.equal(noCurve.filter((candidate) => candidate.isLikelyCurve).length, 0, JSON.stringify(noCurve));
const legacyFrame = digitizeAfmRgba(emptyFrame.source, { plotBox: box, frameArtifactGuard: true });
assert.equal(legacyFrame.isLikelyCurve, false);

// All colour candidates, including pure RGB channels, are inferred from pixels.
const pure = canvas(); pure.frame();
pure.path([[78, 50], [78, 180], [200, 180], [200, 220], [420, 220]], [255, 0, 0]);
assert.ok(digitizeAfmSeriesRgba(pure.source, { plotBox: box }).some((trace) => trace.traceColor?.hex === "#ff0000" && trace.isLikelyCurve));

// A second framed coordinate system is an inset, not more samples from the
// main curve. Its border is neutral; its measured curve shares the main colour.
const inset = canvas(); inset.frame();
inset.path([[65, 40], [65, 175], [140, 175], [160, 232], [430, 232]], red);
inset.path([[250, 42], [438, 42], [438, 150], [250, 150], [250, 42]], [220, 220, 220], 0);
inset.path([[270, 55], [270, 92], [305, 92], [320, 130], [420, 130]], red);
assert.ok(detectAfmInsetBoxes(inset.source, box).some((insetBox) => insetBox.left === 250 && insetBox.bottom === 150));
const mainOnly = digitizeAfmSeriesRgba(inset.source, { plotBox: box }).find((trace) => trace.traceColor?.r === red[0]);
assert.ok(mainOnly?.isLikelyCurve, mainOnly?.rejectionReasons.join("; "));
assert.ok(!pixels(mainOnly).some((point) => point.x >= 250 && point.y <= 150));
assert.ok(pixels(mainOnly).some((point) => point.x >= 400 && point.y > 220));
assertSourceSupported(mainOnly, inset.data, red);

// A genuinely measured coloured plateau immediately above an axis is not a
// frame in the absence of an opposing same-colour rectangular boundary.
const nearAxis = canvas(); nearAxis.frame();
nearAxis.path([[56, 42], [56, 180], [100, 180], [100, 282], [440, 282]], red, 0);
const nearAxisTrace = digitizeAfmSeriesRgba(nearAxis.source, { plotBox: box }).find((trace) => trace.traceColor?.r === red[0]);
assert.ok(nearAxisTrace?.isLikelyCurve);
assert.ok(pixels(nearAxisTrace).some((point) => point.x > 400 && point.y === 282));

// A paragraph of small black glyphs does not become a ten-point marker curve.
const bodyText = canvas();
for (let row = 0; row < 7; row += 1) for (let col = 0; col < 6; col += 1) bodyText.glyphs(58 + col * 52, 50 + row * 28, black);
assert.equal(digitizeAfmSeriesRgba(bodyText.source).filter((trace) => trace.isLikelyCurve).length, 0);

// Many genuine contact/tail fragments must not be mistaken for label glyphs.
// Their lengths differ, their source gaps remain, and no smoothing joins them.
const fragmented = canvas(); fragmented.frame();
fragmented.line([65, 45], [65, 85], red, 0);
fragmented.line([65, 90], [65, 125], red, 0);
fragmented.line([65, 131], [65, 165], red, 0);
fragmented.path([[65, 170], [85, 210], [100, 230]], red, 0);
for (const [left, right, y, endY] of [[106, 139, 228, 232], [144, 174, 237, 233], [179, 205, 222, 226], [210, 244, 233, 229], [249, 277, 226, 230], [282, 317, 239, 235], [322, 352, 224, 228], [357, 389, 231, 227], [394, 429, 235, 239]]) fragmented.line([left, y], [right, endY], red, 0);
const fragmentedTrace = digitizeAfmSeriesRgba(fragmented.source, { plotBox: box }).find((trace) => trace.traceColor?.r === red[0]);
assert.ok(fragmentedTrace);
assert.ok(fragmentedTrace.segmentStarts.length > 10, `not the fragmentation regression case: ${fragmentedTrace.segmentStarts.length}`);
assert.ok(fragmentedTrace.largestSegmentShare < 0.24);
assert.equal(fragmentedTrace.isLikelyCurve, true, fragmentedTrace.rejectionReasons.join("; "));
assertSourceSupported(fragmentedTrace, fragmented.data, red);

// Explicit, previously source-reviewed masks must not lose tiny measured ink
// islands merely because another series occluded most of each marker.
const preMasked = canvas();
preMasked.path([[65, 45], [65, 170], [160, 225], [420, 225]], red, 0);
for (const [x, y] of [[72, 60], [70, 100], [80, 150], [210, 220], [250, 218], [290, 224], [330, 220], [370, 222]]) preMasked.line([x, y], [x + 1, y], red, 0);
const explicitlyReviewed = digitizeAfmSeriesRgba(preMasked.source, { plotBox: box, annotationHandling: "pre-masked" }).find((trace) => trace.traceColor?.r === red[0]);
assert.ok(explicitlyReviewed?.isLikelyCurve);
assert.ok(pixels(explicitlyReviewed).some((point) => point.x === 72 && point.y === 60));
assert.ok(explicitlyReviewed.warnings.some((warning) => /source-reviewed mask/.test(warning)));
assertSourceSupported(explicitlyReviewed, preMasked.data, red);
assert.deepEqual(digitizeAfmSeriesRgba(gap.source, { plotBox: box }), digitizeAfmSeriesRgba(gap.source, { plotBox: box, annotationHandling: "automatic" }));
assert.throws(() => digitizeAfmSeriesRgba({ width, height, data: new Uint8Array(10) }), /incomplete/);
console.log("AFM automatic trace separation tests passed");
