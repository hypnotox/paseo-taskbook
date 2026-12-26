import { expect, it } from "vitest";
import { archivedFolderLabel, folderDefault, matchesFolder } from "../client/projects.ts";
import { paseoProjectSchema } from "../shared/projects.ts";
import { USER } from "../shared/tasks.ts";
import { link, paseoId, tempStores } from "./helpers.ts";

const temp = tempStores();

it("offers the project board as default only when it would change where items go", async () => {
  const { store, alpha, inbox } = await temp.board();
  await link(store, inbox, "prj_a");
  const boards = await store.projects();
  const project = boards.find((board) => board.id === alpha);
  const meta = boards.find((board) => board.id === inbox);
  if (!project || !meta) throw new Error("Missing test boards");
  const folder = paseoId("prj_a");
  expect(folderDefault(boards, project, folder).action).toBeNull();
  const action = folderDefault(boards, meta, folder).action;
  if (!action) throw new Error("Missing meta board action");
  await store.setDefaultBoard(folder, action.id);
  expect(folderDefault(await store.projects(), project, folder).action).toEqual({ label: "Make default", id: null });
  const archived = await store.archiveProject(inbox, USER);
  expect(archived.links.map(archivedFolderLabel)).toEqual(["prj_a (default on restore)"]);
  expect(project.links.map(archivedFolderLabel)).toEqual(["prj_a"]);
  expect(folderDefault(await store.projects(), project, folder).action).toBeNull();
});

it("narrows same-name checkouts by path, folder name and optional Better Projects key", () => {
  const main = paseoProjectSchema.parse({ id: "prj_main", name: "Web shop", rootPath: "/work/main" });
  const staging = paseoProjectSchema.parse({ id: "prj_staging", name: "Web shop", rootPath: "/work/staging" });
  expect([main, staging].filter((folder) => matchesFolder(folder, "  SHOP   /stag "))).toEqual([staging]);
  expect(matchesFolder(main, "shp main", "SHP")).toBe(true);
  expect(matchesFolder(main, "shp main")).toBe(false);
  expect(matchesFolder(main, "  ")).toBe(true);
});
