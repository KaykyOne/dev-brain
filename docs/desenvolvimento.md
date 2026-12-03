# Desenvolvimento

## Ambiente local

Requisitos: Node 24, Docker e git.

```bash
npm install
cp .env.example .env     # use APP_URL=http://localhost:3000 para rodar sem prefixo
npm run db:up            # sobe só o Postgres
npm run dev              # aplica as migrations pendentes ao iniciar
```

> [!NOTE]
> O serviço `db` do Compose não publica a porta 5432 no host. Para rodar o app fora do Docker, exponha a porta
> (`ports: ["5432:5432"]`) ou aponte o `DATABASE_URL` para o IP do container.

No primeiro boot, o app cria o usuário `ADMIN_EMAIL` com a senha `ADMIN_INITIAL_PASSWORD`. Troque a senha em **Perfil**.

## Scripts

| Script | |
|---|---|
| `npm run dev` | servidor de desenvolvimento |
| `npm test` | testes (Vitest) |
| `npm run typecheck` | checagem de tipos |
| `npm run lint` | ESLint |
| `npm run check` | typecheck, lint e testes |
| `npm run db:generate` | gera uma migration depois de mudar o schema |
| `npm run db:migrate` | aplica as migrations manualmente |
| `npm run db:studio` | Drizzle Studio |
| `npm run up` · `down` · `logs` | stack completa no Docker |
| `npm run agents:build` · `agents:up` · `agents:logs` | executor da VPS |

## Next.js 16

Este projeto usa o Next.js 16, que mudou várias APIs em relação às versões anteriores (por exemplo, o `middleware.ts`
passou a se chamar `proxy.ts`, e há Cache Components com `cacheTag`). Antes de escrever código, leia o guia em
`node_modules/next/dist/docs/`. O [AGENTS.md](../AGENTS.md) traz essa instrução para agentes.

## Convenções

- **Idioma:** UI, mensagens de erro, comentários, commits e documentação em português.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/) com escopo, por exemplo
  `feat(tasks): ...`, `fix(ui): ...`, `perf(repo): ...` e `docs: ...`.
- **Validação:** todo input externo (form, rota, MCP, worker) passa por um esquema Zod em `lib/validations/`. O mesmo
  esquema serve à UI, à API e ao MCP.
- **Acesso a dados:** a regra de negócio fica nos serviços em `lib/`. Componentes não consultam o banco. A sessão é
  verificada na DAL (`lib/auth/dal.ts`).
- **`server-only`:** importe-o nos módulos que tocam o banco, o git ou segredos.
- **Testes** ficam ao lado do código (`*.test.ts`), inclusive os do worker em `vps-agents/`.
- **Worker:** `vps-agents/*.mjs` não tem dependências npm e precisa rodar só com Node 24 e `git`/`gh`/`docker`.

## Migrations

1. Altere `db/schema/`.
2. Rode `npm run db:generate -- --name <nome-curto>`.
3. Revise o SQL gerado em `db/migrations/` e commite o SQL, o snapshot e o `_journal.json` juntos.

As migrations são aplicadas na subida do app (`lib/startup.ts`) e pelo serviço `migrate` do Compose.

## Assistente de IA

O assistente é configurado em **Configurações → Assistente de IA**: provedor (DeepSeek, OpenAI, OpenRouter ou qualquer
API compatível com a da OpenAI), chave, modelo, URL, modo de raciocínio e máximo de passos. A chave fica cifrada no banco
e nunca vai para o navegador. Enquanto nada for salvo, valem as variáveis `AI_*` do `.env`.

Para adicionar uma ação:

1. Descreva a ação em `lib/assistant/actions.json` (`enabled`, `confirm`, `mutates`). Toda remoção precisa de
   `confirm: true`.
2. Valide os argumentos em `lib/assistant/schemas.ts`.
3. Implemente o handler em `lib/assistant/handlers.ts`.

Os testes conferem que os três arquivos estão alinhados.
