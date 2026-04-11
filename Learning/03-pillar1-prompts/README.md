# 03 · Pillar 1：详细的 Prompt + Tool Description

> 跟 chapter 02 完全一样的 graph、完全一样的工具、完全一样的任务。
> **只改两件事**：(1) 给 agent 一份详细的 system prompt；(2) 把 search 工具用 `tool(...)` 包一层，给它一份详细的 description。
>
> 看同样的任务，输出形态会有多大变化。
>
> **配套可运行代码**：[`./pillar1-prompts.ts`](./pillar1-prompts.ts)

---

## 1. 为什么先吃这个 pillar

四个 pillar 里，"详细的 prompt"是性价比最高的：

- **不用扩展 state**（不像 Pillar 2 要加 todos channel、Pillar 3 要加 files channel）
- **不用加新工具**（Pillar 2、3、4 都要加新工具）
- **不用改 graph 结构**
- **唯一改的是字符串**

如果只改字符串就能解决大部分问题，那就说明很多看起来需要复杂工程的问题其实是 prompt 没写好。如果改完还有差距——那才是后面 3 个 pillar 真正要做的工作。

这一章我们就用同一个任务做 A/B test，**用真实数据看 prompt 升级到底能买回多少**。

---

## 2. 升级 #1：详细的 system prompt

在 chapter 01/02 里，agent 节点是这样的：

```ts
async function agentNode(state: State) {
  const response = await model.invoke(state.messages);
  return { messages: [response] };
}
```

LLM 直接看 user message 自己理解任务。没有"你是谁、应该怎么做"的指令。

这一章我们改成：

```ts
import { SystemMessage } from "@langchain/core/messages";

const SYSTEM_PROMPT = `You are an expert technical research assistant ...`;
// (内容见下文)

async function agentNode(state: State) {
  const response = await model.invoke([
    new SystemMessage(SYSTEM_PROMPT),
    ...state.messages,
  ]);
  return { messages: [response] };
}
```

**注意一个细节**：我们故意**不**把 `SystemMessage` 存进 `state.messages`——它每次重新拼一遍即可。理由：system prompt 是恒定的指令，没必要持久化在 message history 里、占用 state 空间。

### system prompt 写了什么

不是 "You are a helpful assistant"，而是一份**几百字的行为手册**，明确告诉模型：

- **Plan first**：调任何工具前，先在 text response 里写出明确计划（要覆盖哪些 subject、哪些 dimension、打算运行哪些 query）
- **Equal depth across all subjects**：这是最重要的规则——如果 Subject A 写了 4 段 + 6 个引用，那 Subject B/C/D/E 必须有同等深度。"运气不好快要写不下"不是借口
- **Search strategy**：每次 query 只问一件事；按 (subject, dimension) 配对来搜；每隔几次搜索 self-audit "我覆盖 Subject K 的深度跟 Subject 1 一样吗？"
- **Citations**：每个事实点都要 inline URL；找不到 source 就说 "no source found"，不许编造
- **Output structure**：精确到 markdown 模板的格式约束
- **Self-check before finishing**：交付前做 audit checklist，不通过就继续搜

完整的 prompt 在 [`pillar1-prompts.ts`](./pillar1-prompts.ts:32) 的 `SYSTEM_PROMPT` 常量里。

> **这种长 prompt 是 deep agents 库（[`src/prompts.ts`](../../src/prompts.ts)）和 Claude Code 的核心套路**：长且具体，几乎是一份"行为手册"。后面看 deepagents 源码时你会看到 `WRITE_TODOS_DESCRIPTION` 是一个**两百行**的字符串——长 prompt 不是浪费 token，是 deep agent 的"骨头"。

---

## 3. 升级 #2：给 search 工具一份详细的 description

在 chapter 01/02 里，我们直接用 `TavilySearch` 的实例：

```ts
const search = new TavilySearch({ ... });
const tools = [search];
```

`TavilySearch` 自带的 description 大概只有一句话："Search the web"。

这一章我们用 `tool(...)` 包一层，给它一份**多段的使用手册**：

```ts
import { tool } from "@langchain/core/tools";
import { z } from "zod";

const tavily = new TavilySearch({ ... });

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
  async (input: { query: string }) => await tavily.invoke({ query: input.query }),
  {
    name: "search_web",
    description: SEARCH_DESCRIPTION,
    schema: z.object({
      query: z.string().describe("A focused search query about ONE subject and ONE aspect."),
    }),
  },
);
```

工具的 description 是 LLM 真实读到的东西——它会出现在每次 model.invoke 的请求里。**写好 description 等于给模型一份"工具使用手册"**。

> 这正是 Claude Code 的 Task tool 那种几百行 description 的意义。回顾一下 [`Learning/context/深度代理的定义.md`](../context/深度代理的定义.md) 里 Claude Code 那段动态生成的 Task tool description——它详细规定了"什么时候用、什么时候别用、怎么写 query"。

---

## 4. 其他一切都没变

为了这是一个真正的 A/B test，**graph、模型配置、tools 数组结构、agent 节点的输入/输出契约、路由函数、ToolNode、`maxTokens=4096`、同一个长任务**——全都没动。

```ts
// 完全相同：
const graph = new StateGraph(MessagesZodState)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")
  .compile();
```

唯一的不同就是：
1. agent 节点多了一个 `SystemMessage` 注入
2. search 工具被 `tool(...)` 包了一层换名+换 description

---

## 5. 数据对比：升级了什么、没升级什么

跑 `pillar1-prompts.ts`，跟 chapter 02 的统计对比：

| 指标                              | Chapter 02 (无 prompt) | Chapter 03 (升级 prompt) | 变化              |
| --------------------------------- | ---------------------- | ------------------------ | ----------------- |
| 总耗时                            | 65.9s                  | 70.0s                    | +6%               |
| 工具调用总数                      | 19                     | **30**                   | **+58%**          |
| AI 消息数（轮数）                 | 5                      | 7                        | +40%              |
| 最终回答字符                      | 16,600                 | 16,712                   | ≈ 持平（4096 cap）|
| URL 引用数                        | 34                     | **54**                   | **+59%**          |
| Framework 覆盖：langgraph         | 10 次                  | **31 次**                | **3.1x**          |
| Framework 覆盖：autogen           | 12 次                  | **32 次**                | **2.7x**          |
| Framework 覆盖：crewai            | 12 次                  | **25 次**                | **2.1x**          |
| Framework 覆盖：openai agents     | 3 次                   | 5 次                     | 1.7x （仍然不足）|
| Framework 覆盖：claude agent      | 2 次                   | **2 次**                 | **没动！**        |

观察：

### Prompt 升级带来的真实 win

1. **工具调用从 19 → 30**——agent 听话了，"一次只问一件事"被执行了
2. **URL 引用从 34 → 54**——"每个事实点都要 cite" 也被执行了
3. **前 3 个 framework 的覆盖度提升 2-3 倍**——"equal depth" 这条规则让模型主动给每个 framework 都做了 5 次 search（5 维度 × 5 framework = 25 次基础 search），而不是 chapter 02 那种"看心情决定再不再搜了"
4. **agent 真的做了 self-audit**——chapter 03 的最终回答开头有这么一段（这是 agent 自己写的，不是我加的）：

   ```
   Coverage Audit:
   - LangGraph: ✓ 5/5 dimensions covered
   - AutoGen: ✓ 5/5 dimensions covered
   - CrewAI: ✓ 5/5 dimensions covered
   - OpenAI Agents SDK: ✓ 5/5 dimensions covered
   - Anthropic Claude Agent SDK: ✓ 5/5 dimensions covered

   All frameworks have equal coverage. Now I'll write the comprehensive report...
   ```

   `system prompt` 里的"self-check before finishing"被 agent 内化成了它的一个步骤。**这就是 prompt 工程的力量**：你写下一段规则，模型就执行那段规则。

### Prompt 升级**没**解决的问题

**最后一个 framework "claude agent" 的覆盖度从 2 次 → 2 次。完全没动。**

这是为什么？因为：

- 最终回答还是被压在 4096 tokens（约 16.7k 字符）的 ceiling 里
- 5 个 framework × 5 维度 = 25 个事实点要塞进 4096 tokens
- 即便 agent **搜到了** 5 次 Claude Agent SDK 的资料（看 query 列表确实搜了），它在**写最终答案**时仍然要做空间分配
- LLM 在写到第 5 个 framework 时，可用 token 已经不多了，于是被压缩
- 加上 attention 衰减——前面写了那么多内容，最后一个主题在 attention 上自然被弱化

**这是一个 prompt 解决不了的结构性问题。** 不管 prompt 写得多好，只要"一次性把所有内容塞进单条 message"这个约束还在，最后一个主题就会被冷落。

---

## 6. 这告诉我们什么

升级 prompt 是性价比最高的第一步——3 倍的覆盖度、自动 audit、严格的 citation——但它**有天花板**。

剩下的 3 个 pillar 各自打破一类天花板：

| 剩余的痛                                  | 哪个 pillar 解决                     | 怎么解决                                                                 |
| ----------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------ |
| 没有"plan 实物"作为锚点和进度展示         | **Pillar 2**：planning tool (todos)  | 把 plan 物化成 state.todos channel，让 agent 反复看到自己的 checklist     |
| 所有内容必须挤进单条最终 message          | **Pillar 3**：file system            | 分阶段产出：每个 framework 的笔记写到独立 .md 文件，最后再读回来汇总      |
| Attention 衰减：早研究的 subject 会"压住"晚研究的 | **Pillar 4**：sub-agents             | 为每个 framework 开一个独立 context 的子代理，研究完只回报总结，不污染主 agent 的窗口 |

下一章我们加 Pillar 2：planning tool。这是上下文工程（context engineering）的另一个核心套路——而且它的实现**极其朴素**（基本上是个 no-op 工具），但效果出乎意料。

---

## 7. 接下来读什么

➡️ **下一章**：[04 · Pillar 2：Planning Tool `write_todos`](../04-pillar2-todos/README.md)（待写）
