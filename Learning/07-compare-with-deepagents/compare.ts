/* eslint-disable no-console */
//
// Chapter 07 · 用 deepagentsjs 的 createDeepAgent() 跑同一个任务
//
// 对照 ch06 手动搭建的版本：createDeepAgent 把 state schema、内置工具、prompt、
// sub-agent 全部打包好了——你只需要传入自己的工具、instructions 和 subagents。
//
// 跑法：
//   node Learning/07-compare-with-deepagents/compare.ts

import "dotenv/config";
import { createDeepAgent, type SubAgent } from "../../src/index.js";
import { ChatAnthropic } from "@langchain/anthropic";
import { TavilySearch } from "@langchain/tavily";
import { tool } from "@langchain/core/tools";
import { z } from "zod";

// ─── 1. 用户工具：和 ch03-06 相同的 Tavily search ───
const tavily = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});

const search = tool(
  async (input: { query: string }) => await tavily.invoke({ query: input.query }),
  {
    name: "search_web",
    description: "Search the web. ONE focused query per call.",
    schema: z.object({
      query: z.string().describe("Focused search query"),
    }),
  },
);

// ─── 2. Sub-agent 定义（和 ch06 的 researchSubAgent 等价）───
const researchSubAgent: SubAgent = {
  name: "research-agent",
  description:
    "Delegates deep research on a single framework. Give it ONE framework with specific dimensions.",
  prompt: `You are a focused research agent. Research the given topic using search_web,
then write complete detailed findings to a .md file using write_file.
Cover all requested dimensions. Use full prose. Cite every claim with a URL.
Your final message should be a 2-3 sentence summary.`,
  tools: ["search_web", "write_file", "read_file", "ls"],
};

// ─── 3. 模型 ───
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined },
});

// ─── 4. 一行创建 deep agent ───
//
// 对比 ch06 里 350 行手动搭建的版本：
//   - createDeepAgent 内部做的事情和我们在 ch01-06 一步步搭建的完全一样
//   - 它把 write_todos, ls, read_file, write_file, edit_file 作为内置工具
//   - 它用 createReactAgent 作为底座
//   - 它用 createTaskTool 把 subagents 编译成 task 工具
//   - 它把 instructions 和 BASE_PROMPT 拼成一个 messageModifier
const agent = createDeepAgent({
  tools: [search],
  model,
  subagents: [researchSubAgent],
  instructions: `You are a research coordinator. Delegate research to sub-agents, then write recommendations yourself.
For each framework, call task with subagent_type="research-agent".
Launch all task calls in parallel when possible.
After all research is done, write recommendations.md.
Your final user-facing message should be a SHORT index of files created.`,
}).withConfig({ recursionLimit: 150 });

// ─── 5. 跑同一个任务 ───
async function main() {
  const startTime = Date.now();
  const result = await agent.invoke({
    messages: [
      {
        role: "user",
        content: `Research and compare 5 popular open-source AI agent frameworks (2025): LangGraph, AutoGen, CrewAI, OpenAI Agents SDK, and Anthropic Claude Agent SDK. For EACH, cover: language/runtime, design philosophy, use case, strengths, limitations. Then write recommendations for academic teams, SaaS startups, and Fortune 500 enterprises. Cite URLs.`,
      },
    ],
  });
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  console.log(`\n总耗时: ${elapsedSec}s`);
  console.log(`总消息数: ${result.messages.length}`);

  const files = result.files || {};
  console.log("\n=== state.files ===");
  let total = 0;
  for (const [name, content] of Object.entries(files)) {
    console.log(`  ${name.padEnd(35)} ${(content as string).length.toString().padStart(6)} chars`);
    total += (content as string).length;
  }
  console.log(`  ${"TOTAL".padEnd(35)} ${total.toString().padStart(6)} chars`);

  console.log("\n=== state.todos ===");
  for (const todo of result.todos || []) {
    const m = todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[~]" : "[ ]";
    console.log(`  ${m} ${todo.content}`);
  }

  const finalMsg = result.messages.at(-1);
  const finalText = typeof finalMsg?.content === "string" ? finalMsg.content : JSON.stringify(finalMsg?.content);
  console.log(`\n=== 最终 message (${finalText.length} chars) ===`);
  console.log(finalText.slice(0, 500));
  if (finalText.length > 500) console.log(`  ... [还有 ${finalText.length - 500} 字符]`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
