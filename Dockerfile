FROM node:24-slim

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

# Single stage: the npm scripts compile with tsc, so dev dependencies stay in the image.
RUN mkdir /app && chown node:node /app
WORKDIR /app
USER node

COPY --chown=node:node package.json package-lock.json ./
RUN npm ci && rm -rf /home/node/.npm

COPY --chown=node:node tsconfig.json tsconfig.test.json README.md WRITEUP.md ./
COPY --chown=node:node src ./src
COPY --chown=node:node test ./test
COPY --chown=node:node docs ./docs
COPY --chown=node:node ui ./ui
RUN npm run build && mkdir data logs

COPY docker-entrypoint.sh /usr/local/bin/watcher-entrypoint

ENTRYPOINT ["sh", "/usr/local/bin/watcher-entrypoint"]
CMD ["--help"]
