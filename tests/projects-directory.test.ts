import { expect, it } from "vitest";
import { matchesFolder } from "../client/projects.ts";
import { paseoProjectSchema } from "../shared/projects.ts";

it("narrows same-name checkouts by path, folder name and optional Better Projects key", () => {
  const main = paseoProjectSchema.parse({ id: "prj_main", name: "Web shop", rootPath: "/work/main" });
  const staging = paseoProjectSchema.parse({ id: "prj_staging", name: "Web shop", rootPath: "/work/staging" });
  expect([main, staging].filter((folder) => matchesFolder(folder, "  SHOP   /stag "))).toEqual([staging]);
  expect(matchesFolder(main, "shp main", "SHP")).toBe(true);
  expect(matchesFolder(main, "shp main")).toBe(false);
  expect(matchesFolder(main, "  ")).toBe(true);
});
