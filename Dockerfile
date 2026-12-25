FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY assets ./assets

# The state dir is ephemeral on Fly; src/persist.js mirrors it to the private gist on every change.
RUN mkdir -p /app/data

EXPOSE 8080
CMD ["node", "src/index.js"]
