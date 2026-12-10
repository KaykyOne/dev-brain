import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TaskPullRequest } from './types';

export type Command = (file: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<string>;
export const command: Command = (file, args, cwd, env = process.env) => new Promise((resolve, reject) => {
  execFile(file, args, { cwd, env, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) {
      let detail = (stderr || error.message).replace(/(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)/g, '[redigido]');
      for (const key of ['GH_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GIT_CONFIG_VALUE_0']) if (env[key]) detail = detail.split(env[key]!).join('[redigido]');
      reject(new Error(`${file}: ${detail.trim()}`));
    } else resolve(stdout);
  });
});

export interface GithubRepo { host: string; owner: string; name: string; slug: string }
export interface BaseBranches { names: string[]; defaultBranch?: string }
export function parseOrigin(url: string): GithubRepo {
  const match = url.trim().match(/^(?:https:\/\/|ssh:\/\/git@|git@)([\w.-]+)(?:\/|:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (!match) throw new Error('O origin precisa ser uma URL HTTPS ou SSH de um repositório GitHub, sem credenciais na URL.');
  return { host: match[1], owner: match[2], name: match[3], slug: `${match[1]}/${match[2]}/${match[3]}` };
}
function storedAuthEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete env[key];
  return env;
}
function pushEnvironment(env: NodeJS.ProcessEnv, host: string): NodeJS.ProcessEnv {
  const token = env.GH_TOKEN || env.GH_ENTERPRISE_TOKEN!;
  return { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
    GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '' };
}

export class Github {
  constructor(private readonly run: Command = command) {}
  async origin(cwd: string): Promise<GithubRepo> {
    const url = await this.run('git', ['remote', 'get-url', 'origin'], cwd);
    const repo = parseOrigin(url);
    if (!/^(?:ssh:\/\/)?git@/.test(url.trim())) return repo;
    const host = await this.sshHostname(cwd, repo.host);
    return host === repo.host ? repo : { ...repo, host, slug: `${host}/${repo.owner}/${repo.name}` };
  }
  /** Resolve aliases do ~/.ssh/config (ex.: Host github-trabalho → HostName github.com), onde o gh guarda as contas. */
  private async sshHostname(cwd: string, alias: string): Promise<string> {
    try {
      const hostname = (await this.run('ssh', ['-G', alias], cwd)).match(/^hostname\s+([\w.-]+)\s*$/m)?.[1];
      return hostname || alias;
    } catch { return alias; }
  }
  async accounts(cwd: string, host: string): Promise<string[]> {
    const data = JSON.parse(await this.run('gh', ['auth', 'status', '--hostname', host, '--json', 'hosts'], cwd, storedAuthEnv()));
    return [...new Set<string>((data.hosts?.[host] || []).filter((a: any) => a.state === 'success' && typeof a.login === 'string').map((a: any) => a.login))];
  }
  private async env(cwd: string, repo: GithubRepo, login: string): Promise<NodeJS.ProcessEnv> {
    if (!(await this.accounts(cwd, repo.host)).includes(login)) throw new Error(`A conta ${login} não está autenticada em ${repo.host}. Configure-a pela extensão.`);
    const token = (await this.run('gh', ['auth', 'token', '--hostname', repo.host, '--user', login], cwd, storedAuthEnv())).trim();
    if (!token) throw new Error('A conta selecionada não tem credencial disponível.');
    return { ...storedAuthEnv(), GH_HOST: repo.host, [repo.host === 'github.com' ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN']: token };
  }
  async baseBranches(cwd: string, login: string, head: string): Promise<BaseBranches> {
    const repo = await this.origin(cwd), env = await this.env(cwd, repo, login);
    const [branches, metadata] = await Promise.all([
      this.run('gh', ['api', '--paginate', `repos/${repo.owner}/${repo.name}/branches?per_page=100`, '--jq', '.[].name'], cwd, env),
      this.run('gh', ['repo', 'view', repo.slug, '--json', 'defaultBranchRef'], cwd, env),
    ]);
    return { names: [...new Set(branches.split(/\r?\n/).map(s => s.trim()).filter(s => s && s !== head))],
      defaultBranch: JSON.parse(metadata).defaultBranchRef?.name };
  }
  async publish(cwd: string, draft: TaskPullRequest, login: string,
    confirmPush: (detail: string) => Promise<boolean>, assertCurrent: () => Promise<void> = async () => {},
  ): Promise<TaskPullRequest> {
    const base = draft.base;
    if (!base || base === draft.branch) throw new Error('Escolha uma branch de destino diferente da branch da tarefa.');
    const repo = await this.origin(cwd), env = await this.env(cwd, repo, login);
    const gh = (args: string[]) => this.run('gh', args, cwd, env);
    const sha = async () => (await this.run('git', ['rev-parse', `refs/heads/${draft.branch}`], cwd)).trim();
    if (await sha() !== draft.headSha) throw new Error('A branch mudou desde a geração do texto. Continue a tarefa para atualizar o PR antes de publicar.');
    let baseInfo: { name?: string; commit?: { sha?: string } };
    try { baseInfo = JSON.parse(await gh(['api', `repos/${repo.owner}/${repo.name}/branches/${encodeURIComponent(base)}`])); }
    catch (error) {
      if (/404|not found/i.test((error as Error).message)) throw new Error(`A branch de destino ${base} não está disponível no origin para esta conta. Escolha outra branch e tente novamente.`);
      throw error;
    }
    const baseSha = baseInfo.commit?.sha;
    if (baseInfo.name !== base || !baseSha || !/^[a-f0-9]{40,64}$/.test(baseSha)) throw new Error(`O GitHub não retornou uma branch de destino válida para ${base}.`);
    // Compara com o commit atual da branch remota, sem trocar checkout nem atualizar branches locais.
    try { await this.run('git', ['cat-file', '-e', `${baseSha}^{commit}`], cwd); }
    catch { await this.run('git', ['fetch', '--no-tags', '--no-write-fetch-head', `https://${repo.host}/${repo.owner}/${repo.name}.git`, `refs/heads/${base}`], cwd, pushEnvironment(env, repo.host)); }
    const ahead = Number((await this.run('git', ['rev-list', '--count', `${baseSha}..${draft.headSha}`], cwd)).trim());
    if (!Number.isFinite(ahead) || ahead <= 0) throw new Error(`Não há commits de ${draft.branch} para incluir em ${base}. Escolha outra branch de destino; nenhum PR foi criado.`);
    const refsPath = `repos/${repo.owner}/${repo.name}/git/matching-refs/heads/${encodeURIComponent(draft.branch)}`;
    const remoteHead = async () => (JSON.parse(await gh(['api', refsPath])) as any[]).find(r => r.ref === `refs/heads/${draft.branch}`)?.object?.sha;
    const remoteSha = await remoteHead();
    const candidates = JSON.parse(await gh(['pr', 'list', '--repo', repo.slug, '--head', draft.branch, '--base', base, '--state', 'open', '--json', 'url,title,body,headRepositoryOwner']));
    const existing = candidates.filter((pr: any) => pr.headRepositoryOwner?.login?.toLowerCase() === repo.owner.toLowerCase());
    if (remoteSha !== draft.headSha) {
      const detail = `${repo.slug}\nConta: ${login}\nOrigem: ${draft.branch}\nDestino: ${base}\n\n` +
        (remoteSha ? 'Há commits locais ainda não enviados ao origin.' : 'Esta branch ainda não existe no origin.');
      if (!(await confirmPush(detail))) throw new Error('Push não autorizado. Nenhum PR foi criado para este repositório.');
      await assertCurrent();
      if (await sha() !== draft.headSha) throw new Error('A branch mudou durante a confirmação. Gere o texto novamente.');
      await this.run('git', ['push', `https://${repo.host}/${repo.owner}/${repo.name}.git`, `${draft.headSha}:refs/heads/${draft.branch}`], cwd, pushEnvironment(env, repo.host));
    }
    await assertCurrent();
    if (await sha() !== draft.headSha) throw new Error('A branch mudou durante a publicação. Atualize o texto antes de continuar.');
    if (await remoteHead() !== draft.headSha) throw new Error('O origin ainda não confirmou os commits da branch. Tente novamente; nenhum PR novo foi criado.');
    const comparison = JSON.parse(await gh(['api', `repos/${repo.owner}/${repo.name}/compare/${encodeURIComponent(base)}...${encodeURIComponent(draft.branch)}`]));
    if (!Number.isFinite(comparison.ahead_by) || comparison.ahead_by <= 0) throw new Error(`O GitHub não encontrou commits de ${draft.branch} para incluir em ${base}. Escolha outra branch de destino.`);
    const success = { ...draft, publishedHeadSha: draft.headSha, account: login, error: undefined };
    if (existing.length && existing[0].title === draft.title && existing[0].body === draft.body) return { ...success, url: existing[0].url };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tasks-pr-'));
    let url: string;
    try {
      const bodyFile = path.join(temp, 'body.md');
      fs.writeFileSync(bodyFile, draft.body, { mode: 0o600 });
      if (existing.length) {
        await gh(['pr', 'edit', existing[0].url, '--repo', repo.slug, '--title', draft.title, '--body-file', bodyFile]);
        url = existing[0].url;
      } else url = (await gh(['pr', 'create', '--repo', repo.slug, '--head', draft.branch, '--base', base,
        '--title', draft.title, '--body-file', bodyFile])).trim();
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    if (!/^https:\/\//.test(url)) throw new Error('O gh não retornou a URL do PR. Consulte o repositório antes de repetir.');
    return { ...success, url };
  }
}
