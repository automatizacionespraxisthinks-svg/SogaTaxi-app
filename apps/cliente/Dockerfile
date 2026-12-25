# La aplicación del cliente (15/12/2026).
#
# Igual que la del conductor: el contexto es la RAÍZ del monorepo y la
# dirección de la API se incrusta al compilar, con VITE_API_BASE.

FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@10.28.2 --activate
WORKDIR /app

ARG VITE_API_BASE
ENV VITE_API_BASE=$VITE_API_BASE

COPY . .
RUN pnpm install --frozen-lockfile
# Sin la dirección de la API no se construye: le hablaría a su propio dominio.
RUN test -n "$VITE_API_BASE"
RUN pnpm --filter @tax/shared build && pnpm --filter @tax/cliente build


FROM nginx:1.29-alpine AS runtime
COPY apps/cliente/nginx.conf /etc/nginx/conf.d/default.conf
# Con un error en la configuración no se publica: sigue la versión anterior (24/12/2026).
RUN nginx -t
COPY --from=build /app/apps/cliente/dist /usr/share/nginx/html

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1
