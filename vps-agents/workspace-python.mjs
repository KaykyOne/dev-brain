export const workspacePythonTool = {
  name: "workspace_run_python",
  description: "Execute Python offline em um repositório para buscas, edições em lote, geradores e verificações do projeto já disponíveis offline. O diretório atual é a raiz do repositório. Imprima só resultados relevantes.",
  inputSchema: { type: "object", properties: {
    path: { type: "string", description: "Pasta do repositório na raiz da tarefa." },
    script: { type: "string", minLength: 1, maxLength: 32000 },
  }, required: ["path", "script"] },
};

export function createWorkspacePython({ project, workspace, runStep }) {
  let running = false;
  return async (args) => {
    const error = (text) => ({ isError: true, content: [{ type: "text", text }] });
    const { path, script } = args ?? {};
    if (typeof script !== "string" || !script.trim() || script.length > 32_000 ||
      !workspace.repositories.some(({ folder }) => folder === path)) return error("Informe um repositório da tarefa e um script válido.");
    if (running) return error("Aguarde o script Python em execução.");
    running = true;
    try {
      const repositoryMount = workspace.legacyRoot ? path : `${project}/${path}`;
      const result = await runStep({ repositoryMount, offline: true, input: script, command: [
        "timeout", "--kill-after=2s", "60s", "sh", "-ec", "ulimit -c 0; ulimit -f 65536; exec python3 -I -B -",
      ] });
      const output = [`Código de saída: ${result.code ?? "interrompido"}`, result.stdout?.slice(-6000), result.stderr?.slice(-2000)]
        .filter(Boolean).join("\n");
      return { isError: result.code !== 0, content: [{ type: "text", text: output }] };
    } catch {
      return error("Não foi possível executar o Python no repositório isolado.");
    } finally {
      running = false;
    }
  };
}
