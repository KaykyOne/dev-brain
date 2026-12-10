import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveSpawn } from './runner';
import { AgentId, RunnerSettings } from './types';

const TIMEOUT_MS = 5 * 60_000;

function refinePrompt(title: string, prompt: string, attachments: string[]): string {
  return [
    'Você vai reescrever as instruções de uma tarefa que será executada por um agente de código autônomo,',
    'que trabalha sozinho e não pode fazer perguntas. Leia o código do repositório (só leitura) se isso ajudar',
    'a deixar as instruções mais específicas: arquivos, módulos e padrões que já existem.',
    '',
    'Reescreva em português, em Markdown, com: objetivo; contexto relevante (arquivos/módulos);',
    'o que fazer, em passos; critérios de pronto; como validar (testes/comandos).',
    'Não invente requisitos. Se algo for ambíguo, escolha a interpretação mais razoável e registre como suposição.',
    'Não altere nenhum arquivo. Responda SOMENTE com as instruções reescritas, sem preâmbulo nem comentários.',
    '',
    `Título da tarefa: ${title || '(sem título)'}`,
    ...(attachments.length ? ['', `O usuário vai anexar: ${attachments.join(', ')}`] : []),
    '',
    'Instruções originais:',
    '"""',
    prompt,
    '"""',
  ].join('\n');
}

/**
 * Reescreve as instruções com o modelo escolhido, rodando a CLI do agente só para leitura no repositório.
 * Retorna o texto novo. `signal` permite cancelar (ex.: o formulário foi fechado).
 */
export function refineInstructions(opts: {
  agent: AgentId;
  model?: string;
  cwd: string;
  title: string;
  prompt: string;
  attachmentNames: string[];
  settings: RunnerSettings;
  signal?: AbortSignal;
}): Promise<string> {
  if (opts.signal?.aborted) return Promise.reject(new Error('Cancelado.'));
  const { agent, settings } = opts;
  const model = opts.model?.trim();
  const text = refinePrompt(opts.title, opts.prompt, opts.attachmentNames);
  let cmd: string;
  let args: string[];
  let outFile: string | undefined;

  if (agent === 'claude') {
    cmd = settings.claude.command;
    // Ferramentas de leitura: o refinamento não precisa editar nem executar shell.
    args = ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', 'Read,Glob,Grep'];
    if (model) {
      args.push('--model', model);
    }
  } else {
    cmd = settings.codex.command;
    outFile = path.join(os.tmpdir(), `agent-tasks-refine-${process.pid}-${Date.now()}.txt`);
    args = ['exec', '--skip-git-repo-check', '--color', 'never', '--sandbox', 'read-only', '-o', outFile];
    if (model) {
      args.push('-m', model);
    }
  }

  const spec = resolveSpawn(cmd, args);
  return new Promise((resolve, reject) => {
    const child = spawn(spec.file, spec.args, {
      cwd: opts.cwd,
      shell: spec.shell,
      detached: process.platform !== 'win32',
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let killTimer: NodeJS.Timeout | undefined;
    const kill = () => {
      try {
        if (child.pid && process.platform !== 'win32') {
          process.kill(-child.pid, 'SIGTERM');
          killTimer = setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch {} }, 5000);
          killTimer.unref();
        } else {
          child.kill();
        }
      } catch {
        // já saiu
      }
    };
    const timer = setTimeout(() => {
      kill();
      reject(new Error('O refinamento demorou demais (5 min).'));
    }, TIMEOUT_MS);
    const abort = () => { kill(); reject(new Error('Cancelado.')); };
    opts.signal?.addEventListener('abort', abort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener('abort', abort);
    };

    child.stdout?.on('data', (d) => (stdout += d.toString()));
    child.stderr?.on('data', (d) => (stderr = (stderr + d.toString()).slice(-10_000)));
    child.on('error', (e) => {
      cleanup();
      reject(new Error(`Não foi possível iniciar "${cmd}": ${e.message}`));
    });
    child.on('close', (code) => {
      cleanup();
      let result = '';
      if (agent === 'claude') {
        try {
          const parsed = JSON.parse(stdout.trim().split('\n').pop() || '{}');
          if (parsed.is_error) {
            reject(new Error(parsed.result || 'O agente retornou erro.'));
            return;
          }
          result = String(parsed.result ?? '');
        } catch {
          reject(new Error('Resposta inválida da CLI durante o refinamento.'));
          return;
        }
      } else if (outFile) {
        try {
          result = fs.readFileSync(outFile, 'utf8');
          fs.rmSync(outFile, { force: true });
        } catch {
          result = '';
        }
      }
      result = result.trim().replace(/^```(?:markdown|md)?\n([\s\S]*)\n```$/, '$1').trim();
      if (code !== 0 || !result) {
        reject(new Error(stderr.trim().split('\n').slice(-3).join(' ') || `A CLI saiu com código ${code}.`));
        return;
      }
      resolve(result);
    });
    child.stdin?.on('error', () => { /* O fechamento do processo informa o erro. */ });
    child.stdin?.end(text);
  });
}
