import type { TextSpan } from "../evidence";

export interface AfmFigureCrop {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface AfmFigureEligibility {
  isForceFigure: boolean;
  ionicLiquidStatus: "ionic-liquid" | "non-ionic-liquid-control" | "unknown";
  importEligible: boolean;
  evidence: string[];
}

export interface AfmFigureContext {
  caption: string;
  figureLabel: string;
  captionBox: AfmFigureCrop;
  crop: AfmFigureCrop;
  eligibility: AfmFigureEligibility;
}

interface ImageBox { x: number; y: number; w: number; h: number }
interface PixelSource { width: number; height: number; data: Uint8Array | Uint8ClampedArray }
export interface GenericAfmPanelLayout {
  rows: number;
  columns: number;
  wideFirst?: boolean;
  panelCount: number;
}

const FORCE_CURVE = /(?:normal\s+)?forces?\s+(?:versus|vs\.?|[-–—])\s+(?:apparent\s+)?(?:distance|separation)|(?:normal\s+)?forces?[^.;]{0,65}?(?:apparent\s+)?separation|force[-–—\s]*(?:distance|separation)|(?:relation|relationship)\s+between\s+(?:normal\s+)?force\s+and\s+(?:apparent\s+)?(?:distance|separation)|(?:transformed\s+)?force\s+curves?/i;
const FIGURE_START = /^\s*Fig(?:ure)?\.?\s*(\d+[A-Za-z]?)(?=[\s.:(]|$)/i;
const IONIC_LIQUID = /\bionic\s+liquids?\b|\b(?:neat|pure)\s+IL\b|\bILs?\b|\b(?:EAN|PAN|BAN)\b|\[(?:[A-Za-z0-9,+()-]+)\]\s*(?:\[?[A-Za-z0-9,+()-]+\]?)|\b(?:imidazolium|pyrrolidinium|piperidinium|phosphonium|ammonium|sulfonium)\b/i;

/** Caption evidence, never a paper-wide keyword, decides whether a control is eligible. */
export function classifyAfmFigureCaption(caption: string): AfmFigureEligibility {
  const text = caption.replace(/\s+/g, " ").trim();
  const isForceFigure = FORCE_CURVE.test(text) || (
    /\bAFM\b|atomic\s+force\s+microscop/i.test(text) &&
    /\bforce\b/i.test(text) && /\b(?:nN|pN|mN\s*[\/·]?\s*m|nm)\b/.test(text)
  );
  const noLiquid = /\b(?:without|absence\s+of|free\s+of|before\s+(?:adding|addition\s+of|introducing))\s+(?:any\s+|an?\s+|the\s+)?(?:ionic\s+liquid|IL)\b|\b(?:ionic[-\s]liquid|IL)[-\s]free\b/i.test(text);
  // "In argon" is an ambient control unless this same caption also identifies
  // the liquid being measured (IL measurements can themselves use inert gas).
  const ambient = /\b(?:in|under|with|using|of)\s+(?:(?:a|an|dry|pure|ambient|flowing)\s+)*(?:argon|air|vacuum)\b|\b(?:argon|air|vacuum)\s+(?:atmosphere|environment|control)\b/i.test(text);
  const hasLiquid = IONIC_LIQUID.test(text);
  const nonIlControl = noLiquid || (ambient && !hasLiquid);
  const ionicLiquidStatus = nonIlControl ? "non-ionic-liquid-control" : hasLiquid ? "ionic-liquid" : "unknown";
  return {
    isForceFigure,
    ionicLiquidStatus,
    importEligible: isForceFigure && !nonIlControl,
    evidence: [
      isForceFigure ? "Caption identifies force-distance/separation data or AFM force axes." : "Caption does not identify an AFM force curve.",
      nonIlControl ? "Caption explicitly identifies a non-ionic-liquid control; excluded." : hasLiquid
        ? "Ionic-liquid evidence is local to this figure caption."
        : "Liquid identity is unresolved in this caption; retain for review without asserting an ionic-liquid condition.",
    ],
  };
}

/** Recover every caption independently, including two figures on the same page. */
export function findAfmFigureContexts(spans: TextSpan[]): AfmFigureContext[] {
  const lines: Array<{ y: number; x1: number; x2: number; h: number; text: string; spans: TextSpan[] }> = [];
  for (const span of [...spans].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const line = lines.find((candidate) => Math.abs(candidate.y - span.y) < 0.0045 &&
      span.x <= candidate.x2 + 0.025 && span.x + span.w >= candidate.x1 - 0.025 &&
      !((candidate.x2 <= 0.5 && span.x >= 0.5) || (candidate.x1 >= 0.5 && span.x + span.w <= 0.5)));
    if (line) {
      line.spans.push(span);
      line.x1 = Math.min(line.x1, span.x);
      line.x2 = Math.max(line.x2, span.x + span.w);
      line.h = Math.max(line.h, span.h);
    } else lines.push({ y: span.y, x1: span.x, x2: span.x + span.w, h: span.h, text: "", spans: [span] });
  }
  for (const line of lines) line.text = line.spans.sort((a, b) => a.x - b.x).map((span) => span.str).join(" ");
  lines.sort((a, b) => a.y - b.y || a.x1 - b.x1);
  // A paragraph beginning "Fig. 2 shows ..." is a reference, not a second
  // copy of the caption. Treating it as a caption creates text-only crops.
  const anchors = lines.filter((line) => FIGURE_START.test(line.text) &&
    !/^\s*Fig(?:ure)?\.?\s*\d+[A-Za-z]?\s+(?:shows?|illustrates?|presents?|depicts?|demonstrates?|compares?|reveals?|provides?|is\s+shown|was\s+shown)\b/i.test(line.text));
  return anchors.flatMap((anchor) => {
    const fullWidth = anchor.x2 - anchor.x1 > 0.55 || (anchor.x1 < 0.2 && anchor.x2 > 0.65);
    const left = fullWidth ? Math.max(0.025, anchor.x1 - 0.015) : anchor.x1 >= 0.45 ? 0.49 : 0.025;
    const right = fullWidth ? 0.975 : anchor.x1 >= 0.45 ? 0.975 : 0.51;
    const captionLines = [anchor];
    for (const line of lines) {
      if (line.y <= anchor.y + 0.003 || line.x1 < left - 0.01 || line.x1 >= right - 0.02) continue;
      const previous = captionLines[captionLines.length - 1];
      if (line.y - anchor.y > 0.22 || line.y - previous.y > Math.max(0.024, anchor.h * 1.9)) break;
      if (FIGURE_START.test(line.text) || /^\s*(?:Table\s+\d|\d+\.\s+[A-Z]|References\b)/i.test(line.text)) break;
      if (anchor.h && line.h && (line.h > anchor.h * 1.3 || line.h < anchor.h * 0.72)) break;
      // Do not let a narrow caption expand into a neighbouring body column.
      if (!fullWidth && line.x2 > right + 0.04) break;
      captionLines.push(line);
      if (captionLines.map((item) => item.text).join(" ").length > 2200) break;
    }
    const caption = captionLines.map((line) => line.text).join(" ").trim();
    const eligibility = classifyAfmFigureCaption(caption);
    if (!eligibility.isForceFigure) return [];
    const bottom = Math.min(0.97, anchor.y - 0.003);
    const priorCaption = anchors.filter((other) => other.y < anchor.y - 0.02 && other.x1 < right && other.x2 > left)
      .sort((a, b) => b.y - a.y)[0];
    const naturalTop = Math.max(0.02, bottom - (right - left) * 0.72);
    const previousBoundary = priorCaption ? priorCaption.y + Math.max(0.025, priorCaption.h * 2) : 0;
    const top = previousBoundary > naturalTop && previousBoundary < bottom - 0.075 ? previousBoundary : naturalTop;
    return [{
      caption,
      figureLabel: FIGURE_START.exec(anchor.text)![1],
      captionBox: { left: anchor.x1, right: anchor.x2, top: anchor.y, bottom: captionLines[captionLines.length - 1].y + anchor.h },
      crop: { left, right, top, bottom },
      eligibility,
    }];
  });
}

/** Prefer the image immediately above this caption, not the largest on its page. */
export function localizeAfmFigureImage(context: AfmFigureContext, imageBoxes: ImageBox[]): AfmFigureCrop {
  const anchor = context.captionBox;
  const candidates = imageBoxes.filter((box) => box.w >= 0.12 && box.h >= 0.045 && box.w * box.h >= 0.012 &&
    box.y + box.h <= anchor.top + 0.015 && anchor.top - (box.y + box.h) <= 0.2 &&
    box.y + box.h > context.crop.top &&
    Math.min(box.x + box.w, context.crop.right) - Math.max(box.x, context.crop.left) >= Math.min(box.w, context.crop.right - context.crop.left) * 0.35)
    .sort((a, b) => {
      const score = (box: ImageBox) => Math.abs(anchor.top - box.y - box.h) +
        Math.abs((box.x + box.w / 2) - (anchor.left + anchor.right) / 2) * 0.15;
      return score(a) - score(b);
    });
  const nearest = candidates[0];
  if (!nearest) return context.crop;
  let crop = { left: nearest.x, top: nearest.y, right: nearest.x + nearest.w, bottom: nearest.y + nearest.h };
  // Some publishers embed each panel separately. Join spatial neighbours only
  // within this figure's caption boundary, never a different stacked figure.
  for (let pass = 0; pass < imageBoxes.length; pass += 1) {
    let expanded = false;
    for (const box of imageBoxes) {
      if (box.w * box.h < 0.008 || box.y < context.crop.top - 0.02 || box.y + box.h > anchor.top + 0.015 ||
        box.x < context.crop.left - 0.02 || box.x + box.w > context.crop.right + 0.02) continue;
      const xOverlap = Math.min(crop.right, box.x + box.w) - Math.max(crop.left, box.x);
      const yOverlap = Math.min(crop.bottom, box.y + box.h) - Math.max(crop.top, box.y);
      const xGap = Math.max(0, box.x - crop.right, crop.left - box.x - box.w);
      const yGap = Math.max(0, box.y - crop.bottom, crop.top - box.y - box.h);
      if (!((xOverlap > Math.min(box.w, crop.right - crop.left) * 0.5 && yGap <= 0.025) ||
        (yOverlap > Math.min(box.h, crop.bottom - crop.top) * 0.5 && xGap <= 0.035))) continue;
      const next = { left: Math.min(crop.left, box.x), top: Math.min(crop.top, box.y), right: Math.max(crop.right, box.x + box.w), bottom: Math.max(crop.bottom, box.y + box.h) };
      if (next.left !== crop.left || next.right !== crop.right || next.top !== crop.top || next.bottom !== crop.bottom) { crop = next; expanded = true; }
    }
    if (!expanded) break;
  }
  return { left: Math.max(0, crop.left - 0.004), right: Math.min(1, crop.right + 0.004), top: Math.max(0, crop.top - 0.003), bottom: Math.min(anchor.top - 0.002, crop.bottom + 0.003) };
}

export function genericPanelMarkers(caption: string) {
  const markers: Array<{ label: string; start: number; end: number }> = [];
  for (const group of caption.matchAll(/\(\s*([A-Za-z](?:\s*(?:,\s*(?:and\s+)?|and\s+|[–—-]\s*)[A-Za-z])*)\s*\)/g)) {
    const values = group[1].split(/\s*,\s*(?:and\s+)?|\s+and\s+/);
    for (const value of values) {
      const range = /^([A-Za-z])\s*[-–—]\s*([A-Za-z])$/.exec(value);
      const labels = range ? Array.from({ length: Math.max(0, range[2].toUpperCase().charCodeAt(0) - range[1].toUpperCase().charCodeAt(0) + 1) }, (_, index) => String.fromCharCode(range[1].toUpperCase().charCodeAt(0) + index)) : [value];
      for (const label of labels) markers.push({ label, start: group.index ?? 0, end: (group.index ?? 0) + group[0].length });
    }
  }
  return markers.sort((a, b) => a.start - b.start || a.label.localeCompare(b.label));
}

export function genericPanelDescription(caption: string, targetLabel: string) {
  const markers = genericPanelMarkers(caption);
  const marker = markers.find((item) => item.label.toUpperCase() === targetLabel.toUpperCase());
  if (!marker) return "";
  const next = markers.find((item) => item.start >= marker.end);
  return caption.slice(marker.end, next?.start ?? caption.length).trim();
}

/** Letter case is not layout evidence: two labelled plots are never a 3-cell grid. */
export function inferGenericAfmPanelLayout(caption: string, source: PixelSource): GenericAfmPanelLayout | null {
  const labels = [...new Set(genericPanelMarkers(caption).map((match) => match.label.toUpperCase()))];
  if (labels.length < 2) return null;
  const panelCount = Math.max(...labels.map((label) => label.charCodeAt(0) - 64));
  if (panelCount > 12 || panelCount < 2) return null;
  const aspect = source.width / source.height;
  const frameGrid = inferRegularFrameGrid(source);
  if (frameGrid && frameGrid.rows * frameGrid.columns === panelCount) return { ...frameGrid, panelCount };
  if (panelCount === 2) {
    const orientation = twoPanelFrameOrientation(source);
    return orientation === "vertical" || (!orientation && aspect < 0.8)
      ? { rows: 2, columns: 1, panelCount }
      : { rows: 1, columns: 2, panelCount };
  }
  if (panelCount === 3) {
    if (aspect > 2) return { rows: 1, columns: 3, panelCount };
    if (aspect < 0.65) return { rows: 3, columns: 1, panelCount };
    // A spanning first panel needs spatial evidence in the lower half, not
    // the old convention that lowercase (a)(b) implies a wide-first 2x2 grid.
    const lower = subImage(source, 0, Math.floor(source.height * 0.48), source.width, Math.floor(source.height * 0.52));
    if (twoPanelFrameOrientation(lower) === "horizontal") return { rows: 2, columns: 2, wideFirst: true, panelCount };
    return { rows: 1, columns: 3, panelCount };
  }
  if (panelCount === 4) return { rows: 2, columns: 2, panelCount };
  if (panelCount === 6 && aspect < 1.1) return { rows: 3, columns: 2, panelCount };
  return { rows: Math.ceil(panelCount / 3), columns: 3, panelCount };
}

function inferRegularFrameGrid(source: PixelSource): { rows: number; columns: number } | null {
  if (source.data.length < source.width * source.height * 4) return null;
  // Collinear long rules share a panel extent; opposite sides establish that
  // this is a frame rather than an isolated horizontal baseline or text run.
  const extents = (transpose: boolean) => {
    const width = transpose ? source.height : source.width, height = transpose ? source.width : source.height;
    const groups: Array<{ start: number; end: number; minimum: number; maximum: number; count: number }> = [];
    for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 600))) {
      let start = -1, lastDark = -1;
      for (let x = 0; x <= width; x += 1) {
        const offset = (transpose ? x * source.width + y : y * source.width + x) * 4;
        const dark = x < width && Math.max(source.data[offset], source.data[offset + 1], source.data[offset + 2]) < 165;
        if (dark) { if (start < 0) start = x; lastDark = x; }
        if (start < 0 || dark || x < width && x - lastDark <= 2) continue;
        if (lastDark - start >= width * 0.16) {
          const group = groups.find((item) => Math.abs(item.start - start) < width * 0.025 && Math.abs(item.end - lastDark) < width * 0.025);
          if (group) { group.minimum = Math.min(group.minimum, y); group.maximum = Math.max(group.maximum, y); group.count += 1; }
          else groups.push({ start, end: lastDark, minimum: y, maximum: y, count: 1 });
        }
        start = -1;
      }
    }
    const credible = groups.filter((group) => group.count >= 2 && group.maximum - group.minimum > height * 0.12)
      .sort((a, b) => b.count - a.count);
    const distinct: typeof credible = [];
    for (const group of credible) {
      if (distinct.some((other) => Math.abs((other.start + other.end) / 2 - (group.start + group.end) / 2) < width * 0.12)) continue;
      distinct.push(group);
    }
    return distinct.length;
  };
  const columns = extents(false), rows = extents(true);
  return columns > 0 && rows > 0 && rows <= 6 && columns <= 6 ? { rows, columns } : null;
}

function subImage(source: PixelSource, left: number, top: number, width: number, height: number): PixelSource {
  height = Math.min(height, source.height - top);
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) data.set(source.data.subarray(((top + y) * source.width + left) * 4, ((top + y) * source.width + left + width) * 4), y * width * 4);
  return { width, height, data };
}

/** Long frame-rule pairs override aspect; unlike trace colour this also works for black curves. */
function twoPanelFrameOrientation(source: PixelSource): "horizontal" | "vertical" | null {
  if (source.data.length < source.width * source.height * 4) return null;
  const pairedRules = (transpose: boolean) => {
    const width = transpose ? source.height : source.width;
    const height = transpose ? source.width : source.height;
    let votes = 0;
    for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 500))) {
      const runs: Array<{ start: number; end: number }> = [];
      let start = -1, lastDark = -1;
      for (let x = 0; x < width; x += 1) {
        const offset = (transpose ? x * source.width + y : y * source.width + x) * 4;
        const dark = Math.max(source.data[offset], source.data[offset + 1], source.data[offset + 2]) < 165;
        if (dark) { if (start < 0) start = x; lastDark = x; }
        if (start >= 0 && (!dark && x - lastDark > 2 || x === width - 1)) {
          if (lastDark - start >= width * 0.2 && lastDark - start < width * 0.55) runs.push({ start, end: lastDark });
          start = -1;
        }
      }
      if (runs.some((a) => (a.start + a.end) / 2 < width * 0.46 && runs.some((b) => b.start > a.end + width * 0.02 && (b.start + b.end) / 2 > width * 0.54))) votes += 1;
    }
    return votes;
  };
  const horizontal = pairedRules(false), vertical = pairedRules(true);
  if (horizontal >= 2 && horizontal > vertical * 1.5) return "horizontal";
  if (vertical >= 2 && vertical > horizontal * 1.5) return "vertical";
  return null;
}
