/* eslint-disable no-console */
//
// Chapter 04 · Pillar 2: Planning Tool (write_todos)
//
// 在 chapter 03 的基础上加一个"规划工具"。这是一个 no-op 的工具——它不"做"任何事，
// 只是把 LLM 给的 todo list 写进 state，让 agent 在下一轮 LLM 调用时重新看到自己的计划。
//
// 这一章是第一次：
//   1. 扩展 state（在 messages 之外加一个 todos channel）
//   2. 写一个返回 Command 对象的工具
//
// 跑法：
//   node Learning/04-pillar2-todos/pillar2-todos.ts

import "dotenv/config";
import "@langchain/langgraph/zod"; // ← 副作用 import：注册 zod 集成
import {
  StateGraph,
  MessagesZodState,
  START,
  END,
  Command,
} from "@langchain/langgraph";
import { withLangGraph } from "@langchain/langgraph/zod";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { ChatAnthropic } from "@langchain/anthropic";
import { TavilySearch } from "@langchain/tavily";
import { tool } from "@langchain/core/tools";
import {
  SystemMessage,
  ToolMessage,
  type AIMessage,
} from "@langchain/core/messages";
import { z } from "zod";

// ─── ① Todo 类型 ───
type TodoStatus = "pending" | "in_progress" | "completed";
interface Todo {
  content: string;
  status: TodoStatus;
}

// ─── ② todoReducer：整张表替换 ───
//
// 注意：这里用"替换"语义而不是"append"。
// 因为 write_todos 工具的设计是"每次重写整个 todo list"——
// 状态变更（pending → in_progress → completed）、增删 item 都通过"重新生成整张快照"来表达。
// 这个设计来自 Claude Code 的 TodoWrite 工具，deepagents 库也是同款。
function todoReducer(
  left: Todo[] | null | undefined,
  right: Todo[] | null | undefined,
): Todo[] {
  if (right != null) return right;
  return left || [];
}

// ─── ③ 第一次扩展 state ───
//
// 之前 chapter 01-03 都用裸的 MessagesZodState（只有 messages 一个 channel）。
// 这一章我们 .extend(...) 加一个新的 todos channel。
// withLangGraph(...) 告诉 langgraph 这个 channel 用我们的 todoReducer 来合并更新。
const State = MessagesZodState.extend({
  todos: withLangGraph(z.custom<Todo[]>(), {
    reducer: {
      schema: z.custom<Todo[]>(),
      fn: todoReducer,
    },
    default: () => [] as Todo[],
  }),
});

type StateType = z.infer<typeof State>;

// ─── ④ write_todos 工具 ───
//
// 三个值得注意的点：
//   1. 它返回一个 Command 对象（而不是普通 string/object）——因为它要更新非 messages channel
//   2. Command.update 同时更新两个 channel：todos（替换）和 messages（append 一条 ToolMessage）
//   3. 工具函数本身不做任何"实际工作"——它纯粹把 LLM 给的 list 写进 state
//
// 这就是 context engineering 的核心：no-op 工具 + 详细 prompt。
// 工具的"功能"完全在 prompt 描述里，模型读到 description 后就知道怎么用，
// 而真正起作用的不是工具本身，而是"agent 在下一轮重新看到自己刚写的计划"。
const WRITE_TODOS_DESCRIPTION = `Use this tool to maintain a structured plan for the current task.

You MUST call this tool whenever you:
- Start working on a multi-step task (immediately, with the full plan)
- Begin a step (mark it in_progress)
- Finish a step (mark it completed)
- Discover new work that wasn't in the original plan

The \`todos\` parameter is a COMPLETE SNAPSHOT of the entire list. To update one item's status, you must rewrite the entire array with that one item changed.

Each todo has:
- content: short string describing the work item
- status: "pending" | "in_progress" | "completed"

Constraints:
- Only ONE item can be "in_progress" at a time
- Mark items as "completed" IMMEDIATELY after finishing them (don't batch completions)
- For a large research task, decompose it into 8-20 specific actionable items
- Each item should be one search OR one writing step

Why this matters:
This todo list is your contract with yourself. The user can see it. You will reread it before each step. If you skip an item, the user will notice. If you find yourself deviating from the plan, update the plan via this tool — don't silently drift.`;

const writeTodos = tool(
  (input: { todos: Todo[] }, config) => {
    return new Command({
      update: {
        todos: input.todos,
        messages: [
          new ToolMessage({
            content: `Updated todo list to:\n${JSON.stringify(input.todos, null, 2)}`,
            tool_call_id: config.toolCall?.id as string,
          }),
        ],
      },
    });
  },
  {
    name: "write_todos",
    description: WRITE_TODOS_DESCRIPTION,
    schema: z.object({
      todos: z
        .array(
          z.object({
            content: z.string().describe("Short description of the work item"),
            status: z.enum(["pending", "in_progress", "completed"]),
          }),
        )
        .describe(
          "Full snapshot of todos. This REPLACES the previous list entirely.",
        ),
    }),
  },
);

// ─── ⑤ search 工具（沿用 chapter 03 的写法）───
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
- Include the subject name explicitly
- Prefer recent terms (2024, 2025) when looking for current state
- If a query returns nothing useful, REWRITE it differently — don't just give up

OUTPUT:
The tool returns up to 3 search results with title, URL, and content snippet.`;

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

const tools = [writeTodos, search];

// ─── ⑥ system prompt：在 ch03 的基础上加 "Planning protocol" 一段 ───
const SYSTEM_PROMPT = `You are an expert technical research assistant who produces deep, evenly-distributed research reports.

# Planning protocol (NEW in this chapter)

You have a \`write_todos\` tool. Your workflow MUST be:

1. **First action**: Call write_todos with a complete plan of work. Each item should be one search or one writing step. Mark them all as "pending". The plan should have one item per (subject, dimension) pair plus a final "write report" item.

2. **Before each step**: Call write_todos to mark the current item as "in_progress". Only ONE item can be in_progress at a time.

3. **Immediately after finishing each step**: Call write_todos to mark that item as "completed". Do not batch completions.

4. **Whenever you discover new work**: Append it to the plan via write_todos.

This todo list is your contract. Reread it before each action.

# Operating principles

When given a research task with multiple subjects (frameworks, products, papers, etc.) and multiple dimensions (features, comparisons, etc.), you MUST follow this protocol:

## 1. Plan first
Use write_todos before any search. Lay out one item per (subject, dimension).

## 2. Equal depth across all subjects
This is the most important rule. If you cover Subject A in 4 paragraphs with 6 citations, you MUST cover every other subject with similar depth. Do NOT let later subjects degrade into 1-2 sentence stubs. If you find yourself running out of attention, that is a signal to STOP padding earlier sections, not to skimp on later ones.

## 3. Search strategy
- One focused query per call. Do not write omnibus queries.
- Search by (subject, dimension) pair.
- After each batch of searches, briefly self-audit: "have I covered Subject K with the same depth as Subject 1? If not, queue more searches for K via write_todos."

## 4. Citations
- Every factual claim needs a URL inline.
- If you cannot find a source for a claim, say "no source found" rather than fabricate.
- Citations should be REAL URLs returned by your search tool, not invented.

## 5. Output structure
Use this exact markdown structure for the final report:

\`\`\`
# <Report Title>

## Subject 1: <Name>
### Dimension 1
<2-3 paragraphs with inline citations>
...

## Recommendations
### For <user type 1>
<2-3 sentences>
...
\`\`\`

## 6. Self-check before finishing
Before producing your final answer, audit your todos: every item should be "completed". If any are still pending or in_progress, finish them.

# Tools available

- \`write_todos\`: maintain your plan. Use it constantly.
- \`search_web\`: search the web for facts. One focused question per call.

Do not try to answer from memory — your knowledge cutoff predates the topics you're researching.`;

// ─── ⑦ 模型 ───
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined },
}).bindTools(tools);

// ─── ⑧ agent 节点（同 ch03：注入 SystemMessage）───
async function agentNode(state: StateType) {
  const response = await model.invoke([
    new SystemMessage(SYSTEM_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] };
}

// ─── ⑨ 路由 ───
function shouldContinue(state: StateType): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

// ─── ⑩ tools 节点 ───
const toolsNode = new ToolNode(tools);

// ─── ⑪ 组装 graph（这里第一次用我们扩展过的 State，而不是 MessagesZodState）───
const graph = new StateGraph(State)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();

// ─── ⑫ 同 ch02/03 的任务 ───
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

// ─── ⑬ 跑 + 度量 ───
async function main() {
  const startTime = Date.now();
  const result = await graph.invoke(
    {
      messages: [{ role: "user", content: LONG_TASK }],
      todos: [],
    },
    { recursionLimit: 80 },
  );
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  const aiMessages = result.messages.filter((m) => m.getType() === "ai");
  const totalToolCalls = aiMessages.reduce(
    (sum, m) => sum + ((m as AIMessage).tool_calls?.length ?? 0),
    0,
  );

  // 单独统计 write_todos 的调用次数
  const writeTodosCalls = aiMessages.reduce((sum, m) => {
    const tcs = (m as AIMessage).tool_calls ?? [];
    return sum + tcs.filter((tc) => tc.name === "write_todos").length;
  }, 0);
  const searchCalls = totalToolCalls - writeTodosCalls;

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
  console.log(`  ├─ write_todos 调用: ${writeTodosCalls}`);
  console.log(`  └─ search_web 调用:  ${searchCalls}`);
  console.log(`最终回答字符: ${finalText.length}`);

  console.log("\n========== framework 覆盖 ==========");
  for (const f of frameworks) {
    const occurrences = (finalText.match(new RegExp(f, "g")) || []).length;
    console.log(`  ${f.padEnd(20)} 出现 ${occurrences} 次`);
  }

  const urlCount = (finalText.match(/https?:\/\//g) || []).length;
  console.log("\n========== citation ==========");
  console.log(`  URL 数量: ${urlCount}`);

  console.log("\n========== 最终的 state.todos 快照 ==========");
  const finalTodos = (result as StateType).todos ?? [];
  if (finalTodos.length === 0) {
    console.log("  (没有任何 todos——说明 agent 没用 write_todos)");
  } else {
    for (const todo of finalTodos) {
      const marker =
        todo.status === "completed"
          ? "[x]"
          : todo.status === "in_progress"
            ? "[~]"
            : "[ ]";
      console.log(`  ${marker} ${todo.content}`);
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
