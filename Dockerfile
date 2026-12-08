# Browser MCP — Docker image (Playwright + Chromium included)
# Build: docker build -t browser-mcp .
# Run:   docker run -e BROWSER_MCP_KEY=<long-random-key> -p 3000:3000 browser-mcp
FROM mcr.microsoft.com/playwright:v1.65.2-noble
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY client.js ./
ENV PORT=3000
EXPOSE 3000
CMD ["node", "src/server.js"]
