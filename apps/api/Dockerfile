FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48 AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json docker-compose.yml ./
COPY packages/shared/package.json packages/shared/package.json
COPY apps/api/package.json apps/api/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS build
ARG VERIFLOW_BUILD_SHA
ENV NODE_OPTIONS=--max-old-space-size=4096
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @veriflow/api prisma:generate
RUN pnpm --filter @veriflow/shared build
RUN test "$VERIFLOW_BUILD_SHA" && pnpm --filter @veriflow/api build \
 && test -f apps/api/dist/src/platform/platform.module.js \
 && test -f apps/api/dist/src/platform/platform-adapter-factory.service.js \
 && test -f apps/api/dist/src/platform/platform-anonymous-browser-observation.service.js \
 && test -f apps/api/dist/scripts/platform-selected-site-browser-observation.js \
 && test -f apps/api/dist/scripts/run-browser-observation-ai-sandbox.js \
 && test -f apps/api/dist/scripts/platform-ai-evidence-pilot.js \
 && (cd apps/api/dist && find src/platform scripts -type f -name '*.js' | sort > /tmp/runtime-files && printf 'release=%s\nfile_count=%s\n' "$VERIFLOW_BUILD_SHA" "$(wc -l < /tmp/runtime-files)" && xargs sha256sum < /tmp/runtime-files) > apps/api/dist/runtime-manifest.sha256 \
 && printf '%s\n' "$VERIFLOW_BUILD_SHA" > apps/api/dist/runtime-manifest.release

FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48 AS runtime
WORKDIR /app
RUN rm -f /etc/apt/sources.list.d/nodesource.list /etc/apt/sources.list.d/nodesource.sources \
  && sed -i \
    -e 's#http://archive.ubuntu.com/#https://archive.ubuntu.com/#g' \
    -e 's#http://security.ubuntu.com/#https://security.ubuntu.com/#g' \
    /etc/apt/sources.list.d/ubuntu.sources \
  && apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
ARG VERIFLOW_BUILD_SHA
ARG VERIFLOW_BUILD_TIME
RUN printf '%s' "$VERIFLOW_BUILD_SHA" | grep -Eq '^[0-9a-f]{40}$'
LABEL org.opencontainers.image.revision=$VERIFLOW_BUILD_SHA \
      org.opencontainers.image.created=$VERIFLOW_BUILD_TIME
ENV VERIFLOW_BUILD_SHA=$VERIFLOW_BUILD_SHA
ENV VERIFLOW_BUILD_TIME=$VERIFLOW_BUILD_TIME
COPY --from=build /app/package.json /app/pnpm-workspace.yaml /app/tsconfig.base.json /app/docker-compose.yml ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared packages/shared
COPY --from=build /app/apps/api apps/api
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/src/main.js"]
