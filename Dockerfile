FROM node:22-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS build
RUN test "$(node --version)" = v22.24.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

FROM alpine:3.25
RUN apk upgrade --no-cache && apk add --no-cache libstdc++ ca-certificates \
    && addgroup -g 1000 node && adduser -D -u 1000 -G node node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
ADD --chmod=0644 --checksum=sha256:c738ae413cf561f174e34f6961f8ca458aae2369a73640dda6234c629b98bcc4 https://raw.githubusercontent.com/nodejs/node/v22.24.0/LICENSE /usr/local/LICENSE
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY *.js LICENSE THIRD_PARTY.md ./
RUN mkdir /app/data && chown node:node /app/data && chmod 0700 /app/data
USER node
ENV HOST=0.0.0.0 PORT=3082 DATA_DIR=/app/data ALLOW_NON_LOOPBACK=true
RUN node --input-type=module -e "import { Vault } from './store.js'; const vault = await new Vault(process.env.DATA_DIR, Buffer.alloc(32)).init(); await vault.close()"
EXPOSE 3082
CMD ["node", "server.js"]
