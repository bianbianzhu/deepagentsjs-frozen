/* eslint-disable no-console */
//
// Chapter 01 · 从零开始：用 LangGraph Graph API 手写一个 ReAct loop
//
// 不使用 deepagents 库，也不使用 LangGraph 的 createReactAgent prebuilt。
// 只用最原始的 StateGraph + ToolNode + bindTools 把 "LLM 在 loop 里调工具" 拼出来。
//
// 跑法（在 repo 根目录下）：
//   npx tsx examples/learning/01-react-from-scratch.ts
//
// 需要环境变量：
//   ANTHROPIC_API_KEY
//   TAVILY_API_KEY

import "dotenv/config";
import { StateGraph, MessagesZodState, START, END } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatAnthropic } from "@langchain/anthropic";
import { TavilySearch } from "@langchain/tavily";
import type { AIMessage } from "@langchain/core/messages";
import { z } from "zod";

// ─── 1. 工具：Tavily 网络搜索 ─────────────────────────────────────────
// TavilySearch 实现了 LangChain 的 StructuredTool 接口，可直接放进 tools 数组，
// 不需要再用 tool(...) 包装。
const search = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});
const tools = [search];

// ─── 2. 模型：ChatAnthropic + bindTools ──────────────────────────────
// bindTools 把 tools 的 JSON Schema 注入到模型的请求里，
// 让 LLM 能在 response 里返回结构化的 tool_calls。
//
// model 名称从 .env 的 ANTHROPIC_MODEL 读取，
// fallback 是 claude-haiku-4-5-20251001（Haiku 4.5，便宜+快，适合学习/迭代）。
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 2048,
  // 本仓库 pin 在 @langchain/anthropic 0.3.25，这个版本默认 topP=-1 且无条件
  // 把 top_p 发到 Anthropic API，Haiku 4.5+ 会拒收。新版 langchain anthropic 已修复，
  // 但我们这个 frozen repo 不升级，所以保留这个 workaround：
  // invocationKwargs 在 invocationParams() 末尾被 spread，把 top_p 设成 undefined，
  // JSON.stringify 序列化时会自动剔除该字段，等于"不发送"。
  invocationKwargs: {
    top_p: undefined,
  },
}).bindTools(tools);

// ─── 3. State：只有 messages 一个 channel ───────────────────────────
// MessagesZodState 是 langgraph 内置的 Zod schema，
// 它的 messages 字段自带 "append" reducer。
type State = z.infer<typeof MessagesZodState>;

// ─── 4. agent 节点：调一次 LLM ────────────────────────────────────────
// 节点函数契约：
//   input  = 当前完整 state
//   output = partial state（只包含要更新的字段）
async function agentNode(state: State) {
  const response = await model.invoke(state.messages);
  return { messages: [response] };
}

// ─── 5. 路由函数：agent 之后去哪？ ────────────────────────────────────
// 看最新 AIMessage 有没有 tool_calls：有 → 去 tools 节点；没有 → 结束
function shouldContinue(state: State): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

// ─── 6. tools 节点：用 ToolNode 执行 tool_calls ──────────────────────
// ToolNode 自动做：读取 last AIMessage 的 tool_calls → 并行执行 →
// 把结果包成 ToolMessage（带正确的 tool_call_id）→ append 到 messages。
const toolsNode = new ToolNode(tools);

// ─── 7. 组装 graph ────────────────────────────────────────────────────
const graph = new StateGraph(MessagesZodState)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent") // ← 这条让它"循环"起来
  .compile();

// ─── 8. 跑起来 ─────────────────────────────────────────────────────────
async function main() {
  const result = await graph.invoke({
    messages: [
      {
        role: "user",
        content: "What is LangGraph and who built it? Use search if needed.",
      },
    ],
  });

  console.log("\n=== final messages ===\n");
  for (const msg of result.messages) {
    const type = msg.getType();
    const toolCalls = (msg as AIMessage).tool_calls;
    if (toolCalls && toolCalls.length > 0) {
      const summary = toolCalls
        .map((tc) => `${tc.name}(${JSON.stringify(tc.args)})`)
        .join(", ");
      console.log(`[${type}] tool_calls: ${summary}`);
    } else {
      const content =
        typeof msg.content === "string"
          ? msg.content
          : JSON.stringify(msg.content);
      const truncated =
        content.length > 3000 ? content.slice(0, 300) + "..." : content;
      console.log(`[${type}] ${truncated}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
