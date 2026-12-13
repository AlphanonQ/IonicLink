import assert from "node:assert/strict";
import { afmPublicFailureDiagnostics, buildAfmExtractionSummary, inferAfmTraceAttribution, recordAfmRejection, type AfmRejectedCandidate } from "./extractionDiagnostics";

const black = { traceColor: { r: 30, g: 30, b: 30, hex: "#1e1e1e" }, traceMode: "monochrome-fallback" as const };
const blue = { traceColor: { r: 55, g: 130, b: 205, hex: "#3782cd" }, traceMode: "line-centreline" as const };
const red = { traceColor: { r: 210, g: 45, b: 45, hex: "#d22d2d" }, traceMode: "line-centreline" as const };

assert.equal(inferAfmTraceAttribution("Blue points are experimental measurements; black lines are theoretical fits.", blue).role, "measured");
assert.equal(inferAfmTraceAttribution("Blue points are experimental measurements; black lines are theoretical fits.", black).role, "fit");
assert.equal(inferAfmTraceAttribution("Black points are experimental measurements; red lines are theoretical fits.", black).role, "measured");
assert.equal(inferAfmTraceAttribution("Black points are experimental measurements; red lines are theoretical fits.", red).role, "fit");
assert.equal(inferAfmTraceAttribution("Fitted curves are shown in black.", black).role, "fit");
assert.equal(inferAfmTraceAttribution("Experimental observations are shown in black.", black).role, "measured");
assert.equal(inferAfmTraceAttribution("Black points are not fitted.", black).role, "unresolved");
assert.equal(inferAfmTraceAttribution("Normal force versus separation.", blue).risks.length, 0);
const unresolvedBlack = inferAfmTraceAttribution("Normal force versus separation.", black);
assert.equal(unresolvedBlack.role, "unresolved");
assert.ok(unresolvedBlack.risks.some((risk) => /measured data, a fit/i.test(risk)));
assert.equal(inferAfmTraceAttribution("Blue points are measured; black lines are experimental data and fitted curves.", black).role, "unresolved");

const rejected: AfmRejectedCandidate[] = [];
const candidate = { id: "page-5-figure-3-panel-F", page: 5, figureLabel: "3", panelLabel: "F", crop: { left: 0.5, top: 0.66, right: 1, bottom: 1 }, stage: "panel-analysis" as const, reasons: ["No reliable series was recovered."] };
recordAfmRejection(rejected, candidate);
recordAfmRejection(rejected, { ...candidate, reasons: ["No reliable series was recovered.", "Try a higher-resolution panel."] });
assert.equal(rejected.length, 1);
assert.equal(rejected[0].reasons.length, 2);
recordAfmRejection(rejected, { ...candidate, id: "page-5-figure-3-panel-A-series-black", panelLabel: "A", stage: "series-separation", reasons: ["Caption identifies the black line as a fitted curve."] });
recordAfmRejection(rejected, { ...candidate, id: "page-2-figure-1-panel-B", page: 2, figureLabel: "1", panelLabel: "B", stage: "figure-eligibility", reasons: ["Argon control, not an ionic liquid."] });

const summary = buildAfmExtractionSummary({
  totalPages: 12, pagesRendered: [5, 2, 5], pageLimitReached: true, detectedFigureCount: 2,
  attemptedCandidateIds: ["A", "A", "F"],
  candidates: [{ id: "A-blue", page: 5, figureLabel: "3", panel: { label: "A" }, axisCalibration: { status: "auto-calibrated" } }],
  rejectedCandidates: rejected,
});
assert.deepEqual(summary.pagesRendered, [2, 5]);
assert.equal(summary.attemptedCandidateCount, 2);
assert.equal(summary.returnedCandidateCount, 1);
assert.equal(summary.rejectedCandidateCount, 3);
assert.equal(summary.omittedPanelCount, 1, "A rejected fitted colour does not mean that the returned measured panel was omitted");
assert.equal(summary.autoCalibratedCount, 1);
assert.equal(summary.relativeOnlyCount, 0);
assert.equal(summary.pageLimitReached, true);

const publicDiagnostics = afmPublicFailureDiagnostics(Object.assign(new Error("raw internal failure"), { rejectedCandidates: [{ ...candidate, reasons: ["Could not open C:\\private\\source.pdf"], imageDataUrl: "data:image/png;base64,not-public", arbitrary: "not-public" }], extractionSummary: summary }));
assert.ok(publicDiagnostics);
assert.doesNotMatch(JSON.stringify(publicDiagnostics), /private|base64|arbitrary|raw internal/);
assert.match(publicDiagnostics.rejectedCandidates[0].reasons[0], /uploading the panel image/);
assert.equal(afmPublicFailureDiagnostics(new Error("No diagnostics")), null);
assert.equal(afmPublicFailureDiagnostics({ rejectedCandidates: [], extractionSummary: { returnedCandidateCount: 0 } }), null);
assert.equal(afmPublicFailureDiagnostics({ rejectedCandidates: [], extractionSummary: { ...summary, autoCalibratedCount: Number.NaN } }), null);

console.log("AFM extraction diagnostics and local trace attribution tests passed");
