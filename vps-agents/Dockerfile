FROM node:24-bookworm-slim AS cli
ARG CODEX_VERSION=0.172.0
ARG CLAUDE_CODE_VERSION=2.1.331
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl python3 \
    && npm install -g "@openai/codex@${CODEX_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /workspace /agent-home && chown node:node /workspace /agent-home \
    && chmod 700 /agent-home
ENV HOME=/agent-home CODEX_HOME=/agent-home/.codex CLAUDE_CONFIG_DIR=/agent-home/.claude \
    DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
USER node
WORKDIR /workspace

FROM docker:cli AS docker-cli
FROM node:24-alpine AS worker
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
RUN apk add --no-cache git github-cli
WORKDIR /worker
COPY *.mjs ./
CMD ["node", "runner.mjs", "worker"]
