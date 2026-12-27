FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48 AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/worker/package.json apps/worker/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY packages/shared packages/shared
COPY apps/worker apps/worker
RUN pnpm --filter @veriflow/shared build
RUN pnpm --filter @veriflow/worker build

FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48 AS runtime
ARG VERIFLOW_BUILD_SHA
ARG VERIFLOW_BUILD_TIME
RUN printf '%s' "$VERIFLOW_BUILD_SHA" | grep -Eq '^[0-9a-f]{40}$'
LABEL org.opencontainers.image.revision=$VERIFLOW_BUILD_SHA \
      org.opencontainers.image.created=$VERIFLOW_BUILD_TIME
ENV VERIFLOW_BUILD_SHA=$VERIFLOW_BUILD_SHA
ENV VERIFLOW_BUILD_TIME=$VERIFLOW_BUILD_TIME
WORKDIR /app
RUN corepack enable
COPY --from=build /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared packages/shared
COPY --from=build /app/apps/worker apps/worker
WORKDIR /app/apps/worker
USER pwuser
CMD ["node", "dist/main.js"]
