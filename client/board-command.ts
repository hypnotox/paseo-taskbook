import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import type { AccessRequest } from "../shared/tasks";
import { accessUntoldText } from "./access";
import { commandFailed } from "./notices";
import { setSessionAccess } from "./store";

const USAGE =
  "Usage: /pboard own (this session's own project only), /pboard default (the project's default access), /pboard all (every project), or /pboard KEY… (its own project plus the projects with those keys).";

/**
 * What `/pboard`'s arguments ask for: `own`, `default` or `all` alone, which are words only in
 * lower case, or one or more project keys as typed, which the daemon resolves. Null for no
 * argument, or a word mixed with anything else, which gets the usage.
 */
export function parseBoardCommand(args: string): AccessRequest | null {
  const words = args.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const [first] = words;
  if (words.length === 1 && (first === "own" || first === "default" || first === "all")) return first;
  if (words.some((word) => word === "own" || word === "default" || word === "all")) return null;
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
  const result = await setSessionAccess({ rpc, paseo }, agent.id, wanted);
  if (!result.ok) throw new Error(`${result.message} ${USAGE}`);
  if (result.untold !== null) throw new Error(accessUntoldText(result.reach, result.released, result.untold, "Run the command again."));
}
