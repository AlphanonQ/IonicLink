import type { AfmDigitizationAnalysis } from "./digitizeCurve";

export interface AfmDiagnosticCrop { left: number; top: number; right: number; bottom: number }
export type AfmRejectionStage = "figure-eligibility" | "page-analysis" | "panel-analysis" | "series-separation" | "quality-filter" | "candidate-limit" | "overlapping-crop";
export interface AfmRejectedCandidate {
  id: string;
  page: number | null;
  figureLabel: string | null;
  panelLabel: string | null;
  crop: AfmDiagnosticCrop | null;
  stage: AfmRejectionStage;
  reasons: string[];
}
export interface AfmExtractionSummary {
  totalPages: number | null;
  pagesRendered: number[];
  pageLimitReached: boolean;
  detectedFigureCount: number;
  attemptedCandidateCount: number;
  returnedCandidateCount: number;
  rejectedCandidateCount: number;
  omittedPanelCount: number;
  autoCalibratedCount: number;
  relativeOnlyCount: number;
}

interface SummarizedCandidate {
  id: string;
  page: number | null;
  figureLabel: string | null;
  panel: { label: string } | null;
  axisCalibration?: { status: string };
}

const panelKey = (candidate: { page: number | null; figureLabel: string | null; panelLabel: string | null }) => `${candidate.page}:${candidate.figureLabel}:${candidate.panelLabel}`;

export function buildAfmExtractionSummary(input: {
  totalPages: number | null;
  pagesRendered: number[];
  pageLimitReached: boolean;
  detectedFigureCount: number;
  attemptedCandidateIds: Iterable<string>;
  candidates: SummarizedCandidate[];
  rejectedCandidates: AfmRejectedCandidate[];
}): AfmExtractionSummary {
  const returnedPanels = new Set(input.candidates.filter((candidate) => candidate.panel).map((candidate) => panelKey({ ...candidate, panelLabel: candidate.panel!.label })));
  const omissions = input.rejectedCandidates.filter((candidate) => candidate.panelLabel && !returnedPanels.has(panelKey(candidate)) && candidate.stage !== "figure-eligibility" && candidate.stage !== "overlapping-crop");
  const autoCalibratedCount = input.candidates.filter((candidate) => candidate.axisCalibration?.status === "auto-calibrated").length;
  return {
    totalPages: input.totalPages,
    pagesRendered: [...new Set(input.pagesRendered)].sort((a, b) => a - b),
    pageLimitReached: input.pageLimitReached,
    detectedFigureCount: input.detectedFigureCount,
    attemptedCandidateCount: new Set(input.attemptedCandidateIds).size,
    returnedCandidateCount: input.candidates.length,
    rejectedCandidateCount: input.rejectedCandidates.length,
    omittedPanelCount: new Set(omissions.map(panelKey)).size,
    autoCalibratedCount,
    relativeOnlyCount: input.candidates.length - autoCalibratedCount,
  };
}

export function recordAfmRejection(target: AfmRejectedCandidate[], rejection: AfmRejectedCandidate) {
  const reasons = [...new Set(rejection.reasons.filter(Boolean))];
  const existing = target.find((candidate) => candidate.id === rejection.id && candidate.stage === rejection.stage);
  if (existing) existing.reasons = [...new Set([...existing.reasons, ...reasons])];
  else target.push({ ...rejection, reasons: reasons.length ? reasons : ["No usable source trace was recovered in this region."] });
}

export interface AfmTraceAttribution {
  role: "measured" | "fit" | "unresolved";
  basis: "local-caption" | "unresolved";
  color: string | null;
  evidence: string[];
  risks: string[];
}

/** Local colour/role evidence, not a DOI lookup or an assumption that black is fitted. */
export function inferAfmTraceAttribution(caption: string, analysis: Pick<AfmDigitizationAnalysis, "traceColor" | "traceMode">): AfmTraceAttribution {
  const color = traceColorName(analysis.traceColor);
  const text = caption.replace(/\s+/g, " ").trim();
  const mentions = [...text.matchAll(/\b(black|grey|gray|red|blue|green|yellow|orange|purple|magenta|cyan|brown)\b/gi)];
  const evidence: string[] = [];
  let fit = false, measured = false;
  for (const [index, mention] of mentions.entries()) {
    if (normalizeColor(mention[1]) !== color) continue;
    const start = mention.index!;
    const previous = index ? mentions[index - 1].index! + mentions[index - 1][0].length : 0;
    const following = index + 1 < mentions.length ? mentions[index + 1].index! : text.length;
    const prefix = text.slice(Math.max(previous, start - 90), start).split(/[.;]/).pop() ?? "";
    const suffix = text.slice(start + mention[0].length, Math.min(following, start + 130)).split(/[.;]/)[0];
    const suffixRole = roleWords(suffix);
    const role = suffixRole.fit || suffixRole.measured ? suffixRole : roleWords(prefix);
    if (!role.fit && !role.measured) continue;
    fit ||= role.fit; measured ||= role.measured;
    evidence.push(`${mention[0]}: ${(`${prefix} ${mention[0]} ${suffix}`).trim().slice(0, 220)}`);
  }
  const role = fit && !measured ? "fit" : measured && !fit ? "measured" : "unresolved";
  const monochrome = color === "black" || analysis.traceMode === "monochrome-fallback";
  return {
    role,
    basis: role === "unresolved" ? "unresolved" : "local-caption",
    color,
    evidence,
    risks: role === "unresolved" && monochrome ? ["Unclassified black/grey series: the caption does not establish whether this is measured data, a fit, or a guide."] : role === "unresolved" && fit && measured ? ["The local caption gives conflicting measured-data and fitted-line roles for this colour."] : [],
  };
}

function roleWords(text: string) {
  const notFit = /\b(?:not|no|without)\b[^.;]{0,24}\b(?:fits?|fitted|fitting|theor\w*|model\w*)\b/i.test(text);
  return {
    fit: !notFit && /\b(?:fits?|fitted|fitting|theoretical|calculated|model(?:led|ed)?|guides?\s+(?:to|for)\s+the\s+eye)\b/i.test(text),
    measured: /\b(?:experimental|measured|measurements|observations)\b/i.test(text),
  };
}
function normalizeColor(value: string) { return /^(?:grey|gray)$/i.test(value) ? "black" : value.toLowerCase(); }
function traceColorName(color: AfmDigitizationAnalysis["traceColor"]) {
  if (!color) return null;
  const high = Math.max(color.r, color.g, color.b), low = Math.min(color.r, color.g, color.b), delta = high - low;
  if (delta < 35) return "black";
  let hue = high === color.r ? 60 * (((color.g - color.b) / delta) % 6) : high === color.g ? 60 * ((color.b - color.r) / delta + 2) : 60 * ((color.r - color.g) / delta + 4);
  if (hue < 0) hue += 360;
  return hue < 20 || hue >= 345 ? "red" : hue < 45 ? "orange" : hue < 75 ? "yellow" : hue < 165 ? "green" : hue < 200 ? "cyan" : hue < 260 ? "blue" : hue < 295 ? "purple" : "magenta";
}

/** Only structured diagnostics produced by this module may reach an API error. */
export function afmPublicFailureDiagnostics(error: unknown): { rejectedCandidates: AfmRejectedCandidate[]; extractionSummary: AfmExtractionSummary } | null {
  if (!error || typeof error !== "object" || !("rejectedCandidates" in error) || !("extractionSummary" in error)) return null;
  const value = error as { rejectedCandidates: AfmRejectedCandidate[]; extractionSummary: AfmExtractionSummary };
  if (!Array.isArray(value.rejectedCandidates) || !value.extractionSummary) return null;
  const summary = value.extractionSummary;
  const countKeys = ["detectedFigureCount", "attemptedCandidateCount", "returnedCandidateCount", "rejectedCandidateCount", "omittedPanelCount", "autoCalibratedCount", "relativeOnlyCount"] as const;
  if (!countKeys.every((key) => Number.isInteger(summary[key]) && summary[key] >= 0) || !Array.isArray(summary.pagesRendered) || !summary.pagesRendered.every((page) => Number.isInteger(page) && page > 0)) return null;
  if (summary.totalPages !== null && (!Number.isInteger(summary.totalPages) || summary.totalPages <= 0)) return null;
  const stages: AfmRejectionStage[] = ["figure-eligibility", "page-analysis", "panel-analysis", "series-separation", "quality-filter", "candidate-limit", "overlapping-crop"];
  const safeLabel = (label: unknown) => typeof label === "string" ? label.replace(/[^a-zA-Z0-9_. :\-]/g, "").slice(0, 130) : null;
  const rejectedCandidates = value.rejectedCandidates.slice(0, 128).flatMap((candidate): AfmRejectedCandidate[] => {
    if (!candidate || !stages.includes(candidate.stage) || !Array.isArray(candidate.reasons)) return [];
    const crop = candidate.crop;
    const validCrop = crop && [crop.left, crop.top, crop.right, crop.bottom].every((n) => Number.isFinite(n) && n >= 0 && n <= 1) && crop.left < crop.right && crop.top < crop.bottom;
    return [{
      id: safeLabel(candidate.id) ?? "source-region",
      page: Number.isInteger(candidate.page) && candidate.page! > 0 ? candidate.page : null,
      figureLabel: safeLabel(candidate.figureLabel), panelLabel: safeLabel(candidate.panelLabel),
      crop: validCrop ? { left: crop.left, top: crop.top, right: crop.right, bottom: crop.bottom } : null,
      stage: candidate.stage,
      reasons: candidate.reasons.filter((reason) => typeof reason === "string").slice(0, 12).map((reason) => /[A-Za-z]:[\\/]|\\\\|\/(?:Users|home|tmp|var|private|etc)\//.test(reason) ? "The source region could not be processed. Try uploading the panel image separately." : reason.slice(0, 300)),
    }];
  });
  return { rejectedCandidates, extractionSummary: { totalPages: summary.totalPages, pagesRendered: [...summary.pagesRendered], pageLimitReached: summary.pageLimitReached === true, ...Object.fromEntries(countKeys.map((key) => [key, summary[key]])) } as AfmExtractionSummary };
}
