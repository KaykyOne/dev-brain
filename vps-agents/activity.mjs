function safeText(value, length) {
  if (typeof value !== "string") return "";
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b(?:sk-[\w-]{20,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[credencial removida]")
    .slice(0, length);
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const tokens = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function tokenUsage(value, agent) {
  if (!value || tokens(value.input_tokens) === undefined || tokens(value.output_tokens) === undefined) return;
  const cachedInput = tokens(value.cached_input_tokens ?? value.cache_read_input_tokens);
  const cacheWrite = tokens(value.cache_creation_input_tokens);
  return {
    input: agent === "claude" ? value.input_tokens + (cachedInput ?? 0) + (cacheWrite ?? 0) : value.input_tokens,
    cachedInput, cacheWrite, output: value.output_tokens, reasoningOutput: tokens(value.reasoning_output_tokens),
  };
}

export function createActivity(run) {
  let phase = "preparing";
  let detail = "Preparando o checkout";
  let summary = "";
  let failed = false;
  let failureDetail = "";
  let logTail = "";
  const events = [];
  let nativeId;
  let mismatch = false;
  let model;
  let usage;
  let meteredUsage;
  let planningUsage;
  let promptChars;

  function identify(id) {
    if (typeof id !== "string" || !uuid.test(id)) return;
    const expected = run?.nativeId ?? nativeId;
    if (expected && expected !== id) mismatch = true;
    else nativeId = id;
  }


  function event(text, kind = "message") {
    const clean = safeText(text, 1000);
    if (!clean) return;
    const at = Date.now();
    events.push({ kind, at, text: clean });
    if (events.length > 24) events.shift();
    logTail = `${logTail}${clean}\n`.slice(-20_000);
  }

  function onLine(agent, line) {
    let output;
    try { output = JSON.parse(line); } catch { return; }
    if (!output || typeof output !== "object") return;

    if (output.type === "devbrain.usage") {
      meteredUsage = tokenUsage(output.usage, agent);
      return;
    }

    if (agent === "codex") {
      if (output.type === "thread.started") identify(output.thread_id);
      if (output.type === "turn.completed") usage = tokenUsage(output.usage, agent);
      const item = output.item;
      if (output.type === "item.completed" && item?.type === "agent_message") {
        summary = safeText(item.text, 16_000);
        event(item.text);
      } else if (output.type === "item.started" && item?.type === "command_execution") {
        event("Codex executou um comando no checkout.", "tool");
      } else if (output.type === "item.started" && item?.type === "mcp_tool_call" && typeof item.tool === "string") {
        event(`Codex usou ${item.tool}.`, "tool");
      } else if (output.type === "item.completed" && item?.type === "file_change") {
        event("Codex alterou arquivos no checkout.", "tool");
      } else if (output.type === "error" && typeof output.message === "string") {
        failureDetail = output.message;
      } else if (output.type === "turn.failed") {
        failed = true;
        failureDetail = output.error?.message || failureDetail;
      } else if (output.type === "item.completed" && item?.type === "mcp_tool_call"
        && item.status === "failed" && /requires approval/i.test(item.error?.message ?? "")) {
        failed = true;
        failureDetail = item.error.message;
      }
      return;
    }

    if (output.type === "system" && output.subtype === "init") {
      identify(output.session_id);
      model = safeText(output.model, 100) || undefined;
    }
    if (output.type === "assistant" && Array.isArray(output.message?.content)) {
      for (const item of output.message.content) {
        if (item?.type === "text") event(item.text);
        if (item?.type === "tool_use") event(`Claude Code usou ${item.name}.`, "tool");
      }
    } else if (output.type === "result") {
      identify(output.session_id);
      usage = tokenUsage(output.usage, agent);
      failed = output.is_error === true;
      if (failed) failureDetail = Array.isArray(output.errors) ? output.errors.join("\n") : output.result ?? "";
      else summary = safeText(output.result, 16_000);
    }
  }

  return {
    onLine,
    usage: () => meteredUsage ?? usage,
    setPlanningUsage: (value) => { planningUsage = value; },
    tool: (text) => event(text, "tool"),
    setPhase(next, text) { phase = next; detail = text; event(text); },
    failed: () => failed,
    failureDetail: () => failureDetail,
    summary: () => summary,
    sessionMismatch: () => mismatch,
    sessionConfirmed: () => !!nativeId && !mismatch,
    setPromptChars: (length) => { promptChars = length; },
    snapshot: () => ({
      activity: { phase, detail, updatedAt: Date.now(), phases: [], events }, logTail,
      ...(run ? { nativeRun: { id: run.id, nativeId: mismatch ? undefined : nativeId, model, usage: meteredUsage ?? usage, planningUsage, promptChars } } : {}),
    }),
  };
}


export function executionFailure(agent, code, detail, stderr) {
  if (code === 124) return "A execução excedeu o tempo máximo.";
  if (code === 137) return "O container foi interrompido. Verifique o limite de memória.";
  const name = agent === "codex" ? "Codex" : "Claude Code";
  const text = `${detail ?? ""}\n${stderr ?? ""}`;
  if (/(?:model.{0,160}(?:not supported|not found|not available|does not exist|invalid)|model_not_found|invalid_model)/i.test(text)) {
    return `A conta conectada não aceita o modelo selecionado no ${name}. Escolha outro modelo e continue a tarefa.`;
  }
  if (/requires approval|MCP.{0,120}(?:failed to start|failed to initialize|startup timed out)/i.test(text)) {
    return "O agente não conseguiu usar as ferramentas do DevBrain na VPS.";
  }
  if (/\b429\b|insufficient_quota|rate.limit|usage limit|quota exceeded/i.test(text)) {
    return `O ${name} atingiu um limite de uso. Confira a aba Conexões.`;
  }
  if (/\b401\b|invalid.authentication|authentication_error|token.{0,50}expired|not logged in|unauthorized/i.test(text)) {
    return `A sessão do ${name} foi recusada. Reconecte a conta na aba Conexões.`;
  }
  return code == null ? `O ${name} encerrou sem concluir a execução.`
    : `O ${name} encerrou com erro (código ${code}).`;
}
