import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { createTestAppSession } from "../../../../lib/auth.test-helpers";
import { getJob, listRecords } from "../../../../lib/db";
import { isDraining } from "../../../../lib/jobs";
import type { ConductivityRecord } from "../../../../lib/conductivity/schema";
import { POST } from "./route";

async function main() {
  const paperPath = "data/conductivity/sources/fc40fc37-fa50-47c4-b04e-b4843a977086/source.pdf";
  if (!existsSync(paperPath)) {
    console.log("Local conductivity PDF absent: optional batch-upload integration skipped");
    return;
  }
  assert.ok(process.env.IONICLINK_DATA_DIR, "the batch test requires the test runner's isolated data directory");
  const { cookie } = await createTestAppSession();
  const saved = globalThis.fetch;
  process.env.OPENAI_API_KEY = "conductivity-unit-test-only";
  process.env.OPENAI_BASE_URL = "https://conductivity-test.invalid/v1";
  process.env.EXTRACT_MODEL = "unit-test-text-model";
  process.env.EXTRACT_VISION_MODE = "off";
  process.env.CONDUCTIVITY_FIGURE_VISION = "off";
  let providerCalls = 0;
  globalThis.fetch = async (url) => {
    assert.equal(String(url), "https://conductivity-test.invalid/v1/chat/completions", "never call a real provider");
    providerCalls += 1;
    // The provider omits most of Table 1 and all of Table 2. The real case
    // uses a local source and the real uploader, parser, queue and DB writes.
    const records = [{ paper: { title: "Han et al. — scheduled test" }, cation: "[N2.3(1O2)]", anion: "[FSI]", temperature: "298.15 K", surface: "bulk liquid", conductivity: "0.189 S/m" }];
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { tool_calls: [{ function: { arguments: JSON.stringify({ records }) } }] } }] });
  };
  try {
    const form = new FormData();
    form.append("files", new File([readFileSync(paperPath)], "han-2010-source-audit.pdf", { type: "application/pdf" }));
    const response = await POST(new NextRequest("http://localhost/api/conductivity/batch", {
      method: "POST", headers: { cookie, origin: "http://localhost" }, body: form,
    }), { params: { domain: "conductivity" } });
    assert.equal(response.status, 200);
    const { jobs } = await response.json() as { jobs: Array<{ id: string }> };
    assert.equal(jobs.length, 1);
    const deadline = Date.now() + 15000;
    while (isDraining("conductivity") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    const job = getJob("conductivity", jobs[0].id);
    assert.equal(job?.status, "committed", job?.error ?? "uploaded results reached review");
    assert.equal(providerCalls, 1, "exactly one controlled extraction request");
    const review = listRecords("conductivity", { status: "review" }) as ConductivityRecord[];
    assert.equal(review.length, 18);
    assert.equal(review.filter((r) => r.extraction?.source === "source-evidence").length, 17);
    const model = review.find((r) => r.extraction?.source === "openai-compatible");
    assert.equal(model?.extended.viscosity?.raw, "99 cP", "fill a missing measurement only on a matched source row");
    assert.equal(model?.core.conductivity?.raw, "0.189 S/m", "do not replace a matching model measurement");
    const mixtures = review.filter((r) => /LiFSI/i.test(r.extended.concentration ?? ""));
    assert.equal(mixtures.length, 2);
    assert.deepEqual(mixtures.map((r) => r.core.conductivity?.raw).sort(), ["0.15 mS/cm", "0.24 mS/cm"]);
    assert.ok(mixtures.every((r) => !r.extended.viscosity && r.core.temperature?.std === 298.15 && r.provenance?.conductivity?.page === 4));
    assert.ok(mixtures.every((r) => r.flexible.some((item) => item.key === "Lithium concentration")));
    assert.equal(listRecords("conductivity", { status: "official" }).length, 0, "no result is automatically approved");
    console.log("Conductivity actual PDF batch upload passed with a controlled model response: 18 review rows, no official writes");
  } finally {
    globalThis.fetch = saved;
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
