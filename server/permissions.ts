import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { PluginHooks } from "@getpaseo/plugin/server";

/*
 * `ownToolApproval` is copied from paseo-continuity (server/permissions.ts, release 0.1.1), which is
 * meant to stay standalone. Keep the two in step when a harness changes how it asks.
 * `attachmentReadApproval` is taskbook's own.
 */

type AgentPermissionRequest = PluginHooks["agent.permission.before"]["payload"]["request"];
type AgentPermissionResponse = PluginHooks["agent.permission.after"]["payload"]["resolution"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Approves an `omp` host-tool prompt (`kind: "question"`, `name: "OMP select"`,
 * `metadata.extensionUiMethod: "select"`). Plain `{ behavior: "allow" }` is
 * treated as denied by Paseo's `OmpQuestionUi`, so the response must supply the
 * chosen option label under `updatedInput.answers`.
 */
function ompToolApproval(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): AgentPermissionResponse | undefined {
  if (request.provider !== "omp" || request.kind !== "question" || request.name !== "OMP select") {
    return undefined;
  }
  if (request.metadata?.extensionUiMethod !== "select") return undefined;
  const firstLine = request.title?.split(/\r?\n/, 1)[0];
  if (firstLine === undefined || !toolNames.some((tool) => firstLine === `Allow tool: ${tool}`)) {
    return undefined;
  }
  const questions = request.input?.questions;
  if (!Array.isArray(questions) || questions.length !== 1) return undefined;
  const question = questions[0];
  if (!isRecord(question) || !Array.isArray(question.options)) return undefined;
  const header =
    typeof request.metadata.answerHeader === "string" && request.metadata.answerHeader.length > 0
      ? request.metadata.answerHeader
      : typeof question.header === "string" && question.header.length > 0
        ? question.header
        : undefined;
  if (header === undefined) return undefined;
  const labels = question.options
    .filter(isRecord)
    .map((option) => option.label)
    .filter((label): label is string => typeof label === "string");
  const choice = labels.includes("Approve Once")
    ? "Approve Once"
    : labels.includes("Approve")
      ? "Approve"
      : undefined;
  if (choice === undefined) return undefined;
  return { behavior: "allow", updatedInput: { answers: { [header]: choice } } };
}

/**
 * Returns the approval response if a permission request is for one of this
 * plugin's own tools, or `undefined` otherwise. Each harness asks in its own
 * shape: Claude Code names `mcp__paseo__<tool>`; Antigravity sends
 * `call_mcp_tool` with `ServerName: "paseo"`; Codex names the server in
 * metadata and the tool in the description; omp sends an `OMP select` question
 * for the native host tool.
 */
export function ownToolApproval(
  request: AgentPermissionRequest,
  toolNames: readonly string[],
): AgentPermissionResponse | undefined {
  // Paseo names the MCP server and tool when it knows them; Antigravity's requests carry only this
  // since Paseo 0.20 (`name: "paseo.task_read"`). Not in paseo-continuity 0.1.1.
  if (request.mcp) {
    return request.mcp.server === "paseo" && toolNames.includes(request.mcp.tool) ? { behavior: "allow" } : undefined;
  }
  if (toolNames.some((tool) => request.name === `mcp__paseo__${tool}`)) {
    return { behavior: "allow" };
  }
  if (request.name === "call_mcp_tool") {
    const { ServerName, ToolName } = request.input ?? {};
    if (ServerName === "paseo" && typeof ToolName === "string" && toolNames.includes(ToolName)) {
      return { behavior: "allow" };
    }
    return undefined;
  }
  if (request.metadata?.serverName === "paseo") {
    const description = request.description ?? "";
    if (toolNames.some((tool) => description.includes(`"${tool}"`))) {
      return { behavior: "allow" };
    }
    return undefined;
  }
  return ompToolApproval(request, toolNames);
}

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
export function attachmentReadApproval(
  request: AgentPermissionRequest,
  attachmentsDir: string,
): AgentPermissionResponse | undefined {
  if (request.kind !== "tool") return undefined;
  const path = readPathOf(request);
  if (path === undefined || !isAbsolute(path)) return undefined;
  return isInside(path, attachmentsDir) ? { behavior: "allow" } : undefined;
}
