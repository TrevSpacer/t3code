import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentId,
  McpServerName,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveAutoCompactThreshold,
  ThreadId,
} from "@t3tools/contracts";

import {
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  acpWithAutoCompactThreshold,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acpWithAutoCompactThreshold", () => {
  it("stamps autoCompactThreshold only when positive and below maxTokens", () => {
    expect(
      acpWithAutoCompactThreshold({ usedTokens: 120_000, maxTokens: 1_048_576 }, 400_000),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_048_576,
      autoCompactThreshold: 400_000,
    });
    expect(
      acpWithAutoCompactThreshold({ usedTokens: 120_000, maxTokens: 200_000 }, 400_000),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 200_000,
    });
    expect(
      acpWithAutoCompactThreshold({ usedTokens: 120_000, maxTokens: 1_048_576 }, undefined),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_048_576,
    });
    expect(acpWithAutoCompactThreshold({ usedTokens: 120_000, maxTokens: 1_048_576 }, 0)).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_048_576,
    });
    // Clearing or switching to a smaller-window model strips any stale inherited threshold.
    expect(
      acpWithAutoCompactThreshold(
        { usedTokens: 120_000, maxTokens: 1_048_576, autoCompactThreshold: 400_000 },
        undefined,
      ),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_048_576,
    });
    expect(
      acpWithAutoCompactThreshold(
        { usedTokens: 120_000, maxTokens: 200_000, autoCompactThreshold: 400_000 },
        400_000,
      ),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 200_000,
    });

    // Per-model and percentage compactionRules compose cleanly with acpWithAutoCompactThreshold.
    const kiroInstance = ProviderInstanceId.make("kiro");
    const settings = {
      providerInstances: {
        [kiroInstance]: { driver: ProviderDriverKind.make("kiro"), config: {} },
      },
      compactionRules: [
        {
          id: "pct",
          providerInstanceId: kiroInstance,
          threshold: { kind: "percent" as const, percent: 40 },
        },
        {
          id: "off-fast",
          providerInstanceId: kiroInstance,
          model: "fast-model",
          threshold: { kind: "off" as const },
        },
      ],
    };
    expect(
      acpWithAutoCompactThreshold(
        { usedTokens: 120_000, maxTokens: 1_000_000 },
        resolveAutoCompactThreshold(settings, kiroInstance, "pro-model", 1_000_000),
      ),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_000_000,
      autoCompactThreshold: 400_000,
    });
    expect(
      acpWithAutoCompactThreshold(
        { usedTokens: 120_000, maxTokens: 1_000_000, autoCompactThreshold: 400_000 },
        resolveAutoCompactThreshold(settings, kiroInstance, "fast-model", 1_000_000),
      ),
    ).toEqual({
      usedTokens: 120_000,
      maxTokens: 1_000_000,
    });
  });
});
