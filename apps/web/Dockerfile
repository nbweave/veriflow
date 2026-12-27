FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/web/package.json apps/web/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS build
ARG NEXT_PUBLIC_NEW_PLATFORM_UI=false
ENV NEXT_PUBLIC_NEW_PLATFORM_UI=$NEXT_PUBLIC_NEW_PLATFORM_UI
COPY apps/web apps/web
COPY packages/shared/tsconfig.json packages/shared/tsconfig.json
COPY packages/shared/src packages/shared/src
RUN pnpm --filter @veriflow/shared build
WORKDIR /app/apps/web
RUN pnpm build

FROM node:24-bookworm-slim@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d AS runtime
ARG VERIFLOW_BUILD_SHA
ARG VERIFLOW_BUILD_TIME
RUN printf '%s' "$VERIFLOW_BUILD_SHA" | grep -Eq '^[0-9a-f]{40}$'
LABEL org.opencontainers.image.revision=$VERIFLOW_BUILD_SHA \
      org.opencontainers.image.created=$VERIFLOW_BUILD_TIME
ENV VERIFLOW_BUILD_SHA=$VERIFLOW_BUILD_SHA
ENV VERIFLOW_BUILD_TIME=$VERIFLOW_BUILD_TIME
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
WORKDIR /app
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static apps/web/.next/static
COPY --from=build /app/apps/web/public apps/web/public
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["node", "server.js"]
