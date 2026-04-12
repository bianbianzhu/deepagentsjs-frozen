# 09 · 实战：research-agent 示例走读

> 这一章不写新代码。我们打开 [`examples/research/research-agent.ts`](../../examples/research/research-agent.ts)，用前面 8 章学到的东西逐段走读它。
>
> 你会发现：**这个完整的 deep research agent 就是我们在 ch01-06 一步步搭建的东西的"产品级"版本。**

---

## 1. 文件结构

```
examples/research/
├── research-agent.ts     ← 主文件（~210 行）
└── langgraph.json        ← LangGraph 部署配置
```

整个 research agent 就一个文件。让我们逐块走读。

---

## 2. 用户工具：Tavily search

```ts
const internetSearch = tool(
  async ({ query, maxResults, topic, includeRawContent }) => {
    const tavilySearch = new TavilySearch({ maxResults, topic, includeRawContent });
    const tavilyResponse = await tavilySearch.invoke({ query });
    return tavilyResponse;
  },
  { name: "internet_search", description: "Run a web search", schema: z.object({...}) },
);
```

和我们 ch03 里包装 TavilySearch 的套路一模一样——用 `tool(...)` 包一层，给它自定义 name 和 schema。

---

## 3. Sub-agents：research-agent + critique-agent

### research-agent

```ts
const researchSubAgent: SubAgent = {
  name: "research-agent",
  description: "Used to research more in depth questions. Only give this researcher one topic at a time.",
  prompt: subResearchPrompt,
  tools: ["internet_search"],
};
```

对照我们 ch06 的 `researchSubAgent`——结构完全一样：`{ name, description, prompt, tools }`。

注意它的 `tools` 字段：`["internet_search"]`——sub-agent **只有** search 工具。它看不到 `write_todos`、`write_file` 等。这就是 **权限隔离**（ch06 讲过的：每个 sub-agent 可以被赋予不同级别的工具访问权限）。

> 但 sub-agent 不需要 `write_file` 吗？deepagents 的 `createTaskTool` 默认给 sub-agent 所有内置工具（包括 file tools），除非你在 `tools` 字段显式限制。所以这个 research-agent 有 `["internet_search"]` 的显式限制——它只负责搜索和回答，不负责写文件。写文件是主 agent 的事。

### critique-agent

```ts
const critiqueSubAgent: SubAgent = {
  name: "critique-agent",
  description: "Used to critique the final report.",
  prompt: subCritiquePrompt,
};
```

这是一个**质量把关**角色。注意它没有 `tools` 字段——意味着它会得到所有内置工具（包括 `read_file`、`internet_search`）。

critique-agent 的 prompt 告诉它：
- 报告在 `final_report.md` 里，问题在 `question.txt` 里
- 读出来审查
- 可以用 search 工具做 fact-checking
- **不要自己修改 `final_report.md`**

这是一个"只读审查员"的角色设计——**它的职责是提出问题，不是自己改**。修改权留给主 agent。

---

## 4. 主 agent 的 instructions

这是最长的字符串（约 100 行），也是整个 agent 的"灵魂"：

```ts
const researchInstructions = `You are an expert researcher. Your job is to conduct thorough research, and then write a polished report.

The first thing you should do is to write the original user question to \`question.txt\` so you have a record of it.

Use the research-agent to conduct deep research. It will respond to your questions/topics with a detailed answer.

When you think you enough information to write a final report, write it to \`final_report.md\`

You can call the critique-agent to get a critique of the final report. After that (if needed) you can do more research and edit the \`final_report.md\`
You can do this however many times you want until are you satisfied with the result.
...
`;
```

识别我们学过的 4 个 pillar：

| 行为指令                                | 对应 pillar |
| --------------------------------------- | ----------- |
| 写 `question.txt` 记录问题              | Pillar 3: File System（context offloading） |
| 用 `research-agent` 做研究               | Pillar 4: Sub-Agents（context isolation） |
| 写 `final_report.md`                    | Pillar 3: File System |
| 调 `critique-agent` 审查报告             | Pillar 4: Sub-Agents（第二种角色） |
| "do more research and edit" 循环         | Pillar 2: 隐含的 plan-execute-review 循环 |
| 后面大段的 report format + citation rules | Pillar 1: Detailed Prompt |

**四个 pillar 全部用上了。** 而且注意一个循环模式：research → write → critique → maybe research more → edit → critique again。这是一个"迭代改进"的 loop，超越了单线程的"搜完就写"模式。

---

## 5. 最终组装

```ts
const agent = createDeepAgent({
  tools: [internetSearch],
  instructions: researchInstructions,
  subagents: [critiqueSubAgent, researchSubAgent],
}).withConfig({ recursionLimit: 1000 });
```

一行。传入：
- 一个用户工具（search）
- 一段 instructions（含全部行为规范）
- 两个 sub-agents（research + critique）

`.withConfig({ recursionLimit: 1000 })` 设置高递归上限——因为 deep research 可能需要几十轮 tool calls。

---

## 6. 执行流（典型的一次跑）

```
User: "what is langgraph?"
  │
  ▼
Main Agent:
  ├─ write_file("question.txt", "what is langgraph?")
  ├─ write_todos([
  │     { content: "research langgraph basics", status: "pending" },
  │     { content: "research langgraph architecture", status: "pending" },
  │     { content: "write final report", status: "pending" },
  │     { content: "get critique", status: "pending" },
  │   ])
  │
  ├─ task("Research what LangGraph is...", "research-agent")
  │     └─ Sub-Agent (clean context):
  │          ├─ search("what is LangGraph")
  │          ├─ search("LangGraph architecture")
  │          └─ returns: "LangGraph is a framework..."
  │
  ├─ task("Research LangGraph use cases...", "research-agent")
  │     └─ Sub-Agent (clean context):
  │          ├─ search("LangGraph use cases")
  │          └─ returns: "LangGraph is used for..."
  │
  ├─ write_file("final_report.md", "# LangGraph\n\n## Overview\n...")
  │
  ├─ task("Critique the report", "critique-agent")
  │     └─ Sub-Agent (reads final_report.md + question.txt):
  │          ├─ read_file("final_report.md")
  │          ├─ read_file("question.txt")
  │          └─ returns: "The report is good but section X is too short..."
  │
  ├─ edit_file("final_report.md", "short section", "expanded section with more detail...")
  │
  └─ "Done. Report is in final_report.md."
```

---

## 7. 一句话总结整个学习路径

```
ch01: 手写一个 ReAct loop（50 行 TypeScript）
ch02: 让它做长任务 → 看它散架
ch03: 加详细 prompt → 覆盖度 3 倍提升，但最后一个 framework 没救
ch04: 加 write_todos → 失败变可见了（但没解决结构问题）
ch05: 加 file system → 突破 4096 token 天花板，总内容 59k
ch06: 加 sub-agents → context isolation，URL 翻倍到 148，所有 framework 有实质覆盖
ch07: 打开 deepagentsjs 源码 → 发现它就是我们造的东西的封装
ch08: （可选）interrupt → 人类审批
ch09: 走读 research-agent → 四件套全部到齐的产品级示例
```

**从 50 行到 Deep Agent，一路走来你理解了每一层加了什么、为什么加、数据上有什么变化。**

这就是 Deep Agents。
