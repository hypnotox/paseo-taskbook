import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { type AccessRequest, accessNotice, accessReach, setAccessRpc } from "../shared/tasks";
import { commandFailed } from "./notices";

const USAGE =
  "Usage: /pboard own (this session's own project only), /pboard all (every project), or /pboard KEY… (its own project plus the projects with those keys).";

/**
 * What `/pboard`'s arguments ask for: `own` or `all` alone, which are words only in lower case, or
 * one or more project keys as typed, which the daemon resolves. Null for no argument, or a word
 * mixed with anything else, which gets the usage.
 */
export function parseBoardCommand(args: string): AccessRequest | null {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const [first] = words;
  if (words.length === 1 && (first === "own" || first === "all")) return first;
  if (words.some((word) => word === "own" || word === "all")) return null;
  return { keys: words };
}

/**
 * `/pboard own`, `/pboard all` or `/pboard HL PE`: sets which projects this session's agent tools
 * reach, exactly. The daemon keeps the access per session and releases the items the session holds
 * outside it, and the agent is told what changed in a message that waits for a running turn
 * instead of interrupting it.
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
  const result = await rpc(setAccessRpc, { agentId: agent.id, access: wanted });
  if (!result.ok) throw new Error(`${result.message} ${USAGE}`);
  try {
    await paseo.agents.ref(agent.id).send(accessNotice(result.access, result.released), { activeTurnBehavior: "queue" });
  } catch (err) {
    const lost = result.released.length > 0 ? ` and no longer holds ${result.released.join(", ")}` : "";
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `This session's agent now reaches ${accessReach(result.access)}${lost}, but telling it failed (${reason}). Run the command again.`,
    );
  }
}
