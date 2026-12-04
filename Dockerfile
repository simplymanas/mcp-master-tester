FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Install only the runtime dependencies (express and the MCP SDK).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Copy only what the npm package publishes.
COPY cli.js server.js ./
COPY public ./public

USER node
ENTRYPOINT ["node", "cli.js"]
