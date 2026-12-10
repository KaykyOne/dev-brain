"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";

const links = [
  { href: "/agents", label: "Tarefas" },
  { href: "/agents/connections", label: "Conexões" },
  { href: "/agents/vps", label: "VPS" },
];

export function AgentsNavigation() {
  const pathname = usePathname();

  return (
    <nav aria-label="Agentes" className="flex gap-1 border-b">
      {links.map(({ href, label }) => (
        <Link
          key={href}
          href={href}
          aria-current={pathname === href ? "page" : undefined}
          className={cn(
            "-mb-px border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground",
            pathname === href && "border-primary text-foreground",
          )}
        >
          {label}
        </Link>
      ))}
    </nav>
  );
}
