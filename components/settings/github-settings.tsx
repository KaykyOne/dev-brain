"use client";

import { useEffect, useId, useState, type FormEvent } from "react";

import { WorkspaceFiles } from "@/components/settings/workspace-files";
import { CopyButton } from "@/components/mcp/copy-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { DEFAULT_VPS_PROMPT, VPS_PROMPT_LIMIT } from "@/lib/vps-agents/instructions";
import { Label } from "@/components/ui/label";
import { apiUrl } from "@/lib/api-url";
import { slugify } from "@/lib/slug";
import type { GithubPanel, GithubProfile } from "@/lib/vps-agents/github";

type Snapshot = GithubPanel & { online: boolean };
type Binding = GithubPanel["projects"][number]["bindings"][number];
type Action =
  | { action: "saveVpsPrompt"; projectId: string; prompt: string }
  | { action: "add"; label: string }
  | { action: "connect" | "cancel" | "refresh" | "disconnect"; id: string }
  | { action: "bind"; projectId: string; id?: string; profileId: string; repository: string; branch: string; folder: string }
  | { action: "clonePublic"; projectId: string; url: string; branch: string; folder: string }
  | { action: "deleteRepository" | "retryClone"; projectId: string; id: string };

const endpoint = () => apiUrl("/api/agents/github");
const selectClass = "h-8 w-full rounded-lg border border-input bg-background px-2.5 text-sm focus-visible:outline-2 focus-visible:outline-ring";
const accountStatus: Record<GithubProfile["status"], string> = {
  queued: "Aguardando executor", connecting: "Aguardando autorização", connected: "Conectado",
  refresh: "Atualizando repositórios", disconnect: "Desconectando", disconnected: "Desconectado",
  failed: "Falha na conexão. Confira a conta e tente novamente.",
};
const bindingStatus = {
  queued: "Aguardando executor", preparing: "Clonando", ready: "Pronto para tarefas",
  failed: "Falha no clone. Confira o acesso e a branch.",
  deleting: "Exclusão solicitada na VPS", deleteFailed: "Falha ao excluir o clone. Tente novamente.",
};

export function GithubSettings({ initial, projectId }: { initial: Snapshot; projectId?: string }) {
  const [data, setData] = useState(initial);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [project, setProject] = useState(projectId ?? "");
  const chooser = useId();
  const selected = data.projects.find(({ id }) => id === project);
  const [editingId, setEditingId] = useState<string>();
  const editing = selected?.bindings.find(({ id }) => id === editingId);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const response = await fetch(endpoint(), { cache: "no-store", signal: controller.signal });
        if (response.ok) setData(await response.json());
      } catch {
        // A próxima consulta recupera falhas transitórias.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
      }
    }
    timer = setTimeout(poll, 1500);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  async function send(action: Action) {
    setError("");
    setPending(true);
    try {
      const response = await fetch(endpoint(), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action),
      });
      if (!response.ok) {
        const { error } = await response.json();
        setError(error || "Não foi possível salvar.");
        return false;
      }
      const snapshot = await fetch(endpoint(), { cache: "no-store" });
      if (snapshot.ok) setData(await snapshot.json());
      return true;
    } catch {
      setError("Não foi possível falar com o DevBrain.");
      return false;
    } finally {
      setPending(false);
    }
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const label = String(new FormData(form).get("label") ?? "");
    if (await send({ action: "add", label })) form.reset();
  }

  return (
    <div className="grid gap-4">
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!data.online && <p role="status" className="text-sm text-muted-foreground">O executor da VPS está offline. Os pedidos aguardam até ele voltar.</p>}
      <Card>
        <CardHeader><CardTitle>Contas GitHub</CardTitle></CardHeader>
        <CardContent className="grid gap-4">
          <form onSubmit={add} className="flex max-w-xl flex-wrap items-end gap-2">
            <div className="grid min-w-44 flex-1 gap-1.5">
              <Label htmlFor={chooser + "-label"}>Nome do perfil</Label>
              <Input id={chooser + "-label"} name="label" placeholder="Pessoal ou Trabalho" required maxLength={60} />
            </div>
            <Button type="submit" disabled={pending}>Adicionar conta</Button>
          </form>
          {data.accounts.length > 0 && (
            <ul className="grid gap-3 sm:grid-cols-2">
              {data.accounts.map((account) => (
                <li key={account.id} className="grid gap-2 rounded-lg border p-3 text-sm">
                  <div>
                    <p className="font-medium">{account.label}{account.login && <span className="ml-2 text-muted-foreground">@{account.login}</span>}</p>
                    <p className="text-muted-foreground" aria-live="polite">{accountStatus[account.status]}</p>
                  </div>
                  {account.status === "connecting" && account.deviceCode && (
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="rounded bg-muted px-2 py-1 font-semibold tracking-widest">{account.deviceCode}</code>
                      <CopyButton value={account.deviceCode} label="Copiar código" />
                      <Button nativeButton={false} render={<a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer" />}>
                        Autorizar no GitHub
                      </Button>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    {(account.status === "queued" || account.status === "connecting") && (
                      <Button variant="outline" disabled={pending} onClick={() => void send({ action: "cancel", id: account.id })}>Cancelar</Button>
                    )}
                    {(account.status === "disconnected" || account.status === "failed") && (
                      <Button variant="outline" disabled={pending} onClick={() => void send({ action: "connect", id: account.id })}>Reconectar</Button>
                    )}
                    {account.status === "connected" && (
                      <Button variant="outline" disabled={pending} onClick={() => void send({ action: "refresh", id: account.id })}>Atualizar repositórios</Button>
                    )}
                    {["connected", "refresh", "failed"].includes(account.status) && (
                      <Button variant="outline" disabled={pending} onClick={() => void send({ action: "disconnect", id: account.id })}>Desconectar</Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Espaço de trabalho do projeto</CardTitle>
          <CardDescription>Escolha os repositórios e os arquivos compartilhados que os agentes encontram na pasta do projeto.</CardDescription>
        </CardHeader>
        <CardContent className="grid max-w-xl gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor={chooser + "-project"}>Projeto</Label>
            <select id={chooser + "-project"} className={selectClass} value={project} onChange={(event) => { setProject(event.target.value); setEditingId(undefined); }}>
              <option value="">Selecione o projeto</option>
              {data.projects.map((item) => <option key={item.id} value={item.id}>{item.name}{item.active ? "" : " (desativado)"}</option>)}
            </select>
          </div>
          {selected && (
            <p className="text-sm text-muted-foreground">Pasta da tarefa <code>/workspace/{selected.slug}/</code></p>
          )}
          {selected?.bindings.map((binding) => {
            const account = data.accounts.find(({ id }) => id === binding.profileId);
            return (
              <div key={binding.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
                <div>
                  <p className="font-medium"><code>{binding.folder}/</code> · {binding.repository}{binding.branch && " · " + binding.branch}</p>
                  <p className="text-muted-foreground">
                    {account?.label && `${account.label} · `}
                    {binding.status === "ready" && account && !["connected", "refresh"].includes(account.status)
                      ? "Reconecte o perfil para usar nas tarefas"
                      : bindingStatus[binding.status]}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {binding.profileId && <Button variant="outline"
                    disabled={pending || !["ready", "failed", "queued"].includes(binding.status)}
                    onClick={() => setEditingId(binding.id)}>Editar</Button>}
                  {binding.status === "failed" && <Button variant="outline" disabled={pending}
                    onClick={() => void send({ action: "retryClone", projectId: selected.id, id: binding.id })}>Tentar clonar</Button>}
                  <DeleteClone name={binding.repository} pending={pending}
                    disabled={binding.status === "deleting" || binding.status === "preparing"}
                    remove={async () => {
                      const removed = await send({ action: "deleteRepository", projectId: selected.id, id: binding.id });
                      if (removed && editingId === binding.id) setEditingId(undefined);
                      return removed;
                    }} />
                </div>
              </div>
            );
          })}
          {selected && (
            <>
              {!editing && <PublicCloneForm key={"public-" + selected.id} projectId={selected.id} pending={pending} send={send} />}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium">{editing ? "Editar repositório" : "Vincular com perfil GitHub"}</h3>
                {editing && <Button variant="ghost" onClick={() => setEditingId(undefined)}>Cancelar edição</Button>}
              </div>
              <BindingForm key={editing?.id ?? selected.id} project={selected} binding={editing}
                accounts={data.accounts.filter((item) => ["connected", "refresh"].includes(item.status))}
                pending={pending} send={async (action) => {
                  const ok = await send(action);
                  if (ok) setEditingId(undefined);
                  return ok;
                }} />
              <VpsPromptForm key={selected.id} initial={selected.vpsPrompt} pending={pending}
                save={(prompt) => send({ action: "saveVpsPrompt", projectId: selected.id, prompt })} />
              <WorkspaceFiles key={`files-${selected.id}`} projectId={selected.id} />
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PublicCloneForm({ projectId, pending, send }: {
  projectId: string; pending: boolean; send: (action: Action) => Promise<boolean>;
}) {
  const fieldId = useId();
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState<string>();
  const [branch, setBranch] = useState("");
  const defaultFolder = slugify(url.trim().replace(/\/$/, "").replace(/\.git$/i, "").split("/").at(-1) ?? "").slice(0, 80);
  const target = folder ?? defaultFolder;

  async function clone(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await send({ action: "clonePublic", projectId, url, folder: target, branch: branch.trim() })) {
      setUrl("");
      setFolder(undefined);
      setBranch("");
    }
  }

  return (
    <form className="grid gap-3 border-y py-4" onSubmit={clone}>
      <div className="grid gap-1.5">
        <Label htmlFor={fieldId}>Link do repositório público</Label>
        <Input id={fieldId} type="url" placeholder="https://github.com/autor/repositorio" value={url} required
          maxLength={210} onChange={(event) => setUrl(event.target.value)} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor={fieldId + "-folder"}>Pasta no projeto</Label>
          <Input id={fieldId + "-folder"} value={target} required pattern={"[a-z0-9][a-z0-9._\\-]{0,79}"}
            maxLength={80} onChange={(event) => setFolder(event.target.value)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={fieldId + "-branch"}>Branch</Label>
          <Input id={fieldId + "-branch"} value={branch} placeholder="Branch padrão do GitHub"
            maxLength={200} onChange={(event) => setBranch(event.target.value)} />
        </div>
      </div>
      <Button type="submit" className="justify-self-start" disabled={pending || !url || !target}>Clonar na VPS</Button>
    </form>
  );
}

function DeleteClone({ name, pending, disabled, remove }: {
  name: string; pending: boolean; disabled: boolean; remove: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(value) => { if (!pending) setOpen(value); }}>
      <DialogTrigger render={<Button variant="outline" disabled={pending || disabled} />}>Apagar da VPS</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Apagar o clone de {name} da VPS?</DialogTitle>
          <DialogDescription>O clone e o vínculo com este projeto serão removidos. Os arquivos das tarefas ficam preservados.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={pending} />}>Cancelar</DialogClose>
          <Button variant="destructive" disabled={pending} onClick={async () => { if (await remove()) setOpen(false); }}>
            Apagar clone
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function VpsPromptForm({ initial, pending, save }: {
  initial: string; pending: boolean; save: (prompt: string) => Promise<boolean>;
}) {
  const fieldId = useId();
  const [custom, setCustom] = useState<string>();
  const [saved, setSaved] = useState(false);
  const text = custom ?? (initial || DEFAULT_VPS_PROMPT);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaved(await save(text.trim() === DEFAULT_VPS_PROMPT ? "" : text));
  }

  return (
    <form onSubmit={submit} className="grid gap-2 border-t pt-4">
      <Label htmlFor={fieldId}>Instruções da IA na VPS</Label>
      <p id={`${fieldId}-help`} className="text-sm text-muted-foreground">
        Valem para novas tarefas e continuações deste projeto. A VPS permite editar e revisar arquivos. Os comandos de validação ficam para o seu computador.
      </p>
      <Textarea id={fieldId} aria-describedby={`${fieldId}-help`} rows={7} value={text} maxLength={VPS_PROMPT_LIMIT}
        onChange={(event) => { setCustom(event.target.value); setSaved(false); }} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={pending}>Salvar instruções</Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => {
          setCustom(DEFAULT_VPS_PROMPT);
          setSaved(false);
        }}>Usar padrão</Button>
        {saved && <span role="status" className="text-sm text-muted-foreground">Instruções salvas.</span>}
      </div>
    </form>
  );
}

function BindingForm({ project, binding, accounts, pending, send }: {
  project: GithubPanel["projects"][number]; binding?: Binding; accounts: GithubProfile[]; pending: boolean; send: (action: Action) => Promise<boolean>;
}) {
  const prefix = useId();
  const [profileId, setProfileId] = useState(binding?.profileId ?? "");
  const [repository, setRepository] = useState(binding?.repository ?? "");
  const [branch, setBranch] = useState(binding?.branch ?? "");
  const [folder, setFolder] = useState(binding?.folder ?? "");
  const account = accounts.find(({ id }) => id === profileId);
  const repositories = account?.repositories ?? [];

  async function bind(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (await send({ action: "bind", projectId: project.id, id: binding?.id, profileId, repository, branch, folder }) && !binding) {
      setRepository("");
      setBranch("");
      setFolder("");
    }
  }

  return (
    <form className="grid gap-3" onSubmit={bind}>
      <div className="grid gap-1.5">
        <Label htmlFor={prefix + "-profile"}>Perfil GitHub</Label>
        <select id={prefix + "-profile"} className={selectClass} value={profileId} onChange={(event) => {
          setProfileId(event.target.value);
          setRepository("");
          setBranch("");
          setFolder("");
        }} required>
          <option value="">{accounts.length ? "Selecione a conta" : "Conecte uma conta acima"}</option>
          {accounts.map((item) => <option key={item.id} value={item.id}>{item.label} (@{item.login})</option>)}
        </select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={prefix + "-repo"}>Repositório</Label>
        <select id={prefix + "-repo"} className={selectClass} value={repository} disabled={!account} onChange={(event) => {
          setRepository(event.target.value);
          setBranch(repositories.find(({ name }) => name === event.target.value)?.branch ?? "");
          setFolder(slugify(event.target.value.split("/").at(-1) ?? ""));
        }} required>
          <option value="">Selecione o repositório</option>
          {repositories.map((item) => <option key={item.name} value={item.name}>{item.name}{item.private ? " (privado)" : ""}</option>)}
        </select>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={prefix + "-branch"}>Branch base</Label>
        <Input id={prefix + "-branch"} value={branch} onChange={(event) => setBranch(event.target.value)} required maxLength={200} disabled={!repository} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={prefix + "-folder"}>Pasta no projeto</Label>
        <Input id={prefix + "-folder"} value={folder} onChange={(event) => setFolder(event.target.value)} required
          pattern={"[a-z0-9][a-z0-9._\\-]{0,79}"} maxLength={80} disabled={!repository} />
      </div>
      <Button type="submit" className="justify-self-start" disabled={pending || !account || !repository || !branch || !folder}>{binding ? "Salvar repositório" : "Vincular e preparar"}</Button>
    </form>
  );
}
