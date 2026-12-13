import { NextRequest, NextResponse } from "next/server";
import { requireAppApiSession } from "@/lib/auth.server";
import { digitizeAfmUpload } from "@/lib/afm/digitizeUpload.server";
import { afmPublicFailureDiagnostics } from "@/lib/afm/extractionDiagnostics";

export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(request: NextRequest) {
  const access = await requireAppApiSession(request);
  if (!access.ok) return access.response;
  try {
    const form = await request.formData();
    return NextResponse.json(await digitizeAfmUpload(form.get("file") as File));
  } catch (error) {
    const status = error && typeof error === "object" && "status" in error ? Number(error.status) : 500;
    const safeStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    const message = safeStatus < 500 && error instanceof Error ? error.message : "AFM curve recognition failed. Please retry the file or upload the figure image separately.";
    return NextResponse.json({ error: message, ...(afmPublicFailureDiagnostics(error) ?? {}) }, { status: safeStatus });
  }
}
