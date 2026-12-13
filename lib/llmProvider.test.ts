import assert from "node:assert/strict";
import { getOpenAICompatibleConfig, readToolCompletion } from "./llmProvider";

assert.deepEqual(getOpenAICompatibleConfig({ KIMI_API_KEY: "test-kimi" }), { apiKey: "test-kimi", baseURL: "https://api.moonshot.cn/v1" });
assert.deepEqual(getOpenAICompatibleConfig({ MOONSHOT_API_KEY: "test-moonshot" }), { apiKey: "test-moonshot", baseURL: "https://api.moonshot.cn/v1" });
assert.deepEqual(getOpenAICompatibleConfig({ OPENAI_API_KEY: "test-openai", OPENAI_BASE_URL: "https://relay.test/v1/", KIMI_API_KEY: "test-kimi" }), { apiKey: "test-openai", baseURL: "https://relay.test/v1" });
assert.equal(getOpenAICompatibleConfig({ OPENAI_API_KEY: " " }), null);

async function main() {
  const first = JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '{"panels":' } }] } }] });
  const last = JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '[]}' } }] }, finish_reason: "tool_calls" }] });
  assert.deepEqual(await readToolCompletion(new Response(`data: ${first}\ndata: ${last}`)), { args: '{"panels":[]}', finishReason: "tool_calls" });
  assert.deepEqual(await readToolCompletion(Response.json({ choices: [{ message: { tool_calls: [{ function: { arguments: '{"panels":[]}' } }] }, finish_reason: "tool_calls" }] })), { args: '{"panels":[]}', finishReason: "tool_calls" });
  console.log("Shared extraction provider and completion tests passed");
}
void main();
