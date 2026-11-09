import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { RunResult, TaskPatch, TaskRun } from './runner';
import { RunnerSettings, Task } from './types';

const TAIL_CHARS = 30_000;

export function readRunnerSettings(worktreeRoot: string): RunnerSettings {
  const c = vscode.workspace.getConfiguration('agentTasks');
  return {
    claude: {
      command: c.get('claude.command', 'claude'),
      permissionMode: c.get('claude.permissionMode', 'auto'),
      extraArgs: c.get<string[]>('claude.extraArgs', []),
    },
    codex: {
      command: c.get('codex.command', 'codex'),
      sandbox: c.get('codex.sandbox', 'workspace-write'),
      extraArgs: c.get<string[]>('codex.extraArgs', []),
    },
    worktreeRoot,
    setupCommand: c.get('worktreeSetupCommand', ''),
    autoCommit: c.get('autoCommit', true),
    letAgentRenameBranch: c.get('letAgentRenameBranch', true),
    promptPreamble: c.get('promptPreamble', ''),
    branchPrefix: c.get('branchPrefix', 'ai/'),
  };
}

/** Lê o modelo padrão do Codex em ~/.codex/config.toml (para sugerir no formulário). */
function codexConfigModel(): string | undefined {
  try {
    const text = fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8');
    return text.match(/^model\s*=\s*"([^"]+)"/m)?.[1];
  } catch {
    return undefined;
  }
}

/** Modelos padrão (planejamento/execução) e sugestões, por agente. */
export function modelConfig() {
  const c = vscode.workspace.getConfiguration('agentTasks');
  const codexDefault = codexConfigModel();
  const codexList = c.get<string[]>('codex.models', []);
  return {
    planFirst: c.get<boolean>('planFirst', false),
    claude: {
      plan: c.get<string>('claude.planModel', 'opus'),
      exec: c.get<string>('claude.execModel', ''),
      suggestions: c.get<string[]>('claude.models', ['opus', 'sonnet', 'haiku']),
    },
    codex: {
      plan: c.get<string>('codex.planModel', ''),
      exec: c.get<string>('codex.execModel', ''),
      suggestions: [...new Set([...(codexDefault ? [codexDefault] : []), ...codexList])],
    },
  };
}

export const isValidModelName = (name: string) => /^[\w.:/\[\]-]*$/.test(name) && name.length <= 100;

export const maxParallel = () =>
  Math.max(1, vscode.workspace.getConfiguration('agentTasks').get<number>('maxParallel', 1));

/** Uma execução de tarefa: roda o agente, grava o log em disco e guarda o fim dele para enviar ao DevBrain. */
export class Execution {
  readonly done: Promise<RunResult>;
  private readonly run: TaskRun;
  private tail = '';

  constructor(task: Task, settings: RunnerSettings, reserved: () => Set<string>, onPatch: (p: TaskPatch) => void) {
    fs.mkdirSync(path.dirname(task.logPath), { recursive: true });
    const stream = fs.createWriteStream(task.logPath, { flags: 'a' });
    this.run = new TaskRun(
      task,
      settings,
      (text) => {
        stream.write(text);
        this.tail = (this.tail + text).slice(-TAIL_CHARS);
      },
      onPatch,
      reserved,
    );
    this.done = this.run.run().finally(() => stream.end());
  }

  cancel(): void {
    this.run.cancel();
  }

  logTail(): string {
    return this.tail;
  }
}

/** Grava anexos em disco (pasta da tarefa) e devolve os metadados com o caminho. */
export function saveAttachments(
  dir: string,
  files: { name: string; mimeType: string; data: Buffer }[],
): Task['attachments'] {
  if (!files.length) {
    return [];
  }
  fs.mkdirSync(dir, { recursive: true });
  const used = new Set<string>();
  return files.map((file) => {
    const name = uniqueName(safeFileName(file.name), used);
    const p = path.join(dir, name);
    fs.writeFileSync(p, file.data);
    return { name, mimeType: file.mimeType, size: file.data.length, path: p };
  });
}

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  return base.replace(/[\u0000-\u001f<>:"|?*]+/g, '_').replace(/^\.+/, '').trim().slice(0, 150) || 'anexo';
}

export function uniqueName(name: string, used: Set<string>): string {
  let candidate = name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; used.has(candidate); n++) {
    candidate = `${stem}-${n}${ext}`;
  }
  used.add(candidate);
  return candidate;
}
