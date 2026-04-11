/* eslint-disable no-console */
//
// Chapter 02 · ReAct 的天花板
//
// 把 chapter 01 的同一个 ReAct agent 原样搬过来（只是给它配了 4096 tokens 的预算），
// 喂一个真正"长"的任务，看它怎么散架。这就是后面 4 个 pillar 一一登场的动机。
//
// 跑法（在 repo 根目录）：
//   node Learning/02-react-fails-on-deep-tasks/react-fails-on-deep-tasks.ts

import "dotenv/config";
import {
  StateGraph,
  MessagesZodState,
  START,
  END,
} from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatAnthropic } from "@langchain/anthropic";
import { TavilySearch } from "@langchain/tavily";
import type { AIMessage } from "@langchain/core/messages";
import { z } from "zod";

// ─── ① 工具 ───
const search = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});
const tools = [search];

// ─── ② 模型 ───
// 这一章特意把 maxTokens 从 chapter 01 的 2048 提升到 4096，
// 让"散架"是因为模型自身的局限（缺 plan、缺 memory、缺分工），
// 而不是单纯因为 token 不够。
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined }, // ← 见 chapter 01 的解释
}).bindTools(tools);

// ─── ③ State ───
type State = z.infer<typeof MessagesZodState>;

// ─── ④ agent 节点 ───
async function agentNode(state: State) {
  const response = await model.invoke(state.messages);
  return { messages: [response] };
}

// ─── ⑤ 路由 ───
function shouldContinue(state: State): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

// ─── ⑥ tools 节点 ───
const toolsNode = new ToolNode(tools);

// ─── ⑦ 组装 graph ───
const graph = new StateGraph(MessagesZodState)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();

// ─── ⑧ 一个真正"长"的任务 ───
// 5 个 framework × 5 个维度 = 25 个事实点
// + 3 段针对不同用户的推荐
// + 每个 claim 都要带 URL
//
// 这种任务对 vanilla ReAct 是地狱模式：
// - 没有计划工具 → agent 不知道按什么顺序覆盖
// - 没有 memory → 每次 search 结果都堆进 messages，越往后越乱
// - 没有 sub-agent → 5 个 framework 的搜索结果挤在同一个上下文窗
// - 没有详细 prompt → 模型默认只想"交差"，而不是"做到极致"
const LONG_TASK = `Research and compare 5 popular open-source AI agent frameworks released or actively maintained in 2025: LangGraph, AutoGen, CrewAI, OpenAI Agents SDK, and Anthropic Claude Agent SDK.

For EACH framework, cover all five of these dimensions:
1. Primary language(s) and runtime
2. Core design philosophy
3. Typical use case
4. Key strengths
5. Notable limitations

Then write a concrete recommendation paragraph for EACH of these three user types:
(a) an academic research team
(b) an early-stage SaaS startup
(c) a Fortune 500 enterprise

Provide a URL citation for every factual claim. Be thorough.`;

// ─── ⑨ 跑 ───
async function main() {
  const startTime = Date.now();
  const result = await graph.invoke(
    { messages: [{ role: "user", content: LONG_TASK }] },
    { recursionLimit: 50 },
  );
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  // ─── ⑩ 让失败有数据可看：结构性自检 ───
  const aiMessages = result.messages.filter((m) => m.getType() === "ai");
  const totalToolCalls = aiMessages.reduce(
    (sum, m) => sum + ((m as AIMessage).tool_calls?.length ?? 0),
    0,
  );
  const finalMsg = result.messages.at(-1);
  const finalText = (
    typeof finalMsg?.content === "string"
      ? finalMsg.content
      : JSON.stringify(finalMsg?.content)
  ).toLowerCase();

  const frameworks = [
    "langgraph",
    "autogen",
    "crewai",
    "openai agents",
    "claude agent",
  ];
  const dimensions: Array<{ label: string; keywords: string[] }> = [
    { label: "language/runtime", keywords: ["python", "typescript", "javascript", "language"] },
    { label: "design philosophy", keywords: ["philosophy", "architecture", "graph", "stateful"] },
    { label: "use case", keywords: ["use case", "use-case", "typical use", "scenario"] },
    { label: "strengths", keywords: ["strength", "advantage", "pros"] },
    { label: "limitations", keywords: ["limitation", "weakness", "drawback", "cons"] },
  ];
  const userTypes = [
    { label: "academic research", keywords: ["research", "academic"] },
    { label: "saas startup", keywords: ["startup", "saas"] },
    { label: "fortune 500", keywords: ["enterprise", "fortune"] },
  ];

  console.log("\n========== 执行统计 ==========");
  console.log(`总耗时:        ${elapsedSec}s`);
  console.log(`总消息数:      ${result.messages.length}`);
  console.log(`AI 消息数:     ${aiMessages.length}`);
  console.log(`工具调用总数:  ${totalToolCalls}`);
  console.log(`最终回答字符: ${finalText.length}`);

  console.log("\n========== framework 覆盖 ==========");
  for (const f of frameworks) {
    const occurrences = (finalText.match(new RegExp(f, "g")) || []).length;
    console.log(`  ${f.padEnd(20)} 出现 ${occurrences} 次`);
  }

  console.log("\n========== 维度覆盖 ==========");
  for (const dim of dimensions) {
    const found = dim.keywords.some((kw) => finalText.includes(kw));
    console.log(`  ${dim.label.padEnd(20)} ${found ? "OK" : "MISSING"}`);
  }

  console.log("\n========== 用户推荐覆盖 ==========");
  for (const ut of userTypes) {
    const found = ut.keywords.some((kw) => finalText.includes(kw));
    console.log(`  ${ut.label.padEnd(20)} ${found ? "OK" : "MISSING"}`);
  }

  const urlCount = (finalText.match(/https?:\/\//g) || []).length;
  console.log("\n========== citation ==========");
  console.log(`  URL 数量: ${urlCount}`);

  console.log("\n========== 工具调用顺序（query 列表）==========");
  for (const m of aiMessages) {
    const tcs = (m as AIMessage).tool_calls;
    if (tcs && tcs.length > 0) {
      for (const tc of tcs) {
        console.log(`  - ${JSON.stringify(tc.args)}`);
      }
    }
  }

  console.log("\n========== 最终回答（前 1500 字符）==========");
  const finalRaw =
    typeof finalMsg?.content === "string"
      ? finalMsg.content
      : JSON.stringify(finalMsg?.content);
  console.log(finalRaw.slice(0, 1500));
  if (finalRaw.length > 1500) {
    console.log(`\n  ... [还有 ${finalRaw.length - 1500} 字符没显示]`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
