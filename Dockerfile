# Dependencies are installed in the full image (it has the build tools some
# packages need) and copied into the slim one that runs.
FROM node:22-bookworm AS deps

WORKDIR /app

COPY package.json package-lock.json ./

# Exactly the versions from package-lock.json, without dev tools.
RUN npm ci --omit=dev

FROM node:22-bookworm-slim

ENV NODE_ENV=production

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Not root. Settings and secrets come from the environment (docker-compose
# passes .env); .env itself is not copied into the image (.dockerignore).
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.HTTP_PORT || 3000) + '/health/live').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "./index.js"]
