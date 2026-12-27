FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y cpulimit unzip ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
ENV DATA_DIR=/data PORT=3000
EXPOSE 3000 25565
CMD ["node","server.js"]
