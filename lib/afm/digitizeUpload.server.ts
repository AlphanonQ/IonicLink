import { createCanvas, loadImage } from "@napi-rs/canvas";
import { extractDoiFromPages, normalizeDoi } from "@/lib/doi";
import { AFM_CURVE_DATASET } from "@/lib/afm/afmCurves";
import { inferAfmAxisCalibration } from "@/lib/afm/axisCalibration";
import type { AfmAutomaticAxisCalibration } from "@/lib/afm/axisCalibration";
import { digitizeAfmRgba, digitizeAfmSeriesRgba, type AfmDigitizationAnalysis } from "@/lib/afm/digitizeCurve";
import { extractAfmExperimentalMetadata } from "@/lib/afm/experimentalMetadata";
import { inferAfmAxisCalibrationFromImage, inferAfmAxisFrameFromImage, locateAfmProfileFrame } from "@/lib/afm/imageAxisOcr.server";
import { reframeAfmAnalysis, sharedAfmHorizontalFrame } from "@/lib/afm/profileFrame";
import {
  classifyAfmFigureCaption,
  findAfmFigureContexts,
  genericPanelDescription,
  genericPanelMarkers,
  inferGenericAfmPanelLayout,
  localizeAfmFigureImage,
  type AfmFigureEligibility,
  type GenericAfmPanelLayout,
} from "@/lib/afm/figureLocalization";
import {
  detectAfmPanelBoxes,
  inferGenericAfmPanelConditions,
  parseAfmMultiPanelLayout,
  type AfmMultiPanelLayout,
  type AfmPanelConditions,
} from "@/lib/afm/multiPanel";
import { pdfPageImageBoxes, pdfPageTextSpans, pdfToPages, renderPdfPage } from "@/lib/pdf";
import {
  buildAfmExtractionSummary, inferAfmTraceAttribution, recordAfmRejection,
  type AfmRejectedCandidate, type AfmTraceAttribution,
} from "@/lib/afm/extractionDiagnostics";

const MAX_UPLOAD_BYTES = 35 * 1024 * 1024;
const MAX_PDF_PAGES_TO_RENDER = 8;
const MAX_RETURNED_CANDIDATES = 32;
const PDF_FIGURE_RENDER_SCALE = 3;

export interface DigitizationCandidate {
  id: string;
  page: number | null;
  pageLabel: string;
  /** Figure identifier from the caption, independent of panel metadata. */
  figureLabel: string | null;
  /** Exact local caption; document-wide text must not supply another figure's axes. */
  caption?: string;
  figureEligibility?: AfmFigureEligibility;
  imageDataUrl: string;
  sourceFigure: {
    kind: "pdf-panel-crop" | "pdf-figure-crop" | "pdf-page" | "uploaded-image";
    width: number;
    height: number;
    renderScale: number | null;
    crop: FractionalCrop | null;
  };
  panel: {
    figureLabel: string;
    label: string;
    row: number;
    column: number;
    rows: number;
    columns: number;
    suggestedLabel: string;
    conditions: AfmPanelConditions;
  } | null;
  analysis: AfmDigitizationAnalysis;
  /** Distinct raster series are not automatically assigned a chemical identity. */
  series?: { index: number; count: number; color: string; identityStatus: "unresolved" };
  traceAttribution?: AfmTraceAttribution;
  paperSignal: number;
  rankScore: number;
  axisCalibration?: AfmAutomaticAxisCalibration;
  experimentalMetadata?: ReturnType<typeof extractAfmExperimentalMetadata>;
}

interface UploadDiagnostics {
  rejectedCandidates: AfmRejectedCandidate[];
  attemptedCandidateIds: Set<string>;
}

/** Shared research/classroom recognizer. Authentication and storage belong to callers. */
export async function digitizeAfmUpload(file: File) {
    if (!(file instanceof File)) throw Object.assign(new Error("Choose a PDF or image first."), { status: 400 });
    if (file.size <= 0) throw Object.assign(new Error("The uploaded file is empty."), { status: 400 });
    if (file.size > MAX_UPLOAD_BYTES) throw Object.assign(new Error("Files larger than 35 MB are not supported."), { status: 413 });

    const bytes = new Uint8Array(await file.arrayBuffer());
    const extension = file.name.toLowerCase().split(".").pop() ?? "";
    let candidates: DigitizationCandidate[];
    let totalPages: number | null = null;
    let detectedDoi: string | null = null;
    let matchedCurveIds: string[] = [];
    let documentText = "";
    const excludedFigures: Array<{ page: number; figureLabel: string; caption: string; eligibility: AfmFigureEligibility }> = [];
    const diagnostics: UploadDiagnostics = { rejectedCandidates: [], attemptedCandidateIds: new Set() };
    const pagesRendered: number[] = [];
    let pageLimitReached = false;
    let detectedFigureCount = 0;
    const extractionSummary = () => buildAfmExtractionSummary({ totalPages, pagesRendered, pageLimitReached, detectedFigureCount, attemptedCandidateIds: diagnostics.attemptedCandidateIds, candidates, rejectedCandidates: diagnostics.rejectedCandidates });

    if (extension === "pdf" || file.type === "application/pdf") {
      const pages = await pdfToPages(bytes);
      documentText = pages.map((page) => page.text).join("\n");
      totalPages = pages.length;
      detectedDoi = extractDoiFromPages(pages);
      matchedCurveIds = detectedDoi
        ? AFM_CURVE_DATASET.curves
            .filter((curve) => normalizeDoi(curve.source.doi ?? "") === detectedDoi)
            .map((curve) => curve.id)
        : [];
      const eligiblePages = rankPdfPages(pages);
      const rankedPages = eligiblePages.slice(0, MAX_PDF_PAGES_TO_RENDER);
      pageLimitReached = eligiblePages.length > MAX_PDF_PAGES_TO_RENDER;
      candidates = [];
      for (const ranked of rankedPages) {
        try {
          const png = await renderPdfPage(bytes, ranked.page, PDF_FIGURE_RENDER_SCALE);
          pagesRendered.push(ranked.page);
          const spans = await pdfPageTextSpans(bytes, ranked.page);
          const imageBoxes = await pdfPageImageBoxes(bytes, ranked.page);
          const locatedFigures = findAfmFigureContexts(spans);
          detectedFigureCount += locatedFigures.length;
          for (const locatedFigure of locatedFigures) {
            if (!locatedFigure.eligibility.importEligible) {
              excludedFigures.push({ page: ranked.page, figureLabel: locatedFigure.figureLabel, caption: locatedFigure.caption, eligibility: locatedFigure.eligibility });
              recordAfmRejection(diagnostics.rejectedCandidates, { id: `page-${ranked.page}-figure-${locatedFigure.figureLabel}`, page: ranked.page, figureLabel: locatedFigure.figureLabel, panelLabel: null, crop: locatedFigure.crop, stage: "figure-eligibility", reasons: locatedFigure.eligibility.evidence });
              continue;
            }
            const figure = { ...locatedFigure, crop: localizeAfmFigureImage(locatedFigure, imageBoxes) };
            // The explicit A-T condition/range parser remains available, but
            // its caption and image are scoped to this figure, not the page.
            const layout = parseAfmMultiPanelLayout(figure.caption, documentText);
            if (layout) {
              const panels = await analyseMultiPanelImage(png, ranked.page, ranked.score, figure.crop, layout);
              if (panels.length === layout.rows * layout.columns) {
                candidates.push(...panels.map((candidate) => ({ ...candidate, caption: figure.caption, figureEligibility: figure.eligibility })));
                continue;
              }
            }
            const genericLayout = await inferGenericFigureLayout(png, figure.crop, figure.caption);
            const genericCandidates = genericLayout ? await analyseGenericFigurePanels(
              png, ranked.page, ranked.score, figure.crop, genericLayout, figure.caption, documentText, diagnostics,
            ) : [];
            if (genericCandidates.length) {
              candidates.push(...genericCandidates.map((candidate) => ({ ...candidate, caption: figure.caption, figureEligibility: candidate.figureEligibility ?? figure.eligibility })));
              continue;
            }
            // A failed mixed-panel split must not reimport excluded image or
            // control panels by analysing the whole composite as one curve.
            if (genericLayout) continue;
            const id = `page-${ranked.page}-figure-${figure.figureLabel}`;
            const analysed = await analyseImage(png, id, {
              crop: figure.crop,
              sourceKind: "pdf-figure-crop",
              renderScale: PDF_FIGURE_RENDER_SCALE,
              caption: figure.caption,
            });
            candidates.push({
              ...analysed,
              id,
              page: ranked.page,
              pageLabel: `PDF page ${ranked.page} · Figure ${figure.figureLabel}`,
              figureLabel: figure.figureLabel,
              caption: figure.caption,
              figureEligibility: figure.eligibility,
              panel: null,
              paperSignal: ranked.score,
              rankScore: analysed.analysis.confidence + Math.min(0.24, ranked.score / 70) + experimentalFigureScore(figure.caption),
            });
          }
          // Text-bearing pages without an eligible force caption are not
          // candidates. Preserve image-only/scanned PDFs as review fallbacks.
          if (!locatedFigures.length && !pages.some((page) => page.text.trim().length > 40)) {
            const analysed = await analyseImage(png, `page-${ranked.page}`, { crop: null, sourceKind: "pdf-page", renderScale: PDF_FIGURE_RENDER_SCALE });
            candidates.push({ ...analysed, page: ranked.page, figureLabel: null, caption: "", paperSignal: ranked.score, rankScore: analysed.analysis.confidence });
          }
        } catch (error) {
          // A malformed text span or an implausibly small inferred crop on one
          // page must not abort the complete PDF upload. Other signal-bearing
          // pages can still contain valid force curves.
          console.warn("[afm-digitize] skipped PDF page", {
            page: ranked.page,
            error: error instanceof Error ? error.message : String(error),
          });
          recordAfmRejection(diagnostics.rejectedCandidates, { id: `page-${ranked.page}`, page: ranked.page, figureLabel: null, panelLabel: null, crop: null, stage: "page-analysis", reasons: ["This PDF page could not be analysed. Other pages were processed; retry with a page image if this page contains a force curve."] });
        }
      }
      if (!candidates.some((candidate) => candidate.panel)) {
        // A caption-anchored figure crop is stronger evidence than colour found
        // on an entire page. Once a credible figure crop exists, discard raw
        // page fallbacks so journal logos, graphical abstracts and coloured
        // headings cannot appear as competing AFM curves.
        const credibleFigureCrops = candidates.filter((candidate) =>
          candidate.sourceFigure.kind === "pdf-figure-crop" && candidate.analysis.isLikelyCurve,
        );
        if (credibleFigureCrops.length) {
          for (const candidate of candidates.filter((value) => !credibleFigureCrops.includes(value))) rejectCandidate(diagnostics, candidate, "quality-filter", ["A caption-associated figure was found; this competing page/region fallback was excluded."]);
          candidates = credibleFigureCrops;
        }
        candidates.sort((a, b) => b.rankScore - a.rankScore);
        for (const candidate of candidates.slice(MAX_RETURNED_CANDIDATES)) rejectCandidate(diagnostics, candidate, "candidate-limit", ["The per-upload candidate limit was reached. Upload this page or figure separately to extract it."]);
        candidates = candidates.slice(0, MAX_RETURNED_CANDIDATES);
      }
    } else if (isSupportedImage(file, extension)) {
      const analysed = await analyseImage(bytes, "image", {
        crop: null,
        sourceKind: "uploaded-image",
        renderScale: null,
      });
      candidates = [{
        ...analysed,
        id: "image",
        page: null,
        pageLabel: "Uploaded figure",
        figureLabel: null,
        caption: "",
        panel: null,
        paperSignal: 0,
        rankScore: analysed.analysis.confidence,
      }];
    } else {
      throw Object.assign(new Error("Supported formats: PDF, PNG, JPG, JPEG and WebP."), { status: 415 });
    }

    candidates = (await Promise.all(candidates.map((candidate) => {
      diagnostics.attemptedCandidateIds.add(candidate.id);
      return expandCandidateSeries(candidate, diagnostics);
    }))).flat();
    candidates = candidates.filter((candidate) => {
      if (candidate.analysis.isLikelyCurve && !isWholePageMonochromeFallback(candidate)) return true;
      rejectCandidate(diagnostics, candidate, "quality-filter", isWholePageMonochromeFallback(candidate) ? ["Whole-page monochrome pixels cannot establish an AFM curve; text and page graphics are excluded."] : candidate.analysis.rejectionReasons);
      return false;
    });
    if (!candidates.length) {
      throw Object.assign(new Error("No credible AFM force-distance curve was detected. Pages containing only text, tables, annotations, or unrelated graphics are excluded automatically."), { status: 422, rejectedCandidates: diagnostics.rejectedCandidates, extractionSummary: extractionSummary() });
    }
    candidates.sort((a, b) => b.rankScore - a.rankScore || (a.page ?? 0) - (b.page ?? 0) || a.id.localeCompare(b.id));
    for (const candidate of candidates.slice(MAX_RETURNED_CANDIDATES)) rejectCandidate(diagnostics, candidate, "candidate-limit", ["The per-upload candidate limit was reached. Upload this page or figure separately to extract it."]);
    candidates = candidates.slice(0, MAX_RETURNED_CANDIDATES);
    const calibrationCache = new Map<string, AfmAutomaticAxisCalibration>();
    for (const candidate of candidates) {
      let calibration = candidate.axisCalibration?.status === "auto-calibrated" ? candidate.axisCalibration : inferAfmAxisCalibration({
        doi: detectedDoi,
        documentText: candidate.caption ?? "",
        figureLabel: candidate.figureLabel ?? candidate.panel?.figureLabel ?? null,
      });
      if (calibration.status !== "auto-calibrated") {
        const key = `${candidate.imageDataUrl}:${JSON.stringify(candidate.analysis.plotBox)}`;
        calibration = calibrationCache.get(key) ?? await inferAfmAxisCalibrationFromImage(dataUrlBuffer(candidate.imageDataUrl), {
          width: candidate.sourceFigure.width,
          height: candidate.sourceFigure.height,
          plotBox: candidate.analysis.plotBox,
        });
        calibrationCache.set(key, calibration);
      }
      candidate.axisCalibration = calibration;
      if (calibration.status === "auto-calibrated") {
        candidate.analysis.warnings = candidate.analysis.warnings.filter((warning) => !warning.startsWith("Physical axis values and units"));
      }
    }
    // Horizontal small-multiple strips conventionally share one pair of axes.
    // OCR may miss the y labels printed only on the left-most panel, so inherit
    // calibration within a one-row figure or a row containing 3+ panels. Do
    // not inherit across ordinary 2x2 panels, whose scales often differ.
    const oneRowGroups = new Map<string, DigitizationCandidate[]>();
    for (const candidate of candidates) {
      if (!candidate.panel || (
        candidate.panel.rows !== 1 &&
        candidate.panel.columns < 3 &&
        candidate.analysis.traceMode !== "density-ridge"
      )) continue;
      const key = `${candidate.page}:${candidate.panel.figureLabel}:${candidate.panel.row}`;
      const group = oneRowGroups.get(key) ?? [];
      group.push(candidate);
      oneRowGroups.set(key, group);
    }
    for (const group of oneRowGroups.values()) {
      let shared = group.find((candidate) => candidate.axisCalibration?.status === "auto-calibrated")?.axisCalibration;
      if (!shared) {
        const horizontal = group.map((candidate) => candidate.axisCalibration).find((calibration) =>
          calibration?.partialAxes?.xMin !== undefined &&
          calibration.partialAxes.xMax !== undefined &&
          calibration.partialAxes.xUnit,
        );
        const vertical = group.map((candidate) => candidate.axisCalibration).find((calibration) =>
          calibration?.partialAxes?.yMin !== undefined &&
          calibration.partialAxes.yMax !== undefined &&
          calibration.partialAxes.yUnit,
        );
        if (horizontal?.partialAxes && vertical?.partialAxes) {
          shared = {
            status: "auto-calibrated",
            axes: {
              xMin: horizontal.partialAxes.xMin!,
              xMax: horizontal.partialAxes.xMax!,
              yMin: vertical.partialAxes.yMin!,
              yMax: vertical.partialAxes.yMax!,
              xUnit: horizontal.partialAxes.xUnit!,
              yUnit: vertical.partialAxes.yUnit!,
            },
            confidence: 0.82,
            method: "figure-axis-ocr",
            evidence: [
              "Horizontal and vertical OCR components were merged across a shared-axis small-multiple row.",
              ...horizontal.evidence,
              ...vertical.evidence,
            ],
          };
        }
      }
      if (!shared) continue;
      for (const candidate of group) {
        if (candidate.axisCalibration?.status === "auto-calibrated") continue;
        candidate.axisCalibration = {
          ...shared,
          confidence: Math.max(0.75, shared.confidence - 0.04),
          evidence: [...shared.evidence, "Inherited across an explicitly shared horizontal small-multiple axis."],
        };
        candidate.analysis.warnings = candidate.analysis.warnings.filter((warning) => !warning.startsWith("Physical axis values and units"));
      }
    }
    // Grid cells include gutters and tick labels. A source profile establishes
    // values/units, not pixel endpoints. Locate those independently before export.
    const profilePanels = candidates.filter((c) => c.panel && c.axisCalibration?.method === "verified-source-profile" && c.axisCalibration.axes);
    const frames = new Map<string, Partial<AfmDigitizationAnalysis["plotBox"]>>();
    for (const candidate of profilePanels) frames.set(candidate.id, await locateAfmProfileFrame(dataUrlBuffer(candidate.imageDataUrl), {
      width: candidate.analysis.width, height: candidate.analysis.height, plotBox: candidate.analysis.plotBox,
    }, candidate.axisCalibration!.axes!));
    for (const candidate of profilePanels) {
      const frame = frames.get(candidate.id)!;
      if (frame.left !== undefined && frame.right !== undefined) continue;
      const donor = profilePanels.find((c) => c.page === candidate.page && c.figureLabel === candidate.figureLabel && frames.get(c.id)?.left !== undefined && frames.get(c.id)?.right !== undefined);
      if (!donor) continue;
      const source = await loadImage(dataUrlBuffer(candidate.imageDataUrl)), canvas = createCanvas(candidate.analysis.width, candidate.analysis.height);
      const context = canvas.getContext("2d"); context.drawImage(source, 0, 0);
      const inherited = sharedAfmHorizontalFrame({ width: canvas.width, height: canvas.height, data: context.getImageData(0, 0, canvas.width, canvas.height).data }, frames.get(donor.id)!.right! - frames.get(donor.id)!.left!);
      if (inherited) Object.assign(frame, inherited);
    }
    for (const candidate of profilePanels) {
      const frame = { ...frames.get(candidate.id) };
      // Only explicitly shared grid geometry may be inherited: horizontal
      // geometry in a column and vertical geometry in the same figure row.
      if (frame.left === undefined || frame.right === undefined) {
        const donor = profilePanels.find((c) => c.page === candidate.page && c.figureLabel === candidate.figureLabel && c.panel!.column === candidate.panel!.column && frames.get(c.id)?.left !== undefined && frames.get(c.id)?.right !== undefined);
        if (donor) { frame.left = frames.get(donor.id)!.left! / donor.analysis.width * candidate.analysis.width; frame.right = frames.get(donor.id)!.right! / donor.analysis.width * candidate.analysis.width; }
      }
      if (frame.top === undefined || frame.bottom === undefined) {
        const donor = profilePanels.find((c) => c.page === candidate.page && c.figureLabel === candidate.figureLabel && c.panel!.row === candidate.panel!.row && frames.get(c.id)?.top !== undefined && frames.get(c.id)?.bottom !== undefined);
        if (donor) { frame.top = frames.get(donor.id)!.top! / donor.analysis.height * candidate.analysis.height; frame.bottom = frames.get(donor.id)!.bottom! / donor.analysis.height * candidate.analysis.height; }
      }
      if (frame.left !== undefined && frame.right !== undefined && frame.top !== undefined && frame.bottom !== undefined) {
        candidate.analysis = reframeAfmAnalysis(candidate.analysis, frame as AfmDigitizationAnalysis["plotBox"]);
        candidate.axisCalibration!.evidence.push("Pixel endpoints independently anchored to positioned ticks, with explicit shared-column horizontal geometry where necessary.");
      } else {
        candidate.axisCalibration = { status: "relative-only", axes: null, confidence: 0, method: "relative-pixel-fallback", evidence: ["Known physical range was not applied because its pixel endpoints could not be anchored reliably."] };
      }
    }
    const axisCalibration = candidates[0].axisCalibration!;
    return {
      schema: "ioniclink.afm-digitization-preview",
      schemaVersion: 4,
      sourceName: file.name,
      sourceType: totalPages === null ? "image" : "pdf",
      totalPages,
      selectedCandidateId: candidates[0].id,
      candidates,
      excludedFigures,
      rejectedCandidates: diagnostics.rejectedCandidates,
      extractionSummary: extractionSummary(),
      matchedPaper: detectedDoi ? { doi: detectedDoi, curveIds: matchedCurveIds } : null,
      axisCalibration,
      experimentalMetadata: extractAfmExperimentalMetadata(documentText),
      reviewRequired: true,
      note: axisCalibration.status === "auto-calibrated"
        ? "Curve pixels and physical axes were resolved automatically. Results remain AI-extracted records pending metadata review, not human-verified measurements."
        : "Curve pixels were resolved automatically and retained in relative coordinates because physical-axis endpoints could not be established reliably.",
    };
}

/** Run the same colour-independent series separator for every upload path. */
async function expandCandidateSeries(candidate: DigitizationCandidate, diagnostics: UploadDiagnostics): Promise<DigitizationCandidate[]> {
  if (candidate.analysis.traceMode === "density-ridge" || candidate.sourceFigure.kind === "pdf-page") return [candidate];
  const image = await loadImage(dataUrlBuffer(candidate.imageDataUrl));
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height);
  // Only explicit colour/fit wording licenses exclusion. A black line is not
  // inherently a fit, just as a coloured line is not inherently measured data.
  const localDescription = candidate.panel ? genericPanelDescription(candidate.caption ?? "", candidate.panel.label) : "";
  const caption = /\b(?:black|grey|gray|red|blue|green|yellow|orange|purple|magenta|cyan)\b/i.test(localDescription) ? localDescription : candidate.caption ?? "";
  const blackIsFit = inferAfmTraceAttribution(caption, { traceColor: { r: 0, g: 0, b: 0, hex: "#000000" }, traceMode: "monochrome-fallback" }).role === "fit";
  const allAnalyses = digitizeAfmSeriesRgba(
    { width: image.width, height: image.height, data: pixels.data },
    { plotBox: candidate.analysis.plotBox, blackTraceRole: blackIsFit ? "fit" : "unknown" },
  );
  const accepted = allAnalyses.flatMap((analysis, index) => {
    const attribution = inferAfmTraceAttribution(caption, analysis);
    const id = `${candidate.id}-series-${analysis.traceColor?.hex.replace("#", "") ?? index + 1}`;
    if (!analysis.isLikelyCurve || attribution.role === "fit") {
      rejectCandidate(diagnostics, { ...candidate, id }, "series-separation", attribution.role === "fit" ? ["The local caption identifies this colour as a fitted/theoretical/guide line, not an experimental data series."] : analysis.rejectionReasons);
      return [];
    }
    return [{ analysis: { ...analysis, warnings: [...new Set([...analysis.warnings, ...attribution.risks])] }, attribution }];
  });
  if (!allAnalyses.length) rejectCandidate(diagnostics, candidate, "series-separation", [blackIsFit
    ? "The caption identifies the black line as fitted/theoretical. No separate measured series was recovered; a fitted curve was not substituted."
    : "No separate source-supported trace could be recovered in this region. Try a higher-resolution panel image; no curve was invented."]);
  // Do not fall back to the earlier averaged/dominant-colour trace: failure of
  // source-pixel separation must remain a failure rather than an invented line.
  return accepted.map(({ analysis, attribution }, index) => ({
    ...candidate,
    id: accepted.length > 1 ? `${candidate.id}-series-${analysis.traceColor?.hex.replace("#", "") ?? index + 1}` : candidate.id,
    analysis,
    traceAttribution: attribution,
    rankScore: candidate.rankScore - candidate.analysis.confidence + analysis.confidence,
    ...(accepted.length > 1 ? { series: { index, count: accepted.length, color: analysis.traceColor?.hex ?? "unknown", identityStatus: "unresolved" as const } } : {}),
  }));
}

function rejectCandidate(diagnostics: UploadDiagnostics, candidate: DigitizationCandidate, stage: AfmRejectedCandidate["stage"], reasons: string[]) {
  diagnostics.attemptedCandidateIds.add(candidate.id.replace(/-series-(?:[a-f0-9]{6}|[1-9]\d*)$/i, ""));
  recordAfmRejection(diagnostics.rejectedCandidates, { id: candidate.id, page: candidate.page, figureLabel: candidate.figureLabel, panelLabel: candidate.panel?.label ?? null, crop: candidate.sourceFigure.crop, stage, reasons });
}

async function analyseImage(
  bytes: Uint8Array,
  label: string,
  options: {
    crop: FractionalCrop | null;
    sourceKind: DigitizationCandidate["sourceFigure"]["kind"];
    renderScale: number | null;
    caption?: string;
    plotBox?: AfmDigitizationAnalysis["plotBox"];
  },
) {
  const { crop } = options;
  const image = await loadImage(Buffer.from(bytes));
  const sourceX = crop ? Math.round(image.width * crop.left) : 0;
  const sourceY = crop ? Math.round(image.height * crop.top) : 0;
  const sourceWidth = crop ? Math.max(1, Math.round(image.width * (crop.right - crop.left))) : image.width;
  const sourceHeight = crop ? Math.max(1, Math.round(image.height * (crop.bottom - crop.top))) : image.height;
  // Preserve enough pixels for side-by-side source/result review. The previous
  // 1800 px cap was adequate for trace detection but softened small axis text.
  const maxDimension = 2800;
  const scale = Math.min(1, maxDimension / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, width, height);
  context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height);
  const captionScope = figureCaptionScope(options.caption ?? "");
  const densityCaption = /(?:bivariate|2D)\s+(?:histograms?|distributions?)|hexagonal\s+binning|density\s+(?:plot|map)/i.test(captionScope);
  // A page can mention an earlier density figure immediately above an ordinary
  // multi-series line plot. Require visual evidence of a continuous scientific
  // colour map as well as caption evidence so that red/blue line legends are
  // never routed through the density-ridge extractor.
  const densityPlot = densityCaption && hasDensityPaletteEvidence(pixels.data, width, height);
  // Published bivariate force histograms encode the most probable force as the
  // warm/yellow ridge.  Selecting every bright saturated pixel also captures
  // blue voltage labels (for example "+2.0 V") as disconnected fake curves.
  // The extractor remains colour-independent for ordinary line plots; this
  // yellow peak rule is used only after the figure has been classified as a
  // density histogram.
  const densityPeakColor = "yellow";
  const raster = { width, height, data: pixels.data };
  const preview = canvas.toBuffer("image/png");
  // Positioned tick labels are independent evidence when the measured curve
  // hides the axis strokes. Establish geometry BEFORE rejecting/sampling it.
  let ocrFrame = densityPlot || options.sourceKind === "pdf-page" || options.plotBox ? null : await inferAfmAxisFrameFromImage(preview, { width, height });
  if (ocrFrame?.calibration.axes) {
    // Marker/line strokes can extend a few pixels over an axis. Keep that ink
    // using a small viewport margin, but extrapolate the SAME tick mapping;
    // padding never supplies new physical tick values or a guessed zero.
    const old = ocrFrame.plotBox, axes = ocrFrame.calibration.axes;
    const margin = Math.max(2, Math.min(6, Math.round(Math.min(width, height) * 0.012)));
    const frame = { left: Math.max(0, old.left - margin), top: Math.max(0, old.top - margin), right: Math.min(width - 1, old.right + margin), bottom: Math.min(height - 1, old.bottom + margin) };
    const px = (x: number) => axes.xMin + (x - old.left) / (old.right - old.left) * (axes.xMax - axes.xMin);
    const py = (y: number) => axes.yMin + (old.bottom - y) / (old.bottom - old.top) * (axes.yMax - axes.yMin);
    ocrFrame = { plotBox: frame, calibration: { ...ocrFrame.calibration, axes: { ...axes, xMin: px(frame.left), xMax: px(frame.right), yMin: py(frame.bottom), yMax: py(frame.top) }, evidence: [...ocrFrame.calibration.evidence, `A ${margin}-pixel stroke margin retains source ink overlapping the axes; physical coordinates still use the original positioned-tick affine mapping.`] } };
  }
  const plotBox = ocrFrame?.plotBox ?? options.plotBox;
  const separated = densityPlot ? [] : digitizeAfmSeriesRgba(raster, { plotBox });
  const analysis = densityPlot
    ? digitizeAfmRgba(raster, { traceMode: "density-ridge", densityPeakColor, frameArtifactGuard: true, sensitivity: 0.68, plotBox: options.plotBox })
    : separated.find((value) => value.isLikelyCurve) ?? separated[0] ?? digitizeAfmRgba(raster, { plotBox });
  return {
    id: label,
    page: null,
    pageLabel: label,
    imageDataUrl: `data:image/png;base64,${preview.toString("base64")}`,
    sourceFigure: {
      kind: options.sourceKind,
      width,
      height,
      renderScale: options.renderScale,
      crop,
    },
    analysis,
    ...(ocrFrame ? { axisCalibration: ocrFrame.calibration } : {}),
    panel: null,
  };
}

async function analyseMultiPanelImage(
  bytes: Uint8Array,
  page: number,
  paperSignal: number,
  figureCrop: FractionalCrop,
  layout: AfmMultiPanelLayout,
): Promise<DigitizationCandidate[]> {
  const image = await loadImage(Buffer.from(bytes));
  const sourceX = Math.round(image.width * figureCrop.left);
  const sourceY = Math.round(image.height * figureCrop.top);
  const sourceWidth = Math.max(1, Math.round(image.width * (figureCrop.right - figureCrop.left)));
  const sourceHeight = Math.max(1, Math.round(image.height * (figureCrop.bottom - figureCrop.top)));
  const scale = Math.min(1, 2800 / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const figureCanvas = createCanvas(width, height);
  const figureContext = figureCanvas.getContext("2d");
  figureContext.fillStyle = "#ffffff";
  figureContext.fillRect(0, 0, width, height);
  figureContext.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
  const figurePixels = figureContext.getImageData(0, 0, width, height);
  const detected = detectAfmPanelBoxes({ width, height, data: figurePixels.data }, layout);
  if (detected.length !== layout.rows * layout.columns) return [];

  return detected.map(({ spec, box }) => {
    const panelWidth = Math.max(1, box.right - box.left + 1);
    const panelHeight = Math.max(1, box.bottom - box.top + 1);
    const panelCanvas = createCanvas(panelWidth, panelHeight);
    const panelContext = panelCanvas.getContext("2d");
    panelContext.fillStyle = "#ffffff";
    panelContext.fillRect(0, 0, panelWidth, panelHeight);
    panelContext.drawImage(figureCanvas, box.left, box.top, panelWidth, panelHeight, 0, 0, panelWidth, panelHeight);
    const pixels = panelContext.getImageData(0, 0, panelWidth, panelHeight);
    // A detected grid cell already represents one complete panel.  Do not let
    // the generic single-image heuristic tighten the plot rectangle around the
    // strongest blue fragment: weak long-distance tails would then be cropped
    // out and stretched across the reconstructed chart.  The panel borders are
    // the stable shared-axis frame for this class of figure.
    const analysis = digitizeAfmRgba(
      { width: panelWidth, height: panelHeight, data: pixels.data },
      { plotBox: multiPanelPlotBox(panelWidth, panelHeight, spec.row, layout.rows), sensitivity: 0.72, frameArtifactGuard: true },
    );
    const preview = panelCanvas.toBuffer("image/png");
    const crop = panelCropOnPage(figureCrop, box, width, height);
    return {
      id: `page-${page}-figure-${layout.figureLabel}-panel-${spec.label}`,
      page,
      pageLabel: `Figure ${layout.figureLabel} · panel ${spec.label}`,
      figureLabel: layout.figureLabel,
      caption: layout.caption,
      imageDataUrl: `data:image/png;base64,${preview.toString("base64")}`,
      sourceFigure: {
        kind: "pdf-panel-crop" as const,
        width: panelWidth,
        height: panelHeight,
        renderScale: PDF_FIGURE_RENDER_SCALE,
        crop,
      },
      panel: {
        figureLabel: layout.figureLabel,
        label: spec.label,
        row: spec.row,
        column: spec.column,
        rows: layout.rows,
        columns: layout.columns,
        suggestedLabel: spec.suggestedLabel,
        conditions: spec.conditions,
      },
      analysis,
      paperSignal,
      rankScore: analysis.confidence + Math.min(0.24, paperSignal / 70),
    };
  });
}

function multiPanelPlotBox(width: number, height: number, row: number, rows: number): AfmDigitizationAnalysis["plotBox"] {
  const lastRow = row === rows - 1;
  return {
    left: Math.round(width * 0.025),
    top: Math.round(height * 0.065),
    right: Math.round(width * 0.97),
    // Bottom-row crops retain the shared x tick labels beneath the plotting
    // frame; the other grid cells end at their horizontal panel divider.
    bottom: Math.round(height * (lastRow ? 0.75 : 0.985)),
  };
}

function panelCropOnPage(figure: FractionalCrop, box: AfmDigitizationAnalysis["plotBox"], width: number, height: number): FractionalCrop {
  const figureWidth = figure.right - figure.left;
  const figureHeight = figure.bottom - figure.top;
  return {
    left: clamp01(figure.left + (box.left / width) * figureWidth),
    top: clamp01(figure.top + (box.top / height) * figureHeight),
    right: clamp01(figure.left + ((box.right + 1) / width) * figureWidth),
    bottom: clamp01(figure.top + ((box.bottom + 1) / height) * figureHeight),
  };
}

async function analyseGenericFigurePanels(
  bytes: Uint8Array,
  page: number,
  paperSignal: number,
  figure: FractionalCrop,
  layout: GenericAfmPanelLayout,
  caption: string,
  documentText: string,
  diagnostics: UploadDiagnostics,
): Promise<DigitizationCandidate[]> {
  const provisional: DigitizationCandidate[] = [];
  const specs = layout.wideFirst
    ? [
        { row: 0, column: 0, rowSpan: 1, columnSpan: 2, panelLabel: "A" },
        { row: 1, column: 0, rowSpan: 1, columnSpan: 1, panelLabel: "B" },
        { row: 1, column: 1, rowSpan: 1, columnSpan: 1, panelLabel: "C" },
      ]
    : Array.from({ length: layout.panelCount }, (_, index) => ({
        row: Math.floor(index / layout.columns),
        column: index % layout.columns,
        rowSpan: 1,
        columnSpan: 1,
        panelLabel: String.fromCharCode(65 + index),
      }));
  for (const spec of specs) {
      const { row, column, rowSpan, columnSpan, panelLabel } = spec;
      const id = `page-${page}-figure-${extractFigureLabel(caption) ?? "unknown"}-grid-${layout.rows}x${layout.columns}-${row + 1}-${column + 1}`;
      diagnostics.attemptedCandidateIds.add(id);
      const figureWidth = figure.right - figure.left;
      const figureHeight = figure.bottom - figure.top;
      const crop: FractionalCrop = {
        left: figure.left + figureWidth * (column / layout.columns),
        right: figure.left + figureWidth * ((column + columnSpan) / layout.columns),
        top: figure.top + figureHeight * (row / layout.rows),
        bottom: figure.top + figureHeight * ((row + rowSpan) / layout.rows),
      };
      const rejectPanel = (stage: AfmRejectedCandidate["stage"], reasons: string[]) => recordAfmRejection(diagnostics.rejectedCandidates, { id, page, figureLabel: extractFigureLabel(caption), panelLabel, crop, stage, reasons });
      const description = genericPanelDescription(caption, panelLabel);
      const panelEligibility = classifyAfmFigureCaption(description);
      if (panelEligibility.ionicLiquidStatus === "non-ionic-liquid-control") {
        rejectPanel("figure-eligibility", panelEligibility.evidence); continue;
      }
      // A composite scientific figure can mix raw force curves with derived
      // histograms, stiffness plots and schematics. Only the raw force panels
      // are eligible for digitisation and later model ingestion.
      if (/(?:schematic|separation\s+histogram|peak\s+fitting|thickness\s+of\s+the\s+layers?|resulting\s+stiffness|stiffness\s+of\s+the\s+layers?)/i.test(description)) {
        rejectPanel("figure-eligibility", ["This panel is a schematic or derived statistic rather than a raw force-distance curve."]); continue;
      }
      if (!panelEligibility.isForceFigure && /\b(?:topograph\w*|morpholog\w*|images?|amplitude|phase)\b/i.test(description)) {
        rejectPanel("figure-eligibility", ["This panel describes an image, amplitude or phase rather than a force-distance curve."]); continue;
      }
      const semanticScore = genericForcePanelScore(description, caption);
      // Captions frequently describe a panel range once ("Figure 1(A-C)")
      // rather than repeating the measurement noun after A, B, and C. The
      // complete caption has already passed the AFM force-curve gate, so an
      // empty per-letter fragment is not grounds to discard a real panel.
      const analysed = await analyseImage(bytes, id, {
        crop,
        sourceKind: "pdf-panel-crop",
        renderScale: PDF_FIGURE_RENDER_SCALE,
        caption,
      });
      // Never invent axis positions from fixed percentages after detection
      // fails. A panel with unresolved geometry must remain unresolved.
      if (!analysed.analysis.isLikelyCurve) {
        rejectPanel("panel-analysis", analysed.analysis.rejectionReasons); continue;
      }
      provisional.push({
        ...analysed,
        id,
        page,
        pageLabel: `PDF page ${page} · detected panel ${panelLabel}`,
        figureLabel: extractFigureLabel(caption),
        caption,
        figureEligibility: panelEligibility.isForceFigure ? panelEligibility : classifyAfmFigureCaption(caption),
        panel: {
          figureLabel: extractFigureLabel(caption) ?? "figure",
          label: panelLabel,
          row,
          column,
          rows: layout.rows,
          columns: layout.columns,
          suggestedLabel: suggestedGenericPanelLabel(caption, documentText, panelLabel),
          conditions: inferGenericAfmPanelConditions(caption, documentText, panelLabel),
        },
        experimentalMetadata: extractAfmExperimentalMetadata(`${caption} ${documentText}`),
        paperSignal,
        rankScore: analysed.analysis.confidence + Math.min(0.24, paperSignal / 70) + semanticScore + experimentalFigureScore(caption) + (analysed.analysis.traceMode === "density-ridge" ? 0.34 : 0),
      });
  }

  provisional.sort((a, b) => b.rankScore - a.rankScore);
  const kept: DigitizationCandidate[] = [];
  for (const candidate of provisional) {
    const crop = candidate.sourceFigure.crop;
    if (!crop || kept.some((other) => other.sourceFigure.crop && cropOverlap(crop, other.sourceFigure.crop) > 0.46)) {
      rejectCandidate(diagnostics, candidate, "overlapping-crop", ["This inferred crop overlaps a stronger candidate from the same figure."]); continue;
    }
    kept.push(candidate);
    if (kept.length >= MAX_RETURNED_CANDIDATES) break;
  }
  return kept;
}

async function inferGenericFigureLayout(bytes: Uint8Array, crop: FractionalCrop, caption: string) {
  if (genericPanelMarkers(caption).length < 2) return null;
  const image = await loadImage(Buffer.from(bytes));
  const sourceWidth = Math.max(1, Math.round(image.width * (crop.right - crop.left)));
  const sourceHeight = Math.max(1, Math.round(image.height * (crop.bottom - crop.top)));
  const scale = Math.min(1, 1000 / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale)), height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  context.drawImage(image, Math.round(image.width * crop.left), Math.round(image.height * crop.top), sourceWidth, sourceHeight, 0, 0, width, height);
  return inferGenericAfmPanelLayout(caption, { width, height, data: context.getImageData(0, 0, width, height).data });
}

function suggestedGenericPanelLabel(caption: string, documentText: string, panelLabel: string) {
  const conditions = inferGenericAfmPanelConditions(caption, documentText, panelLabel);
  const parts = [conditions.ionicLiquid.value, conditions.substrate.value];
  const polarity = extractPanelPolarityForLabel(caption, panelLabel);
  if (conditions.electrodePotential.value !== null) parts.push(`${conditions.electrodePotential.value > 0 ? "+" : ""}${conditions.electrodePotential.value} V`);
  else if (polarity) parts.push(`${polarity} potential`);
  return parts.filter(Boolean).join(" · ") || `Panel ${panelLabel}`;
}

function extractPanelPolarityForLabel(caption: string, panelLabel: string) {
  for (const polarity of ["negative", "positive"] as const) {
    const match = caption.match(new RegExp(`${polarity}\\s*\\(\\s*([A-Z](?:\\s*,\\s*[A-Z])*)\\s*\\)`, "i"));
    if (match?.[1].split(",").map((value) => value.trim().toUpperCase()).includes(panelLabel.toUpperCase())) return polarity;
  }
  return null;
}

function genericForcePanelScore(description: string, completeCaption: string) {
  if (!description) return 0;
  let score = /force\s+(?:versus|vs\.?)\s+(?:apparent\s+)?(?:distance|separation)|force[-–—\s]*(?:distance|separation)/i.test(completeCaption) ? 0.2 : 0;
  if (/force\s+(?:versus|vs\.?)\s+(?:apparent\s+)?(?:distance|separation)|force[-–—\s]*(?:distance|separation)/i.test(description)) score += 0.65;
  if (/\bforce\s+curve\b/i.test(description)) score += 0.25;
  if (/(?:amplitude|height|phase|topograph|schematic|histogram|image)/i.test(description)) score -= 0.45;
  return score;
}

function extractFigureLabel(caption: string) {
  return caption.match(/\bFig(?:ure)?\.?\s*([0-9]+[A-Za-z]?)/i)?.[1] ?? null;
}

function figureCaptionScope(caption: string) {
  const figureStart = caption.search(/\bFig(?:ure)?\.?\s*\d+/i);
  return (figureStart >= 0 ? caption.slice(figureStart) : caption).slice(0, 1100);
}

function hasDensityPaletteEvidence(data: Uint8ClampedArray, width: number, height: number) {
  const bins = new Array<number>(36).fill(0);
  let chromaticPixels = 0;
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const offset = (y * width + x) * 4;
      const red = data[offset] / 255;
      const green = data[offset + 1] / 255;
      const blue = data[offset + 2] / 255;
      const maximum = Math.max(red, green, blue);
      const minimum = Math.min(red, green, blue);
      const delta = maximum - minimum;
      const saturation = maximum ? delta / maximum : 0;
      if (!delta || saturation < 0.3 || maximum < 0.25 || maximum > 0.995) continue;
      let hue = maximum === red
        ? 60 * (((green - blue) / delta) % 6)
        : maximum === green
          ? 60 * ((blue - red) / delta + 2)
          : 60 * ((red - green) / delta + 4);
      if (hue < 0) hue += 360;
      bins[Math.floor(hue / 10) % bins.length] += 1;
      chromaticPixels += 1;
    }
  }
  if (chromaticPixels < Math.max(80, width * height * 0.003)) return false;
  const activeThreshold = Math.max(6, chromaticPixels * 0.004);
  const active = bins.map((count) => count >= activeThreshold);
  let longestRun = 0;
  let currentRun = 0;
  for (let index = 0; index < active.length * 2; index += 1) {
    if (active[index % active.length]) {
      currentRun += 1;
      longestRun = Math.max(longestRun, currentRun);
    } else {
      currentRun = 0;
    }
  }
  longestRun = Math.min(longestRun, active.length);
  const warmBridge = active[4] || active[5] || active[6];
  return longestRun >= 7 || (longestRun >= 5 && warmBridge);
}

/** Prefer primary measured data over calculated/model curves in the same PDF. */
function experimentalFigureScore(caption: string) {
  if (!caption) return 0;
  let score = 0;
  if (/\b(?:measured|experimental|representative)\b/i.test(caption)) score += 0.36;
  if (/\b(?:calculated|computed|simulated|model(?:led|ing)?|ideal\s+probe|theoretical)\b/i.test(caption)) score -= 0.32;
  return score;
}

function cropOverlap(a: FractionalCrop, b: FractionalCrop) {
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  const intersection = width * height;
  const union = (a.right - a.left) * (a.bottom - a.top) + (b.right - b.left) * (b.bottom - b.top) - intersection;
  return union > 0 ? intersection / union : 0;
}

interface FractionalCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Black/grey extraction is intentionally supported inside a caption-anchored
 * plot, but never on an uncropped PDF page. At page scale, columns of body text
 * have the same connected-dark-pixel geometry as a line and were the source of
 * the previous false curves on title and methods pages.
 */
function isWholePageMonochromeFallback(candidate: DigitizationCandidate) {
  if (candidate.sourceFigure.kind !== "pdf-page") return false;
  const color = candidate.analysis.traceColor;
  if (!color) return true;
  return Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b) < 20;
}

function clamp01(value: number) {
  return Math.max(0, Math.min(1, value));
}

function isSupportedImage(file: File, extension: string) {
  return file.type.startsWith("image/") || ["png", "jpg", "jpeg", "webp"].includes(extension);
}

function dataUrlBuffer(dataUrl: string) {
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

function rankPdfPages(pages: Array<{ page: number; text: string }>) {
  const scored = pages.map(({ page, text }) => {
    const normalized = text.replace(/\s+/g, " ");
    let score = 0;
    if (/force[\s–—-]*(?:distance|separation)/i.test(normalized)) score += 28;
    if (/(?:transformed\s+)?force\s+curves?/i.test(normalized)) score += 16;
    if (/(?:relation|relationship)\s+between\s+(?:normal\s+)?force\s+and\s+(?:apparent\s+)?(?:distance|separation)/i.test(normalized)) score += 18;
    if (/(?:solvation|structural|oscillat\w*)[\s–—-]*force/i.test(normalized)) score += 24;
    if (/atomic force microscop|\bAFM\b/i.test(normalized)) score += 8;
    if (/separation\s*\/?\s*n?m|distance\s*\/?\s*n?m/i.test(normalized)) score += 12;
    if (/force\s*\/?\s*nN/i.test(normalized)) score += 12;
    if (/\bFig(?:ure)?\.?\s*\d+/i.test(normalized)) score += 8;
    if (/density profile|number density/i.test(normalized)) score -= 4;
    return { page, score };
  });

  scored.sort((a, b) => b.score - a.score || a.page - b.page);
  const hasExtractableText = pages.some((page) => page.text.trim().length > 40);
  if (!hasExtractableText) return scored.slice(0, MAX_PDF_PAGES_TO_RENDER);
  // A text-bearing PDF must provide an explicit AFM/force-curve signal. This
  // prevents ordinary method or reference pages from being raster-scanned for
  // coincidentally coloured words and citation links.
  return scored.filter((item) => item.score >= 24);
}
