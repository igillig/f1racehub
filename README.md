# F1 RaceHub

Dashboard en tiempo real para telemetría de Fórmula 1, construido con Next.js y Node.js. En vivo consume el feed oficial de F1 vía SignalR; fuera de sesión hace replay de sesiones archivadas desde la API gratuita de [OpenF1](https://openf1.org).

![F1 Dashboard](https://img.shields.io/badge/Next.js-14-black?style=flat-square&logo=next.js)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue?style=flat-square&logo=typescript)
![Tailwind CSS](https://img.shields.io/badge/Tailwind-3-38B2AC?style=flat-square&logo=tailwind-css)
![Node.js](https://img.shields.io/badge/Node.js-20-339933?style=flat-square&logo=node.js)
[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%99%A5-ea4aaa?style=flat-square&logo=github-sponsors)](https://github.com/sponsors/ivangillig)

## Características

- 🏎️ **Clasificación en vivo** — posiciones actualizadas en tiempo real
- ⏱️ **Tiempos de sector** — con indicadores de colores (púrpura = mejor general, verde = mejor personal, amarillo = en progreso)
- 🔴 **Estado de neumáticos** — compuesto y edad con indicadores visuales
- 🏁 **Estado de pista** — bandera verde, amarilla, safety car, VSC, red flag, a cuadros
- 📊 **Info de sesión** — tiempo restante, vuelta actual (con cero padding), tipo de sesión
- 🗺️ **Mapa de circuito** — posiciones de pilotos en tiempo real, avatar al hover con pointer hacia el dot
- 📻 **Radio de equipos** — capturas de audio de comunicaciones
- 🚨 **Race Control** — mensajes oficiales con banner animado estilo FIA
- ⚠️ **Track Violations** — límites de pista y penalizaciones
- 🌡️ **Datos meteorológicos** — temperatura de pista/aire, humedad, viento
- 👁️ **Contador de espectadores** — visitantes en vivo deduplicados por sesión de browser

## Arquitectura

```
Browser (Next.js 14)
  └─ useF1DataSSE.ts (EventSource → /api/sse)
       └─ Next.js rewrite → proxy:4000
            └─ proxy/server.js (Node.js)
                 ├─ signalr-client.js  (F1 oficial SignalR — única fuente en vivo)
                 └─ replay.js          (sesiones archivadas — cuando no hay sesión activa)
```

El proxy normaliza todas las fuentes en un único stream SSE. El frontend nunca habla directamente con las APIs de F1.

En vivo todo sale de SignalR: tiempos, mini-sectores, neumáticos, banderas, clock, mapa (GPS), telemetría, radios y clima. OpenF1 se usa solo por su REST gratuita: archivo de sesiones para el replay, calendario y standings.

## Inicio Rápido

### Opción 1: Desarrollo Local

```bash
# Copiar variables de entorno
cp .env.example .env
cp proxy/.env.example proxy/.env

# Terminal 1 — Proxy (puerto 4000)
cd proxy
npm install
npm run dev

# Terminal 2 — Frontend (puerto 3000)
npm install
npm run dev

# Abrir http://localhost:3000
```

### Opción 2: Docker Compose

```bash
docker-compose up
# Abrir http://localhost:3000
```

## Modos del Proxy

Configurar `PROXY_MODE` en `proxy/.env`:

| Modo | Fuente | Credenciales |
|---|---|---|
| `auto` / `signalr` | Feed oficial de F1 (SignalR) en vivo; replay cuando no hay sesión | `F1_LIVETIMING_TOKEN` |
| `replay` | Solo demo: sesión archivada | No |

Con `auto`, el proxy conecta SignalR al arrancar; si no hay nada al aire pasa a replay, y el watchdog le pregunta al feed cada 60 s si empezó una sesión. Sin token solo hay demo.

## Variables de Entorno

### Frontend (`.env`)

```env
# URL del proxy (dejar vacío en producción — usa el rewrite de Next.js)
NEXT_PUBLIC_PROXY_URL=
```

### Proxy (`proxy/.env`)

```env
PROXY_MODE=auto

# Token JWT para F1 SignalR oficial (sin él solo hay demo)
# Extraerlo de DevTools en formula1.com — expira cada ~4 días
# F1_LIVETIMING_TOKEN=tu_token_jwt
```

## Scripts

### Frontend

| Comando | Descripción |
|---|---|
| `npm run dev` | Servidor de desarrollo |
| `npm run build` | Compilar para producción |
| `npm run start` | Servidor de producción |
| `npm run lint` | Linter |

### Proxy (`proxy/`)

| Comando | Descripción |
|---|---|
| `npm run dev` | Proxy con nodemon (recarga automática) |
| `npm start` | Proxy en producción |

## Tecnologías

### Frontend

- **Next.js 14** — App Router, React 18
- **TypeScript** — tipado estricto
- **Tailwind CSS** — utilidades CSS con tokens de tema F1
- **shadcn/ui** — componentes UI
- **Framer Motion** — animaciones
- **Formula1 Display** — fuentes tipográficas oficiales

### Backend (proxy)

- **Node.js 20**
- **ws** — WebSocket para SignalR
- **nodemon** — recarga en desarrollo

## Fuente de Datos

[OpenF1](https://openf1.org) es una API pública de telemetría de F1:

- **Tier gratuito** — REST API, ~30 req/min. Es lo único que se usa: replay, calendario y standings. Durante una sesión en vivo OpenF1 responde 401 a todo pedido anónimo; el proxy sirve su última copia cacheada.

El feed oficial de F1 (`livetiming.formula1.com`) provee datos vía SignalR con latencia ~200ms: mini-sectores, tiempos de sector en curso, estado de pista, clock de sesión y estado de knockout en clasificación. Requiere token JWT extraído de formula1.com (expira cada ~4 días).

Los datos en vivo solo están disponibles durante sesiones oficiales. Fuera de sesión, el proxy sirve automáticamente la última sesión archivada.

## Apoyar el proyecto

Si te gusta este dashboard y querés ayudar a mantener el hosting y el dominio, podés invitarme un café a través de GitHub Sponsors:

[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%99%A5-ea4aaa?style=flat-square&logo=github-sponsors)](https://github.com/sponsors/ivangillig)

Cualquier contribución ayuda a mantener el proyecto en línea. ¡Gracias!

## Contribuir

1. Fork el proyecto
2. Crea una rama (`git checkout -b feature/mi-feature`)
3. Commit los cambios (`git commit -m 'feat: descripción'`)
4. Push (`git push origin feature/mi-feature`)
5. Abre un Pull Request

## Disclaimer

Este proyecto no está afiliado, asociado, autorizado ni respaldado por Formula 1, FIA, o cualquiera de sus subsidiarias. Todos los nombres, marcas y logotipos son propiedad de sus respectivos dueños. Proyecto educativo y de código abierto.

## Licencia

MIT
