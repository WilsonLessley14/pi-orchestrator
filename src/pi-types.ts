// Minimal structural types for the pi extension API surface this extension
// uses. Deliberately loose: replace with `import type` from the real pi npm
// package once pinned in the dev shell (see PLAN.md open items). Runtime is
// never affected — type-only imports are erased by jiti and node alike.

export interface ExtensionAPI {
  on(event: string, handler: (...args: unknown[]) => unknown): void;
  registerTool(definition: ToolDefinition): void;
  registerCommand(name: string, options: CommandOptions): void;
  sendMessage(message: unknown, options?: unknown): void;
  appendEntry(customType: string, data: unknown): void;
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
  ): Promise<unknown>;
}

export interface CommandOptions {
  description: string;
  handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
}

export interface ExtensionContext {
  ui: {
    notify(message: string): void;
    setWidget(lines: string[] | null): void;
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
