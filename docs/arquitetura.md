# Arquitetura

O DevBrain é um app Next.js (App Router) com PostgreSQL. Ele guarda o contexto de cada projeto em um repositório git
próprio e entrega esse contexto aos agentes de código por um servidor MCP. Também mantém uma fila de tarefas que dois
executores consomem: a extensão **Agent Tasks** do VS Code e o **executor Docker na VPS**.

## Visão geral

```mermaid
flowchart TB
    subgraph Clientes
        Browser["🖥️ Painel web"]
        Local["🤖 Claude Code / Codex<br/>na máquina do dev"]
        Ext["🧩 Extensão Agent Tasks<br/>(VS Code)"]
    end

    subgraph App["DevBrain (Next.js)"]
        UI["Páginas e server actions"]
        MCP["/api/mcp<br/>servidor MCP"]
        Tasks["/api/tasks<br/>fila do VS Code"]
        Worker["/api/agents/worker<br/>protocolo do executor"]
        Assistant["/api/assistant<br/>assistente de IA"]
    end

    PG[("PostgreSQL<br/>metadados, fila, logs")]
    Repos[("Repositórios git<br/>de contexto")]

    subgraph VPS["Executor na VPS (docker-compose.agents.yml)"]
        Runner["worker<br/>runner.mjs"]
        Egress["egress<br/>proxy com allowlist"]
        Jobs["containers efêmeros<br/>do Claude Code / Codex"]
    end

    Browser --> UI
    Browser --> Assistant
    Local -- "Bearer dvb_..." --> MCP
    Ext -- "Bearer dvb_..." --> Tasks
    Runner -- "Bearer VPS_AGENT_WORKER_TOKEN" --> Worker
    Runner --> Jobs
    Jobs -- "HTTPS via proxy" --> Egress
    UI & MCP & Tasks & Worker & Assistant --> PG
    UI & MCP & Assistant --> Repos
```

## Princípios

- **Git é a fonte da verdade do conteúdo.** Regras, skills, notas e tasks de cada projeto vivem num repositório git
  local (`CONTEXT_REPOS_DIR`). Toda gravação vira um commit com uma única alteração. O PostgreSQL guarda só metadados e
  estado operacional.
- **Um servidor MCP para todos os projetos.** O agente passa o slug em `project` em cada chamada. O `AGENTS.md` do
  projeto de código informa esse slug.
- **O servidor impõe as regras.** Projeto desativado, conteúdo com cara de segredo, ação destrutiva do assistente sem
  aprovação e push sem confirmação são recusados no servidor. As regras não dependem do agente.
- **O executor não confia no agente.** Na VPS, o agente roda sem terminal, sem credenciais do GitHub e numa rede sem
  saída direta. Só o worker faz commit, fetch e push.

## Componentes

### Repositórios de contexto — `lib/context-repo/`

Cada projeto tem um repositório criado a partir de `templates/context/`:

```
<slug>/
├── README.md        # índice "quando carregar" cada arquivo
├── 00-base.md       # visão geral do produto e dos repositórios
├── skills/          # regras obrigatórias
├── tasks/           # registro das tasks
├── notas/           # descobertas e decisões, datadas
├── templates-pr/    # modelos de descrição de PR
└── raiz/            # AGENTS.md, CLAUDE.md e .claude/ para o projeto de código
```

As operações de git passam por um lock por repositório. As leituras usam cache com invalidação por tag, e cada escrita
invalida o cache do projeto. Caminhos são normalizados e validados (`lib/security/paths.ts`). O repositório nunca tem
remoto: o DevBrain não faz push do contexto.

### Servidor MCP — `lib/agent/`

`createMcpServer` cria um servidor Streamable HTTP isolado por requisição. A autenticação usa a chave de acesso da conta
(`dvb_...`). O banco guarda o hash para autenticar e uma cópia cifrada com AES-256-GCM para o painel poder exibi-la. O
mesmo servidor atende o executor da VPS com `destination = "vps"`: as ferramentas de tarefa passam a operar na fila da
VPS. Veja [mcp.md](mcp.md).

### Skills — `lib/skills/`

Há três escopos: **universal** (todos os projetos), **biblioteca** (aplicada em vários projetos) e **projeto**. Em
conflito de nomes, vale o escopo mais específico. As skills são servidas pelo MCP (`list_skills`, `get_skill`) e
editadas no painel com CodeMirror 6.

### Fila de tarefas — `lib/tasks/`

Uma única tabela `agent_tasks`, com a coluna `destination` (`vscode` | `vps`). O *claim* usa
`FOR UPDATE SKIP LOCKED`, e há exclusão mútua por branch dentro do projeto. Sem sinal de vida, a tarefa vira falha.
Continuações de conversa voltam para a máquina que executou a tarefa. Veja [tarefas.md](tarefas.md).

### Executor na VPS — `vps-agents/` e `lib/vps-agents/`

- `vps-agents/` é o processo que roda na VPS: JavaScript puro (`.mjs`), sem dependências, empacotado em
  `vps-agents/Dockerfile`.
- `lib/vps-agents/` é o lado do servidor: protocolo do worker, sessões, espaço de trabalho, GitHub, diff, publicação
  e uso.

O worker faz *long polling* em `POST /api/agents/worker`. Cada resposta traz no máximo um item de trabalho (tarefa,
login de CLI, perfil do GitHub, leitura de uso, diff ou PR). Veja [agentes-vps.md](agentes-vps.md).

### Assistente de IA — `lib/assistant/`

O chat do painel chama qualquer API compatível com a da OpenAI. As ações permitidas estão em
`lib/assistant/actions.json` (`enabled`, `confirm`, `mutates`), os argumentos passam por esquemas estritos
(`schemas.ts`) e a implementação fica em `handlers.ts`. Os testes garantem que os três arquivos estão alinhados e que
toda remoção exige confirmação.

### Autenticação — `lib/auth/`

Senha com scrypt, sessões no banco e cookie httpOnly. O `proxy.ts` faz só um redirecionamento otimista para o login. A
verificação de verdade acontece na DAL (`lib/auth/dal.ts`), em cada página, action e rota.

### Observabilidade — `lib/logger/`, `lib/logs/`

Os logs ficam na tabela `app_logs` com redação de tokens e senhas. Entram erros não tratados (`onRequestError` em
`instrumentation.ts`), cada ferramenta MCP chamada e o diagnóstico da subida. A retenção é de 30 dias.

## Modelo de dados

O schema está em `db/schema/`. As tabelas principais são:

| Área | Tabelas |
|---|---|
| Contas e acesso | `users`, `sessions`, `agent_tokens` |
| Projetos e contexto | `projects`, `repositories`, `context_files`, `change_proposals` |
| Skills | `skills`, `project_skill_links` |
| Fila | `agent_tasks`, `agent_task_attachments`, `agent_task_messages` |
| Executor na VPS | `vps_agent_workers`, `vps_agent_connections`, `vps_agent_usage`, `vps_task_sessions`, `vps_task_runs` |
| GitHub e espaço de trabalho | `vps_github_profiles`, `vps_github_repositories`, `vps_workspace_files`, `vps_project_work` |
| Operação | `notifications`, `app_logs`, `activity_logs`, `mcp_usage`, `sync_logs`, `ai_settings` |

As migrations são geradas pelo drizzle-kit em `db/migrations/` e aplicadas na subida do app (`lib/startup.ts`) ou pelo
serviço `migrate` do Docker Compose.

## Estrutura de pastas

```
app/
├── (auth)/              login
├── (dashboard)/         painel: dashboard, projects, skills, tasks, agents, mcp, logs, settings, profile
└── api/
    ├── mcp/             servidor MCP
    ├── tasks/           fila do VS Code
    ├── agents/          worker da VPS, conexões, GitHub, espaço de trabalho, diff e PR
    ├── assistant/       streaming do assistente
    └── auth/            login e logout
components/              UI por domínio (shadcn/ui em components/ui)
lib/
├── agent/               servidor MCP, chave de acesso, instruções do AGENTS.md, propostas
├── assistant/           ações, esquemas, handlers e streaming
├── auth/                senha, sessão, DAL e bootstrap do admin
├── context-repo/        git dos repositórios de contexto
├── security/            cifragem, caminhos, detecção de segredos e rate limit
├── skills/              escopos, resolução e busca
├── tasks/               fila, claim, progresso, conversa, anexos e PRs
├── vps-agents/          lado do servidor do executor na VPS
├── validations/         esquemas Zod compartilhados por UI, API e MCP
└── env.ts               variáveis de ambiente validadas
db/                      schema Drizzle e migrations
templates/context/       modelo do repositório de contexto
vps-agents/              processo do executor (worker, proxy de saída, MCP de stdio)
```

## Decisões

| Decisão | Por quê |
|---|---|
| Conteúdo em git, não no banco | histórico, diff e blame de graça. Um repositório é portátil e auditável. |
| Um MCP para todos os projetos | uma instalação por máquina. Trocar de projeto exige só o `AGENTS.md` certo. |
| Fila no PostgreSQL | `SKIP LOCKED` garante o claim atômico sem outra infraestrutura. |
| Worker sem dependências npm | superfície mínima no processo que tem acesso ao socket do Docker. |
| Agente sem terminal na VPS | o agente não executa código arbitrário no servidor. Testes e build ficam na máquina do dev. |
| Push só com confirmação humana | o agente prepara o PR, e a pessoa decide publicar. |
