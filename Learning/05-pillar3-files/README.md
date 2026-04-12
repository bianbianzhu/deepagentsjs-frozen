# 05 · Pillar 3：Mock File System

> 在 chapter 04 的基础上加一组**文件系统工具**：`write_file / read_file / ls / edit_file`。
>
> 这一章直接修 chapter 04 暴露出来的那个清晰瓶颈——**最终报告必须挤进 4096-token 单条 message**——靠的是一个简单到几乎"作弊"的招数：**让 agent 把内容写进文件，文件存在 state 里**。
>
> **配套可运行代码**：[`./pillar3-files.ts`](./pillar3-files.ts)

---

## 1. Chapter 04 留下的那个钉子

回顾 chapter 04 结尾的 `state.todos` 快照：

```
[x] Search ... ×25 全部完成
[~] Write comprehensive report ...        ← 卡在这一步
[ ] Add recommendations academic           ← 没做完
[ ] Add recommendations startup            ← 没做完
[ ] Add recommendations enterprise         ← 没做完
```

Agent 25 次 search 全部跑完了，信息都在它的 message history 里。但**写报告的这一步不可能完成**——因为整份报告（5 framework × 5 维度 + 3 段推荐）必须挤进一条 4096-token 的最终 AIMessage 里。再聪明的 agent 也写不完。

这是**结构性约束**，不是 prompt 能解决的，不是 plan 能解决的。需要从根上解开"输出必须挤进单条 message"这个假设。

---

## 2. 解药：把内容搬出 messages，搬进 state.files

deep agents 的 Pillar 3 是这么解的：

> 给 agent 一个文件系统。它可以把任意内容 `write_file("X.md", "...")` 存进 `state.files: Record<string, string>`。然后下次需要时 `read_file("X.md")` 读回来。

注意几件事：

- **不是真硬盘**——`files` 就是 state 上的一个 dict，键是路径，值是内容。
- **不会污染 message history**——文件内容存在 `state.files` 这个独立 channel 里，**不会持续占据 messages**。Agent 写完之后，message history 里只多了一条短小的 ToolMessage（"Wrote 7664 chars to langgraph.md"），完整内容在另一个地方存着。
- **容量基本无限**——只要内存放得下。

这就是 deep agents 文档反复强调的 **context offloading**（详见 [`Learning/context/深度代理的定义.md`](../context/深度代理的定义.md) 的 "文件系统" 一节）：

> 与其直接把长段观察结果（observation）放进上下文，不如只引用"文档 X"或"文件 Y"，在需要时再读取详细内容。

---

## 3. 实现：第二次扩展 state + 4 个新工具

### 3.1 加 `files` channel

State 现在有三个 channel：

```ts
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
```

注意 `fileReducer` 用的是 **merge** 语义，不是 replace：

```ts
function fileReducer(left, right) {
  if (left == null) return right || {};
  if (right == null) return left;
  return { ...left, ...right };  // ← merge，不是替换
}
```

**为什么 files 是 merge 而 todos 是 replace？**

| Channel | reducer 语义 | 为什么 |
| --- | --- | --- |
| `todos` | replace（整张表替换） | `write_todos` 设计成"每次重写整张快照" |
| `files` | merge（保留旧 key，覆盖同名 key，加入新 key） | 多个 `write_file` 调用各管各的文件名，不能让后者抹掉前者的工作 |

想象 `write_file("a.md", ...)` 之后又 `write_file("b.md", ...)`：如果用 replace，第二次调用会让 state.files 变成只有 b.md，a.md 没了。merge 语义保证多个写入互不干扰。

> 这跟 chapter 02 讲的"多个 sub-agent 可能并发写不同文件"是同一个考虑。再往后第 06 章 sub-agents 时这个性质会更关键。

### 3.2 文件工具的实现：getCurrentTaskInput + Command

写工具有两种模式：

**只读工具**用 `getCurrentTaskInput<StateType>()` 拿当前 state 快照：

```ts
import { getCurrentTaskInput } from "@langchain/langgraph";

const ls = tool(
  () => {
    const state = getCurrentTaskInput<StateType>();
    const files = state.files || {};
    return Object.keys(files);
  },
  { name: "ls", description: "...", schema: z.object({}) },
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
  { name: "read_file", description: "...", schema: z.object({ file_path: z.string() }) },
);
```

**写工具**返回 `Command`（跟 ch04 的 `write_todos` 一样的模式）：

```ts
import { Command } from "@langchain/langgraph";

const writeFile = tool(
  (input: { file_path: string; content: string }, config) => {
    const state = getCurrentTaskInput<StateType>();
    const files = { ...(state.files || {}) };
    files[input.file_path] = input.content;
    return new Command({
      update: {
        files,                       // ← 走 fileReducer (merge)
        messages: [
          new ToolMessage({
            content: `Wrote ${input.content.length} chars to ${input.file_path}`,
            tool_call_id: config.toolCall?.id as string,
          }),
        ],
      },
    });
  },
  { name: "write_file", description: WRITE_FILE_DESCRIPTION, schema: ... },
);
```

注意一个**关键设计**：`write_file` 的 ToolMessage 里**不包含**写入的内容，只有 `"Wrote N chars to X"` 这一句确认。这就是"内容不进 messages"的具体实现——message history 只增长一点点，**完整内容静静地躺在 state.files 里**。

> 这跟 chapter 04 的 `write_todos` 是反过来的。`write_todos` 的 ToolMessage 里**包含**整个 todo 列表的 JSON——因为 todo list 一般很短（几十个 item × 短字符串），而且我们**希望** agent 在下一轮重新看到它（那是规划工具的全部意义）。`write_file` 的内容动辄几千 char，每写一个文件都重新塞进 messages 显然会爆。**所以 todos 进 message，files 不进 message**——这是同一个机制（Command + ToolMessage）的两种不同用法。

### 3.3 教 agent "context offloading"

光有工具是不够的——agent 不会自己想到"应该把内容存到文件再发短消息"。System prompt 要把这件事讲清楚：

```text
# File system protocol (NEW in this chapter — read carefully)

The mock filesystem exists for ONE reason: context offloading.
Long content lives in files; your output token budget per response
is small (4096 tokens). DO NOT try to fit detailed analysis into
your final user-facing message — put it in files.

## How to use it for research tasks

1. ONE FILE PER SUBJECT. After researching each framework, immediately
   call write_file to save the COMPLETE detailed notes to a file named
   after the subject (e.g., "langgraph.md", "autogen.md").

2. Use full prose. Do NOT compress.

3. Do NOT put multiple subjects in one file in one call — one write_file
   call per subject. The filesystem is unlimited but each tool call's
   args still go through your output token budget, so don't try to dump
   5 subjects at once.

4. Recommendations go in their own file (e.g. recommendations.md).

5. Your final user-facing message must be SHORT — at most a few hundred
   chars, just an INDEX of what you've created. The user will read the
   actual content from result.files. DO NOT duplicate the content.
```

最后这条 "**Your final message must be SHORT**" 很关键。Agent 的默认习惯是"把所有东西塞进最后一条消息让用户看"，必须明确告诉它**别那么干**——这是 deep agents 的一种"反常识"模式，prompt 必须教会它。

---

## 4. 跑一下：context offloading 到底买回什么

### 数据四方对比

| 指标                         | Ch02 (无 prompt) | Ch03 (+ prompt) | Ch04 (+ todos) | Ch05 (+ files) |
| ---------------------------- | ---------------- | --------------- | -------------- | -------------- |
| 总耗时                       | 65.9s            | 70.0s           | 127.3s         | **194.2s**     |
| 总消息数                     | 25               | 38              | 58             | 52             |
| AI 消息数                    | 5                | 7               | 21             | 16             |
| Tool calls 总数              | 19               | 30              | 36             | 35             |
| ├─ write_todos               | —                | —               | 11             | 3              |
| ├─ search_web                | 19               | 30              | 25             | 25             |
| ├─ write_file                | —                | —               | —              | **6**          |
| └─ ls                        | —                | —               | —              | 1              |
| URL 引用                     | 34               | 54              | 62             | **72**         |
| **最终 user-facing 字符**    | 16,600           | 16,712          | 17,148         | **1,907** 🎉   |
| **state.files 总字符**       | 0                | 0               | 0              | **58,999** 🎉  |
| 所有 todos 完成？            | n/a              | n/a             | NO             | **YES** 🎉     |

三个庆祝点：

1. **最终 user-facing message 缩小 9 倍**（17k → 1.9k）。Agent 现在的最后一条 message 就是个目录："Done. Detailed analysis is in: langgraph.md, autogen.md..."。所有的内容在 files 里。
2. **总内容量翻 3.5 倍**（17k → 59k chars）。这是关键——它打破了 4096 token 的天花板。
3. **第一次所有 todos 都标为 completed**。Ch04 卡在 "Write report" 那一步，ch05 不仅写完了所有 framework 的文件，还写完了 recommendations。

### state.files 里的真相

```
langgraph.md             7,664 chars
autogen.md               9,290 chars
crewai.md                8,936 chars
openai-agents.md         9,518 chars
anthropic-agents.md     11,125 chars   ← 注意！第 5 个 framework 的文件最大
recommendations.md      12,466 chars   ← chapter 04 完全没写到的部分
                       ────────
TOTAL                   58,999 chars
```

**注意 `anthropic-agents.md` 的大小 (11,125)** ——它比第一个 framework 的文件 (7,664) 还**大**。

回想 chapter 04：claude agent 在最终回答里出现 **0 次**。
现在 chapter 05：claude agent 在 files 里**有自己 11k chars 的独立文件**，是所有 framework 文件里最大的一个。

**这就是 context offloading 的力量**。不是 prompt 工程的力量、不是 plan 工程的力量——是把"输出空间"从单条 message 解放出来后，agent 可以从容地一个一个 framework 写、每个都写够、不用为后写的让位。

### 关键的 metric 转变

之前 chapter 02-04 我们都数 "claude agent 在最终 message 里出现几次"。这个 metric 在 chapter 05 **失效了**——因为 agent 现在的最终 message 只有 1907 chars，里面只包含一份目录，根本不会出现框架细节。

新的 metric 是：**"claude agent 在 state.files 里出现几次"**。我们跑出来的数据：

| Framework      | 在 files 里出现次数 |
| -------------- | ------------------- |
| langgraph      | 79                  |
| autogen        | 63                  |
| crewai         | 55                  |
| openai agents  | 8                   |
| claude agent   | 13                  |

> 这一栏的数字偏低不完全是注意力问题——agent 把 anthropic 那个文件命名成 `anthropic-agents.md`，里面用 "Anthropic"、"Claude SDK" 等不同术语。光数 "claude agent" 这个固定短语低估了实际深度。文件大小（11,125 chars，最大）是更可信的覆盖证据。

---

## 5. 还剩什么没解决 → Pillar 4 的动机

Pillar 3 解了"输出空间"的问题，但**没**解决另一个问题：

> **所有 25 次 search 的结果，都在主 agent 的同一份 message history 里堆着。**

虽然最终输出现在被 offload 到了 files，**但中间过程的 context 还是一锅粥**——主 agent 在写 anthropic-agents.md 的时候，它的 messages 里塞满了前面 4 个 framework 的所有 search 结果。Attention 衰减问题在 INPUT 端依然存在（虽然 OUTPUT 端被 files 解了）。

证据：

- langgraph: 79 提及 / autogen: 63 / crewai: 55 / openai: 8 / claude: 13
- 数量上仍然是一个递减的 gradient
- 文件大小相对均匀（7-11k），但**关键词密度**显示前面写的文件里框架自身名字提得更密
- 这是因为写第 5 个框架时，主 agent 的 input context 里有大量前 4 个框架的 search 结果在干扰

**Pillar 4 (sub-agents) 直接修这个**：让每个 framework 在一个**完全隔离**的子 agent 里研究，子 agent 只看自己的 search 结果，研究完只回报一段总结（不是所有的 search 结果）回主 agent。这样：

- 主 agent 永远不会看到完整的 search 结果——只看到 5 段总结
- 每个 framework 的研究在自己的小宇宙里进行，attention 不会被别的 framework 干扰
- 5 个子 agent 还可以**并行**跑

---

## 6. 一句话总结

> Pillar 1 让 agent 有规则可循。
> Pillar 2 让 agent 是否在按规则做变成可观测的事实。
> **Pillar 3 把"输出空间"从单条 message 解放出来。**
> Pillar 4 会把"输入空间"也从单一 message history 解放出来。

---

## 7. 一个 deep agents 文档没明说但代码暴露了的细节

注意 `write_file` 工具返回的 ToolMessage 是这样的：

```ts
new ToolMessage({
  content: `Wrote ${input.content.length} chars to ${input.file_path}`,
  tool_call_id: config.toolCall?.id as string,
})
```

**它故意不包含写入的内容**。为什么？因为如果包含，那"context offloading"就废了——内容既存在 files 里又出现在 messages 里，message history 还是会爆。

对比 ch04 的 `write_todos`：

```ts
new ToolMessage({
  content: `Updated todo list to:\n${JSON.stringify(input.todos, null, 2)}`,
  ...
})
```

它**故意包含**整个 todo 列表的 JSON。因为 todo list 短（几十个短 item），而且我们**希望** agent 在下一轮重新看到它（那是规划工具的全部意义）。

**同一个 Command + ToolMessage 机制，两种相反的 ToolMessage 内容策略。** 这种细节在 deepagents 的 [`src/tools.ts`](../../src/tools.ts) 里就藏着——理解了这一点，你看 deepagents 源码会立刻看出哪些工具是"context engineering 工具"（todo），哪些是"context offloading 工具"（file）。

---

## 8. 接下来读什么

➡️ **下一章**：[06 · Pillar 4：Sub-Agents (`task` 工具)](../06-pillar4-subagents/README.md)
