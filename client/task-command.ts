import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { epicOf, type ItemRef, refOf, type Task, ticketProject, ticketPrompt } from "../shared/tasks";
import { postNotice } from "./notices";
import { claimTask, currentBoard, relatedTasks } from "./store";

const USAGE = "Usage: /ptask HL-12 [instructions], or HL-n3 for a note; add --take to take over an item another session holds.";
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * `/ptask HL-12 [instructions]`: assigns the item to this session, sets a task or epic in progress,
 * and sends the agent the whole ticket; for a note `HL-n3`, how to ingest it. The message waits
 * for a running turn instead of interrupting it. Running it again for an item the session already
 * holds only sends the ticket again.
 */
export async function runTaskCommand(context: PluginAgentCommandContext & { args: string }) {
  try {
    await run(context);
  } catch (err) {
    // Paseo only logs a failed command and has already cleared the composer: put the command back
    // so it can be fixed, and let the session's pill show why.
    context.composers({ agentId: context.agent.id })[0]?.insertText(`/ptask ${context.args.trim()}`);
    postNotice(context.agent.id, message(err));
  }
}

/**
 * The claimed task's epic. A task the claim brought back from the archive was not on this client's
 * board, so its archived epic may be unknown here: the daemon names it then.
 */
async function epicOfClaimed(task: Task): Promise<ItemRef | null> {
  if (task.parentId === null) return null;
  const { tasks, archivedEpics } = currentBoard();
  const known = epicOf(task, tasks, archivedEpics);
  if (known) return known;
  const epic = (await relatedTasks(task.id)).find((item) => item.id === task.parentId);
  return epic ? refOf(epic) : null;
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
  const { task } = result;
  try {
    const epic = await epicOfClaimed(task);
    await paseo.agents.ref(agent.id).send(ticketPrompt(task, ticketProject(task), extra, epic), { activeTurnBehavior: "queue" });
  } catch (err) {
    throw new Error(`${task.key} is assigned to this session, but sending it failed (${message(err)}). Run /ptask ${task.key} again.`);
  }
}
