# 07 · 回头看 deepagentsjs

> 我们花了 6 章从零搭出一个 deep agent。现在打开 `deepagentsjs` 这个 repo 的源码，逐文件对照——你会发现 **`createDeepAgent()` 就是我们一路造出来的东西的封装**。
>
> **配套可运行代码**：[`./compare.ts`](./compare.ts)——用 `createDeepAgent()` 一行创建 deep agent，跑同一个任务。

---

## 1. 一行替代 350 行

ch06 的 `pillar4-subagents.ts` 有 ~350 行。在 `compare.ts` 里，同样的功能用 `createDeepAgent()` 一行搞定：

```ts
import { createDeepAgent, type SubAgent } from "../../src/index.js";

const agent = createDeepAgent({
  tools: [search],
  model,
  subagents: [researchSubAgent],
  instructions: `You are a research coordinator. ...`,
});
```

`createDeepAgent` 内部做的事情：

1. 把 `write_todos / ls / read_file / write_file / edit_file` 作为内置工具
2. 把你传入的 `tools` 和内置工具合并
3. 如果 `subagents.length > 0`，调用 `createTaskTool()` 把 sub-agents 编译成一个 `task` 工具
4. 把你的 `instructions` 和一段 `BASE_PROMPT` 拼接
5. 用 `DeepAgentState`（messages + todos + files）作为 state schema
6. 调用 `createReactAgent()` 返回编译好的 graph

**这正是我们在 ch01-06 一步步搭建的东西。**

---

## 2. 源码对照：我们造的 ↔ repo 怎么写

| 我们在哪章造的             | 对应 repo 文件                   | 代码行数 | 对照 |
| -------------------------- | -------------------------------- | -------- | ---- |
| ch02: DeepAgentState 初见  | [`src/state.ts`](../../src/state.ts) | 63 行  | 我们手写了 `MessagesZodState.extend({ todos, files })`，deepagents 一模一样 |
| ch03: system prompt 和工具 description | [`src/prompts.ts`](../../src/prompts.ts) | 284 行 | 我们写了 ~200 字的 prompt，deepagents 的 `WRITE_TODOS_DESCRIPTION` 有 **177 行** |
| ch04: write_todos 工具     | [`src/tools.ts`](../../src/tools.ts) | 272 行 | 我们的 writeTodos 实现和 deepagents 的几乎逐行一致（Command + ToolMessage） |
| ch04: todoReducer          | [`src/state.ts`](../../src/state.ts):35-43 | 9 行 | 一模一样的 `if (right != null) return right; return left || [];` |
| ch05: fileReducer          | [`src/state.ts`](../../src/state.ts):18-29 | 12 行 | 一模一样的 `{ ...left, ...right }` |
| ch05: 文件工具             | [`src/tools.ts`](../../src/tools.ts) | — | ls / readFile / writeFile / editFile 实现等价 |
| ch06: createTaskTool       | [`src/subAgent.ts`](../../src/subAgent.ts) | 168 行 | 同样的模式：预编译 agents → 存 Map → 调用时 `getCurrentTaskInput` + 替换 messages |
| ch06: task 工具            | [`src/subAgent.ts`](../../src/subAgent.ts):88-168 | 80 行 | 同样返回 Command({ files, messages }) |
| ch01-06: 组装 graph        | [`src/graph.ts`](../../src/graph.ts) | 144 行 | 合并工具 → 拼 prompt → 调 createReactAgent → 返回 |

---

## 3. 打开看几个关键文件

### `src/graph.ts` — 主入口

```ts
// src/graph.ts 核心（简化版）
export function createDeepAgent(params) {
  const { tools = [], instructions, model, subagents = [] } = params;

  // ① 内置工具
  const allTools = [...BUILTIN_TOOLS, ...tools];

  // ② 如果有 subagents，创建 task 工具
  if (subagents.length > 0) {
    const taskTool = createTaskTool({ subagents, tools: toolsMap, model, stateSchema });
    allTools.push(taskTool);
  }

  // ③ 拼 prompt
  const finalInstructions = instructions ? instructions + BASE_PROMPT : BASE_PROMPT;

  // ④ 调 createReactAgent
  return createReactAgent({
    llm: model,
    tools: allTools,
    stateSchema,
    messageModifier: finalInstructions,
  });
}
```

对照我们 ch06 的代码：我们手动做的每一步（定义工具列表、创建 task 工具、拼 prompt、调用 createReactAgent 或 StateGraph），`createDeepAgent` 都在做——只是它把这些步骤封装成了一个函数调用。

### `src/subAgent.ts` — 和我们 ch06 的 task 工具对照

```ts
// src/subAgent.ts 核心（简化版）
export function createTaskTool(inputs) {
  const { subagents, tools, model, stateSchema } = inputs;

  // 预编译 agents
  const agentsMap = new Map();
  for (const subagent of subagents) {
    const reactAgent = createReactAgent({
      llm: model,
      tools: subagentTools,
      stateSchema,
      messageModifier: subagent.prompt,
    });
    agentsMap.set(subagent.name, reactAgent);
  }

  // 返回 task 工具
  return tool(async (input, config) => {
    const currentState = getCurrentTaskInput();

    // context isolation：messages 是 FRESH 的
    const modifiedState = {
      ...currentState,
      messages: [{ role: "user", content: input.description }],
    };

    const result = await reactAgent.invoke(modifiedState, config);

    return new Command({
      update: {
        files: result.files || {},
        messages: [new ToolMessage({ content: result.messages?.slice(-1)[0]?.content, ... })],
      },
    });
  }, { name: "task", ... });
}
```

**和我们 ch06 写的 taskTool 逐行对应。**

### `src/prompts.ts` — 理解 "prompt 为什么这么长"

打开 [`src/prompts.ts`](../../src/prompts.ts)，你会看到 `WRITE_TODOS_DESCRIPTION` 是一个 **177 行的字符串**，包含：

- 什么时候该用、什么时候不该用的对比
- 6 个 `<example>` + `<reasoning>` 块
- 任务状态管理的详细规则
- 任务完成判定标准

对照我们 ch04 写的 `WRITE_TODOS_DESCRIPTION`（约 30 行）——概念一样，但 deepagents 的版本**更加冗长、更加具体、包含更多 few-shot examples**。

> 这不是因为 deepagents 的作者喜欢写长文——这是因为**在生产环境里，prompt 的每一条规则都对应一次"agent 犯过的错"**。每次 agent 表现出一种你不想要的行为，你就在 prompt 里加一条规则。长 prompt 是"经验的结晶"。

---

## 4. Deep Agents = 配置 + 约定

最终理解：

> **Deep Agents 不是一个新的执行引擎。它是 ReAct Agent + 一组特定的工具 + 一份特定的 state schema + 一份特定的 prompt。**

它是一个"配置 + 约定"的封装。你完全可以不用 deepagents 库，像我们在 ch01-06 里做的那样自己搭——因为底层就是 LangGraph 的标准原语。

deepagents 库的价值在于：
1. 把"业内验证过的模式"打包好了（4 个 pillar）
2. 把"生产级 prompt"写好了（`src/prompts.ts` 里几百行经验结晶）
3. 把工具的接口约定标准化了（Command、ToolMessage、getCurrentTaskInput）
4. 一行 `createDeepAgent()` 搞定所有接线

---

## 5. 接下来读什么

➡️ **下一章**：[08 · （可选）Human-in-the-Loop](../08-interrupts/README.md)
