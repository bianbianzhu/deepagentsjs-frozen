/* eslint-disable no-console */
//
// Chapter 03 · Pillar 1: 详细的 Prompt + Tool Description
//
// 跟 chapter 02 完全一样的 graph、完全一样的工具、完全一样的任务。
// 只改两件事：
//   (1) 给 agent 一个详细的 SYSTEM PROMPT
//   (2) 把 search 工具用 tool(...) 包一层，给它一个详细的 DESCRIPTION
//
// 看同样的任务，输出形态会有多大变化。
//
// 跑法（在 repo 根目录）：
//   node Learning/03-pillar1-prompts/pillar1-prompts.ts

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
import { tool } from "@langchain/core/tools";
import { SystemMessage, type AIMessage } from "@langchain/core/messages";
import { z } from "zod";

// ─── ① 升级 #1：给 agent 一份详细的 SYSTEM PROMPT ───
//
// 对照 chapter 02：那里没有 system prompt，model 完全靠 user message 自己理解。
// 这里我们写一份长 prompt，明确告诉 agent：
//   - 它是谁
//   - 长任务怎么处理（先列计划，逐项推进，定期 self-check）
//   - 输出标准（每个 framework 同等深度，不允许敷衍后面的）
//   - 怎么用工具
//   - 怎么引用
//
// 注意这种长 prompt 是 deep agents 库（src/prompts.ts）和 Claude Code 的核心套路：
// 长且具体，几乎是一份"行为手册"。
const SYSTEM_PROMPT = `You are an expert technical research assistant who produces deep, evenly-distributed research reports.

# Your operating principles

When given a research task with multiple subjects (frameworks, products, papers, etc.) and multiple dimensions (features, comparisons, etc.), you MUST follow this protocol:

## 1. Plan first
Before calling any tool, write out (in your text response) an explicit plan listing:
- the N subjects you'll cover
- the M dimensions you'll cover for each
- the search queries you intend to run

## 2. Equal depth across all subjects
This is the most important rule. If you cover Subject A in 4 paragraphs with 6 citations, you MUST cover every other subject with similar depth. Do NOT let later subjects degrade into 1-2 sentence stubs. If you find yourself running out of space or attention, that is a signal to STOP padding earlier sections, not to skimp on later ones.

## 3. Search strategy
- One focused query per call. Do not write omnibus queries like "X vs Y vs Z comparison features limitations".
- Search by (subject, dimension) pair. For 5 subjects × 5 dimensions, plan for ~15-25 focused searches.
- After each batch of searches, briefly self-audit: "have I covered Subject K with the same depth as Subject 1? If not, queue more searches for K."

## 4. Citations
- Every factual claim needs a URL inline.
- If you cannot find a source for a claim, say "no source found" rather than fabricate.
- Citations should be REAL URLs returned by your search tool, not invented.

## 5. Output structure
Use this exact markdown structure:

\`\`\`
# <Report Title>

## Subject 1: <Name>
### Dimension 1
<2-3 paragraphs with inline citations>
### Dimension 2
...

## Subject 2: <Name>
... (same depth)

## Recommendations
### For <user type 1>
<2-3 sentences>
### For <user type 2>
...
\`\`\`

## 6. Self-check before finishing
Before producing your final answer, audit your draft:
- Did every subject get equal coverage? (count paragraphs per subject)
- Did every dimension get covered for every subject? (build a checklist)
- Are all citations real URLs from search results?
If anything fails the audit, do MORE searches before finalizing.

# Tools available

You have one tool: \`search_web\`. Use it. Do not try to answer from memory — your knowledge cutoff predates the topics you're researching.`;

// ─── ② 升级 #2：给 search 工具一个详细的 DESCRIPTION ───
//
// 对照 chapter 02：那里我们直接用 TavilySearch 自带的描述（很短，类似"Search the web"）。
// 这里用 tool(...) 包一层，给它一个长 description，告诉模型：
//   - 什么时候用
//   - 怎么写好 query
//   - 一次只查一件事
//
// 这是 Claude Code / Cline / Cursor 等 agent 的常见做法：
// 工具 description 不只是"这个工具叫什么"，而是"什么时候用、怎么用"的迷你 manual。
const tavily = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});

const SEARCH_DESCRIPTION = `Search the web for up-to-date factual information.

USE THIS TOOL WHEN:
- You need a fact you don't know
- You need a citation URL
- You need to verify a claim

DO NOT USE WHEN:
- You already have the information from a previous tool result
- The user is asking your opinion (use your own reasoning)

HOW TO WRITE GOOD QUERIES:
- ONE focused question per call. Bad: "LangGraph features limitations community". Good: "LangGraph design philosophy stateful graph"
- Include the subject name explicitly. Bad: "design philosophy". Good: "AutoGen design philosophy"
- Prefer recent terms (2024, 2025) when looking for current state
- If a query returns nothing useful, REWRITE it differently — don't just give up

OUTPUT:
The tool returns up to 3 search results with title, URL, and content snippet. Use the URLs as your citations.`;

const search = tool(
  async (input: { query: string }) => {
    return await tavily.invoke({ query: input.query });
  },
  {
    name: "search_web",
    description: SEARCH_DESCRIPTION,
    schema: z.object({
      query: z
        .string()
        .describe("A focused search query about ONE subject and ONE aspect."),
    }),
  },
);

const tools = [search];

// ─── ③ 模型 ───
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined },
}).bindTools(tools);

// ─── ④ State ───
type State = z.infer<typeof MessagesZodState>;

// ─── ⑤ agent 节点（这一行是关键改动）───
//
// 比 chapter 01/02 多一行：每次调 LLM 都把 SystemMessage 注入到 messages 最前面。
// 我们故意 *不* 把 SystemMessage 存进 state.messages —— 它每次重新拼一遍即可，
// 因为 system prompt 是"不变的"指令，没必要污染 message history。
async function agentNode(state: State) {
  const response = await model.invoke([
    new SystemMessage(SYSTEM_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] };
}

// ─── ⑥ 路由 ───
function shouldContinue(state: State): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

// ─── ⑦ tools 节点 ───
const toolsNode = new ToolNode(tools);

// ─── ⑧ 组装 graph（和 chapter 01/02 一字不差）───
const graph = new StateGraph(MessagesZodState)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();

// ─── ⑨ 跟 chapter 02 同一个任务 ───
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

// ─── ⑩ 跑 + 同样的结构性自检（方便和 ch02 对比）───
async function main() {
  const startTime = Date.now();
  const result = await graph.invoke(
    { messages: [{ role: "user", content: LONG_TASK }] },
    { recursionLimit: 50 },
  );
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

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

  console.log("\n========== 执行统计 ==========");
  console.log(`总耗时:        ${elapsedSec}s`);
  console.log(`总消息数:      ${result.messages.length}`);
  console.log(`AI 消息数:     ${aiMessages.length}`);
  console.log(`工具调用总数:  ${totalToolCalls}`);
  console.log(`最终回答字符: ${finalText.length}`);

  console.log("\n========== framework 覆盖（注意均匀度！）==========");
  for (const f of frameworks) {
    const occurrences = (finalText.match(new RegExp(f, "g")) || []).length;
    console.log(`  ${f.padEnd(20)} 出现 ${occurrences} 次`);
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
