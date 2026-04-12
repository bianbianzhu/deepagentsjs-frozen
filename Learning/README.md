# Deep Agents 学习路径

> **从一个最朴素的 ReAct loop 出发，一个 pillar 一个 pillar 地把它"长"成一个 deep agent**——最后再回头看 `deepagentsjs` 这个 repo，会发现它就是我们一路搭出来的东西的封装。

本目录不是"读 repo 的导览"，而是"造一个等价物的指南"。每一章是一个**独立 folder**，里面包含：

- `README.md` —— 章节正文（概念 + 走读）
- `*.ts` —— 一个或多个**可直接 F5 运行**的最小脚本

章与章之间是**增量 diff**——你能清楚看到"加这一个 pillar 之前 vs 之后"的区别。

---

## 学到什么

`Deep Agents` 是相对于 "shallow agent"（LLM 在 loop 中调用 tool）的进化版本。它把四个被 Deep Research / Manus / Claude Code 等应用反复验证过的 pillar 抽象成一个通用库：

1. **Detailed Prompt** —— 精心写就的系统提示和工具描述，引导 LLM 正确使用其他三个 pillar
2. **Planning Tool** —— `write_todos`，让 agent 在执行前先制定计划（本质上是个 no-op 的上下文工程技巧）
3. **Mock Filesystem** —— 用 state 当文件系统，给 agent 一个 out-of-context 的 memory（context offloading）
4. **Sub-Agents** —— 通过 `task` 工具把任务分发给独立上下文的子代理（context isolation）

`createDeepAgent()` 把这四件事打包好，底层基于 LangGraph 的 `createReactAgent`。

> 想了解概念背景，先看 [`./context/深度代理的定义.md`](./context/深度代理的定义.md)。

---

## 学习路径

按"先造原始版 → 暴露问题 → 一个 pillar 一个 pillar 加进去 → 回头对照真 repo"的顺序：

| #  | 章节                                                                  | 主线动作                                                       |
| -- | --------------------------------------------------------------------- | -------------------------------------------------------------- |
| 00 | [概览](./00-overview/README.md)                                       | Deep Agents 是什么、四件套、和 ReAct 的关系                    |
| 01 | [从零写一个 ReAct loop](./01-react-from-scratch/README.md)            | 用 `StateGraph + ToolNode` 手写 ReAct，**不**用 prebuilt       |
| 02 | [ReAct 的天花板](./02-react-fails-on-deep-tasks/README.md)            | 让 01 的 agent 做一件长任务，看它怎么"散架"                    |
| 03 | [Pillar 1：详细 Prompt](./03-pillar1-prompts/README.md)               | 不加新工具，只升级 prompt，看行为质变                          |
| 04 | [Pillar 2：Planning Tool](./04-pillar2-todos/README.md)               | 加 no-op 的规划工具 + 扩展 `state.todos` channel               |
| 05 | [Pillar 3：Mock File System](./05-pillar3-files/README.md)            | 加 `ls/read/write/edit_file` + 扩展 `state.files`              |
| 06 | [Pillar 4：Sub-Agents](./06-pillar4-subagents/README.md)              | 把一个 ReAct agent 当工具暴露出来，理解 context isolation      |
| 07 | [回头看 deepagentsjs](./07-compare-with-deepagents/README.md)         | 打开 `src/graph.ts`，对照我们 01-06 一路造的东西               |
| 08 | [（可选）Human-in-the-loop](./08-interrupts/README.md)                | `postModelHook` + `interrupt()`                                |
| 09 | [实战：research-agent 走读](./09-research-example/README.md)          | 完整示例收尾                                                   |

---

## 怎么运行配套代码

**前提**：

- Node ≥ 22.6（原生支持 `.ts`，无需 tsx / build）—— 本仓库实测 Node 24 OK
- `.env` 已配（在 repo 根目录）：
  - `ANTHROPIC_API_KEY`
  - `TAVILY_API_KEY`
  - `ANTHROPIC_MODEL`（可选，默认 `claude-haiku-4-5-20251001`）

**关于 model 选择**：所有 Learning 脚本通过 `process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001"` 读取 model。要换 model（比如换成 Sonnet 跑得更聪明、Opus 跑更大的任务），改 `.env` 即可，不用动任何代码。

**方式 1：VS Code 调试器（推荐）**

1. 在 VS Code 中打开任一 `Learning/<chapter>/*.ts` 文件
2. 在想停下的行号左侧点一下打断点
3. 按 **F5**（运行配置 "Debug current file"，定义在 `.vscode/launch.json`）

**方式 2：命令行直跑**

```bash
node Learning/01-react-from-scratch/react-from-scratch.ts
```

`.env` 通过脚本头部的 `import "dotenv/config"` 自动加载，所以这两种方式都不用手动 export 环境变量。

---

## 章节状态

- [x] `README.md`（本文件）
- [x] `00-overview/`
- [x] `01-react-from-scratch/` ✅ 已验证可运行
- [x] `02-react-fails-on-deep-tasks/` ✅ 已验证可运行
- [x] `03-pillar1-prompts/` ✅ 已验证可运行
- [x] `04-pillar2-todos/` ✅ 已验证可运行
- [x] `05-pillar3-files/` ✅ 已验证可运行
- [x] `06-pillar4-subagents/` ✅ 已验证可运行
- [x] `07-compare-with-deepagents/`
- [x] `08-interrupts/`
- [x] `09-research-example/`
