import assert from "node:assert/strict";
import { afmTrustFingerprint, resolveAfmCurveTrust, type AfmTrustDecision } from "./trust";

const curve = { id: "AFM-TEST", xUnit: "nm", yUnit: "nN", points: [[0, 1], [2, 0]] as [number, number][], segmentStarts: [0], source: { doi: "10.1000/test", figure: { label: "Figure 1", pdfPage: 2 } } };
const decision: AfmTrustDecision = { curveId: curve.id, coordinateFingerprint: afmTrustFingerprint(curve), status: "trusted", basis: "user-confirmed", confirmedAt: "2026-12-02T00:00:00Z", confirmedBy: "project-owner", note: "Accepted for library use." };
assert.equal(resolveAfmCurveTrust(curve, [decision])?.status, "trusted");
assert.equal(resolveAfmCurveTrust(curve, [])?.status, undefined);
assert.equal(resolveAfmCurveTrust({ ...curve, points: [[0, 9], [2, 0]] }, [decision]), undefined);
assert.equal(resolveAfmCurveTrust({ ...curve, yUnit: "mN/m" }, [decision]), undefined);
assert.equal(resolveAfmCurveTrust({ ...curve, id: "NEW-FUTURE-UPLOAD" }, [decision]), undefined);
assert.equal(resolveAfmCurveTrust({ ...curve, segmentStarts: [0, 1] }, [decision]), undefined);
assert.equal(resolveAfmCurveTrust(curve, [{ ...decision, confirmedAt: "invalid" }]), undefined);
console.log("AFM owner-confirmed library trust is independent and bound to existing data");
