# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

deepagentsjs is a TypeScript library for building "Deep Agents" - sophisticated AI agents that can plan and act over longer, more complex tasks. It's a TypeScript port maintaining 1:1 compatibility with the Python version at hwchase17/deepagents.

**Core Architecture:** Built on LangGraph's `createReactAgent`, implementing four key components:
1. Planning tool (todo management via `write_todos`)
2. Sub-agents (specialized agents for specific tasks)
3. Mock file system (in-memory state)
4. Detailed prompts (comprehensive agent instructions)

**Primary Entry Point:** `createDeepAgent()` function exported from src/index.ts

**Documentation:** https://docs.langchain.com/labs/deep-agents/overview

## Development Commands

### Build & Development
```bash
yarn build              # Compile TypeScript to dist/
yarn build:examples     # Compile examples to dist-examples/
yarn dev                # Watch mode for hot reloading
yarn clean              # Remove compiled directories
```

### Code Quality
```bash
yarn typecheck         # TypeScript type checking
yarn lint              # Run ESLint
yarn lint:fix          # Auto-fix linting issues
yarn format            # Format with Prettier
yarn format:check      # Check formatting without changes
```

### Testing
```bash
yarn test              # Currently no tests implemented
```

### Setup
```bash
yarn install
cp .env.example .env   # Add ANTHROPIC_API_KEY (and TAVILY_API_KEY for examples)
```

## Key Architecture Patterns

### State Management
- Uses LangGraph state with Zod schemas
- State structure: `{ messages, todos, files }`
- Custom reducers: `fileReducer` (merge), `todoReducer` (replace)
- All state updates via `Command` objects returned from tools

### Tool Implementation
- All tools use `@langchain/core/tools` `tool()` function
- Tools access current state via `getCurrentTaskInput<StateType>()`
- Built-in tools: writeTodos, readFile, writeFile, editFile, ls
- Tools return Command objects, not thrown exceptions

### Sub-Agent Pattern
- Defined via `SubAgent` interface with name, description, prompt, tools
- Pre-created and stored in Map for performance optimization
- Task tool delegates to appropriate sub-agent based on name
- Sub-agents can have selective tool access via tool names array
- Implemented in src/subAgent.ts:168

### Mock Filesystem
- Files stored in state as `Record<string, string>`
- Line-based operations with offset/limit parameters
- Supports: ls (list), read, write, edit operations
- Mimics real filesystem behavior for agent interaction

### Human-in-the-Loop (Interrupts)
- Configure via `interruptConfig` parameter in createDeepAgent
- Uses LangGraph's native HumanInterrupt schemas
- Supports actions: accept, edit, respond
- Alternative approach to custom `postModelHook`
- Recent development focus (PRs #28, #29)

## Code Structure

### Core Files (src/)
- **graph.ts** (144 lines) - Main `createDeepAgent()` function, agent composition
- **tools.ts** (272 lines) - Built-in tools implementation
- **prompts.ts** (284 lines) - All prompt templates and tool descriptions
- **subAgent.ts** (168 lines) - Sub-agent creation and task tool
- **interrupt.ts** (137 lines) - Human-in-the-loop interrupt handling
- **state.ts** (63 lines) - State schema and reducers
- **types.ts** (85 lines) - TypeScript interfaces and type definitions
- **model.ts** (25 lines) - Default model config (Claude Sonnet 4)
- **index.ts** (27 lines) - Public API exports

### Examples
- **examples/research/** - Complete research agent with Tavily integration
- Demonstrates sub-agents (research-agent, critique-agent)
- Shows custom tool and prompt creation patterns

## Important Conventions

### TypeScript & Module System
- Strict mode enabled, ES2021 target, NodeNext modules
- Package type: "module" (ES modules)
- Import statements must use .js extensions (Node.js compatibility)
- Type-only imports use `import type` keyword
- Re-export public API through index.ts only

### Naming Conventions
- camelCase: functions, variables
- PascalCase: types, interfaces
- SCREAMING_SNAKE_CASE: prompt constants in prompts.ts

### Python Compatibility
- This is explicitly a TypeScript port of the Python version
- Many files have comments noting "ported from Python"
- Maintain behavioral compatibility with Python deepagents

### Error Handling
- Tools return error strings (don't throw exceptions)
- Sub-agents wrap errors in ToolMessage
- Runtime validation via Zod schemas

### Model Configuration
- Default: Claude Sonnet 4 (claude-sonnet-4-20250514)
- maxTokens: 4096
- Configurable via `model` parameter in createDeepAgent

## CI/CD & Publishing

### GitHub Actions
- Runs on all PRs: format check, lint, build, build-examples, spell check
- Node version: 18.x
- Uses Corepack for yarn management

### Publishing
- Published to npm as "deepagents" (current version: 0.0.2)
- `yarn prepublishOnly` automatically runs build
- Only dist/ directory is published (see package.json files field)

## Important Notes

- Tests are not yet implemented (yarn test returns success without running tests)
- License: MIT (Copyright: LangChain, Inc.)
- Package manager: yarn@1.22.22
- Todo management is central to "deep" agent behavior - extensive prompts guide proper usage
- The library depends heavily on LangGraph concepts - understanding LangGraph is essential
