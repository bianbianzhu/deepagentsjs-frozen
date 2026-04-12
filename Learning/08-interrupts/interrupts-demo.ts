/* eslint-disable no-console */
//
// Chapter 08 · Human-in-the-Loop (Interrupts)
//
// 演示 deepagents 的 interruptConfig：让特定工具调用暂停等待人类审批。
// 这里用 MemorySaver 做 checkpointing（interrupt 要求 graph 能持久化状态），
// 然后用 graph.invoke + Command.resume 模拟人类审批流程。
//
// 跑法：
//   node Learning/08-interrupts/interrupts-demo.ts

import "dotenv/config";
import { createDeepAgent } from "../../src/index.js";
import { ChatAnthropic } from "@langchain/anthropic";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { MemorySaver } from "@langchain/langgraph";

// ─── 1. 一个假工具（会被 interrupt 拦截）───
const deployTool = tool(
  async ({ service, version }: { service: string; version: string }) => {
    return `Deployed ${service} v${version} successfully.`;
  },
  {
    name: "deploy",
    description: "Deploy a service to production. Requires human approval.",
    schema: z.object({
      service: z.string().describe("Service name"),
      version: z.string().describe("Version to deploy"),
    }),
  },
);

// ─── 2. 用 createDeepAgent + interruptConfig ───
const model = new ChatAnthropic({
  model: process.env.ANTHROPIC_MODEL ?? "claude-haiku-4-5-20251001",
  maxTokens: 1024,
  invocationKwargs: { top_p: undefined },
});

const checkpointer = new MemorySaver();

const agent = createDeepAgent({
  tools: [deployTool],
  model,
  instructions: "You are a deployment assistant. When asked to deploy, use the deploy tool.",
  // interruptConfig: 对指定工具名开启 human-in-the-loop
  // true = 使用默认配置（allow_accept, allow_edit, allow_respond）
  interruptConfig: {
    deploy: true,
  },
});

// compile 时传入 checkpointer（interrupt 必须有持久化支持）
const compiledAgent = agent.compile({ checkpointer });

// ─── 3. 模拟 human-in-the-loop 流程 ───
async function main() {
  const threadId = "demo-thread-1";
  const config = { configurable: { thread_id: threadId } };

  // Step 1: 用户请求部署
  console.log("=== Step 1: 用户请求 ===");
  console.log('User: "Please deploy auth-service v2.1.0 to production"\n');

  const result1 = await compiledAgent.invoke(
    {
      messages: [
        {
          role: "user",
          content: "Please deploy auth-service v2.1.0 to production",
        },
      ],
    },
    config,
  );

  // 如果有 interrupt，graph 会在 deploy tool 调用前暂停
  // result1 会包含当前状态，但 deploy 还没执行
  console.log(`Graph 执行了 ${result1.messages.length} 条消息后暂停`);
  const lastMsg = result1.messages.at(-1);
  if (lastMsg?.tool_calls?.length) {
    console.log("被拦截的工具调用:");
    for (const tc of lastMsg.tool_calls) {
      console.log(`  - ${tc.name}(${JSON.stringify(tc.args)})`);
    }
  }

  // Step 2: 人类审批（accept）
  console.log("\n=== Step 2: 人类审批 ===");
  console.log("Human approves the deployment...\n");

  // 用 Command.resume 继续执行
  // 传入 HumanResponse 格式的审批结果
  const { Command } = await import("@langchain/langgraph");
  const result2 = await compiledAgent.invoke(
    new Command({
      resume: [{ type: "accept" }],
    }),
    config,
  );

  console.log("=== Step 3: 执行结果 ===");
  for (const msg of result2.messages.slice(-3)) {
    const type = msg.getType();
    const content =
      typeof msg.content === "string"
        ? msg.content
        : JSON.stringify(msg.content);
    console.log(`[${type}] ${content.slice(0, 200)}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
