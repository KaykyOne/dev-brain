"use client";

import { useEffect, useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiUrl } from "@/lib/api-url";

type WorkspaceFile = { path: string; size: number; updatedAt: string };
const endpoint = apiUrl("/api/agents/workspace-files");

function fileUrl(projectId: string, path?: string) {
  const query = new URLSearchParams({ projectId });
  if (path) query.set("path", path);
  return endpoint + "?" + query;
}

async function listFiles(projectId: string, signal?: AbortSignal): Promise<WorkspaceFile[]> {
  const response = await fetch(fileUrl(projectId), { cache: "no-store", signal });
  if (!response.ok) throw new Error("Não foi possível carregar os arquivos.");
  return (await response.json()).files;
}

export function WorkspaceFiles({ projectId }: { projectId: string }) {
  const prefix = useId();
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [editor, setEditor] = useState<{ path: string; text: string; existing: boolean }>();
  const [removing, setRemoving] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    void listFiles(projectId, controller.signal)
      .then((rows) => setFiles(rows))
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [projectId]);

  async function write(body: FormData | Record<string, string>) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, body instanceof FormData ? { method: "POST", body } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, projectId }),
      });
      if (!response.ok) {
        const result = await response.json();
        throw new Error(result.error || "Não foi possível salvar.");
      }
      setFiles(await listFiles(projectId));
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : "Não foi possível salvar.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function edit(path: string) {
    setBusy(true);
    setError("");
    try {
      const result = await fetch(fileUrl(projectId, path), { cache: "no-store" });
      if (!result.ok) throw new Error();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await result.arrayBuffer());
      if (text.includes("\0")) throw new Error();
      setEditor({ path, text, existing: true });
    } catch {
      setError("O arquivo não pôde ser aberto como texto UTF-8. Use Baixar para acessar o original.");
    } finally {
      setBusy(false);
    }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    data.set("projectId", projectId);
    if (await write(data)) form.reset();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editor && await write({ action: "save", path: editor.path, text: editor.text })) setEditor(undefined);
  }

  return (
    <section className="grid gap-3 border-t pt-4" aria-label="Arquivos do projeto">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Arquivos compartilhados</h3>
        <Button variant="outline" type="button" disabled={busy} onClick={() => setEditor({ path: "", text: "", existing: false })}>Novo arquivo de texto</Button>
      </div>
      <p className="text-sm text-muted-foreground">Estes arquivos ficam na pasta do projeto, ao lado dos repositórios. Use caminhos como <code>AGENTS.md</code> ou <code>docs/guia.md</code>.</p>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {loading && <p className="text-sm text-muted-foreground">Carregando arquivos…</p>}
      {!loading && files.length === 0 && <p className="text-sm text-muted-foreground">Nenhum arquivo compartilhado.</p>}
      {files.length > 0 && (
        <ul className="grid divide-y rounded-lg border text-sm">
          {files.map(({ path, size }) => (
            <li key={path} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <div className="min-w-0 break-all">
                <span className="font-mono">{path}</span>
                <span className="ml-2 text-xs text-muted-foreground">{new Intl.NumberFormat("pt-BR").format(size)} B</span>
              </div>
              {removing === path ? (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>Cancelar</Button>
                  <Button size="sm" variant="destructive" disabled={busy} onClick={async () => {
                    if (await write({ action: "remove", path })) {
                      setRemoving(undefined);
                      if (editor?.path === path) setEditor(undefined);
                    }
                  }}>Confirmar remoção</Button>
                </div>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void edit(path)}>Editar texto</Button>
                  <Button size="sm" variant="outline" nativeButton={false} render={<a href={fileUrl(projectId, path)} download />}>Baixar</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRemoving(path)}>Remover</Button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {editor && (
        <form onSubmit={save} className="grid gap-3 rounded-lg border p-3">
          <div className="grid gap-1.5">
            <Label htmlFor={prefix + "-edit-path"}>Caminho do arquivo</Label>
            <Input id={prefix + "-edit-path"} value={editor.path} readOnly={editor.existing} required maxLength={240}
              onChange={(event) => setEditor({ ...editor, path: event.target.value })} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={prefix + "-content"}>Conteúdo</Label>
            <Textarea id={prefix + "-content"} rows={10} className="font-mono" value={editor.text}
              onChange={(event) => setEditor({ ...editor, text: event.target.value })} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>Salvar arquivo</Button>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setEditor(undefined)}>Cancelar</Button>
          </div>
        </form>
      )}
      <form onSubmit={upload} className="grid gap-3 rounded-lg border p-3">
        <div className="grid gap-1.5">
          <Label htmlFor={prefix + "-upload"}>Arquivo para enviar</Label>
          <Input id={prefix + "-upload"} name="file" type="file" required />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={prefix + "-upload-path"}>Caminho no projeto (opcional)</Label>
          <Input id={prefix + "-upload-path"} name="path" maxLength={240} placeholder="docs/exemplo.pdf" />
        </div>
        <Button type="submit" className="justify-self-start" variant="outline" disabled={busy}>Enviar arquivo</Button>
      </form>
    </section>
  );
}
