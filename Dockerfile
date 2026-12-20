FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    fonts-liberation \
    fonts-dejavu-core \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /srv/app
COPY package.json ./
COPY app/server.mjs app/index.html app/icon.png app/icon.svg ./app/
COPY app/welcome-audio ./app/welcome-audio
ENV NODE_ENV=production
ENV CLOUD_MODE=1
ENV CHROME_BIN=/usr/bin/chromium
ENV PORT=3847
EXPOSE 3847
CMD ["node", "app/server.mjs"]
