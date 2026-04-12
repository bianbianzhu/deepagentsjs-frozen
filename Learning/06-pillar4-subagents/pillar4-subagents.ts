/* eslint-disable no-console */
//
// Chapter 06 · Pillar 4: Sub-Agents (task tool)
//
// 在 chapter 05 的基础上加一个 "task" 工具，让主 agent 能把一个具体的研究任务
// "分包" 给一个独立上下文的子代理（sub-agent）。
//
// 核心概念：context isolation
//   - sub-agent 拿到的是 FRESH messages（只有任务描述），不是主 agent 的完整对话历史
//   - sub-agent 和主 agent 共享 state.files（可以写文件给对方看）
//   - sub-agent 执行完后只把最后一条 message（总结）回报给主 agent
//   - 主 agent 永远不会看到 sub-agent 的中间 search 结果——context 不被污染
//
// 跑法：
//   node Learning/06-pillar4-subagents/pillar4-subagents.ts

import "dotenv/config";
import "@langchain/langgraph/zod";
import {
  StateGraph,
  MessagesZodState,
  START,
  END,
  Command,
  getCurrentTaskInput,
} from "@langchain/langgraph";
import { withLangGraph } from "@langchain/langgraph/zod";
import { ToolNode, createReactAgent } from "@langchain/langgraph/prebuilt";
import { ChatAnthropic } from "@langchain/anthropic";
import { TavilySearch } from "@langchain/tavily";
import { tool, type StructuredTool } from "@langchain/core/tools";
import type { ToolRunnableConfig } from "@langchain/core/tools";
import {
  SystemMessage,
  ToolMessage,
  type AIMessage,
} from "@langchain/core/messages";
import { z } from "zod";

// ════════════════════════════════════════════════════════════════════
// State（同 ch05：messages + todos + files）
// ════════════════════════════════════════════════════════════════════
type TodoStatus = "pending" | "in_progress" | "completed";
interface Todo { content: string; status: TodoStatus }

function todoReducer(l: Todo[] | null | undefined, r: Todo[] | null | undefined): Todo[] {
  return r != null ? r : l || [];
}
function fileReducer(
  l: Record<string, string> | null | undefined,
  r: Record<string, string> | null | undefined,
): Record<string, string> {
  if (l == null) return r || {};
  if (r == null) return l;
  return { ...l, ...r };
}

const State = MessagesZodState.extend({
  todos: withLangGraph(z.custom<Todo[]>(), {
    reducer: { schema: z.custom<Todo[]>(), fn: todoReducer },
    default: () => [] as Todo[],
  }),
  files: withLangGraph(z.custom<Record<string, string>>(), {
    reducer: { schema: z.custom<Record<string, string>>(), fn: fileReducer },
    default: () => ({}) as Record<string, string>,
  }),
});
type StateType = z.infer<typeof State>;

// ════════════════════════════════════════════════════════════════════
// 基础工具（同 ch05，简化注释）
// ════════════════════════════════════════════════════════════════════
const writeTodos = tool(
  (input: { todos: Todo[] }, config: ToolRunnableConfig) => new Command({
    update: {
      todos: input.todos,
      messages: [new ToolMessage({
        content: `Updated todos (${input.todos.length} items)`,
        tool_call_id: config.toolCall?.id as string,
      })],
    },
  }),
  {
    name: "write_todos",
    description: "Maintain a structured plan. Pass a COMPLETE snapshot of the todo list.",
    schema: z.object({
      todos: z.array(z.object({
        content: z.string(),
        status: z.enum(["pending", "in_progress", "completed"]),
      })),
    }),
  },
);

const ls = tool(
  () => {
    const state = getCurrentTaskInput<StateType>();
    return Object.keys(state.files || {});
  },
  { name: "ls", description: "List all files.", schema: z.object({}) },
);

const readFile = tool(
  (input: { file_path: string }) => {
    const state = getCurrentTaskInput<StateType>();
    const files = state.files || {};
    return files[input.file_path] ?? `Error: File '${input.file_path}' not found`;
  },
  {
    name: "read_file",
    description: "Read a file's content.",
    schema: z.object({ file_path: z.string() }),
  },
);

const writeFile = tool(
  (input: { file_path: string; content: string }, config: ToolRunnableConfig) => {
    const state = getCurrentTaskInput<StateType>();
    const files = { ...(state.files || {}) };
    files[input.file_path] = input.content;
    return new Command({
      update: {
        files,
        messages: [new ToolMessage({
          content: `Wrote ${input.content.length} chars to ${input.file_path}`,
          tool_call_id: config.toolCall?.id as string,
        })],
      },
    });
  },
  {
    name: "write_file",
    description: "Write content to a file. ONE subject per file. Use full prose, do NOT compress.",
    schema: z.object({
      file_path: z.string(),
      content: z.string().describe("Full content — use complete prose with inline citations"),
    }),
  },
);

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
      query: z.string().describe("Focused search query about ONE subject and ONE aspect"),
    }),
  },
);

// ════════════════════════════════════════════════════════════════════
// NEW: Sub-Agent 定义 + task 工具
// ════════════════════════════════════════════════════════════════════

// sub-agent 的系统 prompt
const SUB_AGENT_PROMPT = `You are a focused research agent. You will receive a specific research task about ONE framework or topic.

Your workflow:
1. Search for the requested information using search_web (one focused query per call).
   - For each dimension (language, philosophy, use case, strengths, limitations), do at least one search.
   - Include inline URL citations for every factual claim.
2. After collecting enough information, call write_file to save your COMPLETE detailed notes to a markdown file.
   - Use the file name specified in your task description.
   - Use full prose. Do NOT compress. Aim for 1000-2500 chars.
   - Cover ALL dimensions mentioned in the task.
3. Your final message should be a 2-3 sentence summary of what you found.

Important:
- Focus ONLY on the framework/topic you're asked about. Do not research other frameworks.
- Do not fabricate URLs. Use only URLs returned by search_web.
- You have access to write_file to save your findings — USE IT.`;

// sub-agent 可以用的工具：search + file 读写
const subAgentTools: StructuredTool[] = [search, writeFile, readFile, ls];

// 模型（sub-agent 和主 agent 共享同一个模型配置，但 createReactAgent 会自己 bindTools）
const baseModel = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined },
});

// 预先编译 sub-agent（一次性创建，后续复用）
const researchAgent = createReactAgent({
  llm: baseModel,
  tools: subAgentTools,
  stateSchema: State,
  messageModifier: SUB_AGENT_PROMPT,
});

// task 工具：主 agent 调用这个工具来"分包"一个任务给 sub-agent
//
// 核心机制（和 deepagents src/subAgent.ts 同款）：
//   1. 拿到当前 state（包括 files）
//   2. 构造一个 "modified state"：保留 files，但 messages 替换成只有任务描述
//   3. 用 sub-agent 执行这个 modified state
//   4. 把 sub-agent 的 files 更新和最终 message 合并回主 agent 的 state
const taskTool = tool(
  async (
    input: { description: string; subagent_type: string },
    config: ToolRunnableConfig,
  ) => {
    if (input.subagent_type !== "research-agent") {
      return `Error: Unknown agent '${input.subagent_type}'. Available: research-agent`;
    }

    const currentState = getCurrentTaskInput<StateType>();

    // 关键：messages 是 FRESH 的（只有任务描述）——这就是 context isolation
    const modifiedState = {
      ...currentState,
      messages: [{ role: "user" as const, content: input.description }],
    };

    const result = await researchAgent.invoke(modifiedState, config);

    // 只把 files + 最终 message 带回来。sub-agent 中间的所有 search 结果都留在它自己的 context 里。
    return new Command({
      update: {
        files: result.files || {},
        messages: [
          new ToolMessage({
            content:
              result.messages?.slice(-1)[0]?.content || "Task completed",
            tool_call_id: config.toolCall?.id as string,
          }),
        ],
      },
    });
  },
  {
    name: "task",
    description: `Launch a sub-agent to handle a focused research task in an ISOLATED context.

Available agent types:
- research-agent: Deep research on a SINGLE framework or topic. Searches, then writes findings to a file.

Usage:
- Give the agent ONE framework to research, specifying all dimensions to cover and the file to write to.
- The agent runs in a CLEAN context — it cannot see your message history or other agents' work.
- Files the agent writes will be merged into your state.files automatically.
- Launch multiple agents concurrently whenever possible (use multiple tool_calls in one response).

Example:
  task(description="Research LangGraph: cover language/runtime, design philosophy, use case, strengths, limitations. Write to langgraph.md.", subagent_type="research-agent")`,
    schema: z.object({
      description: z
        .string()
        .describe(
          "Detailed task description for the sub-agent. Include dimensions to cover and file name.",
        ),
      subagent_type: z
        .string()
        .describe('Agent type. Currently only: "research-agent"'),
    }),
  },
);

// ════════════════════════════════════════════════════════════════════
// 主 Agent
// ════════════════════════════════════════════════════════════════════

// 主 agent 的工具：plan + delegate + inspect + write recommendations
// 注意：主 agent 没有 search_web ——它不自己搜索，它委派
const mainTools: StructuredTool[] = [writeTodos, taskTool, ls, readFile, writeFile];

const mainModel = baseModel.bindTools(mainTools);

const MAIN_PROMPT = `You are an expert research coordinator. You plan work, delegate research to sub-agents, and synthesize results.

# Workflow

1. **Plan**: Call write_todos with the full plan. Each item should be either a "delegate research on [framework]" step or a "write recommendations" step.

2. **Delegate**: For each framework, call the \`task\` tool with subagent_type="research-agent". Each sub-agent will:
   - Research ONE framework in an isolated context (it can't see other frameworks' data)
   - Write detailed findings to a .md file
   - Return a brief summary

   YOU SHOULD LAUNCH ALL 5 TASK CALLS IN A SINGLE RESPONSE to maximize speed. Use 5 parallel tool_calls.

3. **Review**: After all sub-agents complete, call \`ls\` to verify all files exist, optionally \`read_file\` to spot-check quality.

4. **Recommendations**: Call \`write_file\` to create recommendations.md with recommendations for the 3 user types. You can read the framework files to inform your recommendations.

5. **Final message**: A SHORT index of what was created. Do NOT duplicate file content.

# Rules
- Do NOT call search_web yourself — delegate ALL research via the task tool.
- Each task call must specify exactly ONE framework and the file name to write.
- Use write_todos to track progress at major phase transitions.
- Equal depth across all frameworks — each sub-agent gets the same task structure.`;

async function agentNode(state: StateType) {
  const response = await mainModel.invoke([
    new SystemMessage(MAIN_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] };
}

function shouldContinue(state: StateType): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) return "tools";
  return END;
}

const toolsNode = new ToolNode(mainTools);

const graph = new StateGraph(State)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();

// ════════════════════════════════════════════════════════════════════
// Invoke + metrics
// ════════════════════════════════════════════════════════════════════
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

async function main() {
  const startTime = Date.now();
  const result = await graph.invoke(
    { messages: [{ role: "user", content: LONG_TASK }], todos: [], files: {} },
    { recursionLimit: 150 },
  );
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  const aiMessages = result.messages.filter((m) => m.getType() === "ai");
  const callsByName: Record<string, number> = {};
  for (const m of aiMessages) {
    for (const tc of (m as AIMessage).tool_calls ?? []) {
      callsByName[tc.name] = (callsByName[tc.name] ?? 0) + 1;
    }
  }
  const totalToolCalls = Object.values(callsByName).reduce((a, b) => a + b, 0);

  const finalMsg = result.messages.at(-1);
  const finalText = typeof finalMsg?.content === "string"
    ? finalMsg.content : JSON.stringify(finalMsg?.content);

  console.log("\n========== 执行统计（主 agent）==========");
  console.log(`总耗时:        ${elapsedSec}s`);
  console.log(`主 agent 消息: ${result.messages.length}`);
  console.log(`主 agent AI 消息: ${aiMessages.length}`);
  console.log(`主 agent 工具调用: ${totalToolCalls}`);
  for (const [name, count] of Object.entries(callsByName)) {
    console.log(`  ├─ ${name.padEnd(15)} ${count}`);
  }
  console.log(`(sub-agent 内部的 search_web 调用不计入上面的数字——它们在隔离 context 里)`);

  console.log("\n========== state.files ==========");
  const finalFiles = (result as StateType).files ?? {};
  const fileNames = Object.keys(finalFiles);
  let totalContent = 0;
  for (const name of fileNames) {
    const size = finalFiles[name].length;
    totalContent += size;
    console.log(`  ${name.padEnd(30)} ${size.toString().padStart(6)} chars`);
  }
  console.log(`  ${"TOTAL".padEnd(30)} ${totalContent.toString().padStart(6)} chars`);

  console.log("\n========== framework 覆盖（在 files 里）==========");
  const allFileContent = Object.values(finalFiles).join("\n").toLowerCase();
  const frameworks = ["langgraph", "autogen", "crewai", "openai agents", "claude agent"];
  for (const f of frameworks) {
    const occ = (allFileContent.match(new RegExp(f, "g")) || []).length;
    console.log(`  ${f.padEnd(20)} 出现 ${occ} 次`);
  }

  const urlCount = (allFileContent.match(/https?:\/\//g) || []).length;
  console.log("\n========== citation（在 files 里）==========");
  console.log(`  URL 数量: ${urlCount}`);

  console.log("\n========== 最终 user-facing message ==========");
  console.log(`  ${finalText.length} chars`);
  console.log("  " + finalText.split("\n").join("\n  "));

  console.log("\n========== state.todos ==========");
  const finalTodos = (result as StateType).todos ?? [];
  for (const todo of finalTodos) {
    const m = todo.status === "completed" ? "[x]" : todo.status === "in_progress" ? "[~]" : "[ ]";
    console.log(`  ${m} ${todo.content}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
