import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it } from "vitest";
import { parseBoardCommand, runBoardCommand } from "../client/board-command.ts";
import { onNotice } from "../client/notices.ts";
import { accessNotice, releaseNotice, setAccessRpc } from "../shared/tasks.ts";

describe("/pboard's arguments", () => {
  it("are own, default or all alone, in lower case, with space around", () => {
    for (const args of ["own", "  own", "own\n"]) expect(parseBoardCommand(args)).toBe("own");
    for (const args of ["default", " default\t"]) expect(parseBoardCommand(args)).toBe("default");
    for (const args of ["all", " all "]) expect(parseBoardCommand(args)).toBe("all");
  });

  it("are otherwise project keys as typed, in any case, the reserved words only in lower case", () => {
    expect(parseBoardCommand("HL")).toEqual({ keys: ["HL"] });
    expect(parseBoardCommand(" hl  Pe\tHL ")).toEqual({ keys: ["hl", "Pe", "HL"] });
    // In capitals these are keys: /pboard ALL or DEFAULT names the project with that key.
    expect(parseBoardCommand("ALL")).toEqual({ keys: ["ALL"] });
    expect(parseBoardCommand("DEFAULT")).toEqual({ keys: ["DEFAULT"] });
    expect(parseBoardCommand("Own")).toEqual({ keys: ["Own"] });
  });

  it("are nothing without an argument, or with own, default or all mixed with anything else", () => {
    for (const args of ["", "   ", "own HL", "default HL", "HL default", "HL all", "all own", "own default", "own own", "all please"]) {
      expect(parseBoardCommand(args)).toBeNull();
    }
  });
});

describe("/pboard", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  const OWN = "this session's project alpha (ALP) only";

  /** A stand-in for what Paseo passes a slash command of the session `a1`, recording what the command does with it. */
  function command(args: string, answer: unknown = { ok: true, reach: OWN, released: [] }, failing: { send?: Error; rpc?: Error } = {}) {
    const done = { requests: [] as unknown[], sent: [] as unknown[], putBack: [] as string[], notices: [] as [string, string][] };
    stops.push(onNotice((agentId, text) => done.notices.push([agentId, text])));
    const context = {
      agent: { id: "a1", title: "session a1" },
      args,
      rpc: async (contract: { name: string }, input: unknown) => {
        if (failing.rpc) throw failing.rpc;
        done.requests.push([contract.name, input]);
        return answer;
      },
      paseo: {
        agents: {
          ref: (id: string) => ({
            send: async (text: string, options: unknown) => {
              if (failing.send) throw failing.send;
              done.sent.push([id, text, options]);
            },
          }),
        },
      },
      composers: ({ agentId }: { agentId: string }) => [{ insertText: (text: string) => done.putBack.push(`${agentId}: ${text}`) }],
    };
    return { done, context: context as unknown as PluginAgentCommandContext & { args: string } };
  }

  it("asks the daemon for the access as typed and tells the agent what it got, behind a running turn", async () => {
    const reach = "this session's project alpha (ALP) and the projects its access adds, hl (HL) and pe (PE)";
    const { done, context } = command(" hl PE ", { ok: true, reach, released: ["BET-2"] });
    await runBoardCommand(context);
    expect(done.requests).toEqual([[setAccessRpc.name, { agentId: "a1", access: { keys: ["hl", "PE"] } }]]);
    expect(done.sent).toEqual([["a1", accessNotice(reach, ["BET-2"]), { activeTurnBehavior: "queue" }]]);
    expect([done.putBack, done.notices]).toEqual([[], []]);
  });

  it("sends own, default and all as words", async () => {
    for (const word of ["own", "default", "all"] as const) {
      const reach = word === "all" ? "every project" : OWN;
      const { done, context } = command(word, { ok: true, reach, released: [] });
      await runBoardCommand(context);
      expect(done.requests).toEqual([[setAccessRpc.name, { agentId: "a1", access: word }]]);
      expect(done.sent).toEqual([["a1", accessNotice(reach, []), { activeTurnBehavior: "queue" }]]);
    }
  });

  it("shows the usage for arguments it cannot read, with the command put back, and asks the daemon nothing", async () => {
    for (const args of ["", "own HL", "default HL"]) {
      const { done, context } = command(args);
      await runBoardCommand(context);
      expect([done.requests, done.sent]).toEqual([[], []]);
      expect(done.putBack).toEqual([`a1: /pboard ${args.trim()}`]);
      expect(done.notices).toEqual([
        ["a1", expect.stringMatching(/^Usage: \/pboard own .*\/pboard default .*\/pboard all .*\/pboard KEY/)],
      ]);
    }
  });

  it("shows why the daemon refused the keys, with the usage, and tells the agent nothing", async () => {
    const { done, context } = command("XY", { ok: false, message: 'No project has the key "XY".' });
    await runBoardCommand(context);
    expect(done.sent).toEqual([]);
    expect(done.putBack).toEqual(["a1: /pboard XY"]);
    expect(done.notices).toEqual([["a1", expect.stringMatching(/^No project has the key "XY"\. Usage: \/pboard own/)]]);
  });

  it("reports a request the daemon failed, and an access that was set while the agent could not be told", async () => {
    const refused = command("all", undefined, { rpc: new Error("Could not find where the session a1 is: offline") });
    await runBoardCommand(refused.context);
    expect(refused.done.sent).toEqual([]);
    expect(refused.done.notices).toEqual([["a1", "Could not find where the session a1 is: offline"]]);
    expect(refused.done.putBack).toEqual(["a1: /pboard all"]);

    const untold = command("all", { ok: true, reach: "every project", released: [] }, { send: new Error("offline") });
    await runBoardCommand(untold.context);
    expect(untold.done.requests).toHaveLength(1);
    expect(untold.done.notices).toEqual([
      ["a1", "This session's agent now reaches every project, but telling it failed (offline). Run the command again."],
    ]);
    expect(untold.done.putBack).toEqual(["a1: /pboard all"]);

    const released = command("own", { ok: true, reach: OWN, released: ["BET-2", "GAM-1"] }, { send: new Error("offline") });
    await runBoardCommand(released.context);
    expect(released.done.notices).toEqual([
      [
        "a1",
        "This session's agent now reaches this session's project alpha (ALP) only; it no longer holds BET-2, GAM-1, but telling it failed (offline). Run the command again.",
      ],
    ]);
  });
});

/** How a notice that released items ends: not a request, and not a cue to resume them either. */
const RELEASED_ASIDE =
  /This message is a notice, not a new request: do not resume the released items; continue with anything else the user asked for\.$/;

describe("what /pboard tells the agent", () => {
  const ASIDE = /This message is a notice, not a new request: continue with what the user asked for, if it was waiting on this\.$/;

  it("names the access it has now, which the user set", () => {
    expect(accessNotice("every project", [])).toMatch(/^The user set this session's access: its task_\* tools now reach every project\. /);
    for (const notice of [accessNotice("every project", []), accessNotice("this session's project alpha (ALP) only", [])]) {
      expect(notice).toMatch(ASIDE);
      expect(notice).not.toContain("no longer holds");
      // The user may have set it in the Tasks dialog as well as with /pboard.
      expect(notice).not.toContain("/pboard");
    }
  });

  it("names the items it lost and says to stop working on them, one or several", () => {
    const several = accessNotice("every project", ["BET-2", "GAM-1"]);
    expect(several).toContain("It no longer holds BET-2, GAM-1, which are outside that access: stop working on them.");
    // Released items are not to be resumed, which the plain aside could read as.
    expect(several).toMatch(RELEASED_ASIDE);
    expect(several).not.toMatch(ASIDE);
    expect(accessNotice("every project", ["BET-3"])).toContain(
      "It no longer holds BET-3, which is outside that access: stop working on it.",
    );
  });
});

describe("what a change in the app that released items tells the agent", () => {
  it("names the items it lost, one or several, and says not to resume them", () => {
    expect(releaseNotice("The user moved them.", ["BET-2"])).toMatch(RELEASED_ASIDE);
    expect(releaseNotice("The user moved BET-2 to the project beta.", ["BET-2"])).toContain(
      "This session no longer holds BET-2, which is outside its access now: stop working on it.",
    );
    expect(releaseNotice("The user moved them.", ["BET-2", "GAM-1"])).toContain(
      "This session no longer holds BET-2, GAM-1, which are outside its access now: stop working on them.",
    );
  });
});
