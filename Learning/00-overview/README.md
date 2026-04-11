# 00 · Deep Agents 概览

> 这一章不看任何源码，先把"为什么有这个库 / 它在解决什么问题 / 它和 ReAct 的关系是什么"想清楚。后面的章节全部基于这里的概念。

---

## 1. 为什么需要 Deep Agents

最简单的 agent 模式是：**把 LLM 放进一个 loop，让它持续调用工具直到任务完成**。这就是 ReAct（Reason + Act）模式的基本形态，LangGraph 的 `createReactAgent` 就是这个模式的标准实现。

这种 agent 在简单任务上工作得很好：查个天气、做个加法、读一个文件。但当任务变长、变复杂时，它会暴露出几个问题：

- **不会规划**：每一步都靠"下一步该做什么"的直觉，没有全局视角
- **容易丢上下文**：每一次工具调用结果都堆进 message history，几十轮后核心目标早就被淹没
- **没有持久记忆**：除了 message history 没有别的 memory，无法分阶段输出
- **不会分工**：所有工作都由一个 agent 在同一个 context 里做

应用层面，Deep Research、Manus、Claude Code 这些"看起来很厉害"的 agent 不是靠模型更强，**而是靠围绕模型加了一组结构**。Deep Agents 把这套结构抽象成了一个通用库。

---

## 2. 四件套（The Four Pillars）

Deep Agents 的核心是**四个组件组合**的结果：

### (1) Planning Tool —— `write_todos`

让 agent 在做事前先把任务分解写下来。

技术上 todos 不"驱动"任何执行，它只是写在 state 里给 agent 自己看的提醒。但配合精心设计的 prompt（"必须把任务标记为 in_progress 后再开始"、"完成后立刻 mark completed"），强迫模型**先规划再行动**，并且让人类可以观察 agent 的进度。

### (2) Sub-Agents —— `task` 工具

让主 agent 能把一个子任务"分包"给一个独立的 sub-agent。

这里的关键不是"分工"本身，而是 **context isolation**：sub-agent 在自己的 message history 里工作，完成后只把最终结果回报给主 agent，**不污染主 agent 的上下文窗口**。这使得主 agent 可以从容处理大量子任务而不被淹没。

例子：研究员主 agent 开一个 sub-agent 去搜某个具体话题，sub-agent 内部可能调了 20 次 `internet_search`，但回到主 agent 时只剩下一段总结。

### (3) Mock Filesystem —— `ls / read_file / write_file / edit_file`

不是真的文件系统，而是把 state 里的一个 `files: Record<string, string>` 当成"文件"来用。

Agent 可以把中间产物（草稿、数据、计划）写到文件里，需要时再读出来。这是一种 **out-of-context memory**：文件内容存在于 state 里，但**不会持续占据 message history**。这一点非常关键——它把"长篇内容"和"对话上下文"解耦了。

为什么要"mock"？因为 Deep Agent 设计成 framework 层面通用、可在任意环境运行（包括沙箱、浏览器、CI），不能假设有真的文件系统可用。当然，如果你自己的环境有真 fs，可以用真 fs 工具替换掉这套 mock 工具。

### (4) Detailed Prompt

不是一段简单的 "You are a helpful assistant"，而是**一组很长、很具体的 prompt**，每个工具自带一份详尽的"使用指南"。

Prompt 里大量使用 examples、reasoning 解释、何时该用 / 何时不该用的对比。**Prompt 才是把上面三件套真正粘合起来的东西**——没有它们，工具放在那里也没人会正确地用。这是 deep agents 实现里"代码量看起来不大但分量很重"的部分，第 06 章会专门讲。

---

## 3. 它在 LangGraph 里是什么位置

`createDeepAgent()` 不是从零造的 agent runtime。它做的事情其实是：

```
createDeepAgent(params)
  ↓
  把内置工具（write_todos + ls / read / write / edit_file）+ 用户工具 + task 工具组合起来
  ↓
  把用户的 instructions + BASE_PROMPT 拼起来
  ↓
  扩展 state schema（messages + todos + files）
  ↓
  调用 LangGraph 的 createReactAgent(...)
  ↓
  返回一个 LangGraph 编译好的 graph
```

换句话说：

> **Deep Agents = ReAct Agent + 一组特定的工具 + 一份特定的 state schema + 一份特定的 prompt**

它是一个"配置 + 约定"的封装，而不是新的执行引擎。

理解这一点很重要：**你完全可以不用 `deepagents` 库，自己用 langgraph 直接拼出一个等价的东西**。Deep Agents 提供的价值是把"业内验证过的模式"打包好，让你不必重新发明轮子。

---

## 4. 一张示意图

```
     ┌─────────────────────────────────────────────────┐
     │           主 Agent  (createReactAgent)           │
     │                                                 │
     │   prompt = instructions + BASE_PROMPT           │
     │   state  = { messages, todos, files }           │
     │                                                 │
     │   tools = [                                     │
     │     write_todos,            ← 规划              │
     │     ls, read_file,                              │
     │     write_file, edit_file,  ← Mock FS           │
     │     ...用户自定义工具,                          │
     │     task,                   ← 调度子代理        │
     │   ]                                             │
     └─────────────────────────────────────────────────┘
                          │
                  task("...", "research-agent")
                          │
                          ▼
     ┌─────────────────────────────────────────────────┐
     │       Sub-Agent  (也是一个 createReactAgent)     │
     │                                                 │
     │   独立的 messages（context isolation）           │
     │   共享 files（共享 mock 文件系统）               │
     │   只有自己被允许的 tools                         │
     └─────────────────────────────────────────────────┘
```

注意这张图里 sub-agent 和主 agent **共享 files 但不共享 messages**——这是 deep agents 设计的精髓之一，第 04 章会详细解释为什么。

---

## 5. 一个最小心智模型

如果要用一句话概括 Deep Agents 在做什么：

> 它给 ReAct agent 加了"草稿本"（todos）、"硬盘"（files）和"分身术"（sub-agents），并且用一长串 prompt 教会 agent 怎么用这些东西。

剩下的都是工程实现细节。

---

## 6. 接下来读什么

继续看 [01 · 从零写一个 ReAct loop](../01-react-from-scratch/README.md)。下一章我们不读 deepagentsjs 的代码，而是用 LangGraph 的原始 graph 原语手写一个最朴素的 ReAct agent——这是后面所有章节的"第 0 帧"。
