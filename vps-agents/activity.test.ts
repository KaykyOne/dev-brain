import { describe, expect, it } from "vitest";

import { createActivity, executionFailure } from "./activity.mjs";
import { defaultVpsCodexModel, incompatibleVpsCodexModel, resolveVpsCodexModel } from "./model-policy.mjs";

describe("diagnóstico de execução na VPS", () => {
  it("identifica a rejeição de modelo sem expor a resposta bruta do provedor", () => {
    const activity = createActivity();
    activity.onLine("codex", JSON.stringify({ type: "turn.failed", error: {
      message: "The 'gpt-5.4' model is not supported when using Codex with a ChatGPT account.",
    } }));
    expect(activity.failed()).toBe(true);
    expect(executionFailure("codex", 1, activity.failureDetail(), "")).toContain("não aceita o modelo");
    expect(activity.snapshot().logTail).toBe("");
  });

  it("marca uma aprovação de MCP recusada mesmo que a CLI encerre com saída zero", () => {
    const activity = createActivity();
    activity.onLine("codex", JSON.stringify({
      type: "item.completed", item: { type: "mcp_tool_call", status: "failed", error: {
        message: "MCP tool call requires approval, but approval policy is never",
      } },
    }));
    expect(activity.failed()).toBe(true);
    expect(executionFailure("codex", 0, activity.failureDetail(), "")).toContain("ferramentas do DevBrain");
  });

  it("distingue autenticação e limite de uso", () => {
    expect(executionFailure("codex", 1, "", "401 Unauthorized")).toContain("Reconecte");
    expect(executionFailure("claude", 1, "", "HTTP 429")).toContain("limite de uso");
  });
});

describe("modelo do Codex na VPS", () => {
  it("mantém o modelo escolhido e recupera tarefas antigas com um padrão compatível", () => {
    expect(resolveVpsCodexModel("gpt-5.6-luna")).toBe("gpt-5.6-luna");
    for (const model of ["gpt-5.4", "gpt-6.2-sol", "gpt-6-astra"]) {
      expect(incompatibleVpsCodexModel(model)).toBe(true);
      expect(resolveVpsCodexModel(model)).toBe(defaultVpsCodexModel);
    }
    expect(resolveVpsCodexModel(null)).toBe("gpt-5.6-sol");
  });
});
