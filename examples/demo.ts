/**
 * Demo: record a fake agent run, replay it with frozen tools in "CI",
 * then show what happens when the prompt drifts.
 * Run: npm run demo
 */
import { FlightRecorder, ReplayMissError, diffMarkdown, diffTraces, wrapMcpClient } from "../src/index.js";

// A fake MCP client + fake LLM stand in for real services.
const mcp = {
  async listTools() { return { tools: [{ name: "search" }, { name: "write_file" }] }; },
  async callTool(req: { name: string; arguments: { q?: string } }) {
    if (req.name === "search") return { hits: [`result for ${req.arguments.q}`] };
    return { ok: true };
  },
};
async function fakeLlm(prompt: string) {
  return { model: "demo-1", text: `plan for: ${prompt}`, usage: { prompt_tokens: 10, completion_tokens: 5 } };
}

async function runAgent(recorder: FlightRecorder, prompt: string) {
  const client = wrapMcpClient(recorder, mcp);
  await client.listTools();
  const plan = await recorder.llm({ model: "demo-1", messages: [{ role: "user", content: prompt }] },
    () => fakeLlm(prompt));
  const hits = await client.callTool({ name: "search", arguments: { q: prompt } });
  return { plan, hits };
}

// 1. Record once (live).
const rec = new FlightRecorder({ mode: "record", traceId: "demo-baseline" });
await runAgent(rec, "weather in Tokyo");
const baseline = rec.trace();
console.log(`recorded ${baseline.events.length} events, toolSchemasHash=${baseline.header.toolSchemasHash?.slice(0, 12)}…`);

// 2. CI replay: frozen tools + strict LLM — zero API cost, identical trajectory.
const replay = new FlightRecorder({ mode: "strict-replay", baseline, traceId: "demo-replay" });
await runAgent(replay, "weather in Tokyo");
console.log(diffMarkdown(diffTraces(baseline, replay.trace())));

// 3. Prompt drift: the changed request misses the cassette and fails closed.
const drifted = new FlightRecorder({ mode: "frozen-tools", baseline, traceId: "demo-drift" });
try {
  await runAgent(drifted, "weather in Osaka");
  console.log("unexpected: drifted run succeeded");
} catch (err) {
  if (err instanceof ReplayMissError) console.log(`drift caught, fail-closed:\n  ${err.message}`);
  else throw err;
}
