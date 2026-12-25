import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { errorMessage } from "paseo-plugin-core";

/**
 * Errors from the slash commands (`/ptask`, `/pboard`) for a session. A slash command has no way
 * to show a message, so the session's Tasks pill, which is mounted beside the composer, shows them
 * as toasts.
 */
type Listener = (agentId: string, text: string) => void;
const listeners = new Set<Listener>();

function postNotice(agentId: string, text: string): void {
  for (const listener of listeners) listener(agentId, text);
}

export function onNotice(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Reports a failed slash command `/<name>`. Paseo only logs the failure and has already cleared
 * the composer, so this puts the command back to be fixed and lets the session's pill show why.
 */
export function commandFailed(context: PluginAgentCommandContext & { args: string }, name: string, err: unknown): void {
  context.composers({ agentId: context.agent.id })[0]?.insertText(`/${name} ${context.args.trim()}`);
  postNotice(context.agent.id, errorMessage(err));
}
