FROM node:24-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY tests ./tests

RUN npm run build && npm prune --omit=dev

ENV NODE_ENV=production
ENV TZ=Asia/Ho_Chi_Minh
ENV PORT=10000

EXPOSE 10000

CMD ["npm", "start"]
