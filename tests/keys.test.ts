import { describe, expect, it } from "vitest";
import { parseKey } from "../shared/tasks.ts";

describe("parseKey", () => {
  it("reads task and note keys, with or without a leading #", () => {
    expect(parseKey("HL-12")).toEqual({ key: "HL", series: "task", number: 12 });
    expect(parseKey("#HL-12")).toEqual({ key: "HL", series: "task", number: 12 });
    expect(parseKey("HL-n3")).toEqual({ key: "HL", series: "note", number: 3 });
    expect(parseKey(" HL-N3 ")).toEqual({ key: "HL", series: "note", number: 3 });
  });

  it("refuses lower-case board keys and other text", () => {
    for (const text of ["hl-12", "HL-", "HL12", "-12", "HL-x3", "ABCDEFGHIJK-1", ""]) {
      expect(parseKey(text)).toBeNull();
    }
  });
});
