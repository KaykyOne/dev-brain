# Segurança

O DevBrain dá a agentes de IA acesso de escrita ao contexto dos seus projetos e, na VPS, ao código. Por isso, as regras
de segurança ficam no servidor e não dependem do comportamento do agente.

## Autenticação

| Cliente | Credencial | Onde é verificada |
|---|---|---|
| Painel | cookie de sessão httpOnly. Senha com scrypt, sessão no banco com validade de `SESSION_MAX_AGE_DAYS`. | DAL (`lib/auth/dal.ts`) em cada página, action e rota. O `proxy.ts` só faz o redirecionamento otimista. |
| Agentes (MCP) e extensão | `Authorization: Bearer dvb_...`, uma chave por conta | `lib/agent/auth.ts` |
| Worker da VPS | `Authorization: Bearer $VPS_AGENT_WORKER_TOKEN` | `lib/vps-agents/worker.ts`, com comparação em tempo constante |

- **Chave de acesso:** o banco guarda o hash para autenticar e uma cópia cifrada com AES-256-GCM para o painel poder
  exibi-la. A chave do assistente de IA também é cifrada. A chave de cifragem vem de `TOKEN_ENCRYPTION_KEY` ou é gerada em `.secrets/token.key` dentro de
  `CONTEXT_REPOS_DIR`. Gerar uma chave nova revoga a anterior, e **Revogar todos os tokens** corta todo acesso.
- **CSRF:** escritas nas rotas `/api/tasks` com cookie exigem `Origin` igual ao de `APP_URL`.
- **Rate limit:** `/api/assistant` aceita até 30 mensagens por minuto por usuário.

## Conteúdo

- **Detecção de segredos** (`lib/security/secrets.ts`): gravações com chave privada, tokens do GitHub, Slack ou
  DevBrain, chaves AWS, chaves `sk-...` ou credenciais em URL são recusadas.
- **Caminhos** (`lib/security/paths.ts`): os caminhos são normalizados e validados. Nenhuma operação sai do repositório
  do projeto.
- **Repositórios de contexto sem remoto:** o push fica desabilitado também na configuração do git.
- **Logs:** tokens e senhas são redigidos antes de gravar em `app_logs`.
- **Markdown:** a renderização usa GFM sem HTML cru.
- **Assistente:** o conteúdo lido (skills e arquivos) é tratado como dado, nunca como instrução. Ações que alteram dados
  com `confirm: true` exigem aprovação no chat, e essa regra é imposta no servidor.

## Acesso por projeto

Só projetos **ativos** respondem ao MCP. Um agente que tenta usar um projeto desativado recebe um aviso para pedir a
reativação, e o dono recebe uma notificação. Mudanças que precisam de revisão passam por `propose_change` e ficam
pendentes até alguém aprovar no painel.

## Executor na VPS

O modelo de ameaça considera o agente não confiável. As medidas estão em
[agentes-vps.md → Isolamento](agentes-vps.md#isolamento). Em resumo, o agente fica sem terminal, numa rede sem saída
direta, com o sistema de arquivos somente leitura e sem credenciais. Só o worker faz commit e push, e o push sempre
exige confirmação no painel.

O worker tem acesso ao `docker.sock`, o que equivale a acesso de root no host. Rode-o num servidor dedicado ou restrito.

## Checklist de produção

- [ ] Trocar `POSTGRES_PASSWORD` e a senha inicial do admin (`ADMIN_INITIAL_PASSWORD`)
- [ ] Definir `TOKEN_ENCRYPTION_KEY` (`openssl rand -base64 32`) e guardá-la fora do servidor
- [ ] Publicar só via HTTPS, atrás de um proxy reverso
- [ ] Não publicar a porta 5432 do Postgres
- [ ] Fazer backup dos volumes `contextrepos` e `pgdata`
- [ ] Usar um `VPS_AGENT_WORKER_TOKEN` exclusivo, com 32 bytes aleatórios
