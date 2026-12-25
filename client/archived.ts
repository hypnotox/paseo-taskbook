import { errorMessage } from "paseo-plugin-core";
import { useEffect, useState } from "react";
import type { TaskProjectId } from "../shared/projects";
import { ARCHIVE_MAX_LIMIT, type Task } from "../shared/tasks";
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
  /** Every project with archived items, whatever the query and project. */
  projectIds: readonly TaskProjectId[];
}

export interface ArchivedItems extends ArchivedPage {
  loading: boolean;
  error: string | null;
  /** Loads the next page as well. */
  more(): void;
}

/**
 * Loads up to `count` archived items starting from offset 0 in slices of at most `chunkSize`
 * (default `ARCHIVE_MAX_LIMIT`), so browsing past the RPC's per-call limit keeps working without
 * hitting validation or duplicating items if the archive shifts between slices.
 */
export async function loadArchived(
  fetchPage: (offset: number, limit: number) => Promise<ArchivedPage>,
  count: number,
  options: { chunkSize?: number; cancelled?: () => boolean } = {},
): Promise<ArchivedPage> {
  const chunkSize = options.chunkSize ?? ARCHIVE_MAX_LIMIT;
  const items: Task[] = [];
  const seen = new Set<number>();
  let total = 0;
  let projectIds: readonly TaskProjectId[] = [];
  let offset = 0;
  while (offset < count) {
    if (options.cancelled?.()) break;
    const take = Math.min(chunkSize, count - offset);
    const page = await fetchPage(offset, take);
    total = page.total;
    projectIds = page.projectIds;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    offset += take;
    if (page.items.length < take || offset >= total) break;
  }
  return { items, total, projectIds };
}

/**
 * The archived items matching `query` in one project or in every project (null), loaded from the
 * daemon while `active`. Loads again when `version` changes, such as on each push of the board,
 * so items changed or brought back elsewhere show as they are now.
 */
export function useArchived(active: boolean, query: string, projectId: TaskProjectId | null, version: unknown): ArchivedItems {
  const [limit, setLimit] = useState(ARCHIVE_PAGE);
  const [page, setPage] = useState<ArchivedPage>({ items: [], total: 0, projectIds: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new search or project starts again from the first page.
  useEffect(() => setLimit(ARCHIVE_PAGE), [query, projectId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `version` is a trigger: each board push reloads the archive.
  useEffect(() => {
    if (!active) return;
    let live = true;
    setLoading(true);
    // The loaded pages are read again from offset 0 in slices within the RPC's per-call limit.
    const timer = setTimeout(() => {
      loadArchived((offset, pageLimit) => archivedTasks(query, projectId, offset, pageLimit), limit, {
        cancelled: () => !live,
      })
        .then((next) => {
          if (!live) return;
          setPage(next);
          setError(null);
        })
        .catch((err: unknown) => {
          if (live) setError(`Loading the archive failed: ${errorMessage(err)}`);
        })
        .finally(() => {
          if (live) setLoading(false);
        });
    }, QUERY_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, query, projectId, limit, version]);
  return { ...page, loading, error, more: () => setLimit(limit + ARCHIVE_PAGE) };
}
