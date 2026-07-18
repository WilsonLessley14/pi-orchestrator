// Re-exports pi's REAL extension API types from @earendil-works/pi-coding-agent
// (a type-only devDep, erased at runtime — the extension keeps zero runtime
// deps). Previously these were hand-written guesses, which caused a class of
// bugs (setWidget signature, AgentToolResult shape). Now they're the published
// types, so a mismatch is a compile error.

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  ToolDefinition,
  ToolCallEvent,
  ToolCallEventResult,
  AgentToolResult,
  ExtensionWidgetOptions,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

export type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  ToolDefinition,
  ToolCallEvent,
  ToolCallEventResult,
  AgentToolResult,
  ExtensionWidgetOptions,
  Component,
};

// Aliases for the names the rest of our code uses.
export type ToolResult = AgentToolResult<Record<string, unknown>>;
export type WidgetOptions = ExtensionWidgetOptions;
export type WidgetComponentFactory = (tui: unknown, theme: unknown) => Component;
