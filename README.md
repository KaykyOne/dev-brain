<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="public/icon-dark.png" />
  <img src="public/icon.png" alt="DevBrain" width="150" />
</picture>

# DevBrain

### A memória de longo prazo dos seus agentes de código.

Regras, skills, decisões e notas de cada projeto em um repositório git,
entregues ao **Claude Code**, ao **Codex** e a qualquer agente compatível por **um único servidor MCP**.

![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=nextdotjs)
![React](https://img.shields.io/badge/React-19-61dafb?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Drizzle-336791?logo=postgresql&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-7c3aed)
![Docker](https://img.shields.io/badge/Docker-pronto-2496ed?logo=docker&logoColor=white)

[Como funciona](#-como-funciona) ·
[Em 3 passos](#-em-3-passos) ·
[Recursos](#-recursos) ·
[Tarefas para agentes](#-tarefas-para-agentes) ·
[Rodando](#-rodando) ·
[Ferramentas MCP](#-ferramentas-mcp)

</div>

---

## 🧠 Por que existe

Todo agente de código começa a sessão do zero. Ele não lembra as convenções do time, as decisões do mês passado nem o
"aqui não pode fazer push". Você explica de novo, ou ele erra de novo.

O **DevBrain** resolve isso dando a cada projeto um **repositório git de contexto**. É ali que ficam as regras, as
skills, a visão geral, as tasks e as notas. Esse contexto chega ao agente pelo MCP, e o agente é obrigado a lê-lo
antes de mexer em qualquer coisa. Ao terminar, ele grava o que aprendeu, e cada gravação vira um commit.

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
        R1[("📁 loja")]
        R2[("📁 api")]
        R3[("📁 site")]
    end

    A -- "diz qual projeto usar" --> Agent
    Agent -- "lê o contexto e<br/>registra o que aprendeu" --> MCP
    MCP --> R1
    MCP -.-> R2
    MCP -.-> R3
    Web -- "projetos, skills,<br/>acesso e revisões" --> R1
```

- **Um servidor só.** Você instala o MCP `devbrain` uma vez por máquina e ele atende todos os projetos.
- **O `AGENTS.md` aponta o projeto.** Cada projeto de código diz qual é o seu slug no DevBrain, e o agente o passa em
  toda chamada.
- **Você controla o acesso.** Só projetos **ativos** respondem. Num projeto desativado, o agente recebe um aviso para
  pedir a reativação, e você recebe uma notificação.

## 🚀 Em 3 passos

**1. Crie o projeto.** Pelo painel, ou peça ao agente (`create_project`). O repositório nasce pronto, no padrão do hub:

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
# Claude Code
claude mcp add --transport http --scope user devbrain https://seu-app/api/mcp \
  --header "Authorization: Bearer <SUA_CHAVE>"

# Codex
export DEVBRAIN_TOKEN="<SUA_CHAVE>"
codex mcp add devbrain --url https://seu-app/api/mcp --bearer-token-env-var DEVBRAIN_TOKEN
```

**3. Cole o `AGENTS.md` no projeto de código.** Em **MCP → AGENTS.md**, escolha o projeto e copie ou baixe o texto (ele
também já vem em `raiz/AGENTS.md`). É ele que torna o MCP **obrigatório**: o agente lê o índice e as skills antes de
qualquer task, lista o que leu, registra o que aprender e para se o MCP falhar.

## ✨ Recursos

<table>
<tr>
<td width="50%" valign="top">

### 📁 Projetos
Um repositório git de contexto por projeto, com navegação de arquivos, histórico de commits e um gráfico de atividade
no dashboard. Ative ou desative o acesso do MCP com um clique.

</td>
<td width="50%" valign="top">

### 🔌 Um MCP para tudo
Servidor Streamable HTTP com uma única chave de acesso, que você vê e copia no painel quando quiser, com os comandos do
Claude Code e do Codex já preenchidos. Gerar uma chave nova revoga a anterior, e **Revogar todos os tokens** derruba
todo acesso de uma vez.

</td>
</tr>
<tr>
<td valign="top">

### ✨ Skills em três níveis
**Universais** valem para todos os projetos. As da **biblioteca** são criadas uma vez e aplicadas em vários projetos. As
**de projeto** são de um só. Tem busca com grifo, promoção a universal e importação de `SKILL.md`.

</td>
<td valign="top">

### 📝 Editor Markdown
CodeMirror 6 com barra de formatação, modo dividido e preview (GFM, sem HTML cru). Os arquivos do repositório abrem
renderizados ou como código.

</td>
</tr>
<tr>
<td valign="top">

### 🤖 Assistente de IA
Um chat no canto da tela que cria skills e projetos e grava contexto. Cada ação aparece como um passo, com o antes e o
depois. Ações destrutivas pedem sua aprovação, e essa regra é imposta no servidor.

</td>
<td valign="top">

### ✅ Revisão humana
Quando a mudança precisa de aprovação, o agente usa `propose_change` em vez de gravar direto. A proposta fica pendente
no projeto, e você é notificado.

</td>
</tr>
<tr>
<td valign="top">

### 🔔 Notificações
Avisos de propostas novas, de agentes tentando usar projetos desativados e de tarefas concluídas ou com falha.

</td>
<td valign="top">

### 🪵 Logs
Erros e eventos do servidor (inclusive cada ferramenta MCP chamada) ficam persistidos e filtráveis no painel. Tokens e
senhas são redigidos antes de gravar.

</td>
</tr>
<tr>
<td valign="top">

### 🧑‍💻 Tarefas para agentes
Uma **fila** de tarefas para o Claude Code e o Codex, com anexos, modelo de planejamento e de execução, e conversa que
continua. Cadastre pela página **Tarefas** e acompanhe o log ao vivo.

</td>
<td valign="top">

### 🧩 Extensão do VS Code
A **Agent Tasks** pega a próxima tarefa da fila, executa numa branch isolada na sua máquina e reporta o resultado. A
configuração vem do MCP que você já tem.

</td>
</tr>
</table>

## 🧰 Ferramentas MCP

| Ferramenta | O que faz |
|---|---|
| `list_projects` | Lista os projetos da conta, com slug e se está ativo |
| `create_project` | Cria um projeto e o repositório de contexto no padrão do hub, já ativo |
| `get_project` | Metadados do projeto e estado do repositório |
| `list_context_files` | Arquivos versionados (com filtro por pasta) |
| `read_context_file` | Lê um arquivo (`README.md`, `00-base.md`, `skills/...`) |
| `write_context_file` | Grava um arquivo e faz **um commit local** só com ele |
| `repo_log` | Últimos commits do repositório |
| `list_skills` · `get_skill` | Skills que valem para o projeto (o escopo mais específico vence) |
| `propose_change` · `get_change` | Propõe uma alteração para revisão humana e consulta o estado dela |
| `create_task` | Cadastra uma tarefa na fila de agentes (ex.: o Claude planeja e o Codex executa), só quando o usuário pede |
| `list_tasks` · `get_task` | Lista as tarefas do projeto e consulta status, plano, resumo e conversa de uma delas |
| `update_task` | Edita campos de uma tarefa com falha/cancelada, preservando os campos omitidos; não a executa |
| `request_task_pull_requests` | Solicita à extensão um PR por repositório alterado; conta e aprovação de push ficam no VS Code |
| `task_command` | Cancela, roda de novo ou reordena a tarefa (`cancel`, `retry`, `up`, `down`) |
| `send_task_message` | Continua a tarefa na mesma máquina/branch, com opção de trocar de agente e carregar contexto |

Todas, exceto `list_projects` e `create_project`, recebem `project` (o slug). Nunca há push: o repositório é local, e
o conteúdo com cara de segredo é recusado.

## 🧑‍💻 Tarefas para agentes

O DevBrain guarda a **fila de tarefas** dos seus agentes de código. Quem executa é a extensão
**Agent Tasks** do VS Code, na sua máquina: o servidor não roda agente nenhum, só coordena.

```mermaid
sequenceDiagram
    actor U as Você
    participant D as DevBrain
    participant E as Extensão Agent Tasks
    participant A as Claude Code / Codex

    U->>D: cadastra a tarefa na página Tarefas
    E->>D: POST /api/tasks/claim
    D-->>E: próxima da fila (atômico)
    E->>A: planeja e executa numa branch isolada
    loop enquanto executa
        E->>D: PATCH /api/tasks/:id (sinal de vida, log)
    end
    E->>D: PATCH /api/tasks/:id (resultado, sessão)
    D-->>U: 🔔 notificação no sino
    U->>D: continua a conversa
    E->>A: retoma a mesma sessão
```

A página **Tarefas** tem os filtros **Pendentes**, **Ativas** e **Concluídas**, o formulário de nova tarefa (projeto,
agente, modelos, "planejar antes", branch e anexos por arrastar, colar print ou escolher arquivo) e, no detalhe de cada
tarefa, a conversa, o log ao vivo e as ações de cancelar, reordenar, editar, rodar de novo e excluir.

O detalhe também mostra os **repositórios alterados pela IA**, com a branch de cada um. A extensão envia
`changedRepositories: [{ path, branch? }]` no progresso e no resultado; os caminhos são relativos ao workspace.
O registro acumula os repositórios alterados durante as continuações da tarefa. Tarefas de executores antigos
mostram que a informação não foi enviada, em vez de indicar que nenhum repositório mudou.

**Garantias do servidor**

- O *claim* da próxima tarefa é atômico (`FOR UPDATE SKIP LOCKED`): duas máquinas nunca pegam a mesma.
- Duas tarefas da mesma branch no mesmo projeto não rodam ao mesmo tempo.
- Uma continuação de conversa só é entregue à **máquina que já executou a tarefa** (é onde estão a sessão do agente, a branch e o código).
- **Trocar de executor** no meio da tarefa (por exemplo, do Claude para o Codex quando o limite acaba) abre uma sessão nova no outro agente, na mesma branch, e pode levar o contexto: a máquina que executa monta o resumo do que foi feito.
- Sem sinal de vida por **2 minutos**, a tarefa em execução vira falha, e você é avisado no sino.
- Anexos: até 10 arquivos, 10 MB cada e 25 MB por tarefa, guardados no PostgreSQL. Só imagens raster abrem inline; o
  resto sempre baixa.

### API

Autenticação: a **chave de acesso do MCP** (`Authorization: Bearer dvb_...`), usada pela extensão, ou o cookie de sessão
do painel, e nesse caso as escritas só valem para a mesma origem.

| Rota | O que faz |
|---|---|
| `GET /api/tasks?projects=a,b` | Lista as tarefas (filtra pelos slugs) |
| `POST /api/tasks` | Cadastra uma tarefa (`multipart/form-data` com anexos em `attachments`, ou JSON com `data` em base64) |
| `DELETE /api/tasks?projects=a,b` | Remove as concluídas e canceladas |
| `GET /api/tasks/projects` | Projetos da conta, para a extensão validar a conexão |
| `POST /api/tasks/claim` | Reivindica a próxima tarefa dos projetos abertos na máquina |
| `GET /api/tasks/:id` | Detalhe, com log, plano e conversa |
| `PATCH /api/tasks/:id` | Progresso do executor: sinal de vida, log, plano, sessão e resultado |
| `POST /api/tasks/:id` | Comandos do usuário: `cancel`, `retry`, `up`, `down` |
| `PUT /api/tasks/:id` | Edita uma tarefa com erro ou cancelada (não a coloca na fila) |
| `DELETE /api/tasks/:id` | Exclui a tarefa (menos se estiver em execução) |
| `POST /api/tasks/:id/messages` | Continua a conversa: a tarefa volta à fila na máquina que a executou. Com `agent`, troca o executor (sessão nova); com `loadContext`, leva o contexto |
| `GET /api/tasks/:id/attachments/:attachmentId` | Baixa um anexo |

Tabelas: `agent_tasks`, `agent_task_attachments` e `agent_task_messages` (migrations `0013` a `0017`, aplicadas sozinhas
quando o servidor sobe).

### Pull requests

Ao concluir, o agente prepara título e descrição de um PR por repositório alterado, seguindo as skills e os templates
locais. Os textos ficam disponíveis para revisão na conversa e no painel, sem assinatura adicionada pela extensão.
Clique em **Gerar PRs** no VS Code ou no painel, ou peça ao MCP `request_task_pull_requests`.

Na extensão, use **Agent Tasks: Escolher conta GitHub do projeto** para escolher uma conta autenticada no `gh`.
A escolha fica no estado local do VS Code, por projeto e host; o MCP não pode alterá-la. Cada subprocesso usa a credencial
escolhida sem executar `gh auth switch`, sem trocar o origin e sem mudar a configuração global do Git.

Quem publica é a extensão da máquina original. Se a branch não existir no origin ou houver commits locais ainda não
enviados, ela pede confirmação no VS Code antes de fazer push. O push não usa force. Só depois ela abre o PR, usando
`--head` explícito para impedir push implícito pelo `gh`. O servidor continua sem executar GitHub CLI ou publicar código.

Antes da publicação, a extensão pede ao usuário a branch de destino de cada PR novo, listando somente branches que
existem no GitHub. Valida os commits a incluir e permite escolher outro destino ao tentar novamente depois de um erro.
O chat oferece um botão de nova tentativa por repositório, preservando os PRs já publicados e os textos preparados.

Resultados são registrados por repositório. Uma falha preserva os PRs já criados; repetir consulta os PRs abertos antes
de criar outro e atualiza o texto de um PR existente quando necessário. Se a branch mudou depois da preparação do texto,
a publicação é bloqueada até o agente preparar uma versão atualizada. Pedidos feitos com a extensão fechada aguardam
na máquina original e podem ser cancelados no painel. PRs já publicados não são apagados pelo cancelamento.

### Atividade e duração

O chat separa preparação, espera por repositórios, configuração, planejamento, execução, finalização e sincronização.
Mostra comandos e ferramentas recentes, a última atividade e o tempo por etapa; o log bruto fica recolhido.
O executor reaproveita a sessão de planejamento inclusive ao trocar o modelo de execução e evita reenviar o plano inteiro nessa
transição. A preparação do texto de PR acontece na própria execução, sem uma sessão extra.

As consultas auxiliares de modelos e limites de uso só iniciam quando você abre os formulários ou o menu de limites, respectivamente; abrir a fila ou o chat não inicia essas CLIs em paralelo com a tarefa.

### Usando

1. Faça o deploy normalmente: as migrations rodam na subida.
2. Instale a extensão (o README dela tem o passo a passo) e rode **Agent Tasks: Conectar ao DevBrain**. A
   URL e a chave vêm preenchidas do MCP que você já configurou.
3. Abra no VS Code a pasta de um projeto com o trecho `Projeto no DevBrain: ...` no `AGENTS.md`, e cadastre tarefas pela
   extensão ou pela página **Tarefas**.

## 🛠️ Rodando

### Com Docker (recomendado)

```bash
cp .env.example .env     # ajuste APP_URL e ADMIN_* (o assistente de IA se configura no painel)
npm run up               # builda e sobe Postgres, migrations e app em http://localhost:3000
npm run logs             # acompanha os logs do app
npm run down             # derruba (os volumes do banco e dos repositórios são mantidos)
```

São três serviços: `db` (Postgres 17), `migrate` (aplica as migrations e encerra) e `app` (Next.js standalone, que só
sobe depois das migrations). Os repositórios de contexto ficam no volume `contextrepos`, então **faça backup dele**.

> [!IMPORTANT]
> A chave de acesso fica no banco **cifrada** (AES-256-GCM); a autenticação usa só o hash. A chave que cifra vem de
> `TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`) ou, sem ela, é gerada em `.secrets/token.key` dentro do volume
> `contextrepos`. Se ela se perder, o painel não consegue mais exibir a chave atual: gere uma nova.

### Desenvolvimento

```bash
npm install
cp .env.example .env
npm run db:up            # sobe só o Postgres
npm run dev              # aplica as migrations pendentes ao iniciar
```

> [!NOTE]
> O serviço `db` do compose não publica a porta 5432 no host. Para rodar o app fora do Docker, exponha a porta (por
> exemplo, `ports: ["5432:5432"]`) ou aponte o `DATABASE_URL` para o IP do container.

No primeiro boot o app cria o usuário `ADMIN_EMAIL` com a senha `ADMIN_INITIAL_PASSWORD` (padrão `Senha123?`). Troque a
senha em **Perfil**.

| Script | |
|---|---|
| `npm test` | Testes (Vitest) |
| `npm run typecheck` | Checagem de tipos |
| `npm run lint` | ESLint |
| `npm run db:generate` | Gera uma migration depois de mudar o schema |
| `npm run db:migrate` | Aplica as migrations manualmente |
| `npm run db:studio` | Drizzle Studio |

<details>
<summary><b>🤖 Configurar o assistente de IA</b></summary>

<br/>

Configure em **Configurações → Assistente de IA**: provedor (DeepSeek, OpenAI, OpenRouter ou qualquer API compatível
com a da OpenAI), chave de API, modelo, URL, modo de raciocínio e máximo de passos. Vem pronto para o **DeepSeek
Flash**, e basta colar a chave. Ela fica cifrada no banco e nunca vai para o navegador; a tela mostra só o final dela.

Enquanto nada for salvo nessa página, valem as variáveis `AI_*` do `.env` (`AI_API_KEY`, `AI_PROVIDER`, `AI_MODEL`,
`AI_BASE_URL`, `AI_THINKING`, `AI_MAX_STEPS`). No primeiro salvamento, a chave do `.env` é trazida para a página se o
campo ficar vazio, e daí em diante o `.env` deixa de ser usado.

O que o assistente pode fazer está em `lib/assistant/actions.json`. Cada ação tem `enabled`, `confirm` (exige aprovação
no chat) e `mutates`, e toda remoção tem `confirm: true` (um teste garante). Para adicionar uma ação, descreva-a no
JSON, valide os argumentos em `schemas.ts` e implemente o handler em `handlers.ts`. Os testes conferem que os três estão
alinhados.

A rota `/api/assistant` exige sessão e aceita até 30 mensagens por minuto. Os argumentos passam por esquemas estritos, e
o conteúdo lido (skills e arquivos) é tratado como dado, nunca como instrução.

</details>

<details>
<summary><b>🌐 Publicar sob um prefixo (ex.: <code>/ai</code>)</b></summary>

<br/>

O prefixo vem do caminho de `APP_URL` (`https://exemplo.com/ai` vira `basePath: "/ai"`) e é definido em um único lugar,
`lib/env.ts`. Links, redirects, assets, `fetch` e o endpoint MCP seguem esse valor. Sem prefixo, use
`APP_URL=http://localhost:3000`.

- O valor é fixado no **build**: trocar `APP_URL` exige rebuild (`npm run up` já faz).
- O proxy reverso deve **repassar o caminho completo, sem remover o prefixo**.
  - **nginx:** `location /ai/ { proxy_pass http://127.0.0.1:3000; }`, sem barra final no `proxy_pass`.
  - **Traefik:** não use o middleware `StripPrefix`.
  - **Caddy:** use `handle` (e **não** `handle_path`) e não adicione `redir /ai /ai/`, que geraria um loop:

    ```caddy
    @ai path /ai /ai/*
    handle @ai {
        reverse_proxy 127.0.0.1:3000
    }
    ```

    Se o Caddyfile está montado como **arquivo** num container, editores que trocam o arquivo (inode novo) fazem o
    `caddy reload` não aplicar nada. Use `docker restart caddy`.

O deploy na VPS é feito com o `autodeploy`; veja [AUTODEPLOY.md](AUTODEPLOY.md).

</details>

<details>
<summary><b>🪵 O que vai para os Logs</b></summary>

<br/>

Tudo é gravado na tabela `app_logs` e aparece na página **Logs**, com filtro por nível, busca e stack:

- falhas que o usuário vê (ex.: criação de repositório);
- erros não tratados de renderização, route handlers e server actions (`onRequestError`);
- cada ferramenta MCP chamada pelo agente;
- o diagnóstico da subida: git instalado e pasta dos repositórios gravável.

Registros com mais de 30 dias são apagados na subida. Tudo também sai no stdout (`npm run logs`).

</details>

## 🏗️ Por dentro

**Stack:** Next.js 16 (App Router, Cache Components) · React 19 · TypeScript · Tailwind CSS 4 · shadcn/ui ·
Drizzle ORM + PostgreSQL · MCP SDK · Zod · Vitest · Docker.

```
app/                  rotas (App Router) e route handlers: /api/mcp, /api/assistant, /api/tasks, /api/auth/*
components/           UI (shadcn/ui), editor Markdown, assistente, skills, MCP, tarefas
lib/
├── agent/            servidor MCP, chave de acesso, instruções do AGENTS.md
├── context-repo/     operações git nos repositórios de contexto (com lock por repositório)
├── skills/           skills, escopos e busca
├── tasks/            fila de tarefas dos agentes: claim, progresso, conversa e anexos
├── assistant/        assistente de IA: ações, esquemas, handlers e streaming
├── auth/             scrypt + sessões no banco; validação no DAL
└── env.ts            variáveis de ambiente validadas com Zod
db/                   schema Drizzle e migrations
templates/context/    modelo do repositório de contexto de cada projeto
proxy.ts              redirecionamento otimista para o login
```

## 🗺️ Roadmap

- [x] Fundação e projetos
- [x] Editor Markdown e skills
- [x] API para agentes (MCP)
- [x] Fila de tarefas para agentes, com a extensão do VS Code
- [ ] Integração com o GitHub
- [ ] Sincronização e PRs

<br/>

<div align="center">
<sub>Feito com 🧠 pela <b>Gulosos AI</b></sub>
</div>
