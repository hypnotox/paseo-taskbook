import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { grantNotice, setGrantRpc } from "../shared/tasks";
import { commandFailed } from "./notices";

const USAGE = "Usage: /pboard all lets this session's agent work on every project; /pboard own takes that back.";

/** What `/pboard`'s arguments ask for: the grant on (`all`) or off (`own`); null for anything else, which gets the usage. */
export function parseBoardCommand(args: string): { granted: boolean } | null {
  const word = args.trim().toLowerCase();
  if (word === "all") return { granted: true };
  if (word === "own") return { granted: false };
  return null;
}

/**
 * `/pboard all`: lets this session's agent tools work on every project instead of the session's
 * own; `/pboard own` takes that back. The daemon keeps the setting per session, and the agent is
 * told what changed in a message that waits for a running turn instead of interrupting it.
 */
export async function runBoardCommand(context: PluginAgentCommandContext & { args: string }) {
  try {
    await run(context);
  } catch (err) {
    commandFailed(context, "pboard", err);
  }
}

async function run({ agent, args, paseo, rpc }: PluginAgentCommandContext & { args: string }) {
  const wanted = parseBoardCommand(args);
  if (!wanted) throw new Error(USAGE);
  await rpc(setGrantRpc, { agentId: agent.id, granted: wanted.granted });
  try {
    await paseo.agents.ref(agent.id).send(grantNotice(wanted.granted), { activeTurnBehavior: "queue" });
  } catch (err) {
    const state = wanted.granted ? "This session's agent now reaches every project" : "This session's agent is back to its own project";
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`${state}, but telling it failed (${reason}). Run the command again.`);
  }
}
