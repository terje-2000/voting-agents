FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production PORT=8080 DB_PATH=/data/valgomat.db
EXPOSE 8080
CMD ["node", "src/server.ts"]
