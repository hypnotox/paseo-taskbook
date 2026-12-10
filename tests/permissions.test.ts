import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachmentReadApproval, ownToolApproval } from "../server/permissions.ts";
import { tempStores } from "./helpers.ts";

const temp = tempStores();
type Request = Parameters<typeof attachmentReadApproval>[0];
const request = (fields: Record<string, unknown>) => ({ id: "r1", provider: "claude", kind: "tool", ...fields }) as unknown as Request;
const ALLOW = { behavior: "allow" };

/** An attachments folder with one file, a symlink pointing out, a symlinked folder and an outside sibling. */
function layout() {
  const root = join(temp.dir, "attachments");
  mkdirSync(join(root, "1"), { recursive: true });
  writeFileSync(join(root, "1", "1-shot.png"), "png");
  const outside = join(temp.dir, "secret.txt");
  writeFileSync(outside, "secret");
  symlinkSync(outside, join(root, "1", "2-link.txt"));
  mkdirSync(join(temp.dir, "elsewhere"));
  writeFileSync(join(temp.dir, "elsewhere", "f.txt"), "f");
  symlinkSync(join(temp.dir, "elsewhere"), join(root, "2"));
  mkdirSync(join(temp.dir, "attachments-other"));
  writeFileSync(join(temp.dir, "attachments-other", "f.txt"), "f");
  return { root, file: join(root, "1", "1-shot.png"), outside };
}

describe("reading an attachment", () => {
  it("is allowed for Paseo's read detail, Claude's Read and Antigravity's read_file, also through a symlinked root", () => {
    const { root, file } = layout();
    expect(attachmentReadApproval(request({ detail: { type: "read", filePath: file } }), root)).toEqual(ALLOW);
    expect(attachmentReadApproval(request({ name: "Read", input: { file_path: file } }), root)).toEqual(ALLOW);
    expect(attachmentReadApproval(request({ name: "read_file", input: { Path: file } }), root)).toEqual(ALLOW);
    const linkedRoot = join(temp.dir, "linked");
    symlinkSync(temp.dir, linkedRoot);
    expect(
      attachmentReadApproval(request({ name: "Read", input: { file_path: join(linkedRoot, "attachments", "1", "1-shot.png") } }), root),
    ).toEqual(ALLOW);
  });

  it("is left to the user for anything outside the folder, the folder itself and other requests", () => {
    const { root, file, outside } = layout();
    const read = (path: string) => attachmentReadApproval(request({ name: "Read", input: { file_path: path } }), root);
    for (const path of [
      join(root, "1", "..", "..", "secret.txt"),
      join(root, "1", "2-link.txt"),
      join(root, "2", "f.txt"),
      outside,
      join(temp.dir, "attachments-other", "f.txt"),
      root,
      join(root, "1", "missing.png"),
      "attachments/1/1-shot.png",
    ]) {
      expect(read(path), path).toBeUndefined();
    }
    expect(attachmentReadApproval(request({ name: "Edit", input: { file_path: file } }), root)).toBeUndefined();
    expect(attachmentReadApproval(request({ name: "Write", input: { file_path: file } }), root)).toBeUndefined();
    expect(attachmentReadApproval(request({ kind: "question", name: "Read", input: { file_path: file } }), root)).toBeUndefined();
    const shell = { type: "shell", command: `cat ${file}` };
    expect(attachmentReadApproval(request({ name: "Read", detail: shell, input: { file_path: file } }), root)).toBeUndefined();
  });
});

describe("the plugin's own tools", () => {
  const tools = ["task_read", "task_update"];

  it("are approved in each harness's shape", () => {
    expect(ownToolApproval(request({ mcp: { server: "paseo", tool: "task_read" } }), tools)).toEqual(ALLOW);
    expect(ownToolApproval(request({ name: "mcp__paseo__task_update" }), tools)).toEqual(ALLOW);
    expect(ownToolApproval(request({ name: "call_mcp_tool", input: { ServerName: "paseo", ToolName: "task_read" } }), tools)).toEqual(
      ALLOW,
    );
    expect(ownToolApproval(request({ name: "x", metadata: { serverName: "paseo" }, description: 'Run tool "task_read"' }), tools)).toEqual(
      ALLOW,
    );
  });

  it("do not cover other tools or servers", () => {
    expect(ownToolApproval(request({ mcp: { server: "other", tool: "task_read" } }), tools)).toBeUndefined();
    expect(ownToolApproval(request({ mcp: { server: "paseo", tool: "create_agent" } }), tools)).toBeUndefined();
    expect(ownToolApproval(request({ name: "mcp__paseo__create_agent" }), tools)).toBeUndefined();
    expect(ownToolApproval(request({ name: "call_mcp_tool", input: { ServerName: "paseo", ToolName: "kill" } }), tools)).toBeUndefined();
    expect(ownToolApproval(request({ name: "Read", input: { file_path: "/x" } }), tools)).toBeUndefined();
  });

  it("are approved in omp's select question with the option it offers", () => {
    const omp = request({
      provider: "omp",
      kind: "question",
      name: "OMP select",
      title: "Allow tool: task_read\nmore",
      metadata: { extensionUiMethod: "select" },
      input: { questions: [{ header: "Tool", options: [{ label: "Deny" }, { label: "Approve Once" }] }] },
    });
    expect(ownToolApproval(omp, tools)).toEqual({ behavior: "allow", updatedInput: { answers: { Tool: "Approve Once" } } });
  });
});
