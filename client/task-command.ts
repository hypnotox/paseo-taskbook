import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { epicOf, ticketPrompt } from "../shared/tasks";
import { commandFailed } from "./notices";
import { claimTask, currentBoard } from "./store";

const USAGE = "Usage: /ptask HL-12 [instructions], or HL-n3 for a note; add --take to take over an item another session holds.";
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * `/ptask HL-12 [instructions]`: assigns the item to this session, sets a task or epic in progress,
 * and sends the agent the whole ticket; for a note `HL-n3`, how to ingest it. The message waits
 * for a running turn instead of interrupting it. An item of a project outside the session's access
 * adds that project to it in the same write, and the ticket says so. Running it again for an item
 * the session already holds only sends the ticket again. An archived item is refused: the user
 * restores it first.
 */
export async function runTaskCommand(context: PluginAgentCommandContext & { args: string }) {
  try {
    await run(context);
  } catch (err) {
    commandFailed(context, "ptask", err);
  }
}

async function run({ agent, args, paseo, rpc }: PluginAgentCommandContext & { args: string }) {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const takeover = words.includes("--take");
  const [ref] = words.filter((word) => word !== "--take");
  if (!ref) throw new Error(USAGE);
  // The instructions keep their own line breaks: cut the key and flag off the original text.
  const extra = args
    .replace(/--take\b/, "")
    .trim()
    .slice(ref.length)
    .trim();

  const result = await claimTask(rpc, ref, { agentId: agent.id, title: agent.title }, takeover);
  if (!result.ok) throw new Error(result.reason === "unknown" ? `${result.message} ${USAGE}` : result.message);
  const { task, added } = result;
  try {
    // A claimed item was on the board before, so the board names its epic, an archived one too.
    const { tasks, archivedEpics } = currentBoard();
    const epic = epicOf(task, tasks, archivedEpics);
    await paseo.agents.ref(agent.id).send(ticketPrompt(task, extra, epic, added), { activeTurnBehavior: "queue" });
  } catch (err) {
    throw new Error(`${task.key} is assigned to this session, but sending it failed (${message(err)}). Run /ptask ${task.key} again.`);
  }
}
