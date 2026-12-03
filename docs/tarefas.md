# Tarefas para agentes

O DevBrain guarda a **fila de tarefas** dos seus agentes de código. Há dois executores:

| Executor | Onde roda | Aba do painel | Documentação |
|---|---|---|---|
| Extensão **Agent Tasks** | na sua máquina, no VS Code | **Tarefas** | esta página |
| Executor Docker | na VPS | **Agentes** | [agentes-vps.md](agentes-vps.md) |

As duas filas usam a mesma tabela (`agent_tasks.destination`), e um executor nunca pega tarefa da fila do outro.

## Agent Tasks no VS Code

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

### Como usar

1. Faça o deploy normalmente. As migrations rodam na subida.
2. Instale a extensão (o README dela tem o passo a passo) e rode **Agent Tasks: Conectar ao DevBrain**. A URL e a chave
   vêm preenchidas do MCP que você já configurou.
3. Abra no VS Code a pasta de um projeto cujo `AGENTS.md` tenha o trecho `Projeto no DevBrain: ...`. Cadastre tarefas
   pela extensão ou pela página **Tarefas**.

A página **Tarefas** tem:

- os filtros **Pendentes**, **Ativas** e **Concluídas**;
- o formulário de nova tarefa: projeto, agente, modelos, "planejar antes", branch e anexos (arraste, cole um print ou
  escolha um arquivo);
- o detalhe de cada tarefa, com a conversa, o log ao vivo e as ações de cancelar, reordenar, editar, rodar de novo e
  excluir.

O detalhe também mostra os **repositórios alterados pela IA** e a branch de cada um. A extensão envia
`changedRepositories: [{ path, branch? }]` no progresso e no resultado, com caminhos relativos ao workspace. O registro
acumula os repositórios de todas as continuações. Para tarefas de executores antigos, o painel avisa que a informação
não foi enviada, em vez de mostrar que nenhum repositório mudou.

### Garantias do servidor

- O *claim* é atômico (`FOR UPDATE SKIP LOCKED`): duas máquinas nunca pegam a mesma tarefa.
- Duas tarefas da mesma branch no mesmo projeto não rodam ao mesmo tempo.
- Uma continuação de conversa vai só para a **máquina que executou a tarefa**, porque é lá que estão a sessão do agente,
  a branch e o código.
- **Trocar de executor** no meio da tarefa (por exemplo, do Claude para o Codex quando o limite acaba) abre uma sessão
  nova no outro agente, na mesma branch. A sessão nova pode levar o contexto: a máquina que executa monta o resumo do
  que foi feito.
- Sem sinal de vida por **2 minutos**, a tarefa em execução vira falha, e você recebe um aviso no sino.
- Anexos: até 10 arquivos, 10 MB cada e 25 MB por tarefa, guardados no PostgreSQL. Só imagens raster abrem inline. Os
  outros arquivos sempre são baixados.

### Atividade e duração

O chat separa as etapas: preparação, espera por repositórios, configuração, planejamento, execução, finalização e
sincronização. Ele mostra os comandos e ferramentas recentes, a última atividade e o tempo de cada etapa. O log bruto
fica recolhido.

As consultas de modelos e de limites de uso só começam quando você abre o formulário ou o menu de limites. Abrir a fila
ou o chat não inicia essas CLIs em paralelo com a tarefa.

## Pull requests

Ao concluir, o agente prepara título e descrição de um PR para cada repositório alterado, seguindo as skills e os
templates do projeto. Para publicar, clique em **Gerar PRs** no VS Code ou no painel, ou peça ao MCP
(`request_task_pull_requests`).

- **Conta:** na extensão, **Agent Tasks: Escolher conta GitHub do projeto** escolhe uma conta autenticada no `gh`. A
  escolha fica no estado local do VS Code, por projeto e host, e o MCP não pode alterá-la. Os subprocessos usam essa
  credencial sem `gh auth switch`, sem trocar o origin e sem mexer na configuração global do Git.
- **Push:** quem publica é a extensão da máquina original. Se a branch não existir no origin ou tiver commits locais não
  enviados, a extensão pede confirmação antes do push. O push nunca usa force. O PR é aberto com `--head` explícito para
  impedir push implícito do `gh`.
- **Destino:** para cada PR novo, a extensão pede a branch de destino e lista só as que existem no GitHub.
- **Falhas:** cada repositório tem o próprio resultado. Uma falha preserva os PRs já criados. Ao repetir, a extensão
  consulta os PRs abertos antes de criar outro e atualiza o texto de um PR existente quando necessário. Se a branch
  mudou depois que o texto foi preparado, a publicação fica bloqueada até o agente preparar uma versão atualizada.
- **Cancelamento:** pedidos feitos com a extensão fechada aguardam na máquina original e podem ser cancelados no painel.
  O cancelamento não apaga PRs já publicados.

O servidor nunca executa o GitHub CLI nem publica código para o VS Code. Na VPS, quem publica é o worker, depois da sua
confirmação.

## API

Autenticação: a **chave de acesso do MCP** (`Authorization: Bearer dvb_...`), usada pela extensão, ou o cookie de
sessão do painel. Com cookie, as escritas só valem a partir da mesma origem.

| Rota | O que faz |
|---|---|
| `GET /api/tasks?projects=a,b` | Lista as tarefas, filtradas pelos slugs |
| `POST /api/tasks` | Cadastra uma tarefa (`multipart/form-data` com anexos em `attachments`, ou JSON com `data` em base64) |
| `DELETE /api/tasks?projects=a,b` | Remove as concluídas e canceladas |
| `GET /api/tasks/projects` | Projetos da conta, para a extensão validar a conexão |
| `POST /api/tasks/claim` | Reivindica a próxima tarefa dos projetos abertos na máquina |
| `GET /api/tasks/:id` | Detalhe, com log, plano e conversa |
| `PATCH /api/tasks/:id` | Progresso do executor: sinal de vida, log, plano, sessão e resultado |
| `POST /api/tasks/:id` | Comandos do usuário: `cancel`, `retry`, `up` e `down` |
| `PUT /api/tasks/:id` | Edita uma tarefa com erro ou cancelada, sem colocá-la na fila |
| `DELETE /api/tasks/:id` | Exclui a tarefa, a menos que esteja em execução |
| `POST /api/tasks/:id/messages` | Continua a conversa: a tarefa volta à fila na máquina que a executou. Com `agent`, troca o executor (sessão nova). Com `loadContext`, leva o contexto. |
| `GET /api/tasks/:id/attachments/:attachmentId` | Baixa um anexo |

Tabelas: `agent_tasks`, `agent_task_attachments` e `agent_task_messages`.
