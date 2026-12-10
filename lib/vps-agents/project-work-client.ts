import { apiUrl } from "@/lib/api-url";
import type { ProjectWorkResult, ProjectWorkStatus } from "@/lib/validations/vps-project-work";

export function projectDownloadUrl(input: { bindingId: string; path: string } | { taskId: string; folder: string; path: string }) {
  return apiUrl("/api/agents/project-download?" + new URLSearchParams(input));
}

export async function projectWorkRequest<T>(input: Record<string, string> | string, signal?: AbortSignal): Promise<T> {
  const endpoint = apiUrl("/api/agents/project-work");
  const response = typeof input === "string"
    ? await fetch(`${endpoint}?id=${encodeURIComponent(input)}`, { signal, cache: "no-store" })
    : await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input), signal,
    });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? "O DevBrain não respondeu à solicitação.");
  return data;
}

export async function pollProjectWork(input: Record<string, string>, signal: AbortSignal) {
  const { id } = await projectWorkRequest<{ id: string }>(input, signal);
  for (let attempt = 0; attempt < 60; attempt++) {
    const response = await projectWorkRequest<{
      status: ProjectWorkStatus; result: ProjectWorkResult | null; error: string | null;
    }>(id, signal);
    if (response.status === "done" && response.result) return response.result;
    if (response.status === "failed") throw new Error(response.error ?? "Consulta indisponível.");
    await new Promise((resolve) => setTimeout(resolve, 1250));
  }
  throw new Error("O executor está ocupado. Tente abrir novamente.");
}
