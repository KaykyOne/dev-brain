# Servidor MCP

Um único servidor, `devbrain`, atende todos os projetos da conta via **Streamable HTTP** em `<APP_URL>/api/mcp`.

## Instalação

Em **MCP → Instalação**, gere a chave de acesso e copie o comando já preenchido:

```bash
# Claude Code
claude mcp add --transport http --scope user devbrain https://seu-app/api/mcp \
  --header "Authorization: Bearer <SUA_CHAVE>"

# Codex
export DEVBRAIN_TOKEN="<SUA_CHAVE>"
codex mcp add devbrain --url https://seu-app/api/mcp --bearer-token-env-var DEVBRAIN_TOKEN
```

Depois, cole no projeto de código o `AGENTS.md` gerado em **MCP → AGENTS.md** (ele também está em `raiz/AGENTS.md` no
repositório de contexto). Esse arquivo informa ao agente o slug do projeto e torna o MCP **obrigatório**. O agente lê o
índice e as skills antes de qualquer task, lista o que leu, registra o que aprender e para se o MCP falhar.

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `list_projects` | Lista os projetos da conta, com o slug e o estado (ativo ou não) |
| `create_project` | Cria um projeto e o repositório de contexto no padrão do hub, já ativo |
| `get_project` | Metadados do projeto e estado do repositório |
| `list_context_files` | Arquivos versionados, com filtro por pasta |
| `read_context_file` | Lê um arquivo (`README.md`, `00-base.md`, `skills/...`) |
| `write_context_file` | Grava um arquivo e faz **um commit local** só com ele |
| `repo_log` | Últimos commits do repositório |
| `list_skills` · `get_skill` | Skills que valem para o projeto. O escopo mais específico vence. |
| `propose_change` · `get_change` | Propõe uma alteração para revisão humana e consulta o estado dela |
| `create_task` | Cadastra uma tarefa na fila de agentes, só quando o usuário pede |
| `list_tasks` · `get_task` | Lista as tarefas do projeto e mostra status, plano, resumo e conversa |
| `update_task` | Edita uma tarefa com falha ou cancelada e mantém os campos omitidos |
| `task_command` | `cancel`, `retry`, `up` ou `down` |
| `send_task_message` | Continua a tarefa. No VS Code, também pode trocar de agente e levar o contexto. |
| `request_task_pull_requests` | Pede os PRs da tarefa. A publicação sempre depende de confirmação humana. |

Todas, exceto `list_projects` e `create_project`, recebem `project` (o slug).

## Regras do servidor

- Só projetos **ativos** respondem. Num projeto desativado, a ferramenta devolve um erro que orienta o agente a pedir a
  reativação, e o dono recebe uma notificação.
- Conteúdo com cara de segredo é recusado (veja [seguranca.md](seguranca.md#conteúdo)).
- Nunca há push do contexto: o repositório é local.
- Cada chamada fica em **Logs** e conta para as métricas de uso do MCP.

## Destino VPS

Dentro do executor da VPS, o mesmo servidor é criado com `destination = "vps"`. As ferramentas de tarefa passam a
operar na fila da VPS, e o worker acrescenta as ferramentas `workspace_*` de arquivo. Veja
[agentes-vps.md](agentes-vps.md#ferramentas-do-agente).
