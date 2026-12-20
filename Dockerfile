FROM node:24.18.1-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install -g npm@11.16.0 && npm ci

FROM node:24.18.1-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:24.18.1-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

RUN addgroup -S codevalanche && adduser -S codevalanche -G codevalanche

COPY --from=builder --chown=codevalanche:codevalanche /app/.next/standalone ./
COPY --from=builder --chown=codevalanche:codevalanche /app/.next/static ./.next/static
COPY --from=builder --chown=codevalanche:codevalanche /app/public ./public
COPY --from=builder --chown=codevalanche:codevalanche /app/package.json ./package.json

USER codevalanche
EXPOSE 3000
CMD ["node", "server.js"]
