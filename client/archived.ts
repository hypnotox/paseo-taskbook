import { useEffect, useState } from "react";
import type { Task } from "../shared/tasks";
import { archivedTasks } from "./store";

/** Items per "Load more". */
const ARCHIVE_PAGE = 50;
/** Typing pauses this long before the archive is searched again. */
const QUERY_DELAY_MS = 250;

interface ArchivedPage {
  /** Newest archived first. */
  items: readonly Task[];
  /** How many archived items match in all. */
  total: number;
  /** Every project with archived items, whatever the query and board; the name is the one last saved. */
  projects: readonly { id: string; name: string | null }[];
}

export interface ArchivedItems extends ArchivedPage {
  loading: boolean;
  error: string | null;
  /** Loads the next page as well. */
  more(): void;
}

/**
 * The archived items matching `query` on one board (a project id or `global`) or every board
 * (null), loaded from the daemon while `active`. Loads again when `version` changes, such as on
 * each push of the board, so items changed or brought back elsewhere show as they are now.
 */
export function useArchived(active: boolean, query: string, boardId: string | null, version: unknown): ArchivedItems {
  const [limit, setLimit] = useState(ARCHIVE_PAGE);
  const [page, setPage] = useState<ArchivedPage>({ items: [], total: 0, projects: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search or board starts again from the first page.
  useEffect(() => setLimit(ARCHIVE_PAGE), [query, boardId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is a trigger: each board push reloads the archive.
  useEffect(() => {
    if (!active) return;
    let live = true;
    setLoading(true);
    // The loaded pages are read again as one, so a change elsewhere cannot leave gaps or doubles.
    const timer = setTimeout(() => {
      archivedTasks(query, boardId, 0, limit)
        .then((next) => {
          if (!live) return;
          setPage(next);
          setError(null);
        })
        .catch((err: unknown) => {
          if (live) setError(`Loading the archive failed: ${err instanceof Error ? err.message : String(err)}`);
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, QUERY_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, query, boardId, limit, version]);
  return { ...page, loading, error, more: () => setLimit(limit + ARCHIVE_PAGE) };
}
