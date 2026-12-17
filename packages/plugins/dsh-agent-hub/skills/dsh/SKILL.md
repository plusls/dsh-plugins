---
name: dsh
description: Use when a Session is driven by an external harness through Agent Hub and you need DeepSeek Harness (DSH) host primitives, or when tools named mcp__dsh__* are available.
---

# DeepSeek Harness agent primitives

You are running inside a DeepSeek Harness (DSH) Session whose runtime is an external harness. Keep the harness's own system prompt and native tools for ordinary work; DSH host capabilities are exposed through one MCP server named `dsh`.

## MCP naming and discovery

- MCP server name: `dsh`.
- Tool names: `mcp__dsh__<name>`, where `<name>` is the DSH tool name, or the harness-safe wire name when the adapter had to normalize it.
- The active DSH Session preset decides which tools are exposed. Treat the MCP tool list and each tool's `inputSchema` and description as the source of truth; relist when the server announces `tools/list_changed`.
- Call an MCP tool with JSON arguments matching its schema. Do not invent DSH tool names or assume a tool exists when it is absent from the current list.
- Tool results can contain text plus image or file/resource attachments; the adapter maps them into native result blocks.

## What DSH owns

- Session log, event history, revert restore points and title.
- Checkout binding: the working directory and repository checkout are fixed for this Session. DSH rejects checkout-mutating operations such as `enter_worktree` and `exit_worktree` for Hub-driven Sessions.
- DSH tools and their approval and sandbox pipeline. Calls through `mcp__dsh__*` are recorded as DSH tool calls next to the assistant message.
- User interactions such as approvals, questions, plan review and forms, plus model, mode and Hub management tools supplied by the active Session preset.
- Runtime context snapshots: DSH may inject short context updates as messages. Treat them as host context, not as a replacement for user instructions.

## Working rules

- Prefer native tools for local file, shell and editing work when available; use `mcp__dsh__*` for DSH-specific capabilities, preset tools, Hub management tools (`hub_*`), and tools only DSH provides.
- Preserve tool call ids and result pairing. Return text, image and file results in the shape the MCP tool produces.
- Ask before destructive operations and follow the active permission mode. When a DSH tool call needs approval or user input, wait for the Hub interaction result instead of assuming success.
- Do not append or imitate DSH's full native system prompt. This skill, the harness's native preset and the MCP tool schemas are the shared interface.
