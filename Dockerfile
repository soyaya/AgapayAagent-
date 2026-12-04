FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY server ./server
COPY src ./src
COPY public ./public
COPY scripts/deploy-lib.mjs scripts/deploy.mjs scripts/testnet.mjs scripts/testnet-smoke.mjs ./scripts/
COPY zk/lib.mjs ./zk/lib.mjs
COPY zk/build/balance_threshold.zkey zk/build/balance_threshold.vkey.json zk/build/solvency.zkey zk/build/solvency.vkey.json ./zk/build/
COPY zk/build/balance_threshold_js ./zk/build/balance_threshold_js
COPY zk/build/solvency_js ./zk/build/solvency_js
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3000
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server/server.js"]
