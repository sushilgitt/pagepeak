FROM node:22-alpine
# Chromium runs the lab speed test for password-protected stores (lab.server.ts).
RUN apk add --no-cache openssl chromium
WORKDIR /app
EXPOSE 3000

COPY package.json package-lock.json ./
# Root workspace only: extensions are deployed by the Shopify CLI, not this server.
RUN npm ci --ignore-scripts --workspaces=false --no-audit --no-fund && npm cache clean --force

COPY . .
RUN npx prisma generate && npm run build && npm prune --omit=dev --workspaces=false --no-audit --no-fund

ENV NODE_ENV=production
ENV CHROME_PATH=/usr/bin/chromium
CMD ["npm", "run", "docker-start"]
