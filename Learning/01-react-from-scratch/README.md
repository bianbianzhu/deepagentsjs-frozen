# 01 · 从零开始：用 LangGraph Graph API 手写一个 ReAct Loop

> **本章不使用 deepagents 库的任何代码，也不使用 LangGraph 的 `createReactAgent` prebuilt。**
> 我们只用 LangGraph 最原始的 graph 原语，亲手把"LLM 在 loop 里调用工具"这件事拼出来。
>
> 这是后面所有章节的"第 0 帧"。从下一章开始，我们会一个 pillar 一个 pillar 地往这上面加东西，直到它长成一个真正的 deep agent。
>
> **配套可运行代码**：[`./react-from-scratch.ts`](./react-from-scratch.ts)
>
> **运行方式**：在 VS Code 中打开 `react-from-scratch.ts`，按 **F5** 启动调试器（依赖 `.vscode/launch.json`，可断点调试）。或者命令行直接 `node Learning/01-react-from-scratch/react-from-scratch.ts`——Node 22+ 原生支持执行 `.ts` 文件，无需 tsx 或 build 步骤。

---

## 1. 我们要造的东西

ReAct = **Re**ason + **Act**。最朴素的 LLM agent 模式：

```
   ┌──────────┐
   │  user    │
   └─────┬────┘
         │
         ▼
   ┌──────────┐         ┌──────────┐
   │  agent   │────────►│  tools   │
   │  (LLM)   │◄────────│  (exec)  │
   └─────┬────┘         └──────────┘
         │
         │  没有 tool_calls 了
         ▼
   ┌──────────┐
   │   END    │
   └──────────┘
```

LLM 看到对话历史 → 决定要不要调工具 → 如果要，输出 `tool_calls` → 我们替它执行 → 把结果塞回对话历史 → 让 LLM 再看一遍。如此循环，直到 LLM 不再返回 `tool_calls`，loop 结束。

整个 ReAct 模式，机制上就是这么简单。

---

## 2. LangGraph 视角：这是一个有 4 条边的有向图

把上面的循环翻译成 LangGraph 的"节点 + 边"模型：

```
                    START
                      │
                      ▼
                  ┌───────┐
        ┌────────►│ agent │──── shouldContinue ──┐
        │         └───────┘                       │
        │                                         │
        │                          ┌──────────────┴──────────────┐
        │                          │                             │
        │                       has tool_calls?               没有
        │                          │                             │
        │                          ▼                             ▼
        │                      ┌───────┐                       ┌─────┐
        └──────────────────────│ tools │                       │ END │
                               └───────┘                       └─────┘
```

四条边：

1. `START → agent`（入口）
2. `agent → tools`（如果路由判定有 tool_calls）
3. `agent → END`（如果路由判定没有 tool_calls）
4. `tools → agent`（无条件回到 agent，让 LLM 看到工具结果）

第 2 和第 3 条合起来叫**条件边（conditional edge）**——实际只有"一根边"，但走到哪个目标节点由一个路由函数动态决定。

---

## 3. State：只需要一样东西 —— `messages`

ReAct loop 的 state 极其简单，只有一个 channel：一个不断增长的 message 列表。每次 agent 节点调 LLM，把响应 append 进去；每次 tools 节点执行工具，把 ToolMessage append 进去。

LangGraph 提供了一个叫 `MessagesZodState` 的现成 schema，专门干这个事：

```ts
import { MessagesZodState } from "@langchain/langgraph";
import { z } from "zod";

// MessagesZodState 是一个 z.ZodObject，
// 它的 messages 字段自带 "append" reducer。
type State = z.infer<typeof MessagesZodState>;
// → { messages: BaseMessage[] }
```

> **为什么用 Zod 而不是 Annotation？** LangGraph JS 现在有两套等价的 state API：`Annotation.Root({...})` 和 `MessagesZodState.extend({...})`。我们选 Zod，因为 **deepagentsjs 用的就是这套**——后面章节回头看 deepagents 源码时可以直接对照，不用切换写法。

---

## 4. 工具：Tavily 网络搜索

```ts
import { TavilySearch } from "@langchain/tavily";

const search = new TavilySearch({
  maxResults: 3,
  tavilyApiKey: process.env.TAVILY_API_KEY,
});
const tools = [search];
```

`TavilySearch` 是 `@langchain/tavily` 直接提供的类，**它本身就实现了 LangChain 的 `StructuredTool` 接口**——所以可以直接放进 `tools` 数组，不需要再用 `tool(...)` 包装。

后面章节我们会看到怎么用 `tool(...)` 写自定义工具，这里先用现成的省事。

---

## 5. 模型 + `bindTools`

```ts
import { ChatAnthropic } from "@langchain/anthropic";

// model 名从 .env 的 ANTHROPIC_MODEL 读取（fallback: Haiku 4.5）
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 2048,
  // 见下文 "关于 invocationKwargs"
  invocationKwargs: {
    top_p: undefined,
  },
}).bindTools(tools);
```

> **关于 model 名称的约定**：本仓库所有 Learning 章节的脚本都通过 `process.env.ANTHROPIC_MODEL` 读取 model，fallback 是 `claude-haiku-4-5-20251001`。要换 model，改 `.env` 即可，不用动代码。
>
> **关于 `invocationKwargs: { top_p: undefined }`**：这是一个针对 `@langchain/anthropic 0.3.25` 的 workaround——这个版本会无条件把 `topP` 默认值 `-1` 发到 Anthropic API，而 Haiku 4.5+ 拒收 `top_p: -1`。**新版 langchain anthropic 已经修复了这个 bug**，但本仓库是 frozen 状态、不升级版本，所以保留这个 workaround。原理：`invocationKwargs` 在请求构造的最后被 spread，能覆盖掉前面的 `top_p: -1`；`top_p: undefined` 在 `JSON.stringify` 时会被自动剔除，等于"不发送"。后面所有章节都会沿用同样的写法（可以当作样板代码忽略）。

**`bindTools` 是这一切的"魔法"所在**。它做的事情是：把每个 tool 的 schema（name + description + input shape）翻译成 Anthropic API 的 tool 定义，每次 `model.invoke(...)` 都把这些定义附带过去。这样 LLM 就知道：

- 它能调用哪些工具
- 每个工具叫什么、做什么
- 每个工具要传什么参数

LLM 在 response 里就可能返回一个带 `tool_calls` 字段的 `AIMessage`——这是一段结构化的"我想调用 search 函数，参数是 {query: ...}"的请求。

> 没有 `bindTools`，LLM 只能输出文本；有了它，LLM 能输出结构化的工具调用意图。**ReAct loop 的全部职责，就是把这些 `tool_calls` 实际执行掉，再把结果还给 LLM 继续推理。**

---

## 6. agent 节点：调一次 LLM

```ts
async function agentNode(state: State) {
  const response = await model.invoke(state.messages);
  return { messages: [response] };
}
```

LangGraph 节点函数的契约：

- **input**：当前完整 state
- **output**：partial state（只包含要更新的字段）

这里我们把 `state.messages`（整个对话历史）丢给绑了工具的 model，得到一个 `AIMessage`，把它包成单元素数组返回。

返回值会被 `messages` channel 的 reducer 合并进 state——而 `MessagesZodState` 的 reducer 是 **append**，所以这个新的 `AIMessage` 会追加到现有 messages 的末尾。

---

## 7. 路由函数：agent 之后去哪？

```ts
function shouldContinue(state: State): "tools" | typeof END {
  const last = state.messages.at(-1) as AIMessage | undefined;
  if (last?.tool_calls && last.tool_calls.length > 0) {
    return "tools";
  }
  return END;
}
```

ReAct 的核心判断，就是这一段 `if`：

- 看 agent 节点产出的最新 `AIMessage`
- 它带 `tool_calls` → LLM 还想干活 → 去 `tools` 节点执行
- 它不带 `tool_calls` → LLM 觉得聊完了 → 跳到 `END`

`END` 是 langgraph 导出的常量（实际值是字符串 `"__end__"`），用来标识"图执行结束"的特殊节点。

---

## 8. tools 节点：`ToolNode` 帮你处理掉所有麻烦事

```ts
import { ToolNode } from "@langchain/langgraph/prebuilt";

const toolsNode = new ToolNode(tools);
```

`ToolNode` 是 langgraph 提供的 prebuilt 节点。它做的事：

1. 从 `state.messages` 里读出最新的 `AIMessage`
2. **并行**执行它里面所有的 `tool_calls`
3. 把每个工具的返回值包装成 `ToolMessage`（自动配上对应的 `tool_call_id`）
4. 返回 `{ messages: [...ToolMessage] }`，让 reducer append 进 state

你完全可以自己手写一个等价的 node（一个 for-each tools 的 try/catch 而已），但 `ToolNode` 已经处理了错误捕获、并行调度、消息构造等细节，直接用就好。

> 先记住"ToolNode 自动构造 ToolMessage 并 append"这一点。等到第 06 章 sub-agents 时，我们会自己手写一个类似的"工具节点"，到时候你就能看清楚两边的对应关系。

---

## 9. 组装 graph

```ts
import { StateGraph, START, END } from "@langchain/langgraph";

const graph = new StateGraph(MessagesZodState)
  .addNode("agent", agentNode)
  .addNode("tools", toolsNode)
  .addEdge(START, "agent")
  .addConditionalEdges("agent", shouldContinue, ["tools", END])
  .addEdge("tools", "agent")  // ← 这条让它"循环"起来
  .compile();
```

读法：

- 创建一个以 `MessagesZodState` 为 state 的 graph
- 注册两个节点：`agent`、`tools`
- 入口边：`START → agent`
- `agent` 出去时走条件边（可能去 `tools`，可能去 `END`）
- `tools` 出去时无条件回到 `agent`
- `compile()` 把它编译成一个可调用对象

第三个参数 `["tools", END]` 是 `pathMap`——告诉 langgraph 这个路由函数所有可能的返回值。不传也能跑，但传上有助于 graph 静态可视化和类型推导。

---

## 10. 跑起来

```ts
const result = await graph.invoke({
  messages: [
    {
      role: "user",
      content: "What is LangGraph and who built it? Use search if needed.",
    },
  ],
});
```

预期输出（具体细节会因模型行为略有不同）：

```
[human] What is LangGraph and who built it? Use search if needed.
[ai]    tool_calls: tavily_search({"query":"LangGraph framework who built"})
[tool]  {"results":[{"title":"...","url":"...","content":"..."}, ...]}
[ai]    LangGraph is an open-source framework developed by LangChain Inc. ...
```

执行过程的 superstep 序列：

```
   superstep 1:  agent  → 产出带 tool_calls 的 AIMessage
                          shouldContinue() → "tools"
   superstep 2:  tools  → 执行 tavily_search，产出 ToolMessage
                          (无条件边) → "agent"
   superstep 3:  agent  → 看到 ToolMessage，产出最终回答（无 tool_calls）
                          shouldContinue() → END
   ▶ 结束
```

---

## 11. 一句话回顾

我们造的这个东西，**就是 LangGraph 的 `createReactAgent` prebuilt 在做的事情**。它就这么简单——大约 50 行 TypeScript，一个 state（只有 messages），两个节点，四条边。

打开 `node_modules/@langchain/langgraph/dist/prebuilt/react_agent_executor.js` 看一下，核心结构和我们刚才写的一模一样，只是多了一些可选参数（中断、状态扩展、命名等等）。

而 deepagentsjs 的 `createDeepAgent()` 底层也是直接用 `createReactAgent` 作为底座。这意味着：

> **deep agent 和 react agent 的执行机制是同一个东西。区别完全在于"喂给它的工具是什么" + "喂给它的 prompt 是什么" + "它的 state 多了哪些 channel"。**

---

## 12. 但是它还不"deep"

下一章我们会让这个 50 行的 ReAct 去做一件需要规划、需要分阶段、需要保持长上下文连贯的任务——然后看它怎么"散架"。这就是后面四个 pillar 一一登场的动机。

➡️ **下一章**：[02 · ReAct 的天花板：让它处理一个长任务看会发生什么](../02-react-fails-on-deep-tasks/README.md)
