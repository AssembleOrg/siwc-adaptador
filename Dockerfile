# Adaptador SIWC: sin dependencias de ejecución; Node 24 ejecuta TypeScript borrable directo.
FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
# Carpeta persistente: un volumen vacío hereda dueño y permisos de la imagen (node, 0700).
RUN mkdir -p /datos/credenciales && chown -R node:node /datos && chmod 700 /datos /datos/credenciales
USER node
ENV NODE_ENV=production \
    SIWC_PUERTO=8790 \
    SIWC_DIR=/datos/credenciales
EXPOSE 8790
CMD ["node", "src/servir.ts"]
