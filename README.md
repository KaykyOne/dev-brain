# Agent Tasks

Fila de tarefas para **Claude Code** e **Codex** dentro do VS Code. Você cadastra uma tarefa, escolhe a branch (uma existente ou uma nova) e o agente executa em segundo plano. Quando termina, você recebe uma notificação.

## Como usar

1. Abra o ícone **Agent Tasks** na barra lateral e clique em **+** (ou rode `Agent Tasks: Nova tarefa`).
2. Preencha o título e a descrição, escolha o agente e a branch:
   - **Nova branch**: digite um nome, ou deixe o campo vazio para a IA sugerir um nome descritivo ao terminar (ex.: `feat/paginacao-pedidos`). A branch nasce a partir da base que você escolher.
   - **Branch existente**: escolha uma branch local ou remota. Para uma remota, a extensão cria a branch local rastreando ela.
3. **Adicionar à fila**. As tarefas rodam uma de cada vez (ajuste em `agentTasks.maxParallel`).
4. Ao terminar, aparece uma notificação com o resumo e os botões **Ver alterações**, **Ver log** e **Abrir worktree**.

Cada tarefa roda, por padrão, num **git worktree isolado**, então seu checkout atual fica intocado e você pode continuar trabalhando. Exceção: se a branch escolhida já está aberta em algum lugar (por exemplo, é a sua branch atual), a tarefa roda lá mesmo.

Ao terminar, as alterações que ficaram pendentes são commitadas na branch da tarefa (`agentTasks.autoCommit`). A extensão nunca faz push.

## Interface

A lista lateral e o formulário usam o mesmo visual do DevBrain: tokens do shadcn/ui (neutral), fonte Geist e ícones lucide. O tema claro ou escuro acompanha o tema do VS Code.

## Ações na lista

As ações aparecem ao passar o mouse sobre cada card. Clicar no card abre o log.

| Status | Ações |
| --- | --- |
| Na fila | subir/descer, cancelar, excluir |
| Executando | ver log (atualiza ao vivo), ver alterações, cancelar |
| Concluída/Falha | ver alterações, ver log, abrir worktree, rodar de novo, excluir (opcionalmente removendo o worktree) |

## Configurações principais

| Configuração | Padrão | Descrição |
| --- | --- | --- |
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
npm run package   # gera agent-tasks.vsix
code --install-extension agent-tasks.vsix
```
