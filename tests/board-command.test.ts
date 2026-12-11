import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it } from "vitest";
import { parseBoardCommand, runBoardCommand } from "../client/board-command.ts";
import { onNotice } from "../client/notices.ts";
import { grantNotice, setGrantRpc } from "../shared/tasks.ts";

describe("/pboard's arguments", () => {
  it("are all for the grant and own for taking it back, in any case and with space around", () => {
    for (const args of ["all", " all ", "ALL", "All\n"]) expect(parseBoardCommand(args)).toEqual({ granted: true });
    for (const args of ["own", "  own", "Own"]) expect(parseBoardCommand(args)).toEqual({ granted: false });
  });

  it("are nothing else: no argument, another word, or more than the one word", () => {
    for (const args of ["", "   ", "every", "current", "on", "all own", "all please", "own WEB", "--all"]) {
      expect(parseBoardCommand(args)).toBeNull();
    }
  });
});

describe("/pboard", () => {
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
  });

  /** A stand-in for what Paseo passes a slash command of the session `a1`, recording what the command does with it. */
  function command(args: string, failing: { send?: Error; rpc?: Error } = {}) {
    const done = { requests: [] as unknown[], sent: [] as unknown[], putBack: [] as string[], notices: [] as [string, string][] };
    stops.push(onNotice((agentId, text) => done.notices.push([agentId, text])));
    const context = {
      agent: { id: "a1", title: "session a1" },
      args,
      rpc: async (contract: { name: string }, input: unknown) => {
        if (failing.rpc) throw failing.rpc;
        done.requests.push([contract.name, input]);
        return {};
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

  it("sets the grant for the session and tells its agent, behind a running turn", async () => {
    const { done, context } = command(" all ");
    await runBoardCommand(context);
    expect(done.requests).toEqual([[setGrantRpc.name, { agentId: "a1", granted: true }]]);
    expect(done.sent).toEqual([["a1", grantNotice(true), { activeTurnBehavior: "queue" }]]);
    expect([done.putBack, done.notices]).toEqual([[], []]);
  });

  it("takes the grant back with own", async () => {
    const { done, context } = command("own");
    await runBoardCommand(context);
    expect(done.requests).toEqual([[setGrantRpc.name, { agentId: "a1", granted: false }]]);
    expect(done.sent).toEqual([["a1", grantNotice(false), { activeTurnBehavior: "queue" }]]);
  });

  it("shows the usage for anything else, with the command put back, and changes nothing", async () => {
    for (const args of ["", "every project"]) {
      const { done, context } = command(args);
      await runBoardCommand(context);
      expect([done.requests, done.sent]).toEqual([[], []]);
      expect(done.putBack).toEqual([`a1: /pboard ${args}`]);
      expect(done.notices).toEqual([["a1", expect.stringMatching(/^Usage: \/pboard all .*\/pboard own/)]]);
    }
  });

  it("reports a request the daemon refused, and a grant that was set while the agent could not be told", async () => {
    const refused = command("all", { rpc: new Error("Task board is not running") });
    await runBoardCommand(refused.context);
    expect(refused.done.sent).toEqual([]);
    expect(refused.done.notices).toEqual([["a1", "Task board is not running"]]);
    expect(refused.done.putBack).toEqual(["a1: /pboard all"]);

    const untold = command("all", { send: new Error("offline") });
    await runBoardCommand(untold.context);
    expect(untold.done.requests).toHaveLength(1);
    expect(untold.done.notices).toEqual([
      ["a1", "This session's agent now reaches every project, but telling it failed (offline). Run the command again."],
    ]);
    expect(untold.done.putBack).toEqual(["a1: /pboard all"]);
  });
});

describe("what /pboard tells the agent", () => {
  it("says what changed, who can change it back, and that it asks for nothing", () => {
    expect(grantNotice(true)).toMatch(
      /\/pboard all: .*every project.*until the user runs \/pboard own.*not a new request: continue with what the user asked for, if it was waiting on this\.$/,
    );
    expect(grantNotice(false)).toMatch(
      /\/pboard own: .*its own project and the items it holds.*not a new request: continue with what the user asked for, if it was waiting on this\.$/,
    );
  });
});
