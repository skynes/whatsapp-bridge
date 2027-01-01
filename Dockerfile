FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY *.js LICENSE THIRD_PARTY.md ./
RUN install -d -m 0700 -o node -g node /app/data
USER node
ENV HOST=0.0.0.0 PORT=3082 DATA_DIR=/app/data ALLOW_NON_LOOPBACK=true
RUN node --input-type=module -e "import { Vault } from './store.js'; const vault = await new Vault(process.env.DATA_DIR, Buffer.alloc(32)).init(); await vault.close()"
EXPOSE 3082
CMD ["node", "server.js"]
