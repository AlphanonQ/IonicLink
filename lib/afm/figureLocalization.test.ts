import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";
import type { TextSpan } from "../evidence";
import {
  classifyAfmFigureCaption,
  findAfmFigureContexts,
  genericPanelDescription,
  genericPanelMarkers,
  inferGenericAfmPanelLayout,
  localizeAfmFigureImage,
} from "./figureLocalization";
import { parseAfmMultiPanelLayout } from "./multiPanel";

const line = (str: string, y: number, x = 0.08, w = 0.84, h = 0.01): TextSpan => ({ str, y, x, w, h });

// Radiom-style stacked figures: neither the first caption nor the largest
// page image may consume the second experiment or assign it the first label.
const twoFigures = findAfmFigureContexts([
  line("Figure 2. Force versus apparent separation on mica in an ionic liquid.", 0.43),
  line("Blue markers are measured approach data at room temperature.", 0.445),
  line("Figure 3. Force versus apparent separation on mica at 40 C.", 0.88),
  line("The force curve is measured in the same ionic liquid.", 0.895),
]);
assert.deepEqual(twoFigures.map((figure) => figure.figureLabel), ["2", "3"]);
assert.ok(twoFigures.every((figure) => figure.eligibility.importEligible));
assert.ok(!twoFigures[0].caption.includes("Figure 3"));
assert.ok(!twoFigures[1].caption.includes("room temperature"));
const imageBoxes = [{ x: 0.12, y: 0.06, w: 0.76, h: 0.34 }, { x: 0.22, y: 0.56, w: 0.56, h: 0.28 }];
const firstCrop = localizeAfmFigureImage(twoFigures[0], imageBoxes);
const secondCrop = localizeAfmFigureImage(twoFigures[1], imageBoxes);
assert.ok(firstCrop.bottom < 0.43 && firstCrop.top < 0.07);
assert.ok(secondCrop.top > 0.5 && secondCrop.bottom < 0.88);
assert.ok(secondCrop.left > 0.2, "choose smaller nearby image instead of largest page image");

// RSC-style sequence: the argon control must not become an IL experiment just
// because the article and later figure captions discuss ionic liquids.
const rscFigures = findAfmFigureContexts([
  line("Fig. 1 (a,b) AFM images of silicon in argon.", 0.27),
  line("(c) Typical force-distance curve measured under argon.", 0.284),
  line("Fig. 2 (a-f) AFM images in [EMIm]TFSA.", 0.6),
  line("(g) Typical force-distance curves on the silicon surface.", 0.614),
  line("Fig. 4 (a-e) AFM images in [Py1,4]TFSA.", 0.9),
  line("(f) Force versus separation in the ionic liquid, with and without LiTFSA.", 0.914),
]);
assert.deepEqual(rscFigures.map((figure) => figure.figureLabel), ["1", "2", "4"]);
assert.equal(rscFigures[0].eligibility.ionicLiquidStatus, "non-ionic-liquid-control");
assert.deepEqual(rscFigures.filter((figure) => figure.eligibility.importEligible).map((figure) => figure.figureLabel), ["2", "4"]);
assert.match(genericPanelDescription(rscFigures[1].caption, "G"), /force-distance/);
assert.match(genericPanelDescription(rscFigures[1].caption, "A"), /AFM images/);
assert.ok(!genericPanelDescription(rscFigures[1].caption, "A").includes("force-distance"));

for (const caption of [
  "Figure 1. AFM force-distance curves in air.",
  "Figure 1. Force-distance curves without ionic liquid.",
  "Figure 1. Force curves before addition of the ionic liquid.",
  "Figure 1. Normal force curves in the absence of IL.",
]) assert.equal(classifyAfmFigureCaption(caption).importEligible, false, caption);
assert.equal(classifyAfmFigureCaption("Figure 2. Force-distance data in [EMIm]TFSA under an argon atmosphere.").importEligible, true);
assert.equal(classifyAfmFigureCaption("Figure 2. Force-distance data on a substrate.").ionicLiquidStatus, "unknown");
assert.equal(classifyAfmFigureCaption("Figure 2. Force-distance data on a substrate.").importEligible, true);
assert.equal(classifyAfmFigureCaption("Figure 2. Ionic-liquid AFM topographic images.").importEligible, false);

// Negative text/graphics pages must not inherit the paper's force keyword.
assert.deepEqual(findAfmFigureContexts([
  line("We used AFM force-distance spectroscopy in an ionic liquid.", 0.2),
  line("Figure 8. Molecular schematic of the electrolyte.", 0.55),
  line("Table 1. The force values and AFM instrument parameters.", 0.8),
]), []);
assert.deepEqual(findAfmFigureContexts([
  line("Fig. 2 shows the averaged force measured as a function of separation.", 0.5),
  line("The force data reveal a repulsive force in EAN.", 0.515),
]), [], "body references must not generate text-only force candidates");
assert.deepEqual([...new Set(genericPanelMarkers("Fig. 3 Force curves at 50 (a, c and e) and 80 C (b, d and f), 0.4 Hz (a and b), 1.1 Hz (c and d), and 4.4 Hz (e and f).").map((item) => item.label))].sort(), ["a", "b", "c", "d", "e", "f"]);
const licensedCaption = findAfmFigureContexts([
  line("Fig. 3 Force curves in a mica–EAN–silica system.", 0.518, 0.071, 0.858),
  line("This article is licensed under a", 0.530, 0.037, 0.164),
  line("The force profiles are averages with error bars.", 0.543, 0.071, 0.858),
]);
assert.ok(!licensedCaption[0].caption.includes("licensed"));
assert.equal(licensedCaption[0].eligibility.ionicLiquidStatus, "ionic-liquid");

// Captions in neighbouring columns cannot supply each other's liquid identity.
const columns = findAfmFigureContexts([
  line("Fig. 1. Force curves measured in argon.", 0.5, 0.06, 0.4),
  line("Fig. 2. Force curves in an ionic liquid.", 0.5, 0.54, 0.4),
  line("Control data on bare silicon.", 0.515, 0.06, 0.4),
  line("Data on the gold electrode.", 0.515, 0.54, 0.4),
]);
assert.equal(columns.length, 2);
assert.equal(columns[0].eligibility.importEligible, false);
assert.equal(columns[1].eligibility.importEligible, true);
assert.ok(!columns[0].caption.includes("ionic liquid"));

function frames(width: number, height: number, vertical = false) {
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, width, height);
  context.strokeStyle = "black";
  context.lineWidth = 3;
  for (let panel = 0; panel < 2; panel += 1) {
    const left = vertical ? width * 0.12 : width * (0.08 + panel * 0.5);
    const top = vertical ? height * (0.07 + panel * 0.5) : height * 0.1;
    context.strokeRect(left, top, width * (vertical ? 0.78 : 0.36), height * (vertical ? 0.34 : 0.8));
  }
  return { width, height, data: context.getImageData(0, 0, width, height).data };
}

// ACS-style lowercase (a)(b), and the same figure with uppercase markers:
// neither case can invent a wide A panel plus two bottom panels.
for (const caption of [
  "Figure 7. Force-distance histograms of ionic-liquid mixtures: (a) 20%; (b) 40%.",
  "Figure 7. Force-distance histograms of ionic-liquid mixtures: (A) 20%; (B) 40%.",
  "Figure 7. Force-distance histograms of ionic-liquid mixtures: (a-b) measured data.",
]) {
  const layout = inferGenericAfmPanelLayout(caption, frames(1000, 500));
  assert.deepEqual(layout, { rows: 1, columns: 2, panelCount: 2 });
}
assert.deepEqual(inferGenericAfmPanelLayout("Figure 7. Force curves: (a) one; (b) two.", frames(600, 900, true)), { rows: 2, columns: 1, panelCount: 2 });
assert.deepEqual(inferGenericAfmPanelLayout("Figure 7. Force curves: (a) one; (b) two.", frames(800, 800)), { rows: 1, columns: 2, panelCount: 2 });
assert.equal(inferGenericAfmPanelLayout("Figure 7. One force-distance curve.", frames(800, 800)), null);

// A tall six-panel force figure is a 3x2 grid from its frame arrangement,
// independent of DOI, publisher, marker case, or chemical identity.
const sixCanvas = createCanvas(900, 1000), sixContext = sixCanvas.getContext("2d");
sixContext.fillStyle = "white"; sixContext.fillRect(0, 0, 900, 1000);
sixContext.strokeStyle = "black"; sixContext.lineWidth = 3;
for (let row = 0; row < 3; row += 1) for (let column = 0; column < 2; column += 1) {
  sixContext.strokeRect(60 + column * 440, 30 + row * 325, 340, 260);
}
assert.deepEqual(inferGenericAfmPanelLayout("Fig. 3 Force-distance profiles in an ionic liquid (a-f).", {
  width: 900, height: 1000, data: sixContext.getImageData(0, 0, 900, 1000).data,
}), { rows: 3, columns: 2, panelCount: 6 });

// Explicit A-T column/condition mapping remains independent of generic layout.
const explicit = parseAfmMultiPanelLayout("Fig. 1 Typical normal forces versus apparent separation data for [Li(G4)] TFSI and [Li(G4)] NO3 on HOPG (A-E, K-O) and Au(111) (F-J, P-T) as a function of potential.", "+1 V +0.5 V 0 V -0.5 V -1 V");
assert.equal(explicit?.panels.length, 20);
assert.equal(explicit?.rows, 5);
assert.equal(explicit?.columns, 4);

console.log("AFM caption-scoped figure localization tests passed");
