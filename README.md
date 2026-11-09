# Agent Tasks

Fila de tarefas para **Claude Code** e **Codex** dentro do VS Code. Você cadastra uma tarefa, escolhe a branch (uma existente ou uma nova) e o agente executa em segundo plano. Quando termina, você recebe uma notificação.

## Como usar

1. Abra o ícone **Agent Tasks** na barra lateral e clique em **+** (ou rode `Agent Tasks: Nova tarefa`).
2. Preencha o título e a descrição, escolha o agente e a branch:
   - **Nova branch**: digite um nome, ou deixe o campo vazio para a IA sugerir um nome descritivo ao terminar (ex.: `feat/paginacao-pedidos`). A branch nasce a partir da base que você escolher.
   - **Branch existente**: escolha uma branch local ou remota. Para uma remota, a extensão cria a branch local rastreando ela.
3. **Adicionar à fila**. As tarefas rodam uma de cada vez (ajuste em `agentTasks.maxParallel`).
4. Ao terminar, aparece uma notificação com o resumo e os botões **Abrir conversa**, **Ver alterações** e **Ver log**.

Cada tarefa roda, por padrão, num **git worktree isolado**, então seu checkout atual fica intocado e você pode continuar trabalhando. Exceção: se a branch escolhida já está aberta em algum lugar (por exemplo, é a sua branch atual), a tarefa roda lá mesmo.

Ao terminar, as alterações que ficaram pendentes são commitadas na branch da tarefa (`agentTasks.autoCommit`). A extensão nunca faz push.

## Modelos, planejamento e conversa

No formulário, escolha o **modelo de planejamento** (também usado por **Refinar com IA**) e o **modelo de execução**.
Os dois usam a CLI do agente selecionado: Claude Code ou Codex. Os campos aceitam aliases ou IDs reconhecidos pela
CLI; vazio usa o padrão dela. As sugestões do Codex incluem o modelo configurado em `~/.codex/config.toml`.

**Refinar com IA** reescreve as instruções antes de criar a tarefa, consultando o código com ferramentas de leitura.
Você pode revisar o texto, editar e desfazer. **Planejar antes de executar** gera um plano e, em seguida, passa esse
plano ao modelo de execução automaticamente. Não há pausa para aprovação entre essas duas fases.

Depois da execução, clique no card ou em **Abrir conversa** para ver pedido, plano e respostas. Envie ajustes na
mesma conversa, opcionalmente escolhendo outro modelo do mesmo agente. A extensão retoma o ID da sessão anterior,
com o contexto salvo pela CLI, no mesmo diretório e branch. No DevBrain, a continuação fica na fila para a máquina
que executou a tarefa; ela precisa estar com o projeto original aberto. Se a pasta, branch ou sessão foi removida,
use **Rodar de novo**, que inicia outra conversa. Sessões antigas sem ID salvo não podem ser retomadas.

## Corrigir uma tarefa com erro ou cancelada

Use **Editar tarefa** no card, na conversa ou na notificação de falha. Você pode corrigir título, instruções,
agente e modelos. A branch, os anexos e o diagnóstico da tentativa anterior são mantidos. Salvar mantém a tarefa
parada; **Rodar de novo** inicia uma nova sessão com as alterações. Durante uma execução, interrompa e aguarde o
cancelamento concluir antes de editar.

Se uma CLI falhar, a conversa mostra seu diagnóstico e o código de saída, com orientação quando a causa é
reconhecida (autenticação, modelo ou limite). O log completo continua disponível em **Ver log**.

## Vários repositórios num projeto (pasta pai)

Abra o VS Code na pasta que contém os repositórios (ex.: `loja/` com `front/`, `back/`, `admin/`...). A extensão
encontra os repositórios até 2 níveis abaixo e trata a pasta como um workspace só:

- a tarefa usa **a mesma branch em todos os repositórios**, cada um partindo da sua própria branch base;
- o agente roda na pasta pai e enxerga todos os repositórios (os arquivos soltos da pasta, como `AGENTS.md`, vão junto);
- no fim, cada repositório alterado ganha o seu commit. Nos que o agente **não** alterou, a branch criada é removida;
- "Ver alterações" mostra o diff separado por repositório.

No DevBrain, a pasta pai corresponde a **um projeto**: o slug vem do `AGENTS.md` da pasta pai ou, se ela não tiver,
dos repositórios dentro dela (quando todos indicam o mesmo projeto).

## Anexos

Dá para anexar imagens e arquivos às instruções: arraste para a área de anexos, **cole um print com Ctrl+V** no campo de
instruções ou escolha do computador (até 10 arquivos, 10 MB cada). Os anexos ficam fora do repositório (não entram no
commit) e são passados ao agente: o Claude Code recebe acesso à pasta e o Codex recebe as imagens com `--image`.

## Integração com o DevBrain

Com o DevBrain conectado, as tarefas ficam guardadas no servidor:

- você cadastra pela extensão **ou pela página Tarefas do painel** (com anexos);
- esta janela pega a próxima tarefa da fila dos projetos abertos, executa e reporta o progresso, o log e o resultado;
- o painel mostra tudo ao vivo, deixa cancelar, reordenar e rodar de novo, e avisa no sino quando termina;
- duas máquinas nunca pegam a mesma tarefa, e tarefas da mesma branch não rodam ao mesmo tempo.

**Conectar:** rode `Agent Tasks: Conectar ao DevBrain`. A URL e a chave de acesso são preenchidas a partir do MCP do
DevBrain já configurado no Claude Code (`~/.claude.json`). Também dá para colar a chave gerada em `/mcp` no painel. A
chave fica no cofre de segredos do VS Code.

**Projeto:** a extensão descobre o projeto pelo `AGENTS.md` (ou `CLAUDE.md`) do repositório, no trecho
`Projeto no DevBrain: \`slug\`` que o próprio DevBrain gera. Sem ele, use `Agent Tasks: Associar repositório a um projeto do DevBrain`.

Sem DevBrain configurado, a fila funciona só localmente, como antes.

## Concluídas, filtros e conversa

Nada é apagado sozinho: as tarefas concluídas ficam na lista, com o chat acessível (clique no card ou no ícone de
conversa). Os filtros **Pendentes**, **Ativas** e **Concluídas** (inclui falhas e canceladas) só escondem o resto;
clicar no filtro ativo mostra tudo de novo. No chat, **Enter envia** e **Shift+Enter** quebra a linha.

## Testar a branch no seu checkout e liberar espaço

Cada tarefa roda numa cópia isolada (worktree), que pode ocupar bastante espaço (`node_modules` etc.). Nos cards e no
chat de uma tarefa terminada nesta máquina:

- **Trazer a branch para o meu checkout**: abre a branch da tarefa no repositório original (em cada repositório, no
  caso de pasta pai) para você testar. Como uma branch não pode estar aberta em dois lugares, a cópia da tarefa é
  apagada antes (os commits ficam na branch). O seu checkout precisa estar sem alterações pendentes.
- **Apagar a cópia e manter só a branch**: remove as pastas da tarefa e deixa a branch e os commits no repositório.
  Mostra o espaço que vai liberar. Com alterações não commitadas na cópia, pede confirmação antes de descartá-las.

Em qualquer um dos casos a conversa continua funcionando: ao enviar uma mensagem, a extensão recria a cópia a partir da
branch (ou usa o seu checkout, se a branch estiver nele) e retoma a mesma sessão do agente. Só pastas criadas pela
extensão são apagadas; worktrees seus nunca são tocados.

## Interface

A lista lateral e o formulário usam o mesmo visual do DevBrain: tokens do shadcn/ui (neutral), fonte Geist e ícones lucide. O tema claro ou escuro acompanha o tema do VS Code.

## Ações na lista

As ações aparecem ao passar o mouse sobre cada card. Clicar no card abre a conversa da tarefa.

| Status | Ações |
| --- | --- |
| Na fila | subir/descer, cancelar, excluir |
| Executando | ver log (atualiza ao vivo), ver alterações, cancelar |
| Concluída/Falha | ver alterações, ver log, abrir worktree, rodar de novo, excluir (opcionalmente removendo o worktree) |

## Configurações principais

| Configuração | Padrão | Descrição |
| --- | --- | --- |
| `agentTasks.devbrain.url` | vazio | URL do DevBrain (vazio: fila local) |
| `agentTasks.devbrain.pollSeconds` | `5` | Intervalo de sincronização com o DevBrain |
| `agentTasks.runnerName` | hostname | Nome desta máquina no DevBrain |
| `agentTasks.planFirst` | `false` | Planejar antes de executar por padrão |
| `agentTasks.claude.planModel` / `claude.execModel` | `opus` / vazio | Modelos para planejar/refinar e executar |
| `agentTasks.codex.planModel` / `codex.execModel` | vazio | Modelos para planejar/refinar e executar |
| `agentTasks.claude.models` / `codex.models` | aliases / `[]` | Sugestões editáveis nos formulários |
| `agentTasks.defaultAgent` | `claude` | Agente pré-selecionado |
| `agentTasks.maxParallel` | `1` | Tarefas simultâneas |
| `agentTasks.useWorktree` | `true` | Worktree isolado por tarefa |
| `agentTasks.worktreeSetupCommand` | vazio | Ex.: `npm ci`, roda antes do agente num worktree novo |
| `agentTasks.claude.permissionMode` | `auto` | `--permission-mode` do Claude Code |
| `agentTasks.codex.sandbox` | `workspace-write` | Sandbox do `codex exec` |
| `agentTasks.claude.extraArgs` / `codex.extraArgs` | `[]` | Ex.: `["--model", "opus"]` |
| `agentTasks.promptPreamble` | vazio | Texto adicionado no início de todo prompt |
| `agentTasks.systemNotification` | `true` | Notificação do sistema operacional, além da do VS Code |

Os worktrees ficam no armazenamento global da extensão. Use **Abrir worktree** para abrir um deles numa nova janela.

## Requisitos

- `git`, mais o `claude` (Claude Code) e/ou o `codex` (Codex CLI) instalados e autenticados.
- Se o VS Code não enxergar os executáveis no PATH (comum com nvm/fnm), a extensão roda o comando pelo seu shell de login. Também dá para informar o caminho completo em `agentTasks.claude.command` e `agentTasks.codex.command`.

## Desenvolvimento

```bash
npm install
npm run compile
npm test          # CLIs simuladas, sem chamadas pagas
npm run package   # gera agent-tasks.vsix
code --install-extension agent-tasks.vsix
```
