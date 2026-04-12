/* eslint-disable no-console */
//
// Chapter 05 · Pillar 3: Mock File System
//
// 在 chapter 04 的基础上加一个 mock 文件系统：write_file / read_file / ls / edit_file。
// 这一章的核心是 "context offloading"：
//   - 长内容写到 state.files 里（容量基本无限）
//   - 不再让所有内容都挤进单条最终 message（被 maxTokens 限死）
//
// 这是 chapter 04 卡住的那个根本瓶颈的直接解药。
//
// 跑法：
//   node Learning/05-pillar3-files/pillar3-files.ts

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

// ─── ① Todo + reducer（沿用 ch04）───
type TodoStatus = "pending" | "in_progress" | "completed";
interface Todo {
  content: string;
  status: TodoStatus;
}

function todoReducer(
  left: Todo[] | null | undefined,
  right: Todo[] | null | undefined,
): Todo[] {
  if (right != null) return right;
  return left || [];
}

// ─── ② NEW: fileReducer ───
//
// 注意：files 用的是 "merge" 而不是 "replace"。
// 因为多个工具调用可能各自写不同的文件——
//   write_file("a.md", ...) 之后 write_file("b.md", ...)
//   不应该让后者把 a.md 抹掉。
// 所以 reducer 是 { ...left, ...right }：保留旧的 key，覆盖同名 key，加入新 key。
function fileReducer(
  left: Record<string, string> | null | undefined,
  right: Record<string, string> | null | undefined,
): Record<string, string> {
  if (left == null) return right || {};
  if (right == null) return left;
  return { ...left, ...right };
}

// ─── ③ State：messages + todos + files 三个 channel ───
const State = MessagesZodState.extend({
  todos: withLangGraph(z.custom<Todo[]>(), {
    reducer: { schema: z.custom<Todo[]>(), fn: todoReducer },
    default: () => [] as Todo[],
  }),
  files: withLangGraph(z.custom<Record<string, string>>(), {
    reducer: {
      schema: z.custom<Record<string, string>>(),
      fn: fileReducer,
    },
    default: () => ({}) as Record<string, string>,
  }),
});

type StateType = z.infer<typeof State>;

// ─── ④ write_todos 工具（沿用 ch04）───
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
    description: `Maintain a structured plan. Call at the start with the full plan; call again when finishing major phases or discovering new work. The \`todos\` parameter is a COMPLETE SNAPSHOT of the entire list.`,
    schema: z.object({
      todos: z.array(
        z.object({
          content: z.string(),
          status: z.enum(["pending", "in_progress", "completed"]),
        }),
      ),
    }),
  },
);

// ─── ⑤ NEW: 文件系统工具 ───
//
// 注意几个共同点：
//   1. 需要修改 state.files 的工具（write/edit）返回 Command
//   2. 只读工具（ls/read）通过 getCurrentTaskInput<StateType>() 拿当前 state
//   3. files 不是真硬盘，是 state.files: Record<string, string>
//
// 这些工具的实现几乎是 deepagents src/tools.ts 的简化版（同样的语义、同样的契约）。

const ls = tool(
  () => {
    const state = getCurrentTaskInput<StateType>();
    const files = state.files || {};
    return Object.keys(files);
  },
  {
    name: "ls",
    description: "List all file paths currently in the mock filesystem.",
    schema: z.object({}),
  },
);

const readFile = tool(
  (input: { file_path: string }) => {
    const state = getCurrentTaskInput<StateType>();
    const files = state.files || {};
    if (!(input.file_path in files)) {
      return `Error: File '${input.file_path}' not found`;
    }
    return files[input.file_path];
  },
  {
    name: "read_file",
    description:
      "Read the full content of a file from the mock filesystem. Use this to verify what you've written or to recall earlier notes.",
    schema: z.object({
      file_path: z.string().describe("The exact file path to read"),
    }),
  },
);

const writeFile = tool(
  (input: { file_path: string; content: string }, config) => {
    const state = getCurrentTaskInput<StateType>();
    const files = { ...(state.files || {}) };
    files[input.file_path] = input.content;
    return new Command({
      update: {
        files,
        messages: [
          new ToolMessage({
            content: `Wrote ${input.content.length} chars to ${input.file_path}`,
            tool_call_id: config.toolCall?.id as string,
          }),
        ],
      },
    });
  },
  {
    name: "write_file",
    description: `Write content to a file in the mock filesystem.

USE THIS TOOL TO OFFLOAD LONG CONTENT out of your message budget. The mock filesystem is essentially unlimited; your output token budget is 4096 per response. So:

- After researching one subject, write the COMPLETE detailed notes for that subject to its own file (e.g. "langgraph.md"). Use full prose. Do NOT compress.
- ONE subject per file. Do NOT try to put multiple subjects into one file in a single call.
- Each call to this tool can hold a few thousand chars; that's plenty for one subject's notes.

If a file already exists, this OVERWRITES it.`,
    schema: z.object({
      file_path: z
        .string()
        .describe('Path like "langgraph.md", "autogen.md", etc.'),
      content: z
        .string()
        .describe(
          "The complete file content. Use full prose, do not summarize.",
        ),
    }),
  },
);

// (edit_file 我们这里没用到，但为了配套真实 deepagents 也实现一下)
const editFile = tool(
  (
    input: {
      file_path: string;
      old_string: string;
      new_string: string;
    },
    config,
  ) => {
    const state = getCurrentTaskInput<StateType>();
    const files = { ...(state.files || {}) };
    if (!(input.file_path in files)) {
      return `Error: File '${input.file_path}' not found`;
    }
    const content = files[input.file_path];
    if (!content.includes(input.old_string)) {
      return `Error: String not found in file`;
    }
    files[input.file_path] = content.replace(input.old_string, input.new_string);
    return new Command({
      update: {
        files,
        messages: [
          new ToolMessage({
            content: `Edited ${input.file_path}`,
            tool_call_id: config.toolCall?.id as string,
          }),
        ],
      },
    });
  },
  {
    name: "edit_file",
    description: "Replace a string in an existing file. Useful for incremental updates without rewriting the whole file.",
    schema: z.object({
      file_path: z.string(),
      old_string: z.string(),
      new_string: z.string(),
    }),
  },
);

// ─── ⑥ search 工具（沿用 ch03/04）───
const tavily = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});

const search = tool(
  async (input: { query: string }) => await tavily.invoke({ query: input.query }),
  {
    name: "search_web",
    description: `Search the web for up-to-date factual information. ONE focused query per call. Include the subject name explicitly. Returns up to 3 results with title, URL, and content snippet.`,
    schema: z.object({
      query: z
        .string()
        .describe("A focused search query about ONE subject and ONE aspect."),
    }),
  },
);

const tools = [writeTodos, ls, readFile, writeFile, editFile, search];

// ─── ⑦ system prompt：在 ch04 基础上加 "File system protocol" ───
const SYSTEM_PROMPT = `You are an expert technical research assistant. You have a planning tool, a mock filesystem, and a search tool.

# File system protocol (NEW in this chapter — read carefully)

The mock filesystem (write_file / read_file / ls / edit_file) exists for ONE reason: **context offloading**. Long content lives in files; your output token budget per response is small (4096 tokens). DO NOT try to fit detailed analysis into your final user-facing message — put it in files.

## How to use it for research tasks

1. **One file per subject.** After researching each subject (e.g. each framework), call \`write_file\` to save its COMPLETE detailed notes to a file named after the subject. Examples:
   - \`langgraph.md\`
   - \`autogen.md\`
   - \`crewai.md\`
   - \`openai-agents.md\`
   - \`claude-agent.md\`

2. **Use full prose. Do NOT compress.** Each per-subject file should be the long-form analysis: cover all dimensions, include all citations, ~1000-2500 chars each. The filesystem is unlimited.

3. **Do NOT put multiple subjects in one file in one call.** ONE subject = ONE write_file call. If you try to put 5 subjects in one call, you'll hit the same token cap that doomed the previous version of this agent.

4. **Recommendations go in their own file** (e.g. \`recommendations.md\`).

5. **Your final user-facing message must be SHORT.** When you're done with all the file writing, your final response should be at most a few hundred chars — just an INDEX of what you've created. Example:

   \`\`\`
   Done. Detailed analysis is in:
   - langgraph.md
   - autogen.md
   - crewai.md
   - openai-agents.md
   - claude-agent.md
   Recommendations are in recommendations.md.
   \`\`\`

   The user will read the actual content from the files via your run's \`result.files\`. DO NOT try to summarize or duplicate the file contents in your final message.

# Planning protocol

You also have a \`write_todos\` tool. Workflow:
1. **First action**: call write_todos with a complete plan. One item per (subject, dimension) for the search phase, plus one item per file you intend to write, plus a final "write recommendations" item.
2. When transitioning between major phases (e.g., done with all searches → starting to write files), update the plan.
3. When you discover new work, append it to the plan.

# Operating principles

- **Equal depth across all subjects.** Every subject gets a full file. No subject is allowed to be "skimped" because you ran low on attention.
- **One focused search query per call.** Search by (subject, dimension) pair.
- **Cite sources inline in your file content.** Every factual claim needs a real URL from search results. Do not fabricate URLs.
- **No claim from memory.** Search for facts; do not rely on your training cutoff.

# Tools available

- \`write_todos\`: maintain your plan
- \`search_web\`: search the web for facts (one focused query per call)
- \`write_file\`: save a long subject-specific analysis to a file (USE THIS LIBERALLY)
- \`read_file\`: read back what you've written if you need to recall it
- \`ls\`: list all files you've created so far
- \`edit_file\`: incremental string replace in an existing file`;

// ─── ⑧ 模型 ───
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 4096,
  invocationKwargs: { top_p: undefined },
}).bindTools(tools);

// ─── ⑨ agent 节点 ───
async function agentNode(state: StateType) {
  const response = await model.invoke([
    new SystemMessage(SYSTEM_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] };
}

// ─── ⑩ 路由 + tools 节点 + graph ───
function shouldContinue(state: StateType): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}

const toolsNode = new ToolNode(tools);

const graph = new StateGraph(State)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();

// ─── ⑪ 同 ch02/03/04 的任务 ───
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

// ─── ⑫ 跑 + 度量 ───
async function main() {
  const startTime = Date.now();
  const result = await graph.invoke(
    {
      messages: [{ role: "user", content: LONG_TASK }],
      todos: [],
      files: {},
    },
    { recursionLimit: 100 },
  );
  const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);

  const aiMessages = result.messages.filter((m) => m.getType() === "ai");
  const totalToolCalls = aiMessages.reduce(
    (sum, m) => sum + ((m as AIMessage).tool_calls?.length ?? 0),
    0,
  );
  const callsByName: Record<string, number> = {};
  for (const m of aiMessages) {
    for (const tc of (m as AIMessage).tool_calls ?? []) {
      callsByName[tc.name] = (callsByName[tc.name] ?? 0) + 1;
    }
  }

  const finalMsg = result.messages.at(-1);
  const finalText =
    typeof finalMsg?.content === "string"
      ? finalMsg.content
      : JSON.stringify(finalMsg?.content);

  console.log("\n========== 执行统计 ==========");
  console.log(`总耗时:        ${elapsedSec}s`);
  console.log(`总消息数:      ${result.messages.length}`);
  console.log(`AI 消息数:     ${aiMessages.length}`);
  console.log(`工具调用总数:  ${totalToolCalls}`);
  for (const [name, count] of Object.entries(callsByName)) {
    console.log(`  ├─ ${name.padEnd(15)} ${count}`);
  }

  console.log("\n========== 最终的 state.files ==========");
  const finalFiles = (result as StateType).files ?? {};
  const fileNames = Object.keys(finalFiles);
  if (fileNames.length === 0) {
    console.log("  (没有任何文件——agent 没用 write_file)");
  } else {
    let totalContent = 0;
    for (const name of fileNames) {
      const size = finalFiles[name].length;
      totalContent += size;
      console.log(`  ${name.padEnd(30)} ${size.toString().padStart(6)} chars`);
    }
    console.log(`  ${"".padEnd(30)} ${"-".repeat(6)}`);
    console.log(`  ${"TOTAL".padEnd(30)} ${totalContent.toString().padStart(6)} chars`);
  }

  console.log("\n========== framework 覆盖（在 files 里搜，不是在最终 message 里）==========");
  const allFileContent = Object.values(finalFiles).join("\n").toLowerCase();
  const frameworks = [
    "langgraph",
    "autogen",
    "crewai",
    "openai agents",
    "claude agent",
  ];
  for (const f of frameworks) {
    const occurrences = (allFileContent.match(new RegExp(f, "g")) || []).length;
    console.log(`  ${f.padEnd(20)} 出现 ${occurrences} 次（在 files 里）`);
  }

  const urlCount = (allFileContent.match(/https?:\/\//g) || []).length;
  console.log("\n========== citation（在 files 里）==========");
  console.log(`  URL 数量: ${urlCount}`);

  console.log("\n========== 最终用户可见 message 字符数 ==========");
  console.log(`  ${finalText.length} chars`);
  console.log("  内容:");
  console.log("  " + finalText.split("\n").join("\n  "));

  console.log("\n========== state.todos 快照 ==========");
  const finalTodos = (result as StateType).todos ?? [];
  if (finalTodos.length === 0) {
    console.log("  (空)");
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
