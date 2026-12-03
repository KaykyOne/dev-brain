import { describe, expect, it } from "vitest";

import { parseClaudeUsage, parseCodexUsage } from "./usage.mjs";

describe("limites de uso dos agentes", () => {
  it("converte os percentuais e resets do Codex", () => {
    const parsed = parseCodexUsage({
      primary: { usedPercent: 23.5, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { used_percent: 105, window_minutes: 10080, resets_at: 1_801_000_000 },
      planType: "plus",
    });
    expect(parsed.plan).toBe("plus");
    expect(parsed.windows).toEqual([
      { label: "Janela de 5 h", usedPercent: 23.5, resetsAt: 1_800_000_000_000 },
      { label: "Semana", usedPercent: 100, resetsAt: 1_801_000_000_000 },
    ]);
  });

  it("lê os limites por sessão e por modelo do Claude Code", () => {
    const parsed = parseClaudeUsage([
      "Using your subscription",
      "Current session: 7.5% used · resets 3:15pm (UTC)",
      "Current week (all models): 22% used • resets Dec 7, 10am (UTC)",
      "Current week (Sonnet): 33% used · resets Dec 7, 10am (UTC)",
    ].join("\n"), Date.UTC(2026, 11, 2, 10));
    expect(parsed.plan).toBe("Assinatura");
    expect(parsed.windows.map(({ label, usedPercent }) => [label, usedPercent])).toEqual([
      ["Sessão atual (5 h)", 7.5],
      ["Semana · todos os modelos", 22],
      ["Semana · Sonnet", 33],
    ]);
    expect(parsed.windows[0].resetsText).toContain("3:15pm");
    expect(parsed.windows[0].resetsAt).toBe(Date.UTC(2026, 11, 2, 15, 15));
    expect(parsed.windows[1].resetsAt).toBe(Date.UTC(2026, 11, 7, 10));
  });

  it("não interpreta um erro de autenticação como consumo zero", () => {
    expect(parseClaudeUsage("Please log in to Claude Code.").windows).toEqual([]);
    expect(parseCodexUsage(undefined).windows).toEqual([]);
  });
});
