import {
  defineRpc,
  type PluginAttachmentItem,
  type PluginAttachmentSearchPayload,
  PluginAttachmentSearchPayloadSchema,
} from "@getpaseo/plugin";
import { z } from "zod";
import {
  attachedTicket,
  byRecent,
  epicOf,
  type ItemRef,
  isUnfinished,
  KIND_LABEL,
  matchesText,
  STATUS_LABEL,
  type Task,
  ticketProject,
} from "./tasks.js";

/**
 * The composer's `+` menu searches the board through this RPC, once per keystroke. Paseo passes
 * only the query: no project or workspace.
 */
export const attachSearchRpc = defineRpc({
  name: "taskbook.attach.search",
  input: z.object({ query: z.string() }),
  output: PluginAttachmentSearchPayloadSchema,
});

/** The most items one search returns. */
const ATTACH_LIMIT = 30;

/**
 * How well an item matches the query, best first: 0 its key or a former key, 1 a key starting with
 * it, 2 every word in its keys or title, 3 in its description too (`matchesText`); null for no match.
 */
function rank(task: Task, text: string): 0 | 1 | 2 | 3 | null {
  const upper = text.toUpperCase();
  const keys = [task.key, ...task.formerKeys].map((key) => key.toUpperCase());
  if (keys.includes(upper)) return 0;
  if (keys.some((key) => key.startsWith(upper))) return 1;
  const named = `${keys.join(" ")} ${task.title}`.toLowerCase();
  if (
    text
      .toLowerCase()
      .split(/\s+/)
      .every((word) => named.includes(word))
  )
    return 2;
  return matchesText(task, text) ? 3 : null;
}

/**
 * The unfinished tasks and epics and open notes to offer for `query`, best match first (`rank`),
 * then most recently changed; an empty query gives the most recently changed items. Paseo 0.20.3
 * filters and sorts the results again by key, title and subtitle, so description-only matches go
 * last: they are hidden there and must not take the places of shown ones. `items` must not hold
 * archived ones; the pushed board never does.
 */
function findAttachable(items: readonly Task[], query: string, limit = ATTACH_LIMIT): Task[] {
  const text = query.trim().replace(/^#/, "");
  const offered = items.filter(isUnfinished);
  if (!text) return [...offered].sort(byRecent).slice(0, limit);
  return offered
    .flatMap((task) => {
      const score = rank(task, text);
      return score === null ? [] : [{ task, score }];
    })
    .sort((a, b) => a.score - b.score || byRecent(a.task, b.task))
    .slice(0, limit)
    .map(({ task }) => task);
}

/**
 * One item as the `+` menu shows it and the agent gets it. `id` is the key: Paseo matches the query
 * against it too, and the internal id is never shown. Paseo opens `url` when the chip is pressed;
 * it has no link to a plugin screen, and a `paseo://` link it cannot route does nothing, which
 * beats sending the user to a browser or to a handler prompt for a made-up scheme.
 */
function attachmentItem(task: Task, epic: ItemRef | null): PluginAttachmentItem {
  const project = ticketProject(task);
  return {
    id: task.key,
    identifier: task.key,
    title: task.title,
    subtitle: [KIND_LABEL[task.kind], STATUS_LABEL[task.status], project, ...(epic ? [`Epic ${epic.key}`] : [])].join(" · "),
    url: `paseo://taskbook/${encodeURIComponent(task.key)}`,
    text: attachedTicket(task, project, epic),
    resourceType: task.kind,
  };
}

/** The search's answer from the board as pushed to the apps. */
export function searchAttachments(
  board: { readonly tasks: readonly Task[]; readonly archivedEpics: readonly ItemRef[] },
  query: string,
): PluginAttachmentSearchPayload {
  return {
    items: findAttachable(board.tasks, query).map((task) => attachmentItem(task, epicOf(task, board.tasks, board.archivedEpics))),
  };
}
