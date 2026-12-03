# Documentação do DevBrain

O [README](../README.md) apresenta o projeto. Aqui ficam os detalhes.

| Documento | Para quem | O que tem |
|---|---|---|
| [Arquitetura](arquitetura.md) | quem vai entender ou mexer no código | componentes, fluxos, modelo de dados e decisões |
| [Ferramentas MCP](mcp.md) | quem conecta um agente | instalação, ferramentas e regras do servidor `devbrain` |
| [Tarefas para agentes](tarefas.md) | quem usa a fila pelo VS Code | ciclo de vida, garantias, API `/api/tasks` e PRs |
| [Executor na VPS](agentes-vps.md) | quem roda agentes no servidor | instalação, isolamento, espaço de trabalho, GitHub e operação |
| [Segurança](seguranca.md) | quem vai expor o app na internet | autenticação, segredos, sandbox e limites |
| [Deploy](deploy.md) | quem publica | Docker Compose, prefixo de URL, proxy reverso, backups e autodeploy |
| [Desenvolvimento](desenvolvimento.md) | quem contribui | ambiente local, scripts, migrations, testes e convenções |
