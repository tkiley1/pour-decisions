FROM --platform=linux/amd64 node:20-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY server.js db.js ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

USER 65534:65534

CMD ["node", "server.js"]
