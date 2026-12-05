FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Install only the runtime dependencies (express and the MCP SDK).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Copy only what the npm package publishes.
COPY cli.js server.js record.js ./
COPY public ./public

USER node
# An absolute path, so `docker run -w <folder>` can run the checks in a mounted folder.
ENTRYPOINT ["node", "/app/cli.js"]
