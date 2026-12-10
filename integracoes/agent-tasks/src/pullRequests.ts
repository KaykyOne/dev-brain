import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DevBrainClient, DevBrainError } from './devbrain';
import { PR_PREPARATION_PROMPT, canGeneratePullRequests } from './pullRequestDrafts';
import { Github } from './github';
import { detectSlug, workspaceRepoRoots } from './projects';
import { TaskQueueApi } from './queueApi';
import { acquireRepoLease } from './repoLease';
import { PullRequestJob, Task, TaskPullRequest } from './types';

const ACCOUNT_KEY = 'agentTasks.githubAccounts';
const active = new Set<string>();
const scheduled = new Set<string>();
const retryAfter = new Map<string, number>();

export class PullRequests {
  private readonly github = new Github();
  constructor(private readonly ctx: vscode.ExtensionContext, private readonly queue: () => TaskQueueApi) {}
  private async remote(): Promise<DevBrainClient> {
    const token = await this.ctx.secrets.get('agentTasks.devbrain.token');
    if (!token) throw new Error('Conecte ao DevBrain.');
    return new DevBrainClient(this.queue().connection().url!, token);
  }
  private key(task: Pick<Task, 'project' | 'repoRoot'>, host: string): string {
    return `${this.queue().connection().url || 'local'}:${task.project || path.resolve(task.repoRoot)}:${host}`;
  }
  async configure(task?: Task): Promise<void> {
    if (!task) {
      const roots = await workspaceRepoRoots();
      const root = await vscode.window.showQuickPick(roots.map(root => ({ label: path.basename(root), description: root, root })), { title: 'Projeto para configurar a conta GitHub' });
      if (!root) return;
      const linked = this.queue().connection().projects?.find(p => p.repoRoot === root.root)?.slug;
      const project = linked || await detectSlug(root.root);
      task = { repoRoot: root.root, project } as Task;
    }
    const { findRepos } = await import('./workspace');
    const repos = await findRepos(task.repoRoot);
    const hosts = new Set<string>();
    for (const rel of repos) {
      try { hosts.add((await this.github.origin(path.resolve(task.repoRoot, rel))).host); } catch { /* Sem origin GitHub. */ }
    }
    if (!hosts.size) throw new Error('Nenhum origin GitHub encontrado neste projeto.');
    for (const host of hosts) {
      const accounts = await this.github.accounts(task.repoRoot, host);
      const key = this.key(task, host);
      const current = this.ctx.globalState.get<Record<string, string>>(ACCOUNT_KEY, {})[key];
      const selected = await vscode.window.showQuickPick(accounts.map(login => ({ label: login, description: login === current ? 'Conta padrão atual' : '', login })),
        { title: `Conta GitHub para ${task.project || path.basename(task.repoRoot)} (${host})`, placeHolder: 'Somente esta escolha do usuário altera a conta do projeto' });
      if (!selected) return;
      await this.ctx.globalState.update(ACCOUNT_KEY, { ...this.ctx.globalState.get(ACCOUNT_KEY, {}), [key]: selected.login });
    }
  }
  async create(task: Task, repository?: string): Promise<void> {
    if (active.has(task.id) || scheduled.has(task.id)) {
      void vscode.window.showInformationMessage('Já existe uma tentativa de PR nesta janela. Conclua ou cancele a seleção de destino em andamento.');
      return;
    }
    if (repository && !task.pullRequests?.some(pr => pr.path === repository)) throw new Error('Repositório não encontrado nesta tarefa.');
    if (!canGeneratePullRequests(task)) throw new Error('Aguarde a conclusão da tarefa.');
    if (!this.queue().isLocal(task)) throw new Error('Abra esta tarefa na máquina que a executou para gerar os PRs.');
    const missing = task.repoStates?.filter(s => s.touched && !s.dropped && s.branch && !task.pullRequests?.some(pr => pr.path === s.rel && pr.branch === s.branch));
    if (task.status === 'failed' || !task.pullRequests?.length || missing?.length) {
      if (!task.sessionId && !task.hasSession) throw new Error('Esta tarefa não tem sessão para preparar os textos. Abra a conversa e escolha um executor para continuar a preparação.');
      const pick = await vscode.window.showInformationMessage('Esta tarefa ainda não tem todos os textos dos PRs preparados.', {
        modal: true, detail: 'Posso pedir ao agente para preparar somente os títulos e descrições, seguindo as skills dos repositórios. A implementação não será refeita. Ao terminar, clique em Gerar PRs para publicar.',
      }, 'Preparar textos dos PRs');
      if (pick !== 'Preparar textos dos PRs') return;
      await this.queue().followUp(task.id, PR_PREPARATION_PROMPT);
      return;
    }
    if (task.remote) {
      const client = await this.remote();
      let job: PullRequestJob;
      try {
        if (task.prRequest?.status === 'processing' || task.prRequest?.status === 'pending') {
          const pick = await vscode.window.showWarningMessage('Há um pedido de PR em andamento. Reiniciar a tentativa?',
            { modal: true, detail: 'Os PRs já criados serão preservados. A tentativa anterior deixará de receber autorização para publicar.' }, 'Reiniciar tentativa');
          if (pick !== 'Reiniciar tentativa') return;
          await client.cancelPullRequests(task.id);
        }
        job = await client.requestPullRequests(task.id, repository);
      }
      catch (error) {
        if (error instanceof DevBrainError && [404, 405].includes(error.status)) {
          throw new Error('O DevBrain publicado ainda não tem a API de PRs. Faça o deploy do servidor atualizado com a migration 0017 e tente novamente.');
        }
        throw error;
      }
      await this.process(task, job, client, repository);
    } else await this.process(task, undefined, undefined, repository);
  }
  /** Pedidos MCP são atendidos exclusivamente na máquina original, com confirmações nativas do VS Code. */
  sync(): void {
    const queue = this.queue();
    for (const task of queue.all()) {
      const job = task.prRequest;
      if (!task.remote || !queue.isLocal(task) || !job || active.has(task.id) || scheduled.has(task.id) || (retryAfter.get(task.id) || 0) > Date.now()) continue;
      if (job.status === 'pending' || (job.status === 'processing' && Date.now() - Date.parse(job.updatedAt) > 120_000)) {
        scheduled.add(task.id);
        void queue.loadDetail(task.id).then(async full => {
          if (full?.prRequest) await this.process(full, full.prRequest, await this.remote());
        }).catch(() => { retryAfter.set(task.id, Date.now() + 30_000); }).finally(() => scheduled.delete(task.id));
      }
    }
  }
  private async process(task: Task, job?: PullRequestJob, client?: DevBrainClient, requestedRepository = job?.repository): Promise<void> {
    if (active.has(task.id)) return;
    active.add(task.id);
    let heartbeat: NodeJS.Timeout | undefined;
    let release: (() => void) | undefined;
    let leaseLost = false;
    const workerId = randomUUID();
    let results: TaskPullRequest[] = [...(task.pullRequests || [])];
    const update = async (action: 'claim' | 'heartbeat' | 'complete' | 'cancel', error?: string, saveResults = false) => {
      if (client && job) await client.updatePullRequests(task.id, { runner: task.runner!, workerId, requestId: job.id, action, pullRequests: (saveResults || action === 'complete') ? results : undefined, error });
    };
    try {
      try { await update('claim'); }
      catch (error) {
        retryAfter.set(task.id, Date.now() + 30_000);
        void vscode.window.showWarningMessage(`Não foi possível iniciar a tentativa de PR: ${(error as Error).message}. Você pode tentar novamente pelo botão Gerar PRs.`);
        return;
      }
      if (client) heartbeat = setInterval(() => { void update('heartbeat').catch(() => { leaseLost = true; }); }, 15_000);
      if (!results.length) throw new Error('Não há textos de PR preparados.');
      const shouldAttempt = (pr: TaskPullRequest) => (!requestedRepository || pr.path === requestedRepository)
        && !(pr.url && pr.publishedHeadSha === pr.headSha && !pr.error);
      const roots = new Map(results.filter(shouldAttempt).map(pr => {
        const state = task.repoStates?.find(s => s.rel === pr.path);
        if (!state || !state.touched) throw new Error(`Repositório local indisponível: ${pr.path}`);
        return [pr.path, state.root];
      }));
      // Mesma proteção de concorrência usada pelo executor, inclusive entre janelas.
      release = await acquireRepoLease([...roots.values()], this.queue().worktreeRoot, `pr:${task.id}`, () => leaseLost,
        () => { void vscode.window.showInformationMessage('Aguardando a tarefa liberar os repositórios para gerar os PRs.'); });
      if (!release) throw new Error('O pedido de PR não está mais disponível.');
      for (let i = 0; i < results.length; i++) {
        const pr = results[i];
        if (!shouldAttempt(pr)) continue;
        try {
          const cwd = roots.get(pr.path)!;
          if (!fs.existsSync(cwd)) throw new Error('O repositório não está mais no disco.');
          const repo = await this.github.origin(cwd);
          let login = this.ctx.globalState.get<Record<string, string>>(ACCOUNT_KEY, {})[this.key(task, repo.host)];
          if (!login) {
            const pick = await vscode.window.showWarningMessage(`Escolha a conta GitHub do projeto ${task.project || path.basename(task.repoRoot)} antes de gerar os PRs.`, { modal: true }, 'Escolher conta');
            if (pick !== 'Escolher conta') throw new Error('Conta do projeto não configurada.');
            await this.configure(task);
            login = this.ctx.globalState.get<Record<string, string>>(ACCOUNT_KEY, {})[this.key(task, repo.host)];
            if (!login) throw new Error('Conta do projeto não configurada.');
          }
          let base = pr.base;
          if (!pr.url) {
            const available = await this.github.baseBranches(cwd, login, pr.branch);
            if (!available.names.length) throw new Error(`Não há outra branch publicada no origin de ${pr.path} para receber este PR.`);
            const names = [...available.names].sort((a, b) => {
              const rank = (name: string) => name === pr.base ? 0 : name === available.defaultBranch ? 1 : 2;
              return rank(a) - rank(b) || a.localeCompare(b);
            });
            const selected = await vscode.window.showQuickPick(names.map(name => ({ label: name, branch: name,
              description: [name === available.defaultBranch ? 'Padrão do GitHub' : '', name === pr.base ? 'Último destino / sugestão do texto' : ''].filter(Boolean).join(' · '),
              detail: `${repo.slug} · ${pr.branch} → ${name}`,
            })), { title: `Branch de destino do PR · ${pr.path}`, placeHolder: `Origem: ${pr.branch} · Conta: ${login} · Escolha para onde enviar as alterações`, ignoreFocusOut: true });
            if (!selected) throw new Error('Seleção de destino cancelada. Você pode tentar novamente; nenhum push foi autorizado.');
            base = selected.branch;
          }
          if (!base || base === pr.branch) throw new Error('Escolha uma branch de destino diferente da origem.');
          results[i] = { ...pr, base, error: undefined };
          this.queue().updateLocalState(task.id, { pullRequests: [...results] });
          await update('heartbeat', undefined, true); // Salva a escolha mesmo se o gh falhar depois.
          results[i] = await this.github.publish(cwd, results[i], login, async detail => {
            return await vscode.window.showWarningMessage('Publicar a branch no origin e gerar o PR?', { modal: true, detail }, 'Fazer push e gerar PR') === 'Fazer push e gerar PR';
          }, async () => {
            if (this.queue().get(task.id)?.status !== 'done') throw new Error('A tarefa voltou à execução. Aguarde a conclusão antes de publicar.');
            if (leaseLost) throw new Error('A conexão com o pedido de PR foi perdida. Tente novamente.');
            await update('heartbeat');
          });
        } catch (e) {
          const error = (e as Error).message.slice(0, 2000);
          results[i] = { ...results[i], error };
        }
        this.queue().updateLocalState(task.id, { pullRequests: results });
        await update('heartbeat', undefined, true);
      }
      const errors = results.filter(pr => pr.error).map(pr => `${pr.path}: ${pr.error}`);
      await update('complete', errors.length ? errors.join('\n').slice(0, 2000) : undefined);
      if (errors.length) void vscode.window.showErrorMessage(`PRs: ${results.filter(pr => pr.url).length} disponíveis. ${errors.join('\n')}`);
      else {
        void vscode.window.showInformationMessage(`${results.length} PR(s) disponíveis.`, 'Abrir PRs').then(async pick => {
          if (pick) for (const pr of results) if (pr.url) await vscode.env.openExternal(vscode.Uri.parse(pr.url));
        });
      }
    } catch (e) {
      await update('complete', (e as Error).message.slice(0, 2000)).catch(() => {});
      void vscode.window.showErrorMessage(`PRs: ${(e as Error).message}`);
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      release?.();
      active.delete(task.id);
      scheduled.delete(task.id);
      await this.queue().refresh();
    }
  }
}
