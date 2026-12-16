FROM node:24-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

FROM base AS build
WORKDIR /app

RUN corepack enable \
    && apk add --no-cache python3 alpine-sdk

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY api/package.json ./api/
COPY web/package.json ./web/
COPY packages/api-client/package.json ./packages/api-client/
COPY packages/version-info ./packages/version-info

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --filter=@imput/cobalt-api... --frozen-lockfile

RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm deploy --filter=@imput/cobalt-api --prod /prod/api

FROM base AS api
WORKDIR /app

COPY --from=build --chown=node:node /prod/api /app
COPY --chown=node:node api/src /app/src
COPY --chown=node:node .git /app/.git

USER node

EXPOSE 9000
CMD [ "node", "src/cobalt" ]
