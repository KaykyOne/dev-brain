import { describe, expect, it } from "vitest";

import { readLoginPrompt } from "./connections.mjs";

describe("prompt nativo de login dos agentes", () => {
  it("extrai o código de dispositivo do Codex mesmo com cores ANSI", () => {
    expect(readLoginPrompt("codex", "https://auth.openai.com/codex/device\n\x1b[1mAB12-CD34\x1b[0m\n"))
      .toEqual({ url: "https://auth.openai.com/codex/device", deviceCode: "AB12-CD34" });
  });

  it("aceita a URL compacta do Claude e espera até ela chegar inteira", () => {
    const url = "https://claude.ai/oauth/authorize?opaque-fake-reference";
    expect(readLoginPrompt("claude", url)).toEqual({});
    expect(readLoginPrompt("claude", url + "\n")).toEqual({ url });
  });

  it("ignora URLs de outros hosts e caminhos", () => {
    expect(readLoginPrompt("claude", "https://example.test/oauth/authorize?fake\n")).toEqual({});
    expect(readLoginPrompt("claude", "https://claude.ai/redirect?fake\n")).toEqual({});
  });
});
