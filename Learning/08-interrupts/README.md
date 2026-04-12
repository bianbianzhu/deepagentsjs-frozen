# 08 · （可选）Human-in-the-Loop

> 这一章是进阶内容。它不属于 deep agents 的 "四件套"，而是 LangGraph 原生的 interrupt 能力在 deepagents 库上的封装。
>
> 如果你的 agent 要执行"不可逆操作"（部署、发邮件、删数据），你希望在执行前让人类审批——这就是 human-in-the-loop。
>
> **配套可运行代码**：[`./interrupts-demo.ts`](./interrupts-demo.ts)

---

## 1. 工作原理

deepagents 的 interrupt 通过 `interruptConfig` 参数配置：

```ts
const agent = createDeepAgent({
  tools: [deployTool],
  instructions: "...",
  interruptConfig: {
    deploy: true,  // ← 对 "deploy" 工具开启审批
  },
});
```

当 LLM 输出一个 `deploy` tool_call 时，graph **不会立刻执行它**，而是暂停（interrupt），等待人类响应：

```
LLM: "我要调用 deploy({service: 'auth', version: '2.1'})"
        │
        ▼
  ┌──────────────┐
  │  postModelHook 拦截
  │  → 检测到 deploy 在 interruptConfig 里
  │  → 调用 LangGraph 的 interrupt()
  │  → graph 暂停
  └──────────────┘
        │
   等待人类响应...
        │
  ┌──────────────┐
  │  人类: "accept" / "edit" / "respond"
  │  → Command.resume([{ type: "accept" }])
  │  → graph 继续
  └──────────────┘
        │
        ▼
  deploy 工具被执行
```

三种人类响应类型：

| 类型      | 效果                                              |
| --------- | ------------------------------------------------- |
| `accept`  | 原样执行被拦截的工具调用                          |
| `edit`    | 修改工具参数后执行（如改版本号）                  |
| `respond` | 不执行工具，而是把人类消息作为 ToolMessage 反馈   |

---

## 2. 实现在 `src/interrupt.ts`

deepagents 的 interrupt 实现在 [`src/interrupt.ts`](../../src/interrupt.ts)（137 行）。核心是 `createInterruptHook` 函数，它返回一个 `postModelHook`：

```ts
// src/interrupt.ts 简化版
export function createInterruptHook(toolConfigs) {
  return async function interruptHook(state) {
    const lastMessage = state.messages.at(-1);
    // 检查 tool_calls 是否在 toolConfigs 里
    for (const toolCall of lastMessage.tool_calls) {
      if (toolCall.name in toolConfigs) {
        // 暂停，等待人类
        const response = await interrupt([request]);

        if (response.type === "accept") {
          // 保持原样
        } else if (response.type === "edit") {
          // 修改 tool_call 的 args
        } else if (response.type === "respond") {
          // 返回人类的消息替代工具执行
          return { messages: [new ToolMessage({ content: response.args })] };
        }
      }
    }
  };
}
```

`postModelHook` 是 LangGraph 的 `createReactAgent` 提供的扩展点——在 LLM 输出 tool_calls 之后、工具实际执行之前插入一段自定义逻辑。deepagents 用这个钩子实现了 interrupt。

---

## 3. `interruptConfig` vs `postModelHook`

deepagents 提供两种 human-in-the-loop 的接口：

```ts
// 方式 1：简单声明式（推荐）
createDeepAgent({
  interruptConfig: { deploy: true, delete_data: true },
});

// 方式 2：完全自定义 hook
createDeepAgent({
  postModelHook: async (state, model) => {
    // 你自己写拦截逻辑
  },
});
```

两者**不能同时使用**（`src/graph.ts` 第 116 行会 throw Error）。`interruptConfig` 是 `postModelHook` 的语法糖。

---

## 4. 需要 checkpointer

interrupt 依赖 LangGraph 的状态持久化——因为 graph 需要"暂停 → 等待人类 → 恢复"，这期间 state 必须保存在某个地方。

最简单的 checkpointer 是 `MemorySaver`（内存存储，适合 demo）：

```ts
import { MemorySaver } from "@langchain/langgraph";

const checkpointer = new MemorySaver();
const compiled = agent.compile({ checkpointer });
```

生产环境用 PostgreSQL 或 SQLite checkpointer。

---

## 5. 什么时候用

- **不可逆操作**：部署、删除、发送消息
- **高风险决策**：金融交易、权限变更
- **审计合规**：需要人类签字的流程
- **调试开发**：想在 agent 做某件事之前看一眼

如果你的 agent 只是做 research + 写文件（像我们前面 6 章的例子），通常不需要 interrupt。Interrupt 是"从 agent 自治到 agent+人类协作"的桥梁。

---

## 6. 接下来读什么

➡️ **下一章**：[09 · 实战：research-agent 示例走读](../09-research-example/README.md)
