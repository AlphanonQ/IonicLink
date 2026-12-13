import type { AfmNormalizedPoint, AfmPlotBox } from "./digitizeCurve";

export interface AfmRasterSource {
  width: number;
  height: number;
  data: Uint8ClampedArray | Uint8Array;
}

export type AfmTraceColor = { r: number; g: number; b: number };

export interface AfmTraceSeparationOptions {
  sensitivity?: number;
  /** Normally inferred from the raster, never a required reviewer input. */
  targetColors?: Array<AfmTraceColor | "black">;
  includeBlack?: boolean;
  /** Semantic evidence from a caption/legend, not a guess from stroke colour. */
  blackTraceRole?: "fit" | "measurement" | "unknown";
  /** Explicit source-reviewed masks have already removed annotation ink. */
  annotationHandling?: "automatic" | "pre-masked";
}

export interface AfmSeparatedTrace {
  points: AfmNormalizedPoint[];
  segmentStarts: number[];
  color: AfmTraceColor & { hex: string };
  coverage: number;
  maskDensity: number;
  colorConfidence: number;
  annotationRisk: number;
  monochrome: boolean;
  markerOnly: boolean;
  /** Skeleton junction paths are not separate native raster components. */
  nativeComponentCount: number;
  largestNativeComponentShare: number;
  /** Share of retained source ink belonging to long strokes rather than glyph-sized fragments. */
  longStrokePixelShare: number;
}

interface Component {
  pixels: number[];
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface PaletteColor extends AfmTraceColor {
  hue: number;
  monochrome: boolean;
  weight: number;
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

/**
 * Separate measured raster traces without interpolating, inpainting, or using
 * paper-specific masks. All returned coordinates are EXACT source-pixel
 * locations. Eight-connected source components are never joined across gaps.
 */
export function separateAfmTracePixels(
  source: AfmRasterSource,
  box: AfmPlotBox,
  options: AfmTraceSeparationOptions = {},
): AfmSeparatedTrace[] {
  const { width, height } = source;
  const plotWidth = box.right - box.left;
  const plotHeight = box.bottom - box.top;
  const sensitivity = clamp(options.sensitivity ?? 0.48);
  const palette = inferPalette(source, box, options);
  const automaticAnnotations = options.annotationHandling !== "pre-masked";
  const textAndLegendPixels = automaticAnnotations ? findTextAndLegendPixels(source, box) : new Set<number>();
  const insetBoxes = automaticAnnotations ? detectAfmInsetBoxes(source, box) : [];
  const results: AfmSeparatedTrace[] = [];
  for (const color of palette) {
    const mask = new Uint8Array(width * height);
    let rawCount = 0;
    for (let y = box.top + 1; y < box.bottom; y += 1) {
      for (let x = box.left + 1; x < box.right; x += 1) {
        const offset = (y * width + x) * 4;
        if ((source.data[offset + 3] ?? 255) < 128) continue;
        const r = source.data[offset]; const g = source.data[offset + 1]; const b = source.data[offset + 2];
        const high = Math.max(r, g, b); const low = Math.min(r, g, b);
        const matched = color.monochrome
          ? high < 145 + sensitivity * 25 && high - low < 30
          : high - low >= 36 && (high - low) / Math.max(1, high) >= 0.2 && hueDistance(hue(r, g, b), color.hue) <= 16 + sensitivity * 8;
        if (matched) { mask[y * width + x] = 1; rawCount += 1; }
      }
    }
    if (rawCount < 8 || rawCount / Math.max(1, plotWidth * plotHeight) > 0.23) continue;

    removeFramePixels(mask, width, box, color.monochrome);
    for (const inset of insetBoxes) for (let y = Math.max(box.top, inset.top); y <= Math.min(box.bottom, inset.bottom); y += 1) {
      for (let x = Math.max(box.left, inset.left); x <= Math.min(box.right, inset.right); x += 1) mask[y * width + x] = 0;
    }
    for (const index of textAndLegendPixels) mask[index] = 0;
    if (automaticAnnotations) {
      removeRectangles(mask, width, box);
      removeCardinalDashes(mask, width, box);
    }
    let components = connectedComponents(mask, width, height, box);
    if (automaticAnnotations) {
      removeCollinearDashes(mask, width, components, plotWidth, plotHeight);
      components = connectedComponents(mask, width, height, box);
    }

    const substantial = components.filter((component) => {
      const spanX = component.right - component.left;
      const spanY = component.bottom - component.top;
      const fill = component.pixels.length / ((spanX + 1) * (spanY + 1));
      // A compact coloured patch is not a line; unlike an arbitrary edge crop,
      // this test preserves genuine near-frame contact branches.
      if (fill > 0.58 && spanX > plotWidth * 0.09 && spanY > plotHeight * 0.12) return false;
      return component.pixels.length >= 8 && (spanX >= Math.max(10, plotWidth * 0.055) || spanY >= Math.max(12, plotHeight * 0.09));
    });
    const markers = coherentMarkers(components, plotWidth, plotHeight);
    const substantialSet = new Set(substantial);
    // A source-reviewed mask is already a selection of measured ink. Preserve
    // its tiny visible islands (e.g. coloured points partly hidden by another
    // series), rather than classifying those same reviewed pixels as glyphs.
    const selected = automaticAnnotations
      ? [...substantial, ...markers.filter((component) => !substantialSet.has(component))]
      : components.filter((component) => component.pixels.length >= 2);
    if (!selected.length) continue;
    selected.sort((a, b) => a.left - b.left || a.top - b.top);

    const points: AfmNormalizedPoint[] = [];
    const segmentStarts: number[] = [];
    const retainedPixels: number[] = [];
    const markerSet = new Set(markers);
    for (const component of selected) {
      retainedPixels.push(...component.pixels);
      const paths = markerSet.has(component) && !substantialSet.has(component)
        ? [[centralPixel(component, width)]]
        : thinComponentPaths(component, width);
      for (const path of paths) {
        if (!path.length) continue;
        segmentStarts.push(points.length);
        for (const index of path) points.push({ x: (index % width - box.left) / plotWidth, y: (box.bottom - Math.floor(index / width)) / plotHeight });
      }
    }
    if (!points.length) continue;
    const occupiedColumns = new Set(points.map((point) => Math.floor(point.x * 80))).size;
    const occupiedRows = new Set(points.map((point) => Math.floor(point.y * 60))).size;
    const totals = retainedPixels.reduce((sum, index) => {
      sum.r += source.data[index * 4]; sum.g += source.data[index * 4 + 1]; sum.b += source.data[index * 4 + 2];
      return sum;
    }, { r: 0, g: 0, b: 0 });
    const rgb = { r: Math.round(totals.r / retainedPixels.length), g: Math.round(totals.g / retainedPixels.length), b: Math.round(totals.b / retainedPixels.length) };
    results.push({
      points,
      segmentStarts,
      color: { ...rgb, hex: `#${[rgb.r, rgb.g, rgb.b].map((value) => value.toString(16).padStart(2, "0")).join("")}` },
      coverage: clamp(Math.max(occupiedColumns / 80, occupiedRows / 60)),
      maskDensity: retainedPixels.length / Math.max(1, plotWidth * plotHeight),
      colorConfidence: clamp(retainedPixels.length / Math.max(60, plotWidth * 0.45)),
      annotationRisk: clamp(1 - retainedPixels.length / Math.max(1, rawCount)) * 0.22,
      monochrome: color.monochrome,
      markerOnly: !substantial.length,
      nativeComponentCount: selected.length,
      largestNativeComponentShare: Math.max(...selected.map((component) => component.pixels.length)) / retainedPixels.length,
      longStrokePixelShare: selected.filter((component) => {
        const spanX = component.right - component.left, spanY = component.bottom - component.top;
        const aspect = Math.max(spanX, spanY) / Math.max(1, Math.min(spanX, spanY));
        const sufficientlyLong = spanX >= Math.max(18, plotWidth * 0.055) || spanY >= Math.max(18, plotHeight * 0.075);
        return sufficientlyLong && (aspect >= 2.5 || Math.max(spanX / plotWidth, spanY / plotHeight) >= 0.2);
      }).reduce((sum, component) => sum + component.pixels.length, 0) / retainedPixels.length,
    });
  }
  return results.sort((a, b) => b.coverage - a.coverage || b.points.length - a.points.length);
}

/**
 * An inset's closed neutral frame supplies image evidence of a second plotting
 * coordinate system. Exclude its content from the main trace rather than
 * silently pooling two pixel-to-physical mappings. No colour or DOI is assumed.
 */
export function detectAfmInsetBoxes(source: AfmRasterSource, box: AfmPlotBox): AfmPlotBox[] {
  const { width, height, data } = source;
  const plotWidth = box.right - box.left, plotHeight = box.bottom - box.top;
  const neutral = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const at = (y * width + x) * 4;
    const high = Math.max(data[at], data[at + 1], data[at + 2]), low = Math.min(data[at], data[at + 1], data[at + 2]);
    return high <= 250 && high - low < 18 && (data[at + 3] ?? 255) >= 128;
  };
  const candidates: AfmPlotBox[] = [];
  // Only a small, enclosed coordinate system can be an inset. The main frame,
  // a staircase in a measured black curve and a lone baseline cannot qualify.
  for (let x = Math.ceil(box.left + plotWidth * 0.13); x < Math.min(width - 1, box.right - plotWidth * 0.2); x += 1) {
    const positions: number[] = [];
    for (let y = 0; y < box.bottom - plotHeight * 0.08; y += 1) if (neutral(x, y)) positions.push(y);
    const verticalRuns: Array<{ start: number; end: number }> = [];
    for (const y of positions) {
      const last = verticalRuns[verticalRuns.length - 1];
      if (last && y - last.end <= 3) last.end = y;
      else verticalRuns.push({ start: y, end: y });
    }
    for (const vertical of verticalRuns) {
      const insetHeight = vertical.end - vertical.start;
      if (insetHeight < plotHeight * 0.18 || insetHeight > height * 0.65) continue;
      for (let right = Math.ceil(x + plotWidth * 0.25); right <= Math.min(width - 1, box.right + width * 0.08); right += 1) {
        const insetWidth = right - x;
        if (insetWidth > plotWidth * 0.83 || candidates.some((other) => Math.abs(other.left - x) < 5 && Math.abs(other.top - vertical.start) < 5)) continue;
        let topHits = 0, bottomHits = 0, rightHits = 0;
        for (let px = x; px <= right; px += 1) {
          if ([-1, 0, 1].some((dy) => neutral(px, vertical.start + dy))) topHits += 1;
          if ([-1, 0, 1].some((dy) => neutral(px, vertical.end + dy))) bottomHits += 1;
        }
        const clippedAtImageTop = vertical.start <= 2;
        if ((!clippedAtImageTop && topHits / (insetWidth + 1) < 0.94) || bottomHits / (insetWidth + 1) < 0.94) continue;
        for (let py = vertical.start; py <= vertical.end; py += 1) if ([-1, 0, 1].some((dx) => neutral(right + dx, py))) rightHits += 1;
        if (rightHits / (insetHeight + 1) < 0.94) continue;
        candidates.push({ left: x, top: vertical.start, right, bottom: vertical.end });
      }
    }
  }
  // Keep maximal frames, not their one-pixel nested anti-aliasing borders.
  const closed = candidates.filter((candidate, i) => !candidates.some((other, j) => i !== j && other.left <= candidate.left && other.top <= candidate.top && other.right >= candidate.right && other.bottom >= candidate.bottom && (other.right - other.left) * (other.bottom - other.top) > (candidate.right - candidate.left) * (candidate.bottom - candidate.top)));
  return [...closed, ...secondaryAxisInsets(source, box).filter((candidate) => !closed.some((other) => candidate.left >= other.left - plotWidth * 0.08 && candidate.right <= other.right + plotWidth * 0.08 && candidate.bottom <= other.bottom + plotHeight * 0.08))];
}

/** A cropped inset may lack its outer box; a second ticked axis is evidence. */
function secondaryAxisInsets(source: AfmRasterSource, box: AfmPlotBox): AfmPlotBox[] {
  const { width, height, data } = source;
  const plotWidth = box.right - box.left, plotHeight = box.bottom - box.top;
  const neutral = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const at = (y * width + x) * 4;
    const high = Math.max(data[at], data[at + 1], data[at + 2]), low = Math.min(data[at], data[at + 1], data[at + 2]);
    return high < 230 && high - low < 24;
  };
  const found: AfmPlotBox[] = [];
  for (let x = Math.ceil(box.left + plotWidth * 0.22); x < box.right - plotWidth * 0.2; x += 1) {
    const verticalRuns: Array<{ start: number; end: number }> = [];
    for (let y = 0; y < box.bottom - plotHeight * 0.15; y += 1) {
      if (!neutral(x, y)) continue;
      const last = verticalRuns[verticalRuns.length - 1];
      if (last && y - last.end <= 4) last.end = y;
      else verticalRuns.push({ start: y, end: y });
    }
    for (const vertical of verticalRuns) {
      if (vertical.end - vertical.start < plotHeight * 0.18 || vertical.end - vertical.start > plotHeight * 0.7) continue;
      for (let baseline = vertical.end - 6; baseline <= vertical.end + 2; baseline += 1) {
        const hits: number[] = [];
        for (let px = x - 2; px < width - 2; px += 1) {
          let count = 0;
          for (let py = baseline + 2; py <= baseline + 7; py += 1) if (neutral(px, py)) count += 1;
          if (count >= 2) hits.push(px);
        }
        const groups = runs(hits).filter((run) => run.end - run.start <= 4).map((run) => (run.start + run.end) / 2);
        if (groups.length < 5 || groups[0] - x > 5) continue;
        const spacing = median(groups.slice(1).map((value, i) => value - groups[i]));
        if (spacing < 5 || spacing > plotWidth * 0.18) continue;
        const aligned = groups.filter((value) => Math.abs((value - groups[0]) / spacing - Math.round((value - groups[0]) / spacing)) < 0.18);
        if (aligned.length < 5 || aligned.length / groups.length < 0.8 || aligned[aligned.length - 1] - x < plotWidth * 0.35) continue;
        // Ticks alone are not enough: require their associated horizontal axis.
        const right = aligned[aligned.length - 1];
        let lineHits = 0;
        for (let px = x; px <= right; px += 1) if ([-1, 0, 1].some((dy) => neutral(px, baseline + dy))) lineHits += 1;
        if (lineHits / Math.max(1, right - x + 1) < 0.7) continue;
        const candidate = { left: Math.max(0, Math.floor(x - plotWidth * 0.08)), top: 0, right: Math.min(width - 1, Math.ceil(right + plotWidth * 0.035)), bottom: Math.min(height - 1, Math.ceil(baseline + plotHeight * 0.16)) };
        if (!found.some((other) => Math.abs(other.left - candidate.left) < 6 && Math.abs(other.bottom - candidate.bottom) < 8)) found.push(candidate);
        break;
      }
    }
  }
  return found;
}

function inferPalette(source: AfmRasterSource, box: AfmPlotBox, options: AfmTraceSeparationOptions): PaletteColor[] {
  const bins = Array.from({ length: 36 }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  let darkPixels = 0;
  for (let y = box.top + 1; y < box.bottom; y += 1) for (let x = box.left + 1; x < box.right; x += 1) {
    const offset = (y * source.width + x) * 4;
    if ((source.data[offset + 3] ?? 255) < 128) continue;
    const r = source.data[offset]; const g = source.data[offset + 1]; const b = source.data[offset + 2];
    const high = Math.max(r, g, b); const low = Math.min(r, g, b);
    if (high < 160 && high - low < 30) darkPixels += 1;
    if (high - low < 40 || (high - low) / Math.max(1, high) < 0.24) continue;
    const bin = bins[Math.floor(hue(r, g, b) / 10) % bins.length];
    bin.weight += 1; bin.r += r; bin.g += g; bin.b += b;
  }
  const palette: PaletteColor[] = [];
  if (options.targetColors?.length) {
    for (const target of options.targetColors) {
      if (target === "black" || Math.max(target.r, target.g, target.b) - Math.min(target.r, target.g, target.b) < 30) {
        if (options.includeBlack !== false && options.blackTraceRole !== "fit") palette.push({ r: 40, g: 40, b: 40, hue: 0, monochrome: true, weight: darkPixels });
      } else palette.push({ ...target, hue: hue(target.r, target.g, target.b), monochrome: false, weight: 1 });
    }
    return palette;
  }
  for (const bin of [...bins].sort((a, b) => b.weight - a.weight)) {
    if (bin.weight < 8) continue;
    const rgb = { r: bin.r / bin.weight, g: bin.g / bin.weight, b: bin.b / bin.weight };
    const center = hue(rgb.r, rgb.g, rgb.b);
    if (palette.some((candidate) => hueDistance(candidate.hue, center) <= 24)) continue;
    palette.push({ ...rgb, hue: center, monochrome: false, weight: bin.weight });
    if (palette.length >= 8) break;
  }
  if (darkPixels >= 12 && options.includeBlack !== false && options.blackTraceRole !== "fit") palette.push({ r: 40, g: 40, b: 40, hue: 0, monochrome: true, weight: darkPixels });
  return palette;
}

function connectedComponents(mask: Uint8Array, width: number, height: number, box: AfmPlotBox): Component[] {
  const visited = new Uint8Array(mask.length);
  const result: Component[] = [];
  for (let y = box.top + 1; y < box.bottom; y += 1) for (let x = box.left + 1; x < box.right; x += 1) {
    const first = y * width + x;
    if (!mask[first] || visited[first]) continue;
    const component: Component = { pixels: [first], left: x, right: x, top: y, bottom: y };
    visited[first] = 1;
    for (let cursor = 0; cursor < component.pixels.length; cursor += 1) {
      const index = component.pixels[cursor]; const px = index % width; const py = Math.floor(index / width);
      component.left = Math.min(component.left, px); component.right = Math.max(component.right, px);
      component.top = Math.min(component.top, py); component.bottom = Math.max(component.bottom, py);
      for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
        if ((!dx && !dy) || px + dx < 0 || px + dx >= width || py + dy < 0 || py + dy >= height) continue;
        const neighbour = index + dy * width + dx;
        if (mask[neighbour] && !visited[neighbour]) { visited[neighbour] = 1; component.pixels.push(neighbour); }
      }
    }
    result.push(component);
  }
  return result;
}

/** Text is identified as glyph-sized connected shapes in a local text row.
 * Legend swatches are removed only when there is nearby source text, never
 * just because a real plateau happens to be horizontal and short. */
function findTextAndLegendPixels(source: AfmRasterSource, box: AfmPlotBox): Set<number> {
  const mask = new Uint8Array(source.width * source.height);
  const darkMask = new Uint8Array(mask.length);
  for (let y = box.top + 1; y < box.bottom; y += 1) for (let x = box.left + 1; x < box.right; x += 1) {
    const offset = (y * source.width + x) * 4;
    if ((source.data[offset + 3] ?? 255) >= 128 && Math.min(source.data[offset], source.data[offset + 1], source.data[offset + 2]) < 210) mask[y * source.width + x] = 1;
    const high = Math.max(source.data[offset], source.data[offset + 1], source.data[offset + 2]);
    const low = Math.min(source.data[offset], source.data[offset + 1], source.data[offset + 2]);
    if (mask[y * source.width + x] && high < 185 && high - low < 30) darkMask[y * source.width + x] = 1;
  }
  const components = connectedComponents(mask, source.width, source.height, box);
  const glyphComponents = [...components];
  const known = new Set(components.map((component) => `${component.pixels[0]}:${component.pixels.length}`));
  for (const component of connectedComponents(darkMask, source.width, source.height, box)) if (!known.has(`${component.pixels[0]}:${component.pixels.length}`)) glyphComponents.push(component);
  const glyphs = glyphComponents.filter((component) => {
    const w = component.right - component.left + 1; const h = component.bottom - component.top + 1;
    return component.pixels.length >= 3 && w <= Math.max(18, (box.right - box.left) * 0.035) && h >= 4 && h <= Math.max(18, (box.bottom - box.top) * 0.065);
  });
  const text = new Set<Component>();
  for (const glyph of glyphs) {
    const height = glyph.bottom - glyph.top + 1;
    const row = glyphs.filter((other) => Math.abs((other.top + other.bottom - glyph.top - glyph.bottom) / 2) <= Math.max(2, height * 0.35) && other.left - glyph.right <= height * 7 && glyph.left - other.right <= height * 7).sort((a, b) => a.left - b.left);
    if (row.length < 3) continue;
    const neighbouring = row.filter((other, index) => !index || other.left - row[index - 1].right <= height * 2);
    if (neighbouring.length < 3) continue;
    const fingerprints = neighbouring.map((other) => `${other.right - other.left}:${other.bottom - other.top}:${other.pixels.length}`);
    const uniformRoundMarkers = neighbouring.every((other) => {
      const w = other.right - other.left + 1; const h = other.bottom - other.top + 1;
      return w / h >= 0.65 && w / h <= 1.5 && other.pixels.length / (w * h) > 0.42;
    }) && Math.max(...fingerprints.map((fingerprint) => fingerprints.filter((other) => other === fingerprint).length)) >= neighbouring.length * 0.7;
    if (!uniformRoundMarkers) for (const other of neighbouring) text.add(other);
  }
  const removed = new Set<number>();
  for (const component of text) for (const index of component.pixels) removed.add(index);
  for (const component of components) {
    if (text.has(component)) continue;
    const w = component.right - component.left + 1; const h = component.bottom - component.top + 1;
    if (w < 8 || w > (box.right - box.left) * 0.2 || h > Math.max(5, (box.bottom - box.top) * 0.025) || w / h < 2.5) continue;
    const isLegendSwatch = [...text].some((glyph) => glyph.left > component.right && glyph.left - component.right <= Math.max(16, (glyph.bottom - glyph.top + 1) * 2.5) && Math.abs((glyph.top + glyph.bottom - component.top - component.bottom) / 2) < Math.max(6, glyph.bottom - glyph.top));
    if (isLegendSwatch) for (const index of component.pixels) removed.add(index);
  }
  return removed;
}

function removeFramePixels(mask: Uint8Array, width: number, box: AfmPlotBox, monochrome: boolean) {
  const edgeX = Math.max(3, Math.round((box.right - box.left) * 0.008));
  const edgeY = Math.max(3, Math.round((box.bottom - box.top) * 0.008));
  const rowHits = (y: number) => { let hits = 0; for (let x = box.left + 1; x < box.right; x += 1) hits += mask[y * width + x]; return hits; };
  const colHits = (x: number) => { let hits = 0; for (let y = box.top + 1; y < box.bottom; y += 1) hits += mask[y * width + x]; return hits; };
  const opposedHorizontal = Array.from({ length: edgeY }, (_, i) => box.top + 1 + i).some((y) => rowHits(y) > (box.right - box.left) * 0.62) &&
    Array.from({ length: edgeY }, (_, i) => box.bottom - 1 - i).some((y) => rowHits(y) > (box.right - box.left) * 0.62);
  const opposedVertical = Array.from({ length: edgeX }, (_, i) => box.left + 1 + i).some((x) => colHits(x) > (box.bottom - box.top) * 0.62) &&
    Array.from({ length: edgeX }, (_, i) => box.right - 1 - i).some((x) => colHits(x) > (box.bottom - box.top) * 0.62);
  // A coloured zero-force tail or near-axis contact branch is real data, not a
  // frame merely because it is long. Opposing frame edges supply that evidence.
  const frameEvidence = monochrome || opposedHorizontal || opposedVertical;
  if (!frameEvidence) return;
  for (let y = box.top + 1; y < box.bottom; y += 1) {
    if (y > box.top + edgeY && y < box.bottom - edgeY) continue;
    let hits = 0;
    for (let x = box.left + 1; x < box.right; x += 1) hits += mask[y * width + x];
    if (hits > (box.right - box.left) * 0.62) for (let x = box.left + 1; x < box.right; x += 1) mask[y * width + x] = 0;
  }
  for (let x = box.left + 1; x < box.right; x += 1) {
    if (x > box.left + edgeX && x < box.right - edgeX) continue;
    let hits = 0;
    for (let y = box.top + 1; y < box.bottom; y += 1) hits += mask[y * width + x];
    if (hits > (box.bottom - box.top) * 0.62) for (let y = box.top + 1; y < box.bottom; y += 1) mask[y * width + x] = 0;
  }
}

function runs(values: number[]): Array<{ start: number; end: number }> {
  const result: Array<{ start: number; end: number }> = [];
  for (const value of values) {
    const last = result[result.length - 1];
    if (last && last.end === value - 1) last.end = value;
    else result.push({ start: value, end: value });
  }
  return result;
}

function removeCardinalDashes(mask: Uint8Array, width: number, box: AfmPlotBox) {
  const removed = new Set<number>();
  for (const vertical of [false, true]) {
    const lower = vertical ? box.left + 1 : box.top + 1;
    const upper = vertical ? box.right : box.bottom;
    const from = vertical ? box.top + 1 : box.left + 1;
    const to = vertical ? box.bottom : box.right;
    for (let fixed = lower; fixed < upper; fixed += 1) {
      const positions: number[] = [];
      for (let value = from; value < to; value += 1) if (mask[vertical ? value * width + fixed : fixed * width + value]) positions.push(value);
      const streaks = runs(positions).filter((run) => run.end - run.start >= 2);
      if (streaks.length < 4) continue;
      const lengths = streaks.map((run) => run.end - run.start + 1);
      const gaps = streaks.slice(1).map((run, index) => run.start - streaks[index].end - 1);
      const size = median(lengths); const gap = median(gaps);
      const regular = lengths.filter((length) => length >= size * 0.55 && length <= size * 1.8).length / lengths.length;
      const regularGaps = gaps.filter((length) => length >= gap * 0.45 && length <= gap * 1.9).length / gaps.length;
      if (size < 4 || gap < 2 || gap > size * 3.5 || regular < 0.75 || regularGaps < 0.7 || positions.length < (to - from) * 0.22) continue;
      // Only remove long thin dashes, not a row of round measured markers.
      const thinShare = positions.filter((value) => {
        const index = vertical ? value * width + fixed : fixed * width + value;
        const perpendicular = vertical ? 1 : width;
        let thickness = 1;
        for (const sign of [-1, 1]) for (let step = 1; step <= 10 && mask[index + perpendicular * sign * step]; step += 1) thickness += 1;
        return thickness <= Math.max(3, size * 0.52);
      }).length / Math.max(1, positions.length);
      if (thinShare < 0.72) continue;
      for (const value of positions) removed.add(vertical ? value * width + fixed : fixed * width + value);
    }
  }
  for (const index of removed) mask[index] = 0;
}

/** Detect repeated oblique short strokes using their own component geometry. */
function removeCollinearDashes(mask: Uint8Array, width: number, components: Component[], plotWidth: number, plotHeight: number) {
  const strokes = components.flatMap((component) => {
    if (component.pixels.length < 4 || component.pixels.length > Math.max(plotWidth, plotHeight) * 0.18) return [];
    let cx = 0; let cy = 0;
    for (const index of component.pixels) { cx += index % width; cy += Math.floor(index / width); }
    cx /= component.pixels.length; cy /= component.pixels.length;
    let xx = 0; let yy = 0; let xy = 0;
    for (const index of component.pixels) { const dx = index % width - cx; const dy = Math.floor(index / width) - cy; xx += dx * dx; yy += dy * dy; xy += dx * dy; }
    const angle = Math.atan2(2 * xy, xx - yy) / 2; const vx = Math.cos(angle); const vy = Math.sin(angle);
    const along = component.pixels.map((index) => (index % width - cx) * vx + (Math.floor(index / width) - cy) * vy);
    const across = component.pixels.map((index) => -(index % width - cx) * vy + (Math.floor(index / width) - cy) * vx);
    const length = Math.max(...along) - Math.min(...along) + 1; const thickness = Math.max(...across) - Math.min(...across) + 1;
    return length >= 4 && length / thickness >= 2.4 ? [{ component, cx, cy, vx, vy, length, thickness }] : [];
  });
  const removed = new Set<number>();
  for (const stroke of strokes) {
    const aligned = strokes.filter((other) => Math.abs(stroke.vx * other.vx + stroke.vy * other.vy) >= 0.98 && Math.abs(-(other.cx - stroke.cx) * stroke.vy + (other.cy - stroke.cy) * stroke.vx) <= Math.max(2, stroke.thickness * 1.1) && other.length >= stroke.length * 0.55 && other.length <= stroke.length * 1.8);
    if (aligned.length < 4) continue;
    const projected = aligned.map((other) => ({ other, position: (other.cx - stroke.cx) * stroke.vx + (other.cy - stroke.cy) * stroke.vy })).sort((a, b) => a.position - b.position);
    const spacings = projected.slice(1).map((item, index) => item.position - projected[index].position);
    const spacing = median(spacings);
    if (spacing < stroke.length * 1.12 || spacing > stroke.length * 4 || spacings.filter((value) => value > spacing * 0.5 && value < spacing * 1.8).length / spacings.length < 0.75) continue;
    const low = projected[0].position - stroke.length; const high = projected[projected.length - 1].position + stroke.length;
    // Also cut the same guide where it touches a real trace. This creates an
    // explicit gap rather than allowing its connected spur to become data.
    const padding = Math.max(1, (stroke.thickness - 1) * 0.6);
    const minX = Math.max(0, Math.floor(Math.min(...aligned.map((other) => other.component.left)) - padding));
    const maxX = Math.min(width - 1, Math.ceil(Math.max(...aligned.map((other) => other.component.right)) + padding));
    const minY = Math.max(0, Math.floor(Math.min(...aligned.map((other) => other.component.top)) - padding));
    const maxY = Math.ceil(Math.max(...aligned.map((other) => other.component.bottom)) + padding);
    for (let y = minY; y <= maxY; y += 1) for (let x = minX; x <= maxX; x += 1) {
      const along = (x - stroke.cx) * stroke.vx + (y - stroke.cy) * stroke.vy;
      const across = -(x - stroke.cx) * stroke.vy + (y - stroke.cy) * stroke.vx;
      if (along >= low && along <= high && Math.abs(across) <= padding) removed.add(y * width + x);
    }
  }
  for (const index of removed) mask[index] = 0;
}

function removeRectangles(mask: Uint8Array, width: number, box: AfmPlotBox) {
  const horizontal: Array<{ fixed: number; start: number; end: number }> = [];
  for (let y = box.top + 1; y < box.bottom; y += 1) {
    const positions: number[] = [];
    for (let x = box.left + 1; x < box.right; x += 1) if (mask[y * width + x]) positions.push(x);
    for (const run of runs(positions)) if (run.end - run.start >= (box.right - box.left) * 0.2) horizontal.push({ fixed: y, ...run });
  }
  const removed = new Set<number>();
  for (let first = 0; first < horizontal.length; first += 1) for (let next = first + 1; next < horizontal.length; next += 1) {
    const a = horizontal[first]; const b = horizontal[next];
    if (b.fixed - a.fixed < (box.bottom - box.top) * 0.15 || Math.abs(a.start - b.start) > 4 || Math.abs(a.end - b.end) > 4) continue;
    const left = Math.round((a.start + b.start) / 2); const right = Math.round((a.end + b.end) / 2);
    const edges = [left, right].map((x) => {
      let hits = 0;
      for (let y = a.fixed; y <= b.fixed; y += 1) if ([-1, 0, 1].some((dx) => mask[y * width + x + dx])) hits += 1;
      return hits / (b.fixed - a.fixed + 1);
    });
    if (Math.min(...edges) < 0.85) continue;
    for (let x = Math.min(a.start, b.start); x <= Math.max(a.end, b.end); x += 1) for (const y of [a.fixed, b.fixed]) removed.add(y * width + x);
    for (let y = a.fixed; y <= b.fixed; y += 1) for (const x of [left, right]) for (let dx = -1; dx <= 1; dx += 1) removed.add(y * width + x + dx);
  }
  for (const index of removed) mask[index] = 0;
}

function coherentMarkers(components: Component[], plotWidth: number, plotHeight: number): Component[] {
  const candidates = components.filter((component) => {
    const w = component.right - component.left + 1; const h = component.bottom - component.top + 1;
    return component.pixels.length >= 4 && w >= 2 && h >= 2 && w <= Math.max(12, plotWidth * 0.035) && h <= Math.max(12, plotHeight * 0.045) && w / h >= 0.6 && w / h <= 1.65 && component.pixels.length / (w * h) >= 0.4;
  });
  if (candidates.length < 5) return [];
  const area = median(candidates.map((component) => component.pixels.length));
  const uniform = candidates.filter((component) => component.pixels.length >= area * 0.65 && component.pixels.length <= area * 1.5);
  if (uniform.length < 5) return [];
  const centers = uniform.map((component) => ({ x: (component.left + component.right) / 2, y: (component.top + component.bottom) / 2 }));
  if (Math.max(...centers.map((point) => point.x)) - Math.min(...centers.map((point) => point.x)) < plotWidth * 0.25 || Math.max(...centers.map((point) => point.y)) - Math.min(...centers.map((point) => point.y)) < plotHeight * 0.08) return [];
  // A glyph row is not a marker sequence: require repeated source shape, not
  // just similarly sized bounding boxes (e.g. the letters of a coloured label).
  // Antialiasing and a fitted line crossing a marker can remove a few pixels
  // from its edge. Repetition is therefore geometric, not byte-identical ink.
  return uniform.filter((component) => uniform.filter((other) =>
    Math.abs((component.right - component.left) - (other.right - other.left)) <= 1 &&
    Math.abs((component.bottom - component.top) - (other.bottom - other.top)) <= 1 &&
    Math.abs(component.pixels.length - other.pixels.length) <= Math.max(3, area * 0.25),
  ).length >= Math.max(3, uniform.length * 0.45));
}

function centralPixel(component: Component, width: number) {
  const cx = component.pixels.reduce((sum, index) => sum + index % width, 0) / component.pixels.length;
  const cy = component.pixels.reduce((sum, index) => sum + Math.floor(index / width), 0) / component.pixels.length;
  return component.pixels.reduce((best, index) => Math.hypot(index % width - cx, Math.floor(index / width) - cy) < Math.hypot(best % width - cx, Math.floor(best / width) - cy) ? index : best, component.pixels[0]);
}

/** Zhang-Suen thinning only deletes pixels; it cannot put a point in whitespace. */
function thinComponentPaths(component: Component, sourceWidth: number): number[][] {
  const width = component.right - component.left + 3; const height = component.bottom - component.top + 3;
  const mask = new Uint8Array(width * height);
  for (const index of component.pixels) mask[(Math.floor(index / sourceWidth) - component.top + 1) * width + index % sourceWidth - component.left + 1] = 1;
  let changed = true;
  while (changed) {
    changed = false;
    for (let phase = 0; phase < 2; phase += 1) {
      const removed: number[] = [];
      for (let y = 1; y < height - 1; y += 1) for (let x = 1; x < width - 1; x += 1) {
        const i = y * width + x;
        if (!mask[i]) continue;
        const p = [mask[i - width], mask[i - width + 1], mask[i + 1], mask[i + width + 1], mask[i + width], mask[i + width - 1], mask[i - 1], mask[i - width - 1]];
        const neighbours = p.reduce((sum, value) => sum + value, 0);
        if (neighbours < 2 || neighbours > 6) continue;
        let transitions = 0;
        for (let j = 0; j < 8; j += 1) if (!p[j] && p[(j + 1) % 8]) transitions += 1;
        if (transitions !== 1) continue;
        if (phase === 0 ? p[0] * p[2] * p[4] || p[2] * p[4] * p[6] : p[0] * p[2] * p[6] || p[0] * p[4] * p[6]) continue;
        removed.push(i);
      }
      for (const index of removed) mask[index] = 0;
      if (removed.length) changed = true;
    }
  }
  const skeleton = new Set<number>();
  for (let index = 0; index < mask.length; index += 1) if (mask[index]) skeleton.add(index);
  if (!skeleton.size) return [[centralPixel(component, sourceWidth)]];
  const neighbours = (index: number) => [-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1].map((delta) => index + delta).filter((next) => skeleton.has(next));
  const traverse = (start: number) => {
    const queue = [start]; const previous = new Map<number, number>([[start, -1]]);
    for (let cursor = 0; cursor < queue.length; cursor += 1) for (const next of neighbours(queue[cursor])) if (!previous.has(next)) { previous.set(next, queue[cursor]); queue.push(next); }
    return { farthest: queue[queue.length - 1], previous };
  };
  const remaining = new Set(skeleton);
  const result: number[][] = [];
  while (remaining.size) {
    const first = remaining.values().next().value as number;
    const sweep = traverse(first);
    for (const index of sweep.previous.keys()) remaining.delete(index);
    const path = traverse(sweep.farthest);
    const pixels: number[] = [];
    for (let current = path.farthest; current !== -1; current = path.previous.get(current) ?? -1) pixels.push((Math.floor(current / width) + component.top - 1) * sourceWidth + current % width + component.left - 1);
    if (pixels.length > 1 && pixels[0] % sourceWidth > pixels[pixels.length - 1] % sourceWidth) pixels.reverse();
    result.push(pixels);
  }
  return result;
}

function hue(r: number, g: number, b: number) {
  const high = Math.max(r, g, b); const delta = high - Math.min(r, g, b);
  if (!delta) return 0;
  const value = high === r ? ((g - b) / delta) % 6 : high === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return (value * 60 + 360) % 360;
}

function hueDistance(a: number, b: number) { const distance = Math.abs(a - b); return Math.min(distance, 360 - distance); }
