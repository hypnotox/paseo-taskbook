/**
 * Errors from `/ptask` for a session. A slash command has no way to show a message, so the
 * session's Tasks pill, which is mounted beside the composer, shows them as toasts.
 */
type Listener = (agentId: string, text: string) => void;
const listeners = new Set<Listener>();

export function postNotice(agentId: string, text: string): void {
  for (const listener of listeners) listener(agentId, text);
}

export function onNotice(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
