import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { gitCommonDir } from './git';

/** Exclusão entre filas, janelas e workspaces sobrepostos. O lease dura até a limpeza da execução. */
export async function acquireRepoLease(
  roots: string[], storage: string, taskId: string, cancelled: () => boolean, waiting: () => void,
): Promise<(() => void) | undefined> {
  const dirs = new Set<string>();
  for (const root of roots) {
    const common = await gitCommonDir(root);
    if (!common) throw new Error(`Repositório indisponível: ${root}`);
    dirs.add(fs.realpathSync(common));
  }
  const base = path.join(storage, '.locks');
  fs.mkdirSync(base, { recursive: true });
  const held: string[] = [];
  const token = crypto.randomUUID();
  const release = () => {
    for (const file of held.reverse()) {
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).token === token) fs.unlinkSync(file);
      } catch { /* Outro processo já liberou o arquivo. */ }
    }
  };
  let announced = false;
  try {
    for (const dir of [...dirs].sort()) {
      const file = path.join(base, crypto.createHash('sha256').update(dir).digest('hex') + '.json');
      for (;;) {
        if (cancelled()) { release(); return undefined; }
        try {
          fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, taskId }), { flag: 'wx' });
          held.push(file);
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
        // Uma extensão encerrada não deixa o repositório permanentemente reservado.
        try {
          const raw = fs.readFileSync(file, 'utf8');
          const owner = JSON.parse(raw);
          if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw new Error('Lease inválido');
          try { process.kill(owner.pid, 0); }
          catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ESRCH' && fs.readFileSync(file, 'utf8') === raw) {
              fs.unlinkSync(file);
              continue;
            }
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          // O dono pode estar entre criar e preencher o arquivo. Não rouba um lease incompleto recente.
          try {
            if (Date.now() - fs.statSync(file).mtimeMs > 10_000 && !fs.readFileSync(file, 'utf8').trim()) fs.unlinkSync(file);
          } catch { /* Foi liberado enquanto verificávamos. */ }
        }
        if (!announced) { waiting(); announced = true; }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    return release;
  } catch (e) { release(); throw e; }
}
