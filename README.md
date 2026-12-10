<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/icon-dark.png" />
  <img src="public/icon.png" alt="DevBrain" width="150" />
</picture>

# DevBrain

### A memória de longo prazo dos seus agentes de código.

Regras, skills, decisões e notas de cada projeto em um repositório git,
entregues ao **Claude Code**, ao **Codex** e a qualquer agente compatível por **um único servidor MCP**,
com uma fila de tarefas que roda os agentes na sua máquina ou, isolados, na sua VPS.

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![React](https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-336791?logo=postgresql&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-7c3aed)
![Docker](https://img.shields.io/badge/Docker-pronto-2496ed?logo=docker&logoColor=white)

[Como funciona](#-como-funciona) ·
[Em 3 passos](#-em-3-passos) ·
[Recursos](#-recursos) ·
[Rodando](#-rodando) ·
[Documentação](#-documentação)

</div>

---

## 🧠 Por que existe

Todo agente de código começa a sessão do zero. Ele não lembra as convenções do time, as decisões do mês passado nem o
"aqui não pode fazer push". Você explica de novo, ou ele erra de novo.

O **DevBrain** dá a cada projeto um **repositório git de contexto** com as regras, as skills, a visão geral, as tasks e
as notas. O contexto chega ao agente pelo MCP, e o agente é obrigado a lê-lo antes de mexer em qualquer coisa. Ao
terminar, ele grava o que aprendeu, e cada gravação vira um commit.

> **Git é a fonte da verdade.** O PostgreSQL guarda só metadados e estado operacional. O conteúdo tem histórico
> completo, diff e blame, como qualquer código.

## 🔁 Como funciona

```mermaid
flowchart LR
    subgraph Code["Seu projeto de código"]
        A["AGENTS.md<br/>project: loja"]
        Agent["🤖 Claude Code / Codex"]
    end

    subgraph Hub["DevBrain"]
        MCP["Servidor MCP<br/><b>devbrain</b>"]
        Web["🖥️ Painel web"]
        Queue["📋 Fila de tarefas"]
        R1[("📁 loja")]
        R2[("📁 api")]
    end

    subgraph Exec["Executores"]
        VS["🧩 VS Code<br/>Agent Tasks"]
        VPS["🐳 VPS<br/>containers isolados"]
    end

    A -- "diz qual projeto usar" --> Agent
    Agent -- "lê o contexto e<br/>registra o que aprendeu" --> MCP
    MCP --> R1
    MCP -.-> R2
    Web --> Queue
    Queue --> VS
    Queue --> VPS
    VPS -- "MCP" --> MCP
```

- **Um servidor só.** Você instala o MCP `devbrain` uma vez por máquina, e ele atende todos os projetos.
- **O `AGENTS.md` aponta o projeto.** Cada projeto de código informa o próprio slug no DevBrain, e o agente o passa em
  toda chamada.
- **Você controla o acesso.** Só projetos **ativos** respondem. Num projeto desativado, o agente recebe um aviso para
  pedir a reativação, e você recebe uma notificação.

## 🚀 Em 3 passos

**1. Crie o projeto.** Crie pelo painel ou peça ao agente (`create_project`). O repositório já nasce no padrão do hub:

```
loja/
├── README.md            # índice: "quando carregar" cada arquivo
├── 00-base.md           # visão geral do produto e dos repositórios
├── skills/              # regras obrigatórias (ex.: proibido-push, commit-do-context)
├── tasks/               # registro das tasks
├── notas/               # descobertas e decisões, datadas
├── templates-pr/        # modelos de descrição de PR
└── raiz/                # AGENTS.md, CLAUDE.md e .claude/ para a raiz do projeto de código
```

**2. Instale o MCP uma vez.** Em **MCP → Instalação**, gere a chave de acesso e copie o comando já preenchido:

```bash
claude mcp add --transport http --scope user devbrain https://seu-app/api/mcp \
  --header "Authorization: Bearer <SUA_CHAVE>"
```

**3. Cole o `AGENTS.md` no projeto de código.** Em **MCP → AGENTS.md**, escolha o projeto e copie o texto. É ele que
torna o MCP **obrigatório**: o agente lê o índice e as skills antes de qualquer task, registra o que aprender e para se
o MCP falhar.

## ✨ Recursos

<table>
<tr>
<td width="50%" valign="top">

### 📁 Projetos
Um repositório git de contexto por projeto, com navegação de arquivos, histórico de commits e gráfico de atividade.
Ative ou desative o acesso do MCP com um clique.

</td>
<td width="50%" valign="top">

### 🔌 Um MCP para tudo
Servidor Streamable HTTP com uma única chave de acesso e comandos prontos para o Claude Code e o Codex. Uma chave nova
revoga a anterior, e **Revogar todos os tokens** derruba todo acesso de uma vez.

</td>
</tr>
<tr>
<td valign="top">

### ✨ Skills em três níveis
**Universais** valem para todos os projetos. As da **biblioteca** são aplicadas em vários. As **de projeto** valem para
um só. Inclui busca com grifo, promoção a universal e importação de `SKILL.md`.

</td>
<td valign="top">

### 🐳 Agentes na VPS
Claude Code e Codex em containers read-only, sem terminal e sem acesso à internet além dos provedores de IA. O agente
edita pelo MCP, o worker faz os commits, e você revisa o diff e confirma o push do PR.

</td>
</tr>
<tr>
<td valign="top">

### 🧑‍💻 Fila de tarefas
Tarefas com anexos, plano, modelo por etapa e conversa que continua na mesma sessão. O *claim* é atômico, há exclusão
por branch e a troca de agente no meio da tarefa leva o contexto.

</td>
<td valign="top">

### 🧩 Extensão do VS Code

O código da extensão fica em [`integracoes/agent-tasks`](integracoes/agent-tasks/README.md), com dependências e testes próprios.

A **Agent Tasks** pega a próxima tarefa da fila, executa numa branch isolada na sua máquina e reporta o resultado. A
configuração vem do MCP que você já tem.

</td>
</tr>
<tr>
<td valign="top">

### 🤖 Assistente de IA
Um chat no painel que cria skills e projetos e grava contexto. Cada ação aparece com o antes e o depois. Ações
destrutivas pedem aprovação, e essa regra é imposta no servidor.

</td>
<td valign="top">

### ✅ Revisão humana
Quando a mudança precisa de aprovação, o agente usa `propose_change` em vez de gravar direto. A proposta fica pendente,
e você é notificado.

</td>
</tr>
<tr>
<td valign="top">

### 🔔 Notificações
Avisos de propostas novas, de agentes tentando usar projetos desativados e de tarefas concluídas ou com falha.

</td>
<td valign="top">

### 🪵 Logs
Erros, eventos e cada ferramenta MCP chamada ficam persistidos e filtráveis no painel. Tokens e senhas são redigidos
antes de gravar.

</td>
</tr>
</table>

## 🛠️ Rodando

```bash
cp .env.example .env     # ajuste APP_URL, ADMIN_* e as senhas
npm run up               # Postgres + migrations + app em http://localhost:3000
```

Para desenvolver: `npm install`, `npm run db:up` e `npm run dev`. Para rodar agentes na VPS: `npm run agents:build` e
`npm run agents:up`. Os detalhes estão em [desenvolvimento](docs/desenvolvimento.md), [deploy](docs/deploy.md) e
[executor na VPS](docs/agentes-vps.md).

## 📚 Documentação

| | |
|---|---|
| [Arquitetura](docs/arquitetura.md) | componentes, fluxos, modelo de dados e decisões |
| [Ferramentas MCP](docs/mcp.md) | instalação, ferramentas e regras do servidor |
| [Tarefas para agentes](docs/tarefas.md) | fila, extensão do VS Code, PRs e API `/api/tasks` |
| [Executor na VPS](docs/agentes-vps.md) | instalação, isolamento, espaço de trabalho e operação |
| [Segurança](docs/seguranca.md) | autenticação, segredos, sandbox e checklist de produção |
| [Deploy](docs/deploy.md) | Docker Compose, prefixo de URL, proxy reverso e logs |
| [Desenvolvimento](docs/desenvolvimento.md) | ambiente, scripts, migrations e convenções |

## 🏗️ Por dentro

**Stack:** Next.js 16 (App Router, Cache Components) · React 19 · TypeScript · Tailwind CSS 4 · shadcn/ui ·
Drizzle ORM + PostgreSQL · MCP SDK · Zod · Vitest · Docker.

```
app/              rotas (App Router) e route handlers: /api/mcp, /api/tasks, /api/agents, /api/assistant
components/       UI por domínio (shadcn/ui em components/ui)
lib/
├── agent/        servidor MCP, chave de acesso e instruções do AGENTS.md
├── context-repo/ git dos repositórios de contexto (lock por repositório)
├── tasks/        fila de tarefas: claim, progresso, conversa, anexos e PRs
├── vps-agents/   lado do servidor do executor na VPS
├── skills/       escopos, resolução e busca
├── assistant/    assistente de IA: ações, esquemas e handlers
├── auth/         scrypt, sessões e DAL
└── security/     cifragem, caminhos, detecção de segredos e rate limit
db/               schema Drizzle e migrations
vps-agents/       worker, proxy de saída e MCP de stdio do executor (sem dependências)
templates/        modelo do repositório de contexto
docs/             documentação
```

## 🗺️ Roadmap

- [x] Fundação e projetos
- [x] Editor Markdown e skills
- [x] API para agentes (MCP)
- [x] Fila de tarefas com a extensão do VS Code
- [x] Executor isolado na VPS, com perfis do GitHub, diff e PR
- [ ] Sincronização do contexto com o GitHub

<br/>

<div align="center">
<sub>Feito com 🧠 pela <b>Gulosos AI</b></sub>
</div>
