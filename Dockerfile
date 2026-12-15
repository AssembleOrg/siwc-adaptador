# Adaptador SIWC: sin dependencias de ejecución; Node 24 ejecuta TypeScript borrable directo.
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
ENV NODE_ENV=production \
    SIWC_PUERTO=8790 \
    SIWC_DIR=/datos/credenciales
EXPOSE 8790
CMD ["node", "src/servir.ts"]
