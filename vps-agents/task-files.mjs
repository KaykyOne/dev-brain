import { Readable } from "node:stream";

import { runContainer, runDocker, workspaceVolume } from "./docker.mjs";

// Runs in an offline container with only the task volume mounted read-only.
async function accessTaskFiles() {
  const fs = await import("node:fs");
  const { open, readdir } = await import("node:fs/promises");
  const { pipeline } = await import("node:stream/promises");
  const { kind, project, folder, legacyRoot, path } = JSON.parse(process.argv[1]);
  const valid = (name) => name && !/^\.{1,2}$|^\.git$/i.test(name) && !/[\x00-\x1f\x7f]/.test(name);
  const parts = path ? path.split("/") : [];
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(project) || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(folder)
    || path.length > 4096 || !parts.every(valid)) throw new Error();
  const download = kind === "taskDownload";
  if (download && !parts.length) throw new Error();
  const { O_RDONLY, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK } = fs.constants;
  const walk = legacyRoot ? [folder, ...parts] : [project, folder, ...parts];
  let handle = await open("/workspace", O_RDONLY | O_DIRECTORY);
  try {
    for (const [index, name] of walk.entries()) {
      const directory = !download || index < walk.length - 1;
      const next = await open("/proc/self/fd/" + handle.fd + "/" + name,
        O_RDONLY | O_NOFOLLOW | (directory ? O_DIRECTORY : O_NONBLOCK));
      await handle.close();
      handle = next;
    }
    if (download) {
      const stat = await handle.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error();
      process.stdout.write(String(stat.size) + "\n");
      if (stat.size) await pipeline(handle.createReadStream({ autoClose: false, end: stat.size - 1 }), process.stdout);
      return;
    }
    const root = "/proc/self/fd/" + handle.fd;
    const entries = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => valid(entry.name) && (entry.isDirectory() || entry.isFile()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const visible = await Promise.all(entries.slice(0, 1000).map(async (entry) => {
      const directory = entry.isDirectory();
      const size = directory ? undefined : (await fs.promises.lstat(root + "/" + entry.name).catch(() => null))?.size;
      return { name: entry.name, directory, size };
    }));
    console.log(JSON.stringify({ type: "taskTree", entries: visible, truncated: entries.length > visible.length }));
  } finally {
    await handle.close();
  }
}

export async function runTaskFiles(work, config, sendDownload) {
  const { kind, path, taskFiles } = work;
  const download = kind === "taskDownload";
  const volume = workspaceVolume(taskFiles.taskId);
  const exists = await runDocker(["volume", "inspect", "--format", "{{.Name}}", volume]);
  if (exists.code !== 0) return { type: "error", error: "O checkout desta tarefa está indisponível na VPS." };
  const command = ["timeout", download ? "15m" : "30s", "node", "--input-type=module", "-e",
    "(" + accessTaskFiles.toString() + ")()", JSON.stringify({ kind, path, ...taskFiles })];
  const options = { volume, volumeReadOnly: true, offline: true, command };
  if (!download) {
    const output = await runContainer(config, { ...options, captureBytes: 1024 * 1024 });
    if (output.code !== 0 || !output.captured) return { type: "error", error: "Não foi possível abrir a pasta da tarefa." };
    return JSON.parse(output.captured.toString());
  }

  const transfer = runContainer(config, { ...options, streamOutput: true });
  try {
    const chunks = transfer.stdout[Symbol.asyncIterator]();
    let header = Buffer.alloc(0);
    while (true) {
      const { value, done } = await chunks.next();
      if (done) break;
      const newline = value.indexOf(10);
      header = Buffer.concat([header, newline < 0 ? value : value.subarray(0, newline)]);
      if (header.length > 16) break;
      if (newline < 0) continue;
      const text = header.toString();
      const size = Number(text);
      if (!/^\d+$/.test(text) || !Number.isSafeInteger(size)) break;
      const body = Readable.from((async function* () {
        yield value.subarray(newline + 1);
        for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
        if (!await transfer.finished) throw new Error("Leitura interrompida.");
      })());
      await sendDownload(work.id, body, size);
      if (await transfer.finished) return { type: kind };
      break;
    }
    return { type: "error", error: "Não foi possível ler o arquivo da tarefa." };
  } finally {
    transfer.stop();
  }
}
