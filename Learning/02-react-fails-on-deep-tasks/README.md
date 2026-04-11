# 02 · ReAct 的天花板：让它处理一个长任务看会发生什么

> 这一章不引入任何新概念，也不写任何新代码逻辑。我们把 chapter 01 那个 50 行的 ReAct agent 原样搬过来（只把 `maxTokens` 从 2048 提到 4096，给它充足预算），喂一个真正"长"的任务，看它怎么散架。
>
> 这就是后面 4 个 pillar 一一登场的动机。
>
> **配套可运行代码**：[`./react-fails-on-deep-tasks.ts`](./react-fails-on-deep-tasks.ts)

---

## 1. 我们要喂给它的任务

```text
Research and compare 5 popular open-source AI agent frameworks
released or actively maintained in 2025:
LangGraph, AutoGen, CrewAI, OpenAI Agents SDK, Anthropic Claude Agent SDK.

For EACH framework, cover all five of these dimensions:
1. Primary language(s) and runtime
2. Core design philosophy
3. Typical use case
4. Key strengths
5. Notable limitations

Then write a concrete recommendation paragraph for EACH of these
three user types:
(a) academic research team
(b) early-stage SaaS startup
(c) Fortune 500 enterprise

Provide a URL citation for every factual claim. Be thorough.
```

形式上需要交付：

- **5 × 5 = 25 个事实点**（5 个 framework，每个 5 个维度）
- **3 段针对不同用户的推荐**
- **大量 URL 引用**

这种任务对一个 vanilla ReAct 是地狱模式。先猜：它会完成吗？会，部分会。但**完成的方式会暴露出 4 个深层问题**——这正是后面 4 个 pillar 要修的。

---

## 2. 脚本说明

`react-fails-on-deep-tasks.ts` 95% 是 chapter 01 的复制粘贴。三处不同：

1. `maxTokens: 4096`（chapter 01 是 2048）—— 给它充足预算，避免我们误以为是"token 不够"导致失败
2. 末尾加了一段**结构性自检**代码：自动数每个 framework 出现几次、每个维度有没有覆盖、URL 有几个
3. 末尾打印**每一次 tool call 的 query**，让你看到 agent 的搜索策略

跑：

```bash
node Learning/02-react-fails-on-deep-tasks/react-fails-on-deep-tasks.ts
```

或在 VS Code 里打开 `.ts` 文件按 F5。

---

## 3. 我跑出来的数据

> 你的输出会因模型实际行为略有不同，但**形态**应该一致。

```
========== 执行统计 ==========
总耗时:        65.9s
总消息数:      25
AI 消息数:     5
工具调用总数:  19
最终回答字符: 16600

========== framework 覆盖 ==========
  langgraph            出现 10 次
  autogen              出现 12 次
  crewai               出现 12 次
  openai agents        出现 3 次     ← 注意
  claude agent         出现 2 次     ← 注意

========== 维度覆盖 ==========
  language/runtime     OK
  design philosophy    OK
  use case             OK
  strengths            OK
  limitations          OK

========== 用户推荐覆盖 ==========
  academic research    OK
  saas startup         OK
  fortune 500          OK

========== citation ==========
  URL 数量: 34
```

肉眼一看：**完成了**。所有维度 OK，所有用户类型 OK，34 个 URL 引用。

但仔细看 framework 覆盖那一栏 ——

---

## 4. 表面"完成"，实际有四种深层问题

### 问题 1：Attention 衰减——后面的 framework 被严重稀释

```
langgraph     10 次
autogen       12 次
crewai        12 次
openai agents  3 次
claude agent   2 次
```

前 3 个 framework 各得到 10 次以上的提及，后 2 个只有 2-3 次。这不是巧合——这是**经典的 long-context attention degradation**。

随着 context window 越填越满（每一次 tool 返回都把整个搜索结果塞进 messages 里），LLM 对"早期写过的东西"的注意力远高于"晚加入的东西"。后面的 framework 被淹没了，只能给一两段敷衍。

> 这就是 deep agents 文档里反复强调的"context engineering"的核心痛点：**当上下文超过某个长度阈值，模型实际表现会渐渐退化**。即便它"技术上还在响应"，质量已经在悄悄打折。

### 问题 2：纯串行的 19 次 search，没有任何并行

观察 tool call 顺序：

```
1.  LangGraph 2025 open-source AI agent framework
2.  AutoGen Microsoft 2025 AI agent framework
3.  CrewAI 2025 open-source agent framework
4.  OpenAI Agents SDK 2025
5.  Anthropic Claude Agent SDK 2025
6.  LangGraph Python TypeScript language runtime stateful agents
7.  AutoGen multi-agent conversational pattern programming
8.  CrewAI Python role-based agent orchestration architecture
9.  OpenAI Agents SDK Python TypeScript provider-agnostic features
10. Claude Agent SDK Python context engineering tool use design
11. LangGraph limitations challenges production deployment
12. AutoGen limitations token costs debugging challenges
13. CrewAI limitations scaling constraints enterprise readiness
... (持续 19 次)
```

每一轮 LLM 都只发一个 tool call，等结果回来，再发下一个。**5 个 framework × 至少 4 个维度 = 必然 20 个 search**——没法避开。

为什么不并行？因为我们的 agent 节点一次只调一次 model.invoke，model 一次最多产出几个 tool_calls（理论上 LLM 可以一次返回多个 tool_calls，但在长 context 下它倾向于一次只发一个）。整个 65.9s 几乎全花在等 tool 返回上。

如果有 sub-agent 机制，主 agent 可以一次性 fork 出 5 个研究员（每人负责一个 framework），并行跑完，每人只回一段总结——总耗时会从 65s 降到 ~15s，且每个 framework 的覆盖深度都一致。

### 问题 3：用户完全看不到"plan"

你看 agent 的输出会发现：它从头到尾**没有告诉用户它打算怎么做**。它直接开干，做完之后给你一坨 16k 字符的 markdown。

这有两个坏处：

- **用户体验差**：用户不知道 agent 在做什么、卡在哪了、还要多久
- **agent 自己也看不到全局**：因为没有"plan"作为锚点，做到一半时它没有任何机制能"对照计划检查进度"。这就是为什么后面的 framework 被忽略——它从来没有"我必须给每个 framework 同等深度"的约束

### 问题 4：所有内容必须挤进最后一条 message

最终回答 16,600 字符。这意味着 LLM 必须在**一次** `model.invoke()` 里把：

- 5 × 5 = 25 个事实点
- 3 段推荐
- 34 个 URL

全部拼进一个 4096-token 的输出。它要么压缩，要么截断，要么牺牲深度。

如果有 file system，agent 完全可以分阶段产出：先把每个 framework 的笔记写进 `langgraph.md` / `autogen.md` / ...，最后再读回来汇总成一份报告。每个阶段的输出都能从容、深入。

---

## 5. 四种问题 vs 四个 pillar

把上面观察到的失败一一对应到 deep agents 的 4 个 pillar：

| 失败模式                                  | 表现                              | 后面哪个 pillar 解决               |
| ----------------------------------------- | --------------------------------- | ---------------------------------- |
| Agent 不知道"该做到什么程度"              | 后面的 framework 被敷衍带过       | **Pillar 1**：详细的 system prompt |
| 用户看不到 plan，agent 也不能自检进度     | 没有任何"我做到第几步了"的锚点    | **Pillar 2**：planning tool（todos） |
| 长输出必须挤进单条 message                | 4096 tokens 装不下 25 个事实点    | **Pillar 3**：file system          |
| Attention 衰减，纯串行 search             | 后期 framework 注意力被前期淹没   | **Pillar 4**：sub-agents           |

---

## 6. 一个有意思的对比

我们什么都不加，**只升级 system prompt 和 tool description**——能解决多少？

下一章就来试。这是性价比最高的 pillar，**不用扩展 state，不用加新工具，不改 graph 结构**——只改字符串。

如果 prompt 升级就能让"覆盖均匀度"大幅提升，那就说明很多看起来需要复杂工程的问题其实是 prompt 没写好；如果 prompt 升级**不能**完全解决（很可能不能），那剩下的差距就是后面 3 个 pillar 真正要做的工作。

---

## 7. 接下来读什么

➡️ **下一章**：[03 · Pillar 1：详细的 Prompt + Tool Description](../03-pillar1-prompts/README.md)
