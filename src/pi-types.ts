// Minimal structural types for the pi extension API surface this extension
// uses. Deliberately loose: replace with `import type` from the real pi npm
// package once pinned in the dev shell (see PLAN.md open items). Runtime is
// never affected — type-only imports are erased by jiti and node alike.

// pi's on("tool_call") fires before a tool runs and can block it. We only need
// the bash shape (command string) and the block result. Other tool events pass
// through untyped.
export interface ToolCallEvent {
  toolName: string;
  input: Record<string, unknown>;
}
export interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
}

export interface ExtensionAPI {
  on(
    event: "tool_call",
    handler: (event: ToolCallEvent, ctx: ExtensionContext) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>,
  ): void;
  on(event: string, handler: (...args: unknown[]) => unknown): void;
  registerTool(definition: ToolDefinition): void;
  registerCommand(name: string, options: CommandOptions): void;
  sendMessage(message: unknown, options?: unknown): void;
  appendEntry(customType: string, data: unknown): void;
}

// A tool's execute() must return this shape (pi's AgentToolResult<T>,
// packages/agent/src/types.ts) — `content` is what the LLM reads (and what
// pi's TUI renders), `details` carries structured data and is REQUIRED.
// There is NO isError field: throw from execute() to signal an error (pi
// catches the throw and reports it to the model).
export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
  addedToolNames?: string[];
  terminate?: boolean;
}

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown; // Typebox schema (provided by pi)
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal,
    onUpdate: (update: unknown) => void,
    ctx: ExtensionContext,
  ): Promise<ToolResult>;
}

export interface CommandOptions {
  description: string;
  handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
}

export interface WidgetOptions {
  placement?: "aboveEditor" | "belowEditor";
}

export interface ExtensionContext {
  ui: {
    notify(message: string): void;
    // pi's real signature (extensions/types.ts): (key, content, options?).
    // The key namespaces the widget; content is the lines (undefined clears).
    setWidget(key: string, content: string[] | undefined, options?: WidgetOptions): void;
    setStatus(text: string | null): void;
  };
  cwd: string;
  mode: "tui" | "rpc" | "json" | "print";
  hasUI: boolean;
  signal: AbortSignal;
  getContextUsage(): unknown;
}

export interface ExtensionCommandContext extends ExtensionContext {
  waitForIdle(): Promise<void>;
}
