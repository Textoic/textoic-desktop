# The image holds only Node, pnpm and the supervisor. The source of this repo and
# its sibling libraries is mounted at run time (see compose.yaml), so the
# container always runs the code on disk.
FROM node:22-bookworm-slim

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.14.4 --activate

COPY supervisor.mjs /opt/textoic/supervisor.mjs

WORKDIR /work/textoic-desktop
EXPOSE 4747 4748
CMD ["node", "/opt/textoic/supervisor.mjs"]
