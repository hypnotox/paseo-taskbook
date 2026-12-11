import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it } from "vitest";
import { parseBoardCommand, runBoardCommand } from "../client/board-command.ts";
import { onNotice } from "../client/notices.ts";
import { type AccessByKey, accessNotice, setAccessRpc } from "../shared/tasks.ts";

describe("/pboard's arguments", () => {
  it("are own or all alone, in lower case, with space around", () => {
    for (const args of ["own", "  own", "own\n"]) expect(parseBoardCommand(args)).toBe("own");
    for (const args of ["all", " all "]) expect(parseBoardCommand(args)).toBe("all");
  });

  it("are otherwise project keys as typed, in any case, the words own and all only in lower case", () => {
    expect(parseBoardCommand("HL")).toEqual({ keys: ["HL"] });
    expect(parseBoardCommand(" hl  Pe\tHL ")).toEqual({ keys: ["hl", "Pe", "HL"] });
    // In capitals these are keys: /pboard ALL names the project with the key ALL.
    expect(parseBoardCommand("ALL")).toEqual({ keys: ["ALL"] });
    expect(parseBoardCommand("Own")).toEqual({ keys: ["Own"] });
  });

  it("are nothing without an argument, or with own or all mixed with anything else", () => {
    for (const args of ["", "   ", "own HL", "HL all", "all own", "own own", "all please"]) {
      expect(parseBoardCommand(args)).toBeNull();
    }
  });
});

describe("/pboard", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  const OWN: AccessByKey = { all: false, added: [] };

  /** A stand-in for what Paseo passes a slash command of the session `a1`, recording what the command does with it. */
  function command(args: string, answer: unknown = { ok: true, access: OWN, released: [] }, failing: { send?: Error; rpc?: Error } = {}) {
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
    const access: AccessByKey = { all: false, added: ["HL", "PE"] };
    const { done, context } = command(" hl PE ", { ok: true, access, released: ["BET-2"] });
    await runBoardCommand(context);
    expect(done.requests).toEqual([[setAccessRpc.name, { agentId: "a1", access: { keys: ["hl", "PE"] } }]]);
    expect(done.sent).toEqual([["a1", accessNotice(access, ["BET-2"]), { activeTurnBehavior: "queue" }]]);
    expect([done.putBack, done.notices]).toEqual([[], []]);
  });

  it("sends own and all as words", async () => {
    for (const word of ["own", "all"] as const) {
      const access: AccessByKey = word === "all" ? { all: true } : OWN;
      const { done, context } = command(word, { ok: true, access, released: [] });
      await runBoardCommand(context);
      expect(done.requests).toEqual([[setAccessRpc.name, { agentId: "a1", access: word }]]);
      expect(done.sent).toEqual([["a1", accessNotice(access, []), { activeTurnBehavior: "queue" }]]);
    }
  });

  it("shows the usage for arguments it cannot read, with the command put back, and asks the daemon nothing", async () => {
    for (const args of ["", "own HL"]) {
      const { done, context } = command(args);
      await runBoardCommand(context);
      expect([done.requests, done.sent]).toEqual([[], []]);
      expect(done.putBack).toEqual([`a1: /pboard ${args.trim()}`]);
      expect(done.notices).toEqual([["a1", expect.stringMatching(/^Usage: \/pboard own .*\/pboard all .*\/pboard KEY/)]]);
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

    const untold = command("all", { ok: true, access: { all: true }, released: [] }, { send: new Error("offline") });
    await runBoardCommand(untold.context);
    expect(untold.done.requests).toHaveLength(1);
    expect(untold.done.notices).toEqual([
      ["a1", "This session's agent now reaches every project, but telling it failed (offline). Run the command again."],
    ]);
    expect(untold.done.putBack).toEqual(["a1: /pboard all"]);

    const released = command("own", { ok: true, access: OWN, released: ["BET-2", "GAM-1"] }, { send: new Error("offline") });
    await runBoardCommand(released.context);
    expect(released.done.notices).toEqual([
      [
        "a1",
        "This session's agent now reaches its own project only and no longer holds BET-2, GAM-1, but telling it failed (offline). Run the command again.",
      ],
    ]);
  });
});

describe("what /pboard tells the agent", () => {
  const ASIDE = /This message is a notice, not a new request: continue with what the user asked for, if it was waiting on this\.$/;

  it("names the access it has now", () => {
    expect(accessNotice({ all: true }, [])).toMatch(
      /^The user set this session's access with \/pboard: its task_\* tools now reach every project\. /,
    );
    expect(accessNotice({ all: false, added: [] }, [])).toMatch(/now reach its own project only\. /);
    expect(accessNotice({ all: false, added: ["HL", "PE"] }, [])).toMatch(/now reach its own project and HL, PE\. /);
    for (const notice of [accessNotice({ all: true }, []), accessNotice({ all: false, added: ["HL"] }, [])]) {
      expect(notice).toMatch(ASIDE);
      expect(notice).not.toContain("no longer holds");
    }
  });

  it("names the items it lost and says to stop working on them", () => {
    const notice = accessNotice({ all: false, added: ["HL"] }, ["BET-2", "GAM-1"]);
    expect(notice).toContain("It no longer holds BET-2, GAM-1, which are outside that access: stop working on them.");
    expect(notice).toMatch(ASIDE);
  });
});
