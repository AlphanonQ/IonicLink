import assert from "node:assert/strict";
import { analyseWithVision, composeFigureBox } from "./figureVision.server";

assert.deepEqual(
  composeFigureBox(
    { x: 0.1, y: 0.2, w: 0.8, h: 0.6 },
    { x: 0.5, y: 0, w: 0.5, h: 0.5 },
  ),
  { x: 0.5, y: 0.2, w: 0.4, h: 0.3 },
);

async function main() {
  const vars = ["KIMI_API_KEY", "MOONSHOT_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "openai_api_key", "openai_base_url", "FIGURE_ANALYSIS_MODEL", "EXTRACT_MODEL"];
  const previous = vars.map((name) => [name, process.env[name]] as const);
  const fetchBefore = globalThis.fetch;
  try {
    vars.forEach((name) => delete process.env[name]);
    process.env.KIMI_API_KEY = "figure-test-only";
    process.env.EXTRACT_MODEL = "kimi-k3";
    let requests = 0;
    globalThis.fetch = async (url, options) => {
      requests += 1;
      assert.equal(String(url), "https://api.moonshot.cn/v1/chat/completions");
      const body = JSON.parse(String(options?.body));
      assert.equal(body.model, "kimi-k3");
      assert.equal(body.tool_choice, "required");
      assert.equal(body.stream, true);
      assert.ok(body.max_completion_tokens > 5000);
      assert.equal("temperature" in body, false);
      assert.ok(body.messages[0].content.some((item: { type: string }) => item.type === "image_url"));
      const payload = { panels: [{ label: "MAIN", box: { x: 0, y: 0, w: 1, h: 1 }, xAxis: "Potential (V)", yAxis: "Current (mA)" }] };
      const sse = { choices: [{ finish_reason: "tool_calls", delta: { tool_calls: [{ function: { arguments: JSON.stringify(payload) } }] } }] };
      return new Response(`data: ${JSON.stringify(sse)}\n\ndata: [DONE]\n`, { headers: { "Content-Type": "text/event-stream" } });
    };
    const result = await analyseWithVision(new Uint8Array([1, 2, 3]), { figure: "Fig. 3", curveType: "CV" }, ["[EMIM][FSI]"]);
    assert.equal(requests, 1);
    assert.equal(result.panels[0]?.xAxis, "Potential (V)");
  } finally {
    globalThis.fetch = fetchBefore;
    previous.forEach(([key, value]) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  }
  console.log("Conductivity figure-vision helper and Kimi-only provider tests passed");
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
