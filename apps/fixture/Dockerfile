FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/fixture/package.json apps/fixture/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY apps/fixture apps/fixture
RUN pnpm --filter @veriflow/fixture build

FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS runtime
ARG VERIFLOW_BUILD_SHA
ARG VERIFLOW_BUILD_TIME
RUN printf '%s' "$VERIFLOW_BUILD_SHA" | grep -Eq '^[0-9a-f]{40}$'
LABEL org.opencontainers.image.revision=$VERIFLOW_BUILD_SHA \
      org.opencontainers.image.created=$VERIFLOW_BUILD_TIME
ENV VERIFLOW_BUILD_SHA=$VERIFLOW_BUILD_SHA
ENV VERIFLOW_BUILD_TIME=$VERIFLOW_BUILD_TIME
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/apps/fixture/dist apps/fixture/dist
WORKDIR /app/apps/fixture
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3310
CMD ["node", "dist/src/main.js"]
