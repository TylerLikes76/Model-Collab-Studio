FROM node:22-slim
WORKDIR /srv/app
COPY package.json ./
COPY app/server.mjs app/index.html app/icon.png app/icon.svg ./app/
COPY app/welcome-audio ./app/welcome-audio
ENV NODE_ENV=production
ENV CLOUD_MODE=1
ENV PORT=3847
EXPOSE 3847
CMD ["node", "app/server.mjs"]
