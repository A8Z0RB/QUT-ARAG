FROM node:22-alpine

WORKDIR /app
COPY server ./server

ENV NODE_ENV=production
ENV PORT=8795
ENV DATA_DIR=/data

RUN mkdir -p /data && chown -R node:node /app /data
USER node

EXPOSE 8795

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8795/api/health || exit 1

CMD ["node", "server/index.mjs"]
