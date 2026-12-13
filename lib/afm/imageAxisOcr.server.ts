import path from "node:path";
import { access } from "node:fs/promises";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { createWorker, OEM, PSM, type Worker } from "tesseract.js";
import type { AfmAutomaticAxisCalibration, AfmPhysicalAxes } from "./axisCalibration";
import type { AfmPlotBox } from "./digitizeCurve";

interface OcrWord {
  text: string;
  confidence: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

interface AxisOcrInput {
  text: string;
  tsv: string;
  width: number;
  height: number;
  plotBox: AfmPlotBox;
}

interface AxisTick {
  value: number;
  position: number;
  confidence: number;
}

export interface AfmOcrAxisFrame {
  plotBox: AfmPlotBox;
  calibration: AfmAutomaticAxisCalibration;
}

/**
 * Locate axes from printed tick positions before looking for curve pixels.
 * This also works when the measured contact branch obscures the axis stroke.
 */
export async function inferAfmAxisFrameFromImage(image: Buffer, input: { width: number; height: number }): Promise<AfmOcrAxisFrame | null> {
  try {
    return await withAxisWorker(async (worker) => {
      const source = await loadImage(image);
      const scale = Math.max(2, Math.min(4, 2200 / Math.max(input.width, input.height)));
      const canvas = createCanvas(Math.ceil(input.width * scale), Math.ceil(input.height * scale));
      canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
      const full = await worker.recognize(canvas.toBuffer("image/png"), {}, { text: true, tsv: true });
      const words = parseTsvWords(full.data.tsv ?? "").map((word) => ({ ...word, left: word.left / scale, top: word.top / scale, width: word.width / scale, height: word.height / scale }));
      // Sparse-text OCR often skips a vertical column of isolated numbers.
      // Re-read several overlapping search regions as a numeric text block.
      // These are OCR search windows, not guessed physical plot endpoints.
      try {
        await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK, tessedit_char_whitelist: "0123456789.-+" });
        for (const [left, right] of [[0, 0.35], [0, 0.23], [0.08, 0.27]]) {
          const x = input.width * left, width = input.width * (right - left);
          const strip = createCanvas(Math.ceil(width * scale), Math.ceil(input.height * scale));
          strip.getContext("2d").drawImage(source, x, 0, width, input.height, 0, 0, strip.width, strip.height);
          const read = await worker.recognize(strip.toBuffer("image/png"), {}, { tsv: true });
          words.push(...parseTsvWords(read.data.tsv ?? "").map((word) => ({ ...word, left: x + word.left / scale, top: word.top / scale, width: word.width / scale, height: word.height / scale })));
        }
        // Two aligned endpoint words are enough to propose a tighter OCR
        // search region, but never enough to accept a physical calibration.
        // Excluding the rotated unit label lets SINGLE_BLOCK recover the
        // intermediate labels that a broad left-margin OCR pass often loses.
        const columns: OcrWord[][] = [];
        for (const word of words.filter((word) => /^[+-]?\d+(?:\.\d+)?$/.test(word.text) && word.confidence >= 70 && word.left + word.width < input.width * 0.43)) {
          const column = columns.find((items) => Math.abs(items[0].left + items[0].width - word.left - word.width) < Math.max(4, input.width * 0.008));
          if (column) column.push(word); else columns.push([word]);
        }
        for (const column of columns.filter((items) => Math.max(...items.map((word) => word.top)) - Math.min(...items.map((word) => word.top)) >= input.height * 0.35).slice(0, 6)) {
          const right = Math.min(input.width, Math.max(...column.map((word) => word.left + word.width)) + 4);
          const glyphWidth = Math.max(...column.map((word) => Math.max(word.width * 1.1, word.height * 1.6)));
          const left = Math.max(0, right - glyphWidth - 8);
          // Search the full height: a preliminary '8' may be the first word
          // found even though a printed '10' exists immediately above it.
          const top = 0;
          const bottom = input.height;
          const strip = createCanvas(Math.ceil((right - left) * scale), Math.ceil((bottom - top) * scale));
          strip.getContext("2d").drawImage(source, left, top, right - left, bottom - top, 0, 0, strip.width, strip.height);
          const read = await worker.recognize(strip.toBuffer("image/png"), {}, { tsv: true });
          words.push(...parseTsvWords(read.data.tsv ?? "").map((word) => ({ ...word, left: left + word.left / scale, top: top + word.top / scale, width: word.width / scale, height: word.height / scale })));
        }
      } finally { await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, tessedit_char_whitelist: "" }); }
      let frame = axisFrameFromWords(words, full.data.text ?? "", input);
      if (!frame) return null;
      if (!frame.calibration.partialAxes?.yUnit && !frame.calibration.axes?.yUnit) {
        const rotated = await recognizeRotatedYAxis(worker, image, { ...input, plotBox: frame.plotBox });
        frame = axisFrameFromWords(words, `${full.data.text ?? ""}\n${rotated}`, input);
      }
      return frame;
    });
  } catch { return null; }
}

/** Pure positioned-OCR entry point, also used by regression tests. */
export function parseAfmAxisFrameOcr(input: Omit<AxisOcrInput, "plotBox">): AfmOcrAxisFrame | null {
  return axisFrameFromWords(parseTsvWords(input.tsv), input.text, input);
}

function axisFrameFromWords(words: OcrWord[], text: string, input: { width: number; height: number }): AfmOcrAxisFrame | null {
  const { width, height } = input;
  const numeric = words.flatMap((word) => {
    // A word such as '50°C' or '1V' is not a tick simply because it contains a number.
    const clean = word.text.replace(/[−–—]/g, "-").replace(/,/g, ".");
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(clean) || word.confidence < 35) return [];
    const value = Number(clean);
    return Number.isFinite(value) && Math.abs(value) <= 1e5 ? [{ ...word, value }] : [];
  });
  const rows: typeof numeric[] = [];
  for (const word of numeric.filter((word) => word.top + word.height / 2 > height * 0.35)) {
    const row = rows.find((items) => Math.abs(items[0].top + items[0].height / 2 - word.top - word.height / 2) < Math.max(5, height * 0.018));
    if (row) row.push(word); else rows.push([word]);
  }
  const xGroups = rows.flatMap((row) => {
    const ticks = deduplicateTicks(row.map((word) => ({ value: word.value, position: word.left + word.width / 2, confidence: word.confidence })), Math.max(3, width * 0.008));
    const fit = fitTickLine(ticks);
    if (!fit || fit.last - fit.first < width * 0.4) return [];
    return [{ fit, y: row.reduce((sum, word) => sum + word.top + word.height / 2, 0) / row.length }];
  }).sort((a, b) => b.y - a.y || b.fit.inliers.length - a.fit.inliers.length);
  for (const x of xGroups) {
    const columns: typeof numeric[] = [];
    for (const word of numeric.filter((word) => word.left + word.width < x.fit.first + width * 0.03 && word.top + word.height / 2 < x.y)) {
      const column = columns.find((items) => Math.abs(items[0].left + items[0].width - word.left - word.width) < Math.max(5, width * 0.012));
      if (column) column.push(word); else columns.push([word]);
    }
    const yGroups = columns.flatMap((column) => {
      const ticks = deduplicateTicks(column.map((word) => ({ value: word.value, position: word.top + word.height / 2, confidence: word.confidence })), Math.max(3, height * 0.009));
      const fit = fitTickLine(ticks);
      if (!fit || fit.slope >= 0 || fit.last - fit.first < height * 0.35 || x.y - fit.last > height * 0.17 || x.y < fit.last) return [];
      return [{ fit, right: column.reduce((sum, word) => sum + word.left + word.width, 0) / column.length }];
    }).sort((a, b) => b.fit.inliers.length - a.fit.inliers.length || b.fit.last - b.fit.first - (a.fit.last - a.fit.first) || a.right - b.right);
    const y = yGroups[0];
    if (!y) continue;
    const plotBox = { left: Math.round(x.fit.first), right: Math.round(x.fit.last), top: Math.round(y.fit.first), bottom: Math.round(y.fit.last) };
    if (plotBox.left < 0 || plotBox.top < 0 || plotBox.right >= width || plotBox.bottom >= height) continue;
    const units = extractAxisUnits(text);
    const axes = { xMin: round(x.fit.slope * plotBox.left + x.fit.intercept, 6), xMax: round(x.fit.slope * plotBox.right + x.fit.intercept, 6), yMin: round(y.fit.slope * plotBox.bottom + y.fit.intercept, 6), yMax: round(y.fit.slope * plotBox.top + y.fit.intercept, 6) };
    const evidence = [
      `Plot frame anchored to ${x.fit.inliers.length} horizontal and ${y.fit.inliers.length} vertical positioned OCR tick labels; no visible-axis or curve-extrema assumption.`,
      `Maximum tick-fit residual: x=${round(x.fit.maxResidual, 6)}, y=${round(y.fit.maxResidual, 6)} in printed units.`,
    ];
    return { plotBox, calibration: units.xUnit && units.yUnit ? {
      status: "auto-calibrated", axes: { ...axes, xUnit: units.xUnit, yUnit: units.yUnit }, confidence: 0.86, method: "figure-axis-ocr", evidence,
    } : {
      status: "relative-only", axes: null, partialAxes: { ...axes, ...(units.xUnit ? { xUnit: units.xUnit } : {}), ...(units.yUnit ? { yUnit: units.yUnit } : {}) }, confidence: 0, method: "relative-pixel-fallback", evidence: [...evidence, "Axis tick geometry was found, but physical unit labels remain unresolved."],
    } };
  }
  return null;
}

function fitTickLine(ticks: AxisTick[]) {
  let best: { slope: number; intercept: number; first: number; last: number; inliers: AxisTick[]; maxResidual: number } | null = null;
  for (let a = 0; a < ticks.length - 2; a++) for (let b = a + 1; b < ticks.length; b++) {
    const span = ticks[b].position - ticks[a].position, valueSpan = ticks[b].value - ticks[a].value;
    if (span < 12 || !valueSpan) continue;
    const slope = valueSpan / span, intercept = ticks[a].value - slope * ticks[a].position;
    const tolerance = Math.max(0.000001, Math.abs(valueSpan) * 0.018);
    const inliers = ticks.filter((tick) => Math.abs(tick.value - slope * tick.position - intercept) <= tolerance);
    if (inliers.length < 3) continue;
    const first = inliers[0].position, last = inliers[inliers.length - 1].position;
    const sx = inliers.reduce((sum, tick) => sum + tick.position, 0) / inliers.length;
    const sy = inliers.reduce((sum, tick) => sum + tick.value, 0) / inliers.length;
    const fittedSlope = inliers.reduce((sum, tick) => sum + (tick.position - sx) * (tick.value - sy), 0) / inliers.reduce((sum, tick) => sum + (tick.position - sx) ** 2, 0);
    const fittedIntercept = sy - fittedSlope * sx;
    const maxResidual = Math.max(...inliers.map((tick) => Math.abs(tick.value - fittedSlope * tick.position - fittedIntercept)));
    if (!best || inliers.length > best.inliers.length || (inliers.length === best.inliers.length && last - first > best.last - best.first)) best = { slope: fittedSlope, intercept: fittedIntercept, first, last, inliers, maxResidual };
  }
  return best;
}

let workerPromise: Promise<Worker> | null = null;
let workerQueue: Promise<unknown> = Promise.resolve();
function withAxisWorker<T>(task: (worker: Worker) => Promise<T>): Promise<T> {
  const pending = workerQueue.then(getWorker).then(task);
  workerQueue = pending.catch(() => undefined);
  return pending;
}

/** Release the cached worker when a test/job process is shutting down. */
export async function terminateAfmAxisOcrWorker(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  if (pending) await pending.then((worker) => worker.terminate(), () => undefined);
}

function getWorker() {
  if (!workerPromise) {
    // The language model is installed with the application. Axis recognition
    // therefore works offline and never depends on a CDN during PDF upload.
    workerPromise = resolveAfmOcrLanguage().then((language) => createWorker("eng", OEM.LSTM_ONLY, {
      ...language,
      cacheMethod: "none",
      errorHandler: () => undefined, // Recognition promises carry the failure; do not crash the server.
    })).then(async (worker) => {
      await worker.setParameters({
        // Plot panels contain sparse, disconnected tick labels rather than a
        // prose block. Sparse-text segmentation reliably retains labels such
        // as "s (nm)" and "F (nN)" that AUTO can discard entirely.
        tessedit_pageseg_mode: PSM.SPARSE_TEXT,
        preserve_interword_spaces: "1",
      });
      return worker;
    }).catch((error) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

/** Both packaged and repository-local models work offline, without a CDN. */
async function resolveAfmOcrLanguage(): Promise<{ langPath: string; gzip: boolean }> {
  const root = process.cwd();
  for (const model of [
    { langPath: path.join(root, "node_modules", "@tesseract.js-data", "eng", "4.0.0_best_int"), gzip: true },
    { langPath: root, gzip: false },
    { langPath: path.join(root, "node_modules", "@tesseract.js-data", "eng", "4.0.0"), gzip: true },
  ]) {
    if (await access(path.join(model.langPath, `eng.traineddata${model.gzip ? ".gz" : ""}`)).then(() => true, () => false)) return model;
  }
  throw new Error("No local English OCR model is installed. Install @tesseract.js-data/eng or restore eng.traineddata; no network download was attempted.");
}

/** OCR a cropped plot and recover physical axis endpoints from positioned ticks. */
export async function inferAfmAxisCalibrationFromImage(
  image: Buffer,
  input: { width: number; height: number; plotBox: AfmPlotBox },
): Promise<AfmAutomaticAxisCalibration> {
  try {
    return await withAxisWorker(async (worker) => {
    const result = await worker.recognize(image, {}, { text: true, tsv: true });
    const initial = parseAfmAxisOcr({
      text: result.data.text ?? "",
      tsv: result.data.tsv ?? "",
      ...input,
    });
    if (initial.status === "auto-calibrated") return initial;
    const numericTsv = await recognizeAxisTickStrips(worker, image, input);
    const rotatedYAxisText = initial.partialAxes?.yUnit ? "" : await recognizeRotatedYAxis(worker, image, input);
    return parseAfmAxisOcr({
      text: `${result.data.text ?? ""}\n${rotatedYAxisText}`,
      tsv: `${result.data.tsv ?? ""}\n${numericTsv}`,
      ...input,
    });
    });
  } catch (error) {
    return {
      status: "relative-only",
      axes: null,
      confidence: 0,
      method: "relative-pixel-fallback",
      evidence: [`Axis OCR was unavailable: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
}

/** Small tick labels need a separate magnified pass, with positions retained. */
async function recognizeAxisTickStrips(worker: Worker, image: Buffer, input: { width: number; height: number; plotBox: AfmPlotBox }) {
  const source = await loadImage(image), box = input.plotBox;
  const scale = Math.max(2, Math.min(4, 2000 / Math.max(input.width, input.height)));
  const strips = [
    { left: Math.max(0, box.left - input.width * 0.08), top: Math.max(0, box.top - input.height * 0.025), right: box.left - 2, bottom: Math.min(input.height, box.bottom + input.height * 0.025), mode: PSM.SINGLE_BLOCK },
    { left: Math.max(0, box.left - input.width * 0.025), top: Math.min(input.height - 1, box.bottom + 2), right: Math.min(input.width, box.right + input.width * 0.025), bottom: Math.min(input.height, box.bottom + input.height * 0.115), mode: PSM.SINGLE_LINE },
  ];
  const rows: string[] = [];
  try {
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, tessedit_char_whitelist: "0123456789.-+" });
    for (const strip of strips) {
      await worker.setParameters({ tessedit_pageseg_mode: strip.mode });
      const width = strip.right - strip.left, height = strip.bottom - strip.top;
      if (width < 4 || height < 4) continue;
      const canvas = createCanvas(Math.ceil(width * scale), Math.ceil(height * scale));
      const context = canvas.getContext("2d"); context.fillStyle = "white"; context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(source, strip.left, strip.top, width, height, 0, 0, canvas.width, canvas.height);
      const result = await worker.recognize(canvas.toBuffer("image/png"), {}, { tsv: true });
      for (const word of parseTsvWords(result.data.tsv ?? "")) {
        rows.push([5, 1, 1, 1, 1, rows.length + 1, strip.left + word.left / scale, strip.top + word.top / scale, word.width / scale, word.height / scale, word.confidence, word.text].join("\t"));
      }
    }
  } finally { await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, tessedit_char_whitelist: "" }); }
  return rows.join("\n");
}

/** A verified numeric range still needs its pixel endpoints; panel padding is not an axis. */
export async function locateAfmProfileFrame(image: Buffer, input: { width: number; height: number; plotBox: AfmPlotBox }, axes: AfmPhysicalAxes): Promise<Partial<AfmPlotBox>> {
  try {
    return await withAxisWorker(async (worker) => {
    const scale = Math.max(1, Math.min(4, 1600 / Math.max(input.width, input.height)));
    const source = await loadImage(image);
    async function strip(left: number, top: number, width: number, height: number, mode: PSM) {
      const canvas = createCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
      canvas.getContext("2d").drawImage(source, left, top, width, height, 0, 0, canvas.width, canvas.height);
      await worker.setParameters({ tessedit_pageseg_mode: mode, tessedit_char_whitelist: "0123456789.-+" });
      const result = await worker.recognize(canvas.toBuffer("image/png"), {}, { tsv: true });
      return parseTsvWords(result.data.tsv ?? "").map((word) => ({ ...word, left: left + word.left / scale, top: top + word.top / scale, width: word.width / scale, height: word.height / scale }));
    }
    let words: OcrWord[];
    try {
      const lower = Math.min(input.height - 2, Math.round(input.plotBox.bottom + input.height * 0.01));
      const labelTop = Math.max(0, Math.round(input.plotBox.top + input.height * 0.035));
      words = [
        ...await strip(input.width * 0.875, labelTop, input.width * 0.1, Math.min(input.height, input.plotBox.bottom + 8) - labelTop, PSM.SINGLE_BLOCK),
        ...await strip(0, lower, input.width * 0.94, Math.min(input.height - lower, input.height * 0.11), PSM.SINGLE_LINE),
      ];
    } finally { await worker.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, tessedit_char_whitelist: "" }); }
    const xt = collectXTicks(words, input.plotBox, input.width, input.height);
    const leftTicks = collectYTicks(words, input.plotBox, input.width, input.height);
    const rightTicks = deduplicateTicks(words.flatMap((word) => {
      const value = parseTickNumber(word.text), x = word.left + word.width / 2, y = word.top + word.height / 2;
      return value !== null && x >= input.width * 0.88 && y >= input.plotBox.top - input.height * 0.025 && y <= input.plotBox.bottom + input.height * 0.025
        ? [{ value, position: y, confidence: word.confidence }] : [];
    }), Math.max(4, input.height * 0.012));
    const yt = rightTicks.length > leftTicks.length ? rightTicks : leftTicks;
    const xr = xt.length >= 3 ? fitAxisTicks(xt, input.plotBox.left, input.plotBox.right) : null;
    const yr = yt.length >= 3 ? fitAxisTicks(yt, input.plotBox.top, input.plotBox.bottom) : null;
    const frame: Partial<AfmPlotBox> = {};
    if (xr && xr.end !== xr.start) {
      const left = input.plotBox.left + (axes.xMin - xr.start) / (xr.end - xr.start) * (input.plotBox.right - input.plotBox.left);
      const right = input.plotBox.left + (axes.xMax - xr.start) / (xr.end - xr.start) * (input.plotBox.right - input.plotBox.left);
      if (left >= -input.width * 0.1 && right < input.width * 1.1 && right - left > input.width * 0.35) Object.assign(frame, { left, right });
    }
    if (yr && yr.end !== yr.start) {
      const top = input.plotBox.top + (axes.yMax - yr.start) / (yr.end - yr.start) * (input.plotBox.bottom - input.plotBox.top);
      const bottom = input.plotBox.top + (axes.yMin - yr.start) / (yr.end - yr.start) * (input.plotBox.bottom - input.plotBox.top);
      // A shared-grid panel can end near F=0 while the common scale extends to
      // a negative tick printed only on the last row. Retain that virtual end.
      if (top >= -input.height * 0.1 && bottom < input.height * 1.35 && bottom - top > input.height * 0.35) Object.assign(frame, { top, bottom });
    }
    return frame;
    });
  } catch { return {}; }
}

async function recognizeRotatedYAxis(
  worker: Worker,
  image: Buffer,
  input: { width: number; height: number; plotBox: AfmPlotBox },
) {
  const source = await loadImage(image);
  const stripWidth = Math.max(1, Math.min(input.width, input.plotBox.left));
  const stripHeight = Math.max(1, Math.min(input.height, input.plotBox.bottom + Math.round(input.height * 0.03)));
  const canvas = createCanvas(stripHeight, stripWidth);
  const context = canvas.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.translate(stripHeight, 0);
  context.rotate(Math.PI / 2);
  context.drawImage(source, 0, 0, stripWidth, stripHeight, 0, 0, stripWidth, stripHeight);
  const result = await worker.recognize(canvas.toBuffer("image/png"), {}, { text: true });
  return result.data.text ?? "";
}

export function parseAfmAxisOcr(input: AxisOcrInput): AfmAutomaticAxisCalibration {
  const words = parseTsvWords(input.tsv);
  const xTicks = collectXTicks(words, input.plotBox, input.width, input.height);
  const yTicks = collectYTicks(words, input.plotBox, input.width, input.height);
  const xRange = fitAxisTicks(xTicks, input.plotBox.left, input.plotBox.right);
  const yFit = fitAxisTicks(yTicks, input.plotBox.top, input.plotBox.bottom);
  // The vertical image coordinate increases downward. A normal-force axis
  // cannot acquire a flipped sign because OCR read one of its labels wrongly.
  const yRange = yFit && yFit.start > yFit.end ? yFit : null;
  const units = extractAxisUnits(input.text);

  if (!xRange || !yRange || !units.xUnit || !units.yUnit) {
    const missing = [
      !xRange ? "horizontal tick endpoints" : null,
      !yRange ? "vertical tick endpoints" : null,
      !units.xUnit ? "horizontal unit" : null,
      !units.yUnit ? "vertical unit" : null,
    ].filter(Boolean).join(", ");
    return {
      status: "relative-only",
      axes: null,
      partialAxes: {
        ...(xRange ? { xMin: round(xRange.start, 6), xMax: round(xRange.end, 6) } : {}),
        ...(yRange ? { yMin: round(yRange.end, 6), yMax: round(yRange.start, 6) } : {}),
        ...(units.xUnit ? { xUnit: units.xUnit } : {}),
        ...(units.yUnit ? { yUnit: units.yUnit } : {}),
      },
      confidence: 0,
      method: "relative-pixel-fallback",
      evidence: [`OCR did not resolve ${missing}.`],
    };
  }

  const axes: AfmPhysicalAxes = {
    xMin: round(xRange.start, 6),
    xMax: round(xRange.end, 6),
    yMin: round(yRange.end, 6),
    yMax: round(yRange.start, 6),
    xUnit: units.xUnit,
    yUnit: units.yUnit,
  };
  if (axes.xMin === axes.xMax || axes.yMin === axes.yMax) {
    return {
      status: "relative-only",
      axes: null,
      confidence: 0,
      method: "relative-pixel-fallback",
      evidence: ["OCR tick labels did not define non-zero physical axis ranges."],
    };
  }

  const confidence = Math.min(0.97, 0.78 + Math.min(0.1, (xTicks.length + yTicks.length - 4) * 0.015));
  return {
    status: "auto-calibrated",
    axes,
    confidence: round(confidence, 4),
    method: "figure-axis-ocr",
    evidence: [
      `Positioned OCR resolved ${xTicks.length} horizontal and ${yTicks.length} vertical tick label(s).`,
      `Axis labels identify ${units.xLabel ?? "separation"} (${units.xUnit}) and ${units.yLabel ?? "force"} (${units.yUnit}).`,
    ],
  };
}

function parseTsvWords(tsv: string): OcrWord[] {
  return tsv.split(/\r?\n/).slice(1).flatMap((line) => {
    const columns = line.split("\t");
    if (columns.length < 12 || columns[0] !== "5") return [];
    const [left, top, width, height, confidence] = columns.slice(6, 11).map(Number);
    const text = columns.slice(11).join("\t").trim();
    if (!text || ![left, top, width, height, confidence].every(Number.isFinite) || confidence < 12) return [];
    return [{ text, confidence, left, top, width, height }];
  });
}

function collectXTicks(words: OcrWord[], box: AfmPlotBox, width: number, height: number): AxisTick[] {
  const tolerance = Math.max(18, height * 0.09);
  return deduplicateTicks(words.flatMap((word) => {
    const value = parseTickNumber(word.text);
    const x = word.left + word.width / 2;
    const y = word.top + word.height / 2;
    if (value === null || x < box.left - width * 0.025 || x > box.right + width * 0.025) return [];
    if (y < box.bottom - height * 0.025 || y > box.bottom + tolerance) return [];
    return [{ value, position: x, confidence: word.confidence }];
  }), Math.max(4, width * 0.012));
}

function collectYTicks(words: OcrWord[], box: AfmPlotBox, width: number, height: number): AxisTick[] {
  const tolerance = Math.max(18, width * 0.1);
  return deduplicateTicks(words.flatMap((word) => {
    const value = parseTickNumber(word.text);
    const x2 = word.left + word.width;
    const y = word.top + word.height / 2;
    if (value === null || y < box.top - height * 0.025 || y > box.bottom + height * 0.025) return [];
    if (x2 < box.left - tolerance || x2 > box.left + width * 0.025) return [];
    return [{ value, position: y, confidence: word.confidence }];
  }), Math.max(4, height * 0.012));
}

function deduplicateTicks(ticks: AxisTick[], positionTolerance: number) {
  const kept: AxisTick[] = [];
  for (const tick of [...ticks].sort((a, b) => b.confidence - a.confidence)) {
    if (kept.some((item) => Math.abs(item.position - tick.position) <= positionTolerance)) continue;
    kept.push(tick);
  }
  return kept.sort((a, b) => a.position - b.position);
}

function fitAxisTicks(ticks: AxisTick[], axisStart: number, axisEnd: number): { start: number; end: number } | null {
  if (ticks.length < 2) return null;
  let best: { score: number; start: number; end: number } | null = null;
  for (let first = 0; first < ticks.length - 1; first += 1) {
    for (let last = first + 1; last < ticks.length; last += 1) {
      const a = ticks[first];
      const b = ticks[last];
      const positionSpan = b.position - a.position;
      const valueSpan = b.value - a.value;
      if (Math.abs(positionSpan) < 12 || valueSpan === 0) continue;
      const slope = valueSpan / positionSpan;
      const inliers = ticks.filter((tick) => {
        const predicted = a.value + (tick.position - a.position) * slope;
        const tolerance = Math.max(0.08, Math.abs(valueSpan) * 0.035);
        return Math.abs(predicted - tick.value) <= tolerance;
      });
      if (inliers.length < 2) continue;
      const positionCoverage = (Math.max(...inliers.map((item) => item.position)) - Math.min(...inliers.map((item) => item.position))) /
        Math.max(1, Math.max(...ticks.map((item) => item.position)) - Math.min(...ticks.map((item) => item.position)));
      const score = inliers.length * 2 + positionCoverage + inliers.reduce((sum, item) => sum + item.confidence / 100, 0) * 0.12;
      if (!best || score > best.score) {
        const sorted = [...inliers].sort((left, right) => left.position - right.position);
        const firstInlier = sorted[0];
        const lastInlier = sorted[sorted.length - 1];
        const fittedSlope = (lastInlier.value - firstInlier.value) / (lastInlier.position - firstInlier.position);
        best = {
          score,
          start: firstInlier.value + (axisStart - firstInlier.position) * fittedSlope,
          end: firstInlier.value + (axisEnd - firstInlier.position) * fittedSlope,
        };
      }
    }
  }
  return best ? { start: best.start, end: best.end } : null;
}

function parseTickNumber(value: string): number | null {
  const normalized = value
    .replace(/[−–—]/g, "-")
    .replace(/(?<=^|-)O(?=\d|$)/gi, "0")
    .replace(/,/g, ".")
    .replace(/[^0-9.+-]/g, "");
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isFinite(parsed) && Math.abs(parsed) <= 1e5 ? parsed : null;
}

function extractAxisUnits(text: string) {
  const compact = text.replace(/\s+/g, " ");
  const x = compact.match(/((?:apparent\s+)?(?:separation|distance)|\bs)\s*[\[(]\s*(nm|Å|angstrom|µm|um)\s*[\])]/i);
  // F/R is a different physical quantity. Never silently label a normalized
  // force axis in mN/m as an absolute force in nN.
  const normalized = compact.match(/((?:normal(?:i[sz]ed)?\s+)?force\s*\/\s*radius|\bF\s*\/\s*R)\s*[\[(]\s*(mN|N)\s*(?:\/\s*m|m\s*(?:[-−]?\s*1|⁻¹))\s*[\])]/i);
  const y = compact.match(/((?:normal\s+)?force|\bF)\s*[\[(]\s*(pN|nN|µN|uN|mN|N)\s*[\])]/i);
  return {
    xLabel: x?.[1] ?? null,
    yLabel: normalized ? "force / radius" : y?.[1] ?? null,
    xUnit: x ? normalizeUnit(x[2]) : null,
    yUnit: normalized ? `${normalized[2]}/m` : y ? normalizeUnit(y[2]) : null,
  };
}

function normalizeUnit(value: string) {
  return value.replace(/^u/i, "µ").replace(/^angstrom$/i, "Å");
}

function round(value: number, digits: number) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
