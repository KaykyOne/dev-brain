"use client";

import { useState } from "react";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { defaultVpsCodexModel, vpsCodexModels } from "@/vps-agents/model-policy.mjs";
import { MODEL_OPTIONS, type TaskAgentId } from "@/lib/validations/task";

const DEFAULT = "__default__";
const CUSTOM = "__custom__";

/**
 * Escolha de modelo: uma lista com todas as opções do agente, "Padrão da CLI" e "Outro", que abre um campo para digitar
 * qualquer ID. Um `<input list>` filtra as sugestões pelo que já está digitado (com "opus" no campo, só aparece "opus"),
 * então os outros modelos nunca apareciam.
 */
export function ModelField({
  agent,
  value,
  onChange,
  id,
  ariaLabel,
  compact,
  className,
  vps,
  defaultLabel,
}: {
  agent: TaskAgentId;
  value: string;
  onChange: (value: string) => void;
  id?: string;
  ariaLabel?: string;
  compact?: boolean;
  className?: string;
  vps?: boolean;
  defaultLabel?: string;
}) {
  const options = vps && agent === "codex" ? vpsCodexModels : MODEL_OPTIONS[agent];
  const known = options.some((o) => o.id === value);
  const [customOpen, setCustomOpen] = useState(false);
  // O campo livre aparece ao escolher "Outro", ou quando o valor atual não está na lista.
  const custom = customOpen || (!!value && !known);
  const selection = custom ? CUSTOM : value || DEFAULT;
  const fallback = vps && agent === "codex" ? defaultVpsCodexModel : "Padrão da CLI";
  const items: Record<string, string> = {
    [DEFAULT]: defaultLabel || fallback,
    ...Object.fromEntries(options.map((o) => [o.id, o.label.toLowerCase() === o.id ? o.id : `${o.label} · ${o.id}`])),
    [CUSTOM]: "Outro (digitar o ID)…",
  };

  return (
    <div className={cn("grid gap-1.5", className)}>
      <Select
        items={items}
        value={selection}
        onValueChange={(next) => {
          if (next === CUSTOM) {
            setCustomOpen(true);
            if (known) onChange("");
          } else {
            setCustomOpen(false);
            onChange(!next || next === DEFAULT ? "" : next);
          }
        }}
      >
        <SelectTrigger id={id} aria-label={ariaLabel} className={cn("w-full", compact && "h-7 text-xs")}>
          <SelectValue>{items[selection]}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>{items[DEFAULT]}</SelectItem>
          {options.length > 0 && <SelectSeparator />}
          {options.map((o) => (
            <SelectItem key={o.id} value={o.id}>
              {o.label}
              {o.label.toLowerCase() !== o.id && <span className="ml-2 font-mono text-xs text-muted-foreground">{o.id}</span>}
            </SelectItem>
          ))}
          <SelectSeparator />
          <SelectItem value={CUSTOM}>Outro (digitar o ID)…</SelectItem>
        </SelectContent>
      </Select>
      {custom && (
        <Input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="ID do modelo"
          className={cn("font-mono", compact && "h-7 text-xs")}
          aria-label={ariaLabel ? `${ariaLabel} (ID)` : "ID do modelo"}
          autoFocus={customOpen && !value}
        />
      )}
    </div>
  );
}
