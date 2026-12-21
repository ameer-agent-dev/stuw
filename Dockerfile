FROM node:22-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
RUN mkdir -p /data/artifacts && chown -R node:node /data /app
USER node
EXPOSE 8787
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["serve", "--config", "/etc/stuw/stuw.yaml"]
