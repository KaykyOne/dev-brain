<div align="center">

# 🤖 Agent Tasks

### Uma fila de tarefas para o Claude Code e o Codex, direto no VS Code.

Cadastre a tarefa, escolha a branch e vá fazer outra coisa. O agente executa numa **cópia isolada**, commita e avisa
quando termina. Depois, você **continua a conversa** de onde ele parou, com o contexto intacto.

![VS Code](https://img.shields.io/badge/VS%20Code-%E2%89%A51.90-007acc?logo=visualstudiocode&logoColor=white)
![Claude Code](https://img.shields.io/badge/Claude%20Code-suportado-d97757)
![Codex](https://img.shields.io/badge/Codex-suportado-10a37f)
![DevBrain](https://img.shields.io/badge/DevBrain-integrado-7c3aed)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)
![Licença](https://img.shields.io/badge/licen%C3%A7a-MIT-green)

[Como funciona](#-como-funciona) ·
[Em 3 passos](#-em-3-passos) ·
[Recursos](#-recursos) ·
[DevBrain](#-integração-com-o-devbrain) ·
[Configurações](#-configurações) ·
[Problemas comuns](#-problemas-comuns)

<br/>

<img src="docs/screenshots/sidebar.png" alt="Fila de tarefas na barra lateral do VS Code" width="300" />

</div>

---

## 🧠 Por que existe

Pedir uma tarefa a um agente de código costuma significar ficar olhando o terminal, ou bagunçar o seu checkout enquanto
ele trabalha. O **Agent Tasks** resolve isso:

- cada tarefa vira um item numa **fila**, e o agente executa uma de cada vez (ou quantas você permitir);
- cada execução acontece numa **branch própria**, numa cópia isolada (`git worktree`) do repositório, então o seu
  checkout continua intocado e você pode seguir trabalhando;
- no fim, o trabalho é **commitado na branch**, você recebe uma **notificação** com o resumo, e a **conversa fica
  guardada** para você pedir ajustes depois, sem perder o contexto;
- com o [DevBrain](#-integração-com-o-devbrain) conectado, as tarefas ficam num servidor: dá para cadastrar pelo
  navegador (inclusive do celular) e a extensão executa assim que estiver com o projeto aberto.

> **A extensão nunca faz push nem abre PR.** O prompt também instrui o agente a não fazer. O que sai da sua máquina é só
> o que as próprias CLIs (Claude Code e Codex) e o DevBrain que você configurou enviam.

## 🔁 Como funciona

```mermaid
flowchart LR
    subgraph Voce["Você"]
        VS["🧩 VS Code<br/>Agent Tasks"]
        Web["🖥️ Painel do DevBrain<br/>(opcional)"]
    end

    Fila[("📋 Fila de tarefas<br/>local ou no DevBrain")]

    subgraph Maquina["Sua máquina"]
        WT["🌿 Worktree isolado<br/>branch própria"]
        Agente["🤖 Claude Code / Codex"]
    end

    VS -- "cadastra" --> Fila
    Web -- "cadastra" --> Fila
    Fila -- "próxima da fila" --> Agente
    Agente -- "lê e altera" --> WT
    WT -- "commit na branch" --> Aviso["🔔 Notificação + resumo"]
    Aviso -- "continuar a conversa" --> Agente
```

O ciclo de uma tarefa, passo a passo, com o DevBrain conectado:

```mermaid
sequenceDiagram
    actor U as Você
    participant D as DevBrain
    participant E as Extensão (VS Code)
    participant A as Claude Code / Codex

    U->>D: cadastra a tarefa (com anexos)
    E->>D: pega a próxima da fila (atômico)
    D-->>E: tarefa
    opt Planejar antes
        E->>A: planeja (modelo forte, só leitura)
    end
    E->>A: executa (modelo barato) na branch
    loop a cada 10 s
        E->>D: sinal de vida + log
    end
    E->>E: traz a branch para o seu checkout
    E->>D: resultado, resumo e sessão
    D-->>U: 🔔 sino do painel
    E-->>U: 🔔 notificação do VS Code
    U->>D: "agora adicione testes"
    E->>A: retoma a mesma sessão
```

E os estados pelos quais uma tarefa passa:

```mermaid
stateDiagram-v2
    [*] --> Pendente: cadastrar
    Pendente --> Ativa: a extensão pega
    Ativa --> Concluída: sucesso
    Ativa --> Falha: erro da CLI
    Pendente --> Cancelada: cancelar
    Ativa --> Cancelada: interromper
    Concluída --> Pendente: continuar a conversa
    Falha --> Pendente: continuar ou trocar de executor
    Cancelada --> Pendente: rodar de novo
```

## 🚀 Em 3 passos

**1. Instale a extensão.** Gere o pacote e instale:

```bash
npm install && npm run package
code --install-extension agent-tasks.vsix
```

Depois rode **Developer: Reload Window**. Você precisa do `git` e do `claude` (Claude Code) e/ou do `codex`
(Codex CLI) instalados e autenticados.

**2. Cadastre uma tarefa.** Abra o ícone **Agent Tasks** na barra lateral, clique em **Nova tarefa**, descreva o que
precisa ser feito e escolha o agente e a branch.

**3. Deixe o agente trabalhar.** Quando terminar, a notificação traz o resumo e os botões **Abrir conversa**,
**Ver alterações** e **Ver log**.

<div align="center">
<img src="docs/screenshots/form.png" alt="Formulário de nova tarefa" width="640" />
</div>

## ✨ Recursos

<table>
<tr>
<td width="50%" valign="top">

### 📋 Fila de tarefas
Pendentes, ativas e concluídas, com **filtros**, reordenação (subir/descer), pausa da fila e cancelamento. Por padrão
roda uma tarefa por vez (`agentTasks.maxParallel`); tarefas na mesma branch nunca rodam juntas.

</td>
<td width="50%" valign="top">

### 🌿 Branch: a IA cria, ou você escolhe
Deixe **a IA criar a branch** (seguindo as skills do seu projeto), defina um **nome manual** ou use uma **existente**,
local ou remota. A tarefa roda numa cópia isolada (worktree), então o seu checkout não é tocado enquanto ela trabalha.

</td>
</tr>
<tr>
<td valign="top">

### 🧠 Um modelo para planejar, outro para executar
Escolha em **uma lista com todos os modelos** do Claude e do Codex da sua conta: um forte para planejar e um barato para
executar. Com **Planejar antes de executar**, o plano é gerado (só leitura) e entregue ao modelo de execução.

</td>
<td valign="top">

### ✨ Refinar com IA
Reescreve as instruções antes de criar a tarefa, lendo o código do repositório, com objetivo, passos e critérios de
pronto. Você revisa, edita e pode **desfazer**.

</td>
</tr>
<tr>
<td valign="top">

### 💬 Conversa que continua
Abra o chat de qualquer tarefa e envie ajustes. A extensão **retoma a mesma sessão** do agente, na mesma branch, com o
contexto salvo pela CLI. Dá para trocar de modelo a cada mensagem.

</td>
<td valign="top">

### 📎 Anexos
Arraste arquivos, **cole um print com Ctrl+V** ou escolha do computador (até 10 arquivos, 10 MB cada, 25 MB no total).
O agente lê todos antes de começar.

</td>
</tr>
<tr>
<td valign="top">

### 🗂️ Vários repositórios num projeto
Abra a **pasta pai** de `front/`, `back/`, `admin/`... e uma tarefa mexe em todos de uma vez, com a mesma branch em cada
um. Os que o agente não alterar ficam sem branch nova.

</td>
<td valign="top">

### 🔄 Sempre sincronizado com o seu checkout
Ao fim de **cada rodada**, a branch é trazida para o seu checkout, pronta para testar. Também dá para **apagar só a
cópia** da tarefa e ficar apenas com a branch. A conversa continua funcionando.

</td>
</tr>
<tr>
<td valign="top">

### ✏️ Corrigir tarefa com erro
Falhou ou foi cancelada? **Edite** título, instruções, agente e modelos sem perder branch, anexos e diagnóstico. Salvar
não executa; **Rodar de novo** inicia uma sessão nova.

</td>
<td valign="top">

### 🔔 Notificações
Aviso no VS Code e no sistema (Linux e macOS) ao terminar ou falhar, com o resumo do agente. Com o DevBrain, também
chega no sino do painel.

</td>
</tr>
<tr>
<td valign="top">

### 🔀 Troque de executor no meio
Acabou o limite do Claude? No chat, **passe a tarefa para o Codex** (ou o contrário) e use **Carregar contexto** para
levar o pedido, o plano, a conversa e o que já mudou no código. O trabalho continua na mesma branch.

</td>
<td valign="top">

### 📊 Limites de uso
Veja no chat quanto você já **usou e quanto ainda tem** do Claude Code e do Codex, na janela de 5 horas e na semana, com
o horário em que cada uma reinicia, como nos chats da Anthropic e da OpenAI.

</td>
</tr>
</table>

### 💬 A conversa de cada tarefa

Clique em qualquer card (ou no ícone de conversa) para ver o pedido, o plano, as respostas do agente e as suas
continuações. Enquanto a tarefa roda, a conversa mostra a atividade ao vivo. **Enter envia** e **Shift+Enter** quebra a
linha.

<div align="center">
<img src="docs/screenshots/chat.png" alt="Conversa de uma tarefa, com plano, respostas e caixa para continuar" width="640" />
</div>

A continuação usa o ID da sessão salvo na execução anterior (`claude --resume` ou `codex exec resume`). Por isso:

- ela precisa acontecer **na máquina que executou a tarefa** (no DevBrain, a continuação fica na fila para essa máquina);
- se a branch foi apagada, o pedido falha com uma mensagem clara em vez de recomeçar do zero;
- tarefas antigas, sem ID de sessão salvo, não podem ser retomadas: use **Rodar de novo**, que inicia uma conversa nova.

### 🔀 Trocar o executor no meio da tarefa

Com a tarefa **parada** (concluída, com falha ou cancelada), o compositor do chat tem o seletor **Claude Code | Codex**.
Escolher o outro agente, por exemplo quando o limite do primeiro acabou, passa a tarefa para ele:

- o novo agente começa uma **sessão nova** na **mesma branch e no mesmo workspace**: sessões não passam de uma CLI para a
  outra, então ele não tem a memória da conversa anterior;
- o botão **Carregar contexto** (ligado por padrão ao trocar) leva o que ele precisa para continuar:

| O contexto inclui | |
|---|---|
| **O pedido** | as instruções originais e os anexos |
| **O plano** | se a tarefa tinha planejamento |
| **A conversa** | as respostas e os seus pedidos, descartando as mais antigas se for muito grande |
| **O que mudou no código** | os commits da tarefa, os arquivos alterados e o que ainda não foi commitado, por repositório |

- **Ver o contexto que será enviado** mostra o texto antes de você mandar. Desligue o botão para enviar só a sua mensagem;
- os modelos são de cada agente, então vale o que você escolher para o novo (ou o padrão da CLI);
- a conversa marca **Executor trocado: Claude Code → Codex**, e cada resposta mostra quem a deu;
- no DevBrain, a continuação fica na fila para a **máquina que executou** (é lá que estão a branch e o código).

Também dá para trocar de executor pelo painel do DevBrain (o contexto é montado na máquina que executa).

### 📊 Limites de uso

O botão **Uso** no topo do chat mostra a janela mais cheia do agente da tarefa (por exemplo, **Uso 63%**) e, ao clicar,
abre o painel com os **dois agentes**: quanto já foi **usado**, quanto **resta**, e quando cada janela reinicia.

| Agente | Janelas | De onde vem |
|---|---|---|
| **Claude Code** | sessão de 5 horas, semana (todos os modelos) e semana por modelo (ex.: Fable) | `claude -p "/usage"` (~3 s) |
| **Codex** | janela de 5 horas e semana, mais plano e créditos | `codex app-server`, ao vivo (`account/rateLimits/read`) |

<div align="center">
<img src="docs/screenshots/usage.png" alt="Painel de limites de uso do Claude Code e do Codex" width="640" />
</div>

A barra muda de cor: azul até 70%, amarela de 70% a 90% e vermelha acima disso. Os valores são do **seu plano em cada
serviço**, atualizados ao abrir o painel (cache de 45 s), a cada minuto enquanto ele estiver aberto e no botão
**Atualizar**. A extensão não lê credenciais: quem consulta é a própria CLI. Se o app-server do Codex não responder, ela
mostra o último valor que o Codex gravou em disco, com um aviso. Com uma chave de API (sem plano), o painel avisa que não
há limite de plano.

### 🌿 Quem cria a branch

No formulário, em **Branch**, há três opções:

| Opção | O que acontece |
|---|---|
| **A IA cria** (padrão) | A tarefa começa numa cópia isolada **sem branch**, a partir da base escolhida (**A partir de**). O prompt manda o agente criar a branch **antes de editar**, seguindo as convenções e as skills do projeto (por exemplo, a skill do MCP do DevBrain). Ao fim, a extensão descobre a branch que ele criou. |
| **Nome manual** | A extensão cria a branch com o nome que você digitou, a partir da base escolhida. |
| **Existente** | Usa uma branch que já existe, local ou remota (a remota é trazida como branch local). |

Na opção **A IA cria**, a extensão não inventa nenhum nome provisório nem renomeia depois. Se o agente **não criar** branch
e houver alterações, ela cria uma (`ai/<título>`, ajustável em `agentTasks.branchPrefix`) para o trabalho não se perder
quando a cópia for apagada. Sem alterações, nada é criado.

> Sem o DevBrain, a IA só cria a branch como você quiser se o projeto tiver a skill ou a convenção nas instruções
> (`AGENTS.md`, `CLAUDE.md` ou o MCP). O prompt só pede que ela siga o que o projeto definir.

### 🔄 Sincronização com o seu checkout

Por padrão (`agentTasks.syncToLocal`), ao fim de **cada rodada** da IA, a branch da tarefa é trazida para o checkout do
seu repositório original. Assim você testa sem passos manuais, e **cada resposta nova** da conversa também chega até lá:

1. a extensão apaga a cópia da tarefa (uma branch não pode estar aberta em dois lugares; os commits ficam na branch);
2. abre a branch no seu checkout;
3. as próximas rodadas da conversa passam a rodar **no seu checkout**, então já nascem sincronizadas.

Cuidados que ela toma:

- **Só age se o seu checkout estiver sem alterações.** Com alterações pendentes, a extensão **não mexe em nada**, mantém a
  cópia com o trabalho e avisa na notificação e no log.
- **Só quando algo mudou nesta rodada.** Uma resposta que não altera nada não troca a sua branch.
- Em pasta pai, faz o mesmo em cada repositório alterado.

Prefere ficar na sua branch e trazer manualmente? Desligue `agentTasks.syncToLocal`. Depois use **Trazer a branch para o meu
checkout** quando quiser.

### 🗂️ Filtros

Nada é apagado sozinho. Os filtros só escondem o resto:

| Filtro | Mostra |
|---|---|
| **Pendentes** | tarefas na fila |
| **Ativas** | tarefas em execução |
| **Concluídas** | tudo que terminou: concluídas, com falha e canceladas (um ponto vermelho avisa quando há falha) |

Clicar no filtro ativo o desmarca e mostra tudo de novo.

### 🧠 Modelos e planejamento

No formulário há dois campos: o **modelo de planejamento** (usado também por **Refinar com IA**) e o **modelo de
execução**. Cada um é uma **lista com todos os modelos disponíveis** do agente escolhido, mais **Padrão da CLI** e
**Outro (digitar o ID)**, que aceita qualquer ID que a CLI reconheça. A mesma lista aparece na edição da tarefa e no chat.

| Agente | De onde vem a lista |
|---|---|
| **Codex** | Todos os modelos que o Codex oferece à sua conta, lidos do `~/.codex/models_cache.json` que a própria CLI mantém (na ordem dela), mais o padrão do seu `config.toml`. |
| **Claude Code** | Os apelidos que a CLI instalada aceita (`opus`, `sonnet`, `haiku`, `fable`, `best`, `opusplan` e as variantes `[1m]`), lidos de `claude -p "/model"` em segundo plano e guardados por 24 h, mais os IDs completos conhecidos (`claude-opus-5-5`...). |

Para incluir outros modelos, use `agentTasks.claude.models` e `agentTasks.codex.models`.

| Fase | Claude Code | Codex |
|---|---|---|
| **Refinar com IA** | modo `dontAsk` (só leitura) | `--sandbox read-only` |
| **Planejamento** | `--permission-mode plan` | `--sandbox read-only` |
| **Execução** | `--permission-mode` configurado (padrão `auto`) | `--sandbox` configurado (padrão `workspace-write`) |

Com **Planejar antes de executar**, o plano é gerado e passado ao modelo de execução automaticamente. Não há pausa
para aprovação entre as duas fases.

### ✏️ Corrigir uma tarefa com erro

Use **Editar tarefa** no card, na conversa ou na notificação de falha. A branch, os anexos e o diagnóstico da tentativa
anterior são mantidos. Salvar deixa a tarefa parada. Durante uma execução, interrompa e espere o cancelamento terminar
antes de editar.

Quando uma CLI falha, a conversa mostra o diagnóstico dela e o código de saída, com uma orientação quando a causa é
reconhecida (autenticação, modelo indisponível ou limite de uso). O log completo continua em **Ver log**.

### 🗂️ Vários repositórios num projeto (pasta pai)

Abra o VS Code na pasta que contém os repositórios (por exemplo `loja/` com `front/`, `back/` e `admin/`). A extensão
procura repositórios até 2 níveis abaixo e trata a pasta como **um workspace só**:

- cada repositório parte da sua própria branch base. Com **A IA cria**, o prompt pede o **mesmo nome** em todos os que ela alterar; com **Nome manual** ou **Existente**, a mesma branch vale para todos;
- o agente roda na pasta pai e enxerga todos os repositórios (arquivos soltos, como o `AGENTS.md`, vão junto);
- no fim, cada repositório alterado ganha o seu commit, e os que **não foram alterados** ficam sem branch nova e sem cópia;
- **Ver alterações** mostra o diff separado por repositório.

No DevBrain, a pasta pai corresponde a **um projeto**.

### 📎 Anexos

Os anexos ficam **fora do repositório** (não entram no commit) e são passados ao agente: o Claude Code recebe acesso à
pasta deles, e o Codex recebe as imagens com `--image`.

### 🧪 Trazer a branch e liberar espaço, manualmente

Com a [sincronização](#-sincronização-com-o-seu-checkout) ligada isso acontece sozinho. Se você a desligou, ou quer só
liberar espaço (a cópia de cada tarefa pode ser grande: `node_modules` e afins), há duas ações nos cards e no chat de uma
tarefa terminada nesta máquina:

| Ação | O que faz |
|---|---|
| ⬇️ **Trazer a branch para o meu checkout** | Abre a branch no repositório original (em cada repositório, no caso de pasta pai) para você testar. Como uma branch não pode estar aberta em dois lugares, a cópia da tarefa é apagada antes. Os commits ficam na branch. Seu checkout precisa estar sem alterações pendentes. |
| 🗑️ **Apagar a cópia e manter só a branch** | Remove as pastas da tarefa e deixa a branch e os commits no repositório. Mostra o espaço que vai liberar. |

Em ambos, se a cópia tiver **alterações não commitadas**, a extensão pergunta antes de descartá-las. Só são apagadas
pastas **criadas pela extensão**; worktrees seus nunca são tocados.

A conversa continua funcionando depois: ao enviar uma mensagem, a extensão **recria a cópia** a partir da branch (ou usa
o seu checkout, se a branch estiver nele) e retoma a mesma sessão.

## 🔌 Integração com o DevBrain

O [DevBrain](https://github.com/KaykyOne/guloso-ai) é o hub de contexto dos seus agentes. Com ele conectado, **as
tarefas ficam guardadas no servidor**:

- você cadastra pela extensão **ou pela página Tarefas do painel**, com anexos;
- a extensão pega a próxima tarefa da fila dos projetos abertos, executa e reporta progresso, log e resultado;
- o painel mostra tudo ao vivo, e permite cancelar, reordenar, rodar de novo, editar e continuar a conversa;
- **duas máquinas nunca pegam a mesma tarefa**, e se o VS Code fechar no meio de uma execução, ela é marcada como falha
  depois de 2 minutos sem sinal de vida.

### Conectar

1. Rode **Agent Tasks: Conectar ao DevBrain**.
2. A URL e a chave de acesso já vêm preenchidas a partir do MCP do DevBrain configurado no Claude Code
   (`~/.claude.json`). Também dá para colar a chave gerada em **/mcp** no painel.
3. A chave fica guardada no **cofre de segredos do VS Code**, nunca em arquivo.

### Associar a pasta a um projeto

A extensão descobre o projeto sozinha pelo `AGENTS.md` (ou `CLAUDE.md`) da pasta, no trecho que o próprio DevBrain
gera: ``Projeto no DevBrain: `slug` ``. Numa pasta pai sem o trecho, vale o slug que os repositórios dentro dela
indicam, se todos concordarem. Quando não houver, use **Agent Tasks: Associar repositório a um projeto do DevBrain**.

> A extensão só executa tarefas dos projetos que estão **abertos** no VS Code. Uma tarefa de outro projeto fica na fila
> até você abri-lo, em qualquer máquina conectada.

Sem o DevBrain configurado, a fila funciona só localmente, na janela atual.

## 🖱️ Ações em cada tarefa

As ações ficam sempre visíveis no card; o botão **⌄** no canto de cada card as recolhe ou expande (a escolha é lembrada).
Clicar no card abre a conversa.

| Status | Ações |
|---|---|
| **Na fila** | subir/descer, ver log, cancelar, excluir |
| **Executando** | ver log ao vivo, ver alterações, abrir a pasta, interromper |
| **Concluída** | conversa, ver alterações, ver log, abrir a pasta, trazer a branch, apagar a cópia, rodar de novo, excluir |
| **Com falha / cancelada** | as de concluída, mais **editar tarefa** |

Em tarefas do DevBrain há ainda **Abrir no DevBrain**.

## ⌨️ Comandos

Rode pela paleta (`Ctrl+Shift+P`):

| Comando | O que faz |
|---|---|
| `Agent Tasks: Nova tarefa` | Abre o formulário de nova tarefa |
| `Agent Tasks: Pausar fila` / `Retomar fila` | Pausa ou retoma a execução nesta janela |
| `Agent Tasks: Sincronizar` | Busca agora as tarefas no DevBrain |
| `Agent Tasks: Limpar concluídas` | Apaga as tarefas concluídas e canceladas (pede confirmação) |
| `Agent Tasks: Conectar ao DevBrain` | Configura a URL e a chave de acesso |
| `Agent Tasks: Desconectar do DevBrain` | Volta para a fila local |
| `Agent Tasks: Associar repositório a um projeto do DevBrain` | Liga a pasta a um projeto |

As ações por tarefa (conversa, diff, log, trazer a branch, apagar a cópia etc.) ficam nos botões do card e do chat.

## 🔧 Configurações

<details>
<summary><b>Geral</b></summary>

| Configuração | Padrão | Descrição |
|---|---|---|
| `agentTasks.defaultAgent` | `claude` | Agente pré-selecionado no formulário |
| `agentTasks.maxParallel` | `1` | Quantas tarefas rodam ao mesmo tempo |
| `agentTasks.promptPreamble` | vazio | Texto adicionado no início de todo prompt (regras do time, idioma...) |
| `agentTasks.systemNotification` | `true` | Notificação do sistema, além da do VS Code |

</details>

<details>
<summary><b>Branches e worktrees</b></summary>

| Configuração | Padrão | Descrição |
|---|---|---|
| `agentTasks.useWorktree` | `true` | Rodar cada tarefa num worktree separado |
| `agentTasks.worktreeSetupCommand` | vazio | Comando executado num worktree novo antes do agente (ex.: `npm ci`) |
| `agentTasks.syncToLocal` | `true` | Trazer a branch para o seu checkout ao fim de cada rodada (só com o checkout limpo) |
| `agentTasks.branchPrefix` | `ai/` | Prefixo da branch que a extensão cria só quando a IA não criou nenhuma e houve alterações |
| `agentTasks.autoCommit` | `true` | Commitar o que o agente deixar sem commit ao terminar |

</details>

<details>
<summary><b>Modelos e planejamento</b></summary>

| Configuração | Padrão | Descrição |
|---|---|---|
| `agentTasks.planFirst` | `false` | Marcar "Planejar antes de executar" por padrão |
| `agentTasks.claude.planModel` | `opus` | Modelo do Claude para planejar e refinar |
| `agentTasks.claude.execModel` | vazio | Modelo do Claude para executar (vazio: padrão da CLI) |
| `agentTasks.claude.models` | `[]` | Modelos extras do Claude nas listas (a lista já traz os apelidos da CLI e os IDs conhecidos) |
| `agentTasks.codex.planModel` | vazio | Modelo do Codex para planejar e refinar |
| `agentTasks.codex.execModel` | vazio | Modelo do Codex para executar |
| `agentTasks.codex.models` | `[]` | Modelos extras do Codex nas listas (a lista já traz todos os da sua conta) |

</details>

<details>
<summary><b>Claude Code e Codex</b></summary>

| Configuração | Padrão | Descrição |
|---|---|---|
| `agentTasks.claude.command` | `claude` | Executável do Claude Code |
| `agentTasks.claude.permissionMode` | `auto` | `--permission-mode` usado na execução (`auto`, `acceptEdits`, `bypassPermissions`, `dontAsk`, `plan`) |
| `agentTasks.claude.extraArgs` | `[]` | Argumentos extras para o `claude` |
| `agentTasks.codex.command` | `codex` | Executável do Codex CLI |
| `agentTasks.codex.sandbox` | `workspace-write` | Sandbox do `codex exec` (`workspace-write`, `read-only`, `danger-full-access`, `bypass`) |
| `agentTasks.codex.extraArgs` | `[]` | Argumentos extras para o `codex exec` |

</details>

<details>
<summary><b>DevBrain</b></summary>

| Configuração | Padrão | Descrição |
|---|---|---|
| `agentTasks.devbrain.url` | vazio | URL do DevBrain. Vazio: fila local |
| `agentTasks.devbrain.pollSeconds` | `5` | Intervalo para buscar tarefas novas (mínimo 3) |
| `agentTasks.runnerName` | hostname | Nome desta máquina no DevBrain |

</details>

> ⚠️ `bypassPermissions` (Claude) e `bypass` (Codex) desligam as proteções das CLIs. Use só em ambiente isolado.

## 🔒 Segurança

- **Nada de push.** A extensão não faz push nem abre PR, e instrui o agente a também não fazer.
- **Só mexe no que criou.** Cópias de tarefa vivem na pasta de armazenamento da extensão; apagar uma cópia só age sobre
  pastas dali, nunca sobre worktrees seus.
- **Confirmação antes de perder trabalho.** Descartar alterações não commitadas e excluir tarefas pedem confirmação.
- **Chave no cofre.** A chave do DevBrain fica no cofre de segredos do VS Code. As chamadas ao servidor usam a chave de
  acesso da sua conta.
- **Permissões das CLIs.** Planejar e refinar rodam em modo de leitura. A execução usa os modos que você configurou, por
  padrão `auto` (Claude) e `workspace-write` (Codex).

## 🩺 Problemas comuns

<details>
<summary><b>O VS Code não acha o <code>claude</code> ou o <code>codex</code></b></summary>

Aberto pelo menu do sistema, o VS Code nem sempre herda o `PATH` do terminal (comum com nvm, fnm e asdf). A extensão
tenta o seu shell de login automaticamente. Se não resolver, informe o caminho completo em `agentTasks.claude.command` e
`agentTasks.codex.command`.

</details>

<details>
<summary><b>"A pasta não está associada a um projeto do DevBrain"</b></summary>

Falta o trecho `Projeto no DevBrain: ...` no `AGENTS.md` da pasta. Use **Associar repositório a um projeto do DevBrain**.

</details>

<details>
<summary><b>"O seu checkout tem alterações não commitadas"</b></summary>

**Trazer a branch** só abre a branch num checkout limpo. Faça commit ou `git stash` e tente de novo.

</details>

<details>
<summary><b>A extensão trocou a branch do meu checkout</b></summary>

É a [sincronização](#-sincronização-com-o-seu-checkout): ao fim de cada rodada ela abre a branch da tarefa no seu
checkout (só se ele estiver sem alterações). Para desligar, ponha `agentTasks.syncToLocal` como `false`.

</details>

<details>
<summary><b>"Não sincronizei com o seu checkout: ... alterações não commitadas"</b></summary>

O seu checkout tinha alterações, então a extensão não mexeu nele. O trabalho está seguro na cópia da tarefa. Faça commit
ou `git stash` e use **Trazer a branch para o meu checkout**.

</details>

<details>
<summary><b>O medidor de uso mostra "indisponível"</b></summary>

O Claude Code precisa estar instalado e logado (`claude auth login`), e o Codex também (`codex login`). Se o app-server do
Codex não responder, o painel mostra o último valor salvo por ele, com um aviso. Contas com chave de API não têm limite de
plano.

</details>

<details>
<summary><b>Falta um modelo na lista</b></summary>

A lista do Codex vem do cache da própria CLI (`~/.codex/models_cache.json`), que ela atualiza ao rodar; a do Claude, de
`claude -p "/model"`, renovada a cada 24 h. Se o seu modelo não aparecer, escolha **Outro** e digite o ID, ou acrescente-o em
`agentTasks.claude.models` / `agentTasks.codex.models`.

</details>

<details>
<summary><b>"A branch já está aberta em ..."</b></summary>

Uma branch não pode estar aberta em dois worktrees. Troque de branch nesse repositório, ou use outro nome para a tarefa.

</details>

<details>
<summary><b>Não consigo continuar a conversa</b></summary>

A continuação precisa da sessão do agente na máquina que executou. Sem sessão salva, ou com a branch apagada, use
**Rodar de novo**, que inicia uma conversa nova.

</details>

<details>
<summary><b>A tarefa falhou com "limite de uso" ou "modelo indisponível"</b></summary>

O diagnóstico da CLI aparece na conversa. Confira a conta, ou use **Editar tarefa** para escolher um modelo disponível.
Depois, **Rodar de novo**.

</details>

<details>
<summary><b>A tarefa ficou "falha: o executor parou de responder"</b></summary>

No modo DevBrain, o VS Code que executava a tarefa foi fechado (ou a máquina desligou) no meio da execução. Abra o
projeto de novo e use **Rodar de novo**.

</details>

## 🛠️ Desenvolvimento

```bash
npm install
npm run compile   # compila para out/
npm test          # 50 testes, com CLIs simuladas e git de verdade: sem chamadas pagas
npm run package   # gera agent-tasks.vsix
code --install-extension agent-tasks.vsix
```

```
src/
├── extension.ts        ativação, comandos e troca entre fila local e DevBrain
├── queue.ts            fila local (guardada no workspace)
├── remoteQueue.ts      fila no DevBrain: claim, sinal de vida, progresso e resultado
├── devbrain.ts         cliente HTTP do DevBrain
├── runner.ts           executa uma tarefa: branch, worktree, planejamento, agente, commit e sessão
├── worktree.ts         trazer a branch para o checkout e apagar a cópia (sem depender do VS Code)
├── workspace.ts        detecta repositórios numa pasta pai
├── projects.ts         associa a pasta a um projeto do DevBrain
├── refine.ts           "Refinar com IA"
├── models.ts           catálogo de modelos lido das CLIs (Codex: models_cache.json; Claude: /model)
├── usage.ts            limites de uso (Claude: /usage; Codex: app-server)
├── handoff.ts          contexto levado ao trocar de executor
├── chatPanel.ts        conversa da tarefa
├── newTaskPanel.ts     formulário de nova tarefa
├── editTaskPanel.ts    edição de tarefa com erro
├── sidebarView.ts      lista lateral com filtros
├── notify.ts           notificações
└── git.ts              helpers de git
media/                  CSS (tokens do shadcn/ui), fonte Geist e ícones
test/                   testes com agentes simulados
```

A interface usa os mesmos tokens do DevBrain (shadcn/ui, neutral), a fonte Geist e ícones lucide, e acompanha o tema
claro ou escuro do VS Code.

<br/>

<div align="center">
<sub>Feito para uso com o <b>DevBrain</b> · licença MIT</sub>
</div>

## Pull requests e conta GitHub

Use **Agent Tasks: Escolher conta GitHub do projeto** (também no menu da fila ou no chat) para escolher entre as contas
já autenticadas no `gh`. A conta é salva por projeto e host no estado local do VS Code. O agente/MCP não tem ferramenta
para trocá-la. Não há `gh auth switch`: cada operação usa a credencial da conta escolhida só no subprocesso.

Ao concluir a tarefa, o agente prepara o título e a descrição de um PR para cada repositório alterado, seguindo suas
skills e templates. A preparação é feita na mesma execução, sem adicionar assinatura ou menção à assistência de IA.
Revise os textos na conversa e clique em **Gerar PRs**. O painel do DevBrain e a ferramenta MCP
`request_task_pull_requests` também podem solicitar a publicação à extensão da máquina original.

A extensão consulta a branch no origin e pergunta antes de enviar uma branch nova ou commits ainda não publicados.
Sem confirmação não há push. O push não usa force, e o PR usa `--head` explícito para impedir push implícito do `gh`.
A conta escolhida também é usada no push HTTPS, mesmo que o origin use SSH, sem alterar o remote.
PRs abertos são reutilizados e seus textos atualizados; falhas parciais ficam registradas por repositório.
Se a branch mudou desde a geração do texto, continue a tarefa para atualizar os textos antes de publicar.

## Entendendo o tempo da tarefa

O chat mostra as fases de espera, preparação, configuração do worktree, planejamento, execução do agente,
finalização e sincronização, com tempo por fase e atividade recente de comandos/ferramentas. A ausência de eventos
não significa que o agente travou: ele pode estar aguardando o modelo ou uma ferramenta. O log bruto fica recolhido.

A extensão reduz atualizações de estado repetidas por evento de sessão, agrupa a atividade, evita buscar detalhes
remotos enquanto a tarefa está executando localmente e preserva a sessão entre planejamento e execução inclusive quando
o modelo de execução é diferente. Planejamento em modelo separado continua sendo uma etapa adicional; worktrees novos também podem exigir
configuração de dependências. As fases permitem comparar esses custos com a CLI usando o mesmo modelo e opções.

As consultas auxiliares de modelos e limites de uso só iniciam quando você abre os formulários ou o menu de limites, respectivamente; abrir a fila ou o chat não inicia essas CLIs em paralelo com a tarefa.

### Preparação em tarefas antigas e recuperação de cópias

Quando faltam os textos de PR, o botão oferece uma rodada somente de leitura das branches registradas na tarefa.
Essa preparação consulta referências Git explícitas nos repositórios originais: não restaura worktrees, não troca
checkouts, não faz commits nem roda testes novamente. A sessão de implementação permanece disponível.
Se uma preparação anterior falhou, abra a conversa e use **Gerar PRs** para tentar novamente apenas os textos.

Continuações normais também preservam diretórios remanescentes de worktrees removidos (por exemplo, uma pasta `temp`
deixada por um container). Se o caminho estiver ocupado e não corresponder ao worktree esperado, a extensão cria uma
cópia com nome novo e mantém a pasta anterior e seus arquivos intactos.

### Escolher destino e tentar novamente

Ao gerar um PR novo, a extensão lista as branches publicadas no GitHub e pede o destino de cada repositório.
A branch de origem não aparece entre os destinos. A conta do projeto e a direção origem → destino aparecem na seleção.
A sugestão do agente serve somente para ordenar a lista; a escolha final é do usuário.

Antes de publicar, são validados a existência da branch de destino, os commits a incluir e a presença da branch de
origem no GitHub. Se o destino não existir ou já contiver todos os commits, o erro é mostrado antes de criar o PR.

Em cada repositório com erro, **Escolher destino e tentar novamente** permite corrigir a seleção e repetir a publicação,
sem executar a tarefa de novo nem gerar os textos outra vez. O botão **Tentar PRs novamente** repete as pendências da
tarefa e preserva os PRs que já foram publicados nessa revisão. Cancelar a seleção não bloqueia uma nova tentativa.
