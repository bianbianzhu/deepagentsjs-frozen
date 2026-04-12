# 06 · Pillar 4：Sub-Agents (`task` 工具)

> 这是最后一个 pillar，也是效果最戏剧性的一个。
>
> 我们让主 agent 把"研究某个 framework"这件事**整个分包**给一个独立的 sub-agent。Sub-agent 在**自己的 message history** 里工作（context isolation），做完只把文件 + 一句总结交回来。主 agent 永远不会看到 sub-agent 的中间 search 结果——**context 不被污染**。
>
> **配套可运行代码**：[`./pillar4-subagents.ts`](./pillar4-subagents.ts)

---

## 1. Chapter 05 还剩什么问题

看 ch05 的 framework 覆盖数据：

```
langgraph     79 次
autogen       63 次
crewai        55 次
openai agents  8 次
claude agent  13 次
```

文件大小已经基本均匀了（7-11k），但**关键词密度**仍然是一条递减 gradient。原因是主 agent 在写第 5 个 framework 的文件时，它的 messages 里堆着前 4 个 framework 的所有 search 结果（25 条 search + 25 条 ToolMessage）。

写到后面，agent 在一锅粥里游泳。File system 解了 OUTPUT 端的拥堵，但**INPUT 端（messages）还是一个共享大池子**。

---

## 2. 核心概念：Context Isolation

Sub-agent 的核心不是"分工"——是**隔离**。

```
主 Agent 的 messages:                   Sub-Agent 的 messages:
┌─────────────────────────────────┐    ┌─────────────────────────────────┐
│ [user] Research 5 frameworks... │    │ [user] Research LangGraph:      │
│ [ai] 调 write_todos             │    │        language, philosophy,    │
│ [tool] Updated todos            │    │        use case, strengths,     │
│ [ai] 调 task(LangGraph, ...)    │    │        limitations. Write to    │
│                                 │    │        langgraph.md.            │
│ ← 永远不会看到下面的东西 →       │    │ [ai] 调 search_web             │
│                                 │    │ [tool] LangGraph 搜索结果...    │
│                                 │    │ [ai] 调 search_web             │
│                                 │    │ [tool] LangGraph 搜索结果...    │
│                                 │    │ [ai] 调 write_file             │
│                                 │    │ [tool] Wrote 14221 chars to...  │
│                                 │    │ [ai] Done. LangGraph is a...    │
│                                 │    └─────────────────────────────────┘
│                                 │                    │
│ [tool] "Done. LangGraph is..." ◄─────── 只有最后一条 message 回来
│                                 │
│ (state.files 里 langgraph.md    │
│  被 fileReducer merge 进来了)   │
└─────────────────────────────────┘
```

关键点：

- Sub-agent 拿到的 messages **只有一条**——任务描述
- Sub-agent 做的 5 次 search、5 次 ToolMessage 结果，**全部留在 sub-agent 自己的 context 里**
- 回到主 agent 的只有：(1) 最后一条总结 message；(2) sub-agent 写的 files（通过 `fileReducer` merge）
- 主 agent 在处理第 5 个 framework 时，它的 messages 里**完全没有**前 4 个 framework 的 search 结果

这就是 deep agents 文档里说的 "上下文隔离" 和 "go deep into rabbit hole but don't bubble back up to the main agent"。

---

## 3. 实现：把 sub-agent 包成一个 `task` 工具

### 3.1 用 `createReactAgent` 预先编译 sub-agent

```ts
import { createReactAgent } from "@langchain/langgraph/prebuilt";

const researchAgent = createReactAgent({
  llm: baseModel,         // 不用自己 bindTools，createReactAgent 内部处理
  tools: [search, writeFile, readFile, ls],
  stateSchema: State,     // 共享 state schema（所以 files 和 todos 可以在两边流动）
  messageModifier: SUB_AGENT_PROMPT,  // 相当于 system prompt
});
```

注意 **`createReactAgent` 就是我们在 chapter 01 手动搭建的那个 StateGraph 的封装**。我们在 ch01 花了 50 行搭的东西，这里一行就搞定了。因为 sub-agent 不需要自定义逻辑——它就是一个标准的 ReAct loop。

但主 agent 我们继续用手动 StateGraph——因为主 agent 的角色是"协调员"，它的行为可能需要更多自定义空间。

### 3.2 `task` 工具的核心：构造 modified state

```ts
const taskTool = tool(
  async (input, config) => {
    const currentState = getCurrentTaskInput<StateType>();

    // 关键的两行——context isolation 的全部秘密：
    const modifiedState = {
      ...currentState,                    // ← 保留 files（共享文件系统）
      messages: [{ role: "user", content: input.description }],  // ← messages 是 FRESH 的
    };

    const result = await researchAgent.invoke(modifiedState, config);

    // 只带回 files + 最终 message
    return new Command({
      update: {
        files: result.files || {},
        messages: [new ToolMessage({
          content: result.messages?.slice(-1)[0]?.content || "Task completed",
          tool_call_id: config.toolCall?.id as string,
        })],
      },
    });
  },
  { name: "task", ... },
);
```

这段代码就是 deepagents [`src/subAgent.ts`](../../src/subAgent.ts) 的简化版。

> **`...currentState` + `messages: [fresh]` 这两行就是 context isolation 的全部秘密。** Sub-agent 拿到 files（可以读之前的笔记），但 messages 是干净的（不被前面框架的 search 结果污染）。

### 3.3 主 agent 不再自己搜索

主 agent 的工具列表里**没有 `search_web`**——它只有 `write_todos`、`task`、`ls`、`read_file`、`write_file`。所有研究工作都通过 `task` 委派。

这是一个架构决策：**主 agent 是协调员，不是执行者**。它的角色从"亲力亲为"变成"计划 → 委派 → 检查 → 汇总"。

---

## 4. 数据六方对比

| 指标                     | Ch02  | Ch03  | Ch04  | Ch05  | **Ch06** |
| ------------------------ | ----- | ----- | ----- | ----- | -------- |
| 总耗时                   | 65.9s | 70s   | 127s  | 194s  | **115s** ⬇️ |
| 主 agent 消息数          | 25    | 38    | 58    | 52    | **24**   |
| 主 agent AI 消息数       | 5     | 7     | 21    | 16    | **8**    |
| 主 agent 搜索次数        | 19    | 30    | 25    | 25    | **0** 🎉 |
| state.files 总字符       | —     | —     | —     | 59k   | **80k**  |
| URL 引用                 | 34    | 54    | 62    | 72    | **148** 🎉 |
| framework: langgraph     | 10    | 31    | 27    | 79    | **93**   |
| framework: autogen       | 12    | 32    | 31    | 63    | **61**   |
| framework: crewai        | 12    | 25    | 35    | 55    | **64**   |
| framework: openai agents | 3     | 5     | 3     | 8     | **15**   |
| framework: claude agent  | 2     | 2     | 0     | 13    | **22** 🎉 |
| 所有 todos 完成          | n/a   | n/a   | NO    | YES   | **YES**  |

### 最惊人的三个数字

1. **URL 引用 72 → 148**（翻倍）。Sub-agent 在干净 context 里搜索更彻底，因为它不被其他框架的结果干扰。

2. **主 agent 搜索 25 → 0**。主 agent 完全没搜过——所有 research 都委派出去了。主 agent 的角色从"亲力亲为"变成"计划-委派-检查-汇总"。

3. **总耗时 194s → 115s**。反直觉——加了 sub-agents 反而更快了。原因：主 agent 的 messages 现在只有 24 条（ch05 是 52 条），每次 model.invoke 的 context 更短、推理更快。

### 文件大小对比

```
                       Ch05           Ch06           变化
langgraph.md           7,664 chars    14,221 chars   +85%
autogen.md             9,290          11,515         +24%
crewai.md              8,936          11,830         +32%
openai_agents.md       9,518          11,631         +22%
anthropic_claude.md   11,125          15,211         +37%
recommendations.md    12,466          15,693         +26%
TOTAL                 58,999          80,101         +36%
```

每个 framework 的文件都更大了——而且大小更均匀（11-15k vs ch05 的 7-11k）。

---

## 5. 为什么文件更大、更均匀？

在 ch05 里，写第 5 个 framework 文件时，主 agent 的 messages 已经堆了 25 次 search 结果，context 很吵，attention 被前面的信息挤压。

在 ch06 里，每个 sub-agent 独立运行，它的 messages 里**只有自己的 search 结果**。写 anthropic 文件的 sub-agent 不知道也不关心 LangGraph 的搜索内容——它在一个干净的小宇宙里做自己的事。

> 这就是为什么 Claude Code 的子 agent、Manus 的子代理、Deep Research 的搜索 agent 都用 context isolation。**不是为了"花哨的多 agent 架构"，是为了给每个子任务一个没有噪声的工作空间**。

---

## 6. 四个 Pillar 全部到齐

至此我们已经一个一个地加上了 deep agents 的四个核心组件。回顾每一步加了什么：

| Chapter | Pillar                       | 加了什么                                          | 解了什么                          |
| ------- | ---------------------------- | ------------------------------------------------- | --------------------------------- |
| 03      | Detailed Prompt              | System prompt + 工具 description                  | Agent 不知道"该做到什么程度"      |
| 04      | Planning Tool                | `write_todos` + state.todos channel               | Agent 没有可观测的 plan           |
| 05      | File System                  | `write_file/read_file/ls` + state.files channel   | 输出被 4096-token 单条 message 卡死 |
| 06      | Sub-Agents                   | `task` tool + createReactAgent 预编译              | Input context 被所有 search 结果污染 |

这四件套组合在一起，就是 **deep agent 的完整架构**。而 deepagentsjs 这个 repo 做的事情，就是把这四件套打包成一个 `createDeepAgent()` 函数调用。

下一章我们打开 repo 源码，逐行对照——你会发现它和我们从 ch01 一路造出来的东西几乎一模一样。

---

## 7. 接下来读什么

➡️ **下一章**：[07 · 回头看 deepagentsjs](../07-compare-with-deepagents/README.md)
