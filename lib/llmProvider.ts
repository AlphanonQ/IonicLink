/** Shared provider resolution for text extraction and figure analysis. */
export interface OpenAICompatibleConfig { apiKey: string; baseURL: string }

export function getOpenAICompatibleConfig(env: Readonly<Record<string, string | undefined>> = process.env): OpenAICompatibleConfig | null {
  const apiKey = (env.OPENAI_API_KEY || env.openai_api_key)?.trim();
  const baseURL = (env.OPENAI_BASE_URL || env.openai_base_url)?.trim();
  if (apiKey && baseURL) return { apiKey, baseURL: baseURL.replace(/\/+$/, "") };
  const kimiKey = (env.KIMI_API_KEY || env.MOONSHOT_API_KEY)?.trim();
  return kimiKey ? { apiKey: kimiKey, baseURL: "https://api.moonshot.cn/v1" } : null;
}

export function isKimiK3Model(model: string): boolean {
  return model.toLowerCase().startsWith("kimi-k3");
}

/** Parse tool arguments from JSON or SSE, including a final line without a newline. */
export async function readToolCompletion(response: Response): Promise<{ args: string; finishReason: string | null }> {
  const reader = response.body?.getReader();
  if (!reader) return { args: "", finishReason: null };
  const decoder = new TextDecoder();
  let buffer = "", raw = "", args = "", content = "";
  let finishReason: string | null = null;
  let sawSse = false;
  function consume(line: string) {
    if (!line.trim().startsWith("data:")) return;
    sawSse = true;
    const payload = line.trim().slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    try {
      const choice = JSON.parse(payload).choices?.[0];
      const piece = choice?.delta?.tool_calls?.[0]?.function?.arguments;
      if (typeof piece === "string") args += piece;
      if (typeof choice?.delta?.content === "string") content += choice.delta.content;
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    } catch { /* An incomplete result is rejected by the caller's JSON validation. */ }
  }
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      consume(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  }
  const tail = decoder.decode();
  raw += tail;
  consume(buffer + tail);
  if (!sawSse && raw.trim()) {
    try {
      const choice = JSON.parse(raw).choices?.[0];
      return { args: choice?.message?.tool_calls?.[0]?.function?.arguments || choice?.message?.content || "", finishReason: choice?.finish_reason ?? null };
    } catch { return { args: "", finishReason: null }; }
  }
  return { args: args || content, finishReason };
}
