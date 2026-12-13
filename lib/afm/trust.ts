/** Library acceptance is separate from metadata coverage or extraction scores. */
export interface AfmCurveTrust {
  status: "trusted" | "unconfirmed";
  basis: "user-confirmed";
  confirmedAt: string;
  confirmedBy: string;
  note: string;
}

export interface AfmTrustDecision extends AfmCurveTrust {
  curveId: string;
  coordinateFingerprint: string;
}

interface TrustableCurve {
  id: string;
  xUnit: string;
  yUnit: string;
  points: ReadonlyArray<readonly [number, number]>;
  segmentStarts?: readonly number[];
  source: { doi: string | null; figure?: { label: string; pdfPage: number } | null };
}

/** Portable change detector, not a cryptographic signature or accuracy score. */
export function afmTrustFingerprint(curve: TrustableCurve): string {
  const text = JSON.stringify([curve.id, curve.xUnit, curve.yUnit, curve.points, curve.segmentStarts ?? [], curve.source.doi, curve.source.figure?.label ?? null, curve.source.figure?.pdfPage ?? null]);
  let first = 2166136261, second = 5381;
  for (let index = 0; index < text.length; index++) {
    first = Math.imul(first ^ text.charCodeAt(index), 16777619);
    second = Math.imul(second, 33) ^ text.charCodeAt(index);
  }
  return `afm-v1-${(first >>> 0).toString(16).padStart(8, "0")}${(second >>> 0).toString(16).padStart(8, "0")}`;
}

export function resolveAfmCurveTrust(curve: TrustableCurve, decisions: readonly AfmTrustDecision[]): AfmCurveTrust | undefined {
  const decision = decisions.find((item) => item.curveId === curve.id);
  if (!decision || decision.status !== "trusted" || decision.basis !== "user-confirmed" || !Number.isFinite(Date.parse(decision.confirmedAt)) || decision.coordinateFingerprint !== afmTrustFingerprint(curve)) return undefined;
  return { status: decision.status, basis: decision.basis, confirmedAt: decision.confirmedAt, confirmedBy: decision.confirmedBy, note: decision.note };
}
