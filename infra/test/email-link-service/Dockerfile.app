# SYNTHETIC HARNESS IMAGE (W1 email-link service). Not a product Dockerfile.
#
# Assembled ONLY from host-built outputs of one clean checkout of an explicit commit (build-images.sh). There is no
# network access during the build (docker build --network=none) and no package manager runs here: the inherited
# product Dockerfiles run pnpm install / apt-get inside the build, which cannot succeed on this machine without
# trusting an intercepting CA, and that is not done.
#
# Layout and runtime mirror apps/api/Dockerfile's and apps/worker/Dockerfile's runtime stages (same pinned base, the
# same /app tree with the workspace node_modules), so `node dist/src/main.js` (API) and `node dist/main.js` (worker)
# run unchanged product code. One image serves the API and the harness driver; the worker image derives from it
# (Dockerfile.worker) only to add the NSS tools.
FROM mcr.microsoft.com/playwright:v1.61.1-noble@sha256:5b8f294aff9041b7191c34a4bab3ac270157a28774d4b0660e9743297b697e48
ARG ELK_SOURCE_COMMIT
ARG ELK_SOURCE_TREE
RUN printf '%s' "$ELK_SOURCE_COMMIT" | grep -Eq '^[0-9a-f]{40}$' && printf '%s' "$ELK_SOURCE_TREE" | grep -Eq '^[0-9a-f]{40}$'
LABEL org.opencontainers.image.revision=$ELK_SOURCE_COMMIT \
      veriflow.elk.source-tree=$ELK_SOURCE_TREE \
      veriflow.elk.role=app \
      veriflow.elk.synthetic-harness=true
ENV VERIFLOW_BUILD_SHA=$ELK_SOURCE_COMMIT
WORKDIR /app
COPY package.json pnpm-workspace.yaml tsconfig.base.json ./
COPY node_modules node_modules
COPY packages/shared/package.json packages/shared/package.json
COPY packages/shared/dist packages/shared/dist
COPY packages/shared/node_modules packages/shared/node_modules
COPY apps/api/package.json apps/api/package.json
COPY apps/api/dist apps/api/dist
COPY apps/api/prisma apps/api/prisma
COPY apps/api/node_modules apps/api/node_modules
COPY apps/worker/package.json apps/worker/package.json
COPY apps/worker/dist apps/worker/dist
COPY apps/worker/node_modules apps/worker/node_modules
RUN test -f /app/apps/api/dist/src/main.js && test -f /app/apps/worker/dist/main.js \
  && test -f /app/packages/shared/dist/index.js && command -v openssl >/dev/null
WORKDIR /app/apps/api
CMD ["node", "dist/src/main.js"]
