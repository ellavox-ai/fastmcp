import { getRandomPort } from "get-port-please";
import { inspect } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { FastMCP, type Logger } from "./FastMCP.js";

const SECRET = "test_secret_123";
const baseHeaders = {
  accept: "application/json, text/event-stream",
  authorization: `Bearer ${SECRET}`,
  "content-type": "application/json",
  cookie: `sid=${SECRET}`,
  "x-ellavox-mcp-key": SECRET,
};
const init = {
  id: 1,
  jsonrpc: "2.0",
  method: "initialize",
  params: {
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
    protocolVersion: "2025-03-26",
  },
};
const list = { id: 2, jsonrpc: "2.0", method: "tools/list" };
const call = (name: string) => ({
  id: 3,
  jsonrpc: "2.0",
  method: "tools/call",
  params: { arguments: { v: SECRET }, name },
});

const capture = () => {
  let out = "";
  const add = (...a: unknown[]) => {
    out +=
      a
        .map((x) => (typeof x === "string" ? x : inspect(x, { depth: 10 })))
        .join(" ") + "\n";
  };
  for (const m of ["debug", "error", "info", "log", "warn"] as const)
    vi.spyOn(console, m).mockImplementation(add);
  for (const s of [process.stdout, process.stderr])
    vi.spyOn(s, "write").mockImplementation((c) => {
      add(String(c));
      return true;
    });
  const logger: Logger = {
    debug: add,
    error: add,
    info: add,
    log: add,
    warn: add,
  };
  return { logger, read: () => out };
};
afterEach(() => {
  vi.restoreAllMocks();
});

const setup = async (stateless: boolean, own: boolean) => {
  const cap = capture();
  const seen: {
    filter?: Record<string, unknown>;
    tool?: Record<string, unknown>;
  } = {};
  const server = new FastMCP({
    authenticate: async (req) => {
      if (req.headers.authorization !== `Bearer ${SECRET}`)
        throw new Error("Authentication failed");
      return { key: SECRET };
    },
    ...(own ? { logger: cap.logger } : {}),
    name: "t",
    toolFilter: async (tools, ctx) => {
      if (ctx.headers["x-fail"])
        throw Object.assign(new Error("upstream"), {
          config: { headers: { a: ctx.headers.authorization } },
        });
      seen.filter = ctx.headers;
      return tools;
    },
    version: "1.0.0",
  });
  server.addTool({
    description: "d",
    execute: async (_a, c) => {
      seen.tool = c.headers as Record<string, unknown>;
      return "ok";
    },
    name: "ok",
    parameters: z.object({ v: z.string() }),
  });
  server.addTool({
    description: "d",
    execute: async (a) => {
      throw new Error(`bad ${a.v}`);
    },
    name: "boom",
    parameters: z.object({ v: z.string() }),
  });
  const port = await getRandomPort();
  await server.start({
    httpStream: { port, stateless },
    transportType: "httpStream",
  });
  let sid: null | string = null;
  const post = async (body: unknown, extra: Record<string, string> = {}) => {
    const r = await fetch(`http://localhost:${port}/mcp`, {
      body: JSON.stringify(body),
      headers: {
        ...baseHeaders,
        ...(sid ? { "mcp-session-id": sid } : {}),
        ...extra,
      },
      method: "POST",
    });
    sid ??= r.headers.get("mcp-session-id");
    return { status: r.status, text: await r.text() };
  };
  return { cap, post, seen, server };
};

describe.each([
  { own: false, stateless: true },
  { own: true, stateless: true },
  { own: false, stateless: false },
  { own: true, stateless: false },
])(
  "no secrets in logs (stateless=$stateless, own logger=$own)",
  ({ own, stateless }) => {
    test("normal requests; headers still reach filter and tool", async () => {
      const t = await setup(stateless, own);
      expect((await t.post(init)).status).toBe(200);
      await t.post(list);
      await t.post(call("ok"));
      await t.server.stop();
      expect(t.seen.filter).toMatchObject({
        authorization: `Bearer ${SECRET}`,
        "x-ellavox-mcp-key": SECRET,
      });
      expect(t.seen.tool).toMatchObject({
        authorization: `Bearer ${SECRET}`,
        "x-ellavox-mcp-key": SECRET,
      });
      expect(t.cap.read()).not.toContain(SECRET);
    });
    test("tool error", async () => {
      const t = await setup(stateless, own);
      await t.post(init);
      expect((await t.post(call("boom"))).text).toContain("execution failed");
      await t.server.stop();
      expect(t.cap.read()).not.toContain(SECRET);
    });
    test("authentication error", async () => {
      const t = await setup(stateless, own);
      expect(
        (await t.post(init, { authorization: `Bearer wrong_${SECRET}` }))
          .status,
      ).toBe(401);
      await t.server.stop();
      expect(t.cap.read()).not.toContain(SECRET);
    });
    test("tool filter error and unsolicited response", async () => {
      const t = await setup(stateless, own);
      await t.post(init);
      await t.post(list, { "x-fail": "1" });
      await t.post({ id: 99, jsonrpc: "2.0", result: { d: SECRET } });
      await t.server.stop();
      expect(t.cap.read()).toContain("Tool filter function failed");
      expect(t.cap.read()).not.toContain(SECRET);
    });
  },
);

test("session store error does not expose attached command arguments", async () => {
  const cap = capture();
  const storeError = Object.assign(new Error("READONLY"), {
    command: { args: [SECRET], name: "set" },
  });
  const server = new FastMCP({
    logger: cap.logger,
    name: "t",
    sessionStore: {
      type: {
        close: async () => {},
        count: async () => 1,
        create: async () => "session-id",
        delete: async () => true,
        get: async () => null,
        list: async () => [],
        touch: async () => true,
        update: async () => {
          throw storeError;
        },
      },
    },
    version: "1.0.0",
  });
  const port = await getRandomPort();
  await server.start({ httpStream: { port }, transportType: "httpStream" });
  await fetch(`http://localhost:${port}/mcp`, {
    body: JSON.stringify(init),
    headers: baseHeaders,
    method: "POST",
  });
  await vi.waitFor(() =>
    expect(cap.read()).toContain("Failed to sync session to store"),
  );
  await server.stop();
  expect(cap.read()).toContain("READONLY");
  expect(cap.read()).not.toContain(SECRET);
});
