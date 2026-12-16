# Build + run the ergo-games-rng service.
FROM node:20.19-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY test ./test
# test/sdk.test.ts imports ../sdk/src and tsconfig includes sdk/src; without this tsc fails (exit 2).
COPY sdk ./sdk

RUN npm run build

FROM node:20.19-bookworm-slim AS runtime

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY contracts ./contracts
COPY scripts ./scripts

ENV NODE_ENV=production
ENV PORT=4400

EXPOSE 4400

CMD ["node", "dist/src/index.js"]
