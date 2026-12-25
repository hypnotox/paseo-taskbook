import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { AgentPermissionRequest, AgentPermissionResponse } from "paseo-plugin-core/sdk";

export { compatibleToolApproval as ownToolApproval } from "paseo-plugin-core/permissions";

/**
 * The file a read-only tool request wants. Paseo describes it as `detail` with `type: "read"`;
 * without `detail`, Claude's `Read` names `file_path` and Antigravity's `read_file` names `Path`.
 */
function readPathOf(request: AgentPermissionRequest): string | undefined {
  if (request.detail) return request.detail.type === "read" ? request.detail.filePath : undefined;
  const input = request.input ?? {};
  const path = request.name === "Read" ? input.file_path : request.name === "read_file" ? input.Path : undefined;
  return typeof path === "string" ? path : undefined;
}

/** True when `path` exists and, with every symlink and `..` resolved, lies inside `dir`. */
function isInside(path: string, dir: string): boolean {
  let real: string;
  let root: string;
  try {
    real = realpathSync(path);
    root = realpathSync(dir);
  } catch {
    return false;
  }
  const rel = relative(root, real);
  return rel !== "" && !isAbsolute(rel) && rel.split(sep)[0] !== "..";
}

/**
 * Approves a tool request that only reads a file under the attachments folder, so an agent can
 * look at an item's screenshot in modes that ask before reads. Returns `undefined` for anything
 * else: other tools, relative paths, paths that do not exist, and paths that leave the folder
 * through `..` or a symlink.
 */
export function attachmentReadApproval(request: AgentPermissionRequest, attachmentsDir: string): AgentPermissionResponse | undefined {
  if (request.kind !== "tool") return undefined;
  const path = readPathOf(request);
  if (path === undefined || !isAbsolute(path)) return undefined;
  return isInside(path, attachmentsDir) ? { behavior: "allow" } : undefined;
}
