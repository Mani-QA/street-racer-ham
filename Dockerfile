FROM node:24-slim

WORKDIR /app

COPY package.json server.js index.html icon.png three.module.min.js ./
COPY addons ./addons
COPY functions ./functions

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "server.js"]
