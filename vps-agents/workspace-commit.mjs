import { githubCommitIdentity } from "./github.mjs";
import { commitWorkspaceRepository } from "./workspace.mjs";

export const workspaceCommitTool = {
  name: "workspace_commit",
  description: "Cria um commit local no repositório indicado usando a conta GitHub vinculada. Revise o diff primeiro. Escreva a mensagem seguindo a skill do projeto. A publicação é confirmada pelo usuário no painel.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Pasta do repositório na raiz da tarefa, como televisao-api." },
      message: { type: "string", minLength: 1, maxLength: 4000, description: "Mensagem do commit, com título e corpo opcional." },
    },
    required: ["path", "message"],
  },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

const reply = (text, isError = false) => ({ isError, content: [{ type: "text", text }] });

export function createWorkspaceCommit({ task, branch, workspace, runStep, isCancelled, onCommit }) {
  const identities = new Map();
  let pending = Promise.resolve();

  async function commit(input) {
    if (task.publicationDraft || isCancelled()) return reply("Commit indisponível nesta execução.", true);
    const { path, message } = input ?? {};
    if (typeof path !== "string" || typeof message !== "string" || !message.trim() || message.length > 4000
      || /[\x00-\x08\x0b-\x1f\x7f]/.test(message)) {
      return reply("Informe a pasta do repositório e uma mensagem de commit válida.", true);
    }
    const repository = workspace.repositories.find(({ folder }) => folder === path);
    const binding = repository?.bindingId && task.workspace?.repos?.find(({ id }) => id === repository.bindingId);
    if (!binding) return reply("Este repositório precisa de um perfil GitHub vinculado para criar commits na sua conta.", true);

    const key = `${binding.profileId}:${binding.login}`;
    try {
      if (!identities.has(key)) identities.set(key, await githubCommitIdentity(binding));
    } catch {
      return reply("Não foi possível verificar a conta GitHub vinculada. Confira o perfil em Conexões.", true);
    }
    if (isCancelled()) return reply("A execução foi interrompida.", true);
    const identity = identities.get(key);
    try {
      const result = await commitWorkspaceRepository(task, branch, workspace, runStep, repository.folder, message.trim(), identity);
      if (!result) return reply("Falha ao gravar o commit local. As alterações foram preservadas.", true);
      if (!result.committed) return reply("O repositório está limpo. Nenhum commit foi criado.");
      onCommit(`Commit ${result.sha.slice(0, 12)} em ${repository.folder}, por @${identity.login}.`);
      return reply(`Commit local ${result.sha} criado em ${repository.folder} por @${identity.login}.`);
    } catch {
      return reply("Falha ao gravar o commit local. As alterações foram preservadas.", true);
    }
  }

  return {
    run(input) {
      const request = pending.then(() => commit(input));
      pending = request.then(() => {}, () => {});
      return request;
    },
    wait: () => pending,
  };
}
