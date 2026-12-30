/**
 * DirectGateway sends toolChoice to Anthropic in Anthropic's format (#35).
 *
 * The OpenAI-compatible path forwards `tool_choice` as given. The Anthropic
 * path must translate the SDK's OpenAI-style value, for both `invokeLlm` and
 * `invokeLlmStream`, and must keep the default `"auto"` request unchanged.
 */

import { describe, it, expect, vi } from "vitest";
import { DirectGateway } from "../src/gateways/direct.js";
import { ConfigurationError, ProviderError } from "../src/errors.js";
import { Role } from "../src/types.js";
import type { Message } from "../src/types.js";

const USER_MSG: Message[] = [{ role: Role.USER, content: "Hi" }];

const TOOLS = [
  {
    type: "function",
    function: {
      name: "search",
      description: "Search the web",
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  },
];

const FINAL_MESSAGE = {
  content: [{ type: "text", text: "ok" }],
  usage: { input_tokens: 10, output_tokens: 5 },
  stop_reason: "end_turn",
};

const MAPPED: [string, string | Record<string, unknown>, Record<string, unknown>][] = [
  ["required", "required", { type: "any" }],
  ["none", "none", { type: "none" }],
  [
    "a named function",
    { type: "function", function: { name: "search" } },
    { type: "tool", name: "search" },
  ],
  ["Anthropic any", { type: "any" }, { type: "any" }],
  ["Anthropic tool", { type: "tool", name: "search" }, { type: "tool", name: "search" }],
  [
    "Anthropic auto with options",
    { type: "auto", disable_parallel_tool_use: true },
    { type: "auto", disable_parallel_tool_use: true },
  ],
];

const UNSUPPORTED: [string, unknown][] = [
  ["an unknown string", "sometimes"],
  ["function without a name", { type: "function" }],
  ["function with an empty name", { type: "function", function: { name: "" } }],
  ["function given as a string", { type: "function", function: "search" }],
  ["an unknown type", { type: "bogus" }],
  ["an array", ["search"]],
];

function anthropicGateway() {
  const create = vi.fn(async () => FINAL_MESSAGE);
  const stream = vi.fn(async () => ({
    textStream: (async function* () {
      yield "ok";
    })(),
    finalMessage: async () => FINAL_MESSAGE,
  }));
  const gateway = new DirectGateway(
    { messages: { create, stream } },
    "claude-sonnet-4-20250514",
    undefined,
    undefined,
    "/workspace",
    "anthropic",
  );
  return { gateway, create, stream };
}

function sentKwargs(fn: ReturnType<typeof vi.fn>): Record<string, unknown> {
  return fn.mock.calls[0][0] as Record<string, unknown>;
}

async function drain(
  gateway: DirectGateway,
  tools?: Record<string, unknown>[],
  toolChoice?: string | Record<string, unknown>,
): Promise<void> {
  for await (const _chunk of gateway.invokeLlmStream(USER_MSG, tools, toolChoice)) {
    // consume the stream
  }
}

describe("DirectGateway Anthropic toolChoice: invokeLlm", () => {
  it.each(MAPPED)("translates %s", async (_label, choice, expected) => {
    const { gateway, create } = anthropicGateway();
    await gateway.invokeLlm(USER_MSG, TOOLS, choice);
    expect(sentKwargs(create).tool_choice).toEqual(expected);
  });

  it("sends no tool_choice for the default auto", async () => {
    const { gateway, create } = anthropicGateway();
    await gateway.invokeLlm(USER_MSG, TOOLS);
    expect(sentKwargs(create)).not.toHaveProperty("tool_choice");
    expect((sentKwargs(create).tools as { name: string }[])[0].name).toBe("search");
  });

  it("sends no tool_choice for an explicit auto", async () => {
    const { gateway, create } = anthropicGateway();
    await gateway.invokeLlm(USER_MSG, TOOLS, "auto");
    expect(sentKwargs(create)).not.toHaveProperty("tool_choice");
  });

  it("sends no tool_choice when no tools are passed", async () => {
    const { gateway, create } = anthropicGateway();
    await gateway.invokeLlm(USER_MSG, undefined, "required");
    expect(sentKwargs(create)).not.toHaveProperty("tool_choice");
    expect(sentKwargs(create)).not.toHaveProperty("tools");
  });

  it.each(UNSUPPORTED)("rejects %s before calling the API", async (_label, choice) => {
    const { gateway, create } = anthropicGateway();
    await expect(
      gateway.invokeLlm(USER_MSG, TOOLS, choice as string | Record<string, unknown>),
    ).rejects.toThrow(ConfigurationError);
    expect(create).not.toHaveBeenCalled();
  });
});

describe("DirectGateway Anthropic toolChoice: invokeLlmStream", () => {
  it.each(MAPPED)("translates %s", async (_label, choice, expected) => {
    const { gateway, stream } = anthropicGateway();
    await drain(gateway, TOOLS, choice);
    expect(sentKwargs(stream).tool_choice).toEqual(expected);
  });

  it("sends no tool_choice for the default auto", async () => {
    const { gateway, stream } = anthropicGateway();
    await drain(gateway, TOOLS);
    expect(sentKwargs(stream)).not.toHaveProperty("tool_choice");
  });

  it("sends no tool_choice when no tools are passed", async () => {
    const { gateway, stream } = anthropicGateway();
    await drain(gateway, undefined, "required");
    expect(sentKwargs(stream)).not.toHaveProperty("tool_choice");
  });

  it.each(UNSUPPORTED)("rejects %s before calling the API", async (_label, choice) => {
    const { gateway, stream } = anthropicGateway();
    await expect(
      drain(gateway, TOOLS, choice as string | Record<string, unknown>),
    ).rejects.toThrow(ConfigurationError);
    expect(stream).not.toHaveBeenCalled();
  });
});

describe("DirectGateway Anthropic forced toolChoice rejected by the model", () => {
  it("surfaces the API's 400 as ProviderError", async () => {
    const rejection = Object.assign(
      new Error('tool_choice: type "tool" and "any" are not supported for this model.'),
      { status: 400 },
    );
    const create = vi.fn(async () => {
      throw rejection;
    });
    const gateway = new DirectGateway(
      { messages: { create } },
      "claude-sonnet-4-20250514",
      undefined,
      undefined,
      "/workspace",
      "anthropic",
    );
    await expect(gateway.invokeLlm(USER_MSG, TOOLS, "required")).rejects.toThrow(
      ProviderError,
    );
    await expect(gateway.invokeLlm(USER_MSG, TOOLS, "required")).rejects.toThrow(
      /not supported for this model/,
    );
    expect(sentKwargs(create).tool_choice).toEqual({ type: "any" });
  });
});

describe("DirectGateway OpenAI toolChoice is unchanged", () => {
  it("forwards tool_choice as given", async () => {
    const create = vi.fn(async () => ({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }));
    const gateway = new DirectGateway(
      { chat: { completions: { create } } },
      "gpt-4o-mini",
      undefined,
      undefined,
      "/workspace",
      "openai",
    );
    await gateway.invokeLlm(USER_MSG, TOOLS, "required");
    expect(sentKwargs(create).tool_choice).toBe("required");
  });
});
