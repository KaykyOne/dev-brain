# Deploy

## Docker Compose

```bash
cp .env.example .env     # ajuste APP_URL, ADMIN_* e as senhas
npm run up               # builda e sobe Postgres, migrations e app
npm run logs             # acompanha os logs do app
npm run down             # derruba (os volumes são mantidos)
```

| Serviço | Papel |
|---|---|
| `db` | Postgres 17, volume `pgdata`, porta não publicada no host |
| `migrate` | aplica as migrations do drizzle-kit e encerra |
| `app` | Next.js standalone, sem root. Só sobe depois das migrations, com health check em `/login`. |

Os repositórios de contexto ficam no volume `contextrepos`. **Faça backup dele e do `pgdata`.**

O executor de agentes é um Compose separado (`docker-compose.agents.yml`). Veja [agentes-vps.md](agentes-vps.md).

## Variáveis

As variáveis estão em [`.env.example`](../.env.example) e são validadas com Zod em `lib/env.ts`. Um valor inválido
impede o app de subir.

| Variável | Obrigatória | Uso |
|---|---|---|
| `DATABASE_URL` | sim | conexão com o Postgres. No Compose, é montada a partir de `POSTGRES_*`. |
| `APP_URL` | sim | URL pública. O caminho dela vira o `basePath`. |
| `ADMIN_EMAIL` · `ADMIN_NAME` · `ADMIN_INITIAL_PASSWORD` | não | usuário criado no primeiro boot |
| `TOKEN_ENCRYPTION_KEY` | recomendada | cifra a chave de acesso do MCP e a chave da IA |
| `CONTEXT_REPOS_DIR` | não | pasta dos repositórios de contexto |
| `SESSION_COOKIE_NAME` · `SESSION_MAX_AGE_DAYS` | não | sessão do painel |
| `AI_*` | não | valor inicial do assistente, usado até o primeiro salvamento no painel |
| `VPS_AGENT_*` | não | executor na VPS |

## Publicar sob um prefixo (ex.: `/ai`)

O prefixo vem do caminho de `APP_URL` (`https://exemplo.com/ai` vira `basePath: "/ai"`) e é definido em um único lugar,
`lib/env.ts`. Links, redirects, assets, `fetch` e o endpoint MCP seguem esse valor. Sem prefixo, use
`APP_URL=http://localhost:3000`.

- O valor é fixado no **build**: trocar `APP_URL` exige rebuild (`npm run up` já faz).
- O proxy reverso deve **repassar o caminho completo, sem remover o prefixo**:
  - **nginx:** `location /ai/ { proxy_pass http://127.0.0.1:3000; }`, sem barra final no `proxy_pass`.
  - **Traefik:** não use o middleware `StripPrefix`.
  - **Caddy:** use `handle` (e **não** `handle_path`) e não adicione `redir /ai /ai/`, que gera um loop:

    ```caddy
    @ai path /ai /ai/*
    handle @ai {
        reverse_proxy 127.0.0.1:3000
    }
    ```

    Se o Caddyfile estiver montado como **arquivo** num container, editores que trocam o arquivo (criando um inode novo)
    fazem o `caddy reload` não aplicar nada. Nesse caso, use `docker restart caddy`.

## Autodeploy

A VPS de produção é atualizada com a CLI `autodeploy`: deploy incremental por SSH, com releases, health check e rollback
automático. Os comandos estão em [AUTODEPLOY.md](../AUTODEPLOY.md). O `deploy.config.json` não é versionado.

Depois de um deploy que muda o executor, recrie o worker (veja [agentes-vps.md → Operação](agentes-vps.md#operação)).

### Downloads do executor

O navegador e o worker usam o mesmo endpoint, `/api/agents/project-download`, sob o prefixo de `APP_URL`. Os dois pedidos
precisam chegar à mesma instância do app. O deploy padrão roda uma instância.

Se usar nginx, configure a rota de download para aceitar o tamanho dos artefatos, usar HTTP 1.1 com o upstream e encaminhar
o corpo em streaming (`proxy_request_buffering off`). Defina `proxy_read_timeout` acima de 75 segundos para aguardar o executor.

## Logs

Tudo é gravado na tabela `app_logs` e aparece na página **Logs**, com filtro por nível, busca e stack:

- falhas que o usuário vê (ex.: criação de repositório);
- erros não tratados de renderização, route handlers e server actions (`onRequestError`);
- cada ferramenta MCP chamada por um agente;
- o diagnóstico da subida: git instalado e pasta dos repositórios gravável.

Registros com mais de 30 dias são apagados na subida. Tudo também sai no stdout (`npm run logs`).
