# Executor de agentes na VPS

O executor roda o **Claude Code** e o **Codex** no seu servidor, um de cada vez, em containers descartáveis. Você
cadastra a tarefa na aba **Agentes** e acompanha a atividade ao vivo. Quando a tarefa termina, você revisa o diff e
decide se publica o PR.

O executor foi feito para rodar um agente **sem confiar nele**. O agente não tem terminal, não vê credenciais do GitHub
e não acessa a internet fora dos provedores de IA. Ele lê e edita arquivos pelo MCP, e o worker faz os commits.

## Componentes

```mermaid
flowchart LR
    subgraph Host["VPS (Docker Engine 28+)"]
        W["worker<br/>runner.mjs"]
        E["egress<br/>:8888 allowlist"]
        subgraph Sandbox["rede devbrain-agents-sandbox (internal)"]
            J["container do agente<br/>read-only · cap-drop ALL"]
        end
        V[("volume da tarefa<br/>devbrain-agents-task-&lt;id&gt;")]
        G[("devbrain-agents-github-state<br/>perfis gh e caches")]
        H[("devbrain-agents-&lt;agente&gt;-home<br/>sessão do CLI")]
    end
    D["DevBrain<br/>/api/agents/worker"]
    P["api.openai.com<br/>api.anthropic.com<br/>..."]

    W -- "poll / progress / taskContext" --> D
    W -- "docker run" --> J
    J -- "CONNECT" --> E --> P
    J -- "MCP stdio → socket" --> W
    J --- V
    J --- H
    W --- G
```

| Serviço | Imagem | Papel |
|---|---|---|
| `worker` | `vps-agents/Dockerfile`, target `worker` | consulta o DevBrain, prepara checkouts, cria os containers e fala com o GitHub |
| `egress` | `node:24-alpine` | proxy HTTP CONNECT que só deixa passar os hosts dos provedores (`vps-agents/egress.mjs`) |
| `cli` | target `cli` | imagem `devbrain-agents-cli:local` com as versões fixadas do Codex e do Claude Code. Só é construída, não sobe. |

## Instalação

1. **No app**, configure no `.env`:

   ```bash
   VPS_AGENT_WORKER_TOKEN=$(openssl rand -hex 32)   # o mesmo valor vai para o worker
   ADMIN_EMAIL=voce@exemplo.com                       # conta atendida pelo executor
   ```

   As migrations rodam na subida do app.

2. **Na VPS**, no diretório da release ativa, use o mesmo `.env` ou exporte:

   ```bash
   VPS_AGENT_URL=https://seu-dominio/ai   # URL completa do DevBrain, com o prefixo
   VPS_AGENT_WORKER_TOKEN=...             # o mesmo do app
   ```

3. **Construa e suba:**

   ```bash
   docker compose -f docker-compose.agents.yml build cli worker
   docker compose -f docker-compose.agents.yml up -d
   ```

   Os atalhos `npm run agents:build` e `npm run agents:up` fazem o mesmo.

4. **Conecte os CLIs** em **Agentes → Conexões → Conectar**.
   - **Codex:** copie o código temporário e autorize no site da OpenAI. O login por código precisa estar habilitado na
     conta ou no workspace.
   - **Claude Code:** abra o link da Anthropic e, se aparecer um código, cole-o no prompt de login do painel.

   Cada sessão fica no volume `devbrain-agents-<agente>-home`.

5. **Conecte o GitHub** em **Configurações → GitHub**. Cada perfil faz login com `gh auth login --web` (device code)
   dentro do worker. O token fica no volume `devbrain-agents-github-state` e nunca chega ao agente.

### Variáveis

| Variável | Onde | Padrão | Uso |
|---|---|---|---|
| `VPS_AGENT_WORKER_TOKEN` | app e worker | — | autentica o worker (mínimo de 32 caracteres) |
| `VPS_AGENT_URL` | worker | `APP_URL` | base do DevBrain. Exige HTTPS, exceto em `localhost`. |
| `VPS_AGENT_CPUS` | worker | `1` | CPUs por container de agente |
| `VPS_AGENT_RAM` | worker | `2g` | memória por container, sem swap extra |
| `VPS_AGENT_TIMEOUT_SECONDS` | worker | `1800` | tempo máximo de uma execução (de 60 a 7200) |
| `VPS_AGENT_PROJECTS` | app e worker | — | modo legado: slugs com checkout manual |
| `VPS_AGENT_WORKSPACES_DIR` | worker | `/srv/devbrain-checkouts` | modo legado: pasta dos checkouts manuais |

## Espaço de trabalho do projeto

Em **Projetos → Configurações → Gerenciar espaço de trabalho dos agentes**:

- **Repositórios:** adicione quantos o projeto precisar, cada um com perfil do GitHub, branch base e nome de pasta.
- **Arquivos compartilhados:** crie, edite, envie ou baixe arquivos como `AGENTS.md` e `docs/`. Eles entram na raiz de
  toda tarefa nova.
- **Instruções da IA na VPS:** texto de até 8.000 caracteres enviado em toda execução. O padrão pede para implementar,
  revisar o diff por leitura e deixar testes e build para o usuário.

Cada tarefa começa numa cópia isolada do projeto inteiro:

```text
/workspace/eagle/
├── AGENTS.md          # arquivo compartilhado
├── docs/guia.md       # arquivo compartilhado
├── eagle-api/         # repositório, branch devbrain/<id> ou nome escolhido
└── eagle-web/
```

Em **Agentes → Nova tarefa**, você escolhe o projeto inteiro ou um repositório alvo. Arquivos compartilhados editados no
painel valem para as próximas tarefas. Se o agente editar um desses arquivos, a alteração fica só na cópia da tarefa.

Em **Projetos → Explorador**, as pastas Git e os arquivos compartilhados abrem em modo somente leitura.

## Ciclo de uma tarefa

```mermaid
sequenceDiagram
    actor U as Você
    participant D as DevBrain
    participant W as worker
    participant A as container do agente

    U->>D: Agentes → Nova tarefa
    W->>D: poll (anuncia agentes, projetos e recursos)
    D-->>W: tarefa + espaço de trabalho
    W->>W: fetch com o perfil do GitHub e cópia para o volume da tarefa
    W->>A: docker run (sessão nova ou --resume)
    loop execução
        A->>W: MCP: workspace_read / edit / review...
        W->>D: taskContext (ferramentas do DevBrain)
        A->>W: workspace_commit
        W->>D: progress (atividade, log e uso)
    end
    W->>D: resultado, repositórios alterados e sessão
    D-->>U: 🔔 notificação
    U->>D: revisa o diff e clica em Gerar PR
    W->>A: retoma a sessão para escrever o texto do PR
    U->>D: Confirmar push e abrir PR
    W->>W: push sem force e gh pr create com o perfil do vínculo
```

- **Conversa:** abra uma tarefa encerrada e mande outra mensagem. O agente retoma a **mesma sessão nativa** no mesmo
  checkout. Também é possível trocar o modelo ou abrir uma sessão compactada.
- **Branch:** o padrão é `devbrain/<id>`. O agente pode escolher um nome melhor com `workspace_set_branch`.
- **Diff:** a tela da tarefa mostra os repositórios alterados e o diff de cada arquivo. O worker gera o diff a partir
  do volume da tarefa.
- **PR:** **Gerar PR** retoma a sessão em modo somente leitura para escrever título e descrição. **Confirmar push e
  abrir PR** publica exatamente a revisão exibida. Se a branch mudou depois, a publicação é recusada.

## Ferramentas do agente

O agente recebe um único servidor MCP, `devbrain`, por stdio (`context-stdio.mjs`). As chamadas passam por um socket
Unix até o worker. O worker atende as ferramentas de arquivo localmente e repassa as demais ao DevBrain.

| Ferramenta | Faz |
|---|---|
| `workspace_list` · `workspace_read` · `workspace_search` | navega, lê e busca texto literal no checkout |
| `workspace_create` · `workspace_edit` · `workspace_remove` | cria, substitui um trecho exato e remove arquivos de até 256 KiB |
| `workspace_review` | mostra os arquivos alterados e o diff local |
| `workspace_commit` | o worker faz o commit das alterações de um repositório |
| `workspace_set_branch` | escolhe o nome da branch da tarefa |
| ferramentas do DevBrain | `read_context_file`, `list_skills`, `get_skill`, `write_context_file`... (veja [mcp.md](mcp.md)) |

Symlinks, caminhos com `..` e as pastas `.git`, `.codex`, `.claude`, `.agents`, `.next`, `node_modules` e `vendor`
ficam fora do alcance. O Codex roda com `--sandbox read-only` e sem shell, web,
plugins nem subagentes. O Claude Code roda com `--tools ""`, `--strict-mcp-config` e sem slash commands. Os dois
ignoram a configuração do usuário.

## Isolamento

| Camada | Medida |
|---|---|
| Container do agente | `--read-only`, `--cap-drop=ALL`, `no-new-privileges`, `--pids-limit=256`, CPU e memória limitadas, `/tmp` em tmpfs de 256 MB, sem logs do Docker |
| Rede | rede `internal` sem gateway. DNS apontado para `127.0.0.1`. A única saída é o `egress`. |
| Saída | allowlist de `host:443` da OpenAI e da Anthropic. Qualquer outro destino recebe `403`. |
| Código | o código-fonte é montado só para leitura. O agente escreve apenas no volume da própria tarefa. |
| Credenciais | os tokens do `gh` ficam no worker. O agente recebe caches Git em modo somente leitura. |
| Preparação | `clone --no-local --no-recurse-submodules`, `core.hooksPath=/dev/null`, sem remoto. Etapas sem rede rodam com `--network none`. |
| Worker | `read_only`, `cap_drop: ALL`, sem dependências npm. O acesso ao `docker.sock` é o ponto de confiança, então mantenha o host restrito. |
| API | `POST /api/agents/worker` aceita só o token do worker, com comparação em tempo constante, e atende apenas a conta `ADMIN_EMAIL`. |

## Operação

```bash
# atualizar o worker depois de um deploy (aguarde as tarefas em andamento)
docker compose -f docker-compose.agents.yml up -d --build --no-deps worker

# logs
docker compose -f docker-compose.agents.yml logs -f worker

# containers de agente em execução
docker ps --filter label=devbrain.agents.job=true
```

O worker anuncia no `poll` os recursos que suporta (`workspace`, `nativeSessions`, `taskDiff`, `namedBranches`...).
Por isso, um app novo continua funcionando com um worker antigo: recursos não anunciados ficam indisponíveis no
painel. O worker é considerado offline depois de 30 s sem `poll`.

Volumes que guardam estado (faça backup se importarem):

- `devbrain-agents-github-state`: perfis do GitHub e caches dos repositórios
- `devbrain-agents-codex-home` e `devbrain-agents-claude-home`: sessões dos CLIs
- `devbrain-agents-task-<id>`: checkout e sessão de cada tarefa. Remova os de tarefas que não vai mais continuar.

### Problemas comuns

| Sintoma | Causa provável |
|---|---|
| Painel mostra o executor offline | `VPS_AGENT_URL` errado (sem o prefixo, ou HTTP fora de `localhost`) ou tokens diferentes entre o app e o worker |
| "O executor não conseguiu conectar o MCP do DevBrain" | projeto desativado no DevBrain ou worker desatualizado |
| Login do Codex não mostra código | o login por device code está desabilitado na conta ou no workspace da OpenAI |
| Tarefa falha ao preparar repositórios | perfil do GitHub sem acesso ao repositório ou branch base inexistente |
