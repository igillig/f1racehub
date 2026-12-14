# F1 RaceHub

Dashboard de Fórmula 1 en tiempo real, construido con Next.js y Node.js. En vivo consume el feed oficial de la F1 (SignalR); fuera de sesión reproduce la última sesión grabada, así que siempre hay algo en pantalla.

![Next.js](https://img.shields.io/badge/Next.js-14-black?style=flat-square&logo=next.js)
![TypeScript](https://img.shields.io/badge/TypeScript-5-blue?style=flat-square&logo=typescript)
![Tailwind CSS](https://img.shields.io/badge/Tailwind-3-38B2AC?style=flat-square&logo=tailwind-css)
![Node.js](https://img.shields.io/badge/Node.js-20-339933?style=flat-square&logo=node.js)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?style=flat-square&logo=sqlite)
[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%99%A5-ea4aaa?style=flat-square&logo=github-sponsors)](https://github.com/sponsors/ivangillig)

## Características

### Timing
- 🏎️ **Clasificación en vivo**: posiciones, gap al líder e intervalo, con los formatos propios de carrera y de clasificación (vueltas de diferencia, knockout por segmento).
- ⏱️ **Mini-sectores y tiempos de sector** a medida que ocurren, no al cerrar la vuelta (púrpura = mejor general, verde = mejor personal, amarillo = sin mejora).
- 🔴 **Neumáticos**: compuesto, stint y vueltas de uso.
- 📈 **Posiciones ganadas/perdidas** desde la largada, con la posición de grilla.
- 🅿️ **Boxes**: quién está en el pit lane en el momento.
- 📱 **Vista móvil** propia y tabla adaptable: el divisor entre la tabla y el mapa se arrastra, y las columnas se compactan según el ancho.

### Pista
- 🗺️ **Mapa del circuito** con la posición GPS de cada auto. Si no hay trazado disponible, se genera a partir de una vuelta. Zoom, rotación y estilo configurables.
- 📟 **Telemetría del piloto fijado**: velocidad, RPM, marcha, acelerador y freno.
- 🏁 **Estado de pista**: verde, amarilla, SC, VSC, roja y bandera a cuadros, con el tiempo restante de sesión.
- 🌡️ **Clima**: temperatura de aire y pista, humedad, viento y lluvia.

### Comunicaciones
- 📻 **Radios de equipo** con **transcripción y traducción** EN/ES. Cuando hay dos voces, se distingue al piloto del ingeniero.
- 🚨 **Race Control**: mensajes de la FIA, investigaciones, penalizaciones y límites de pista.

### Experiencia
- ⏳ **Retraso de transmisión** configurable (0–60 s) para no adelantarte a la TV. Cada espectador elige el suyo.
- ⏪ **Modo demo** fuera de sesión, con barra para moverse por la sesión grabada.
- 📅 **Calendario**, páginas por Gran Premio y **campeonato** de pilotos y constructores.
- 🌐 Español / inglés, tour guiado para nuevos usuarios y contador de espectadores en vivo.

## Arquitectura

```
Browser (Next.js 14)
  └─ useF1DataSSE.ts (EventSource → /api/proxy/api/sse)
       └─ Next.js rewrite → proxy:4000
            └─ proxy/server.js (Node.js)
                 ├─ stream-buffer.js      ventana de frames para espectadores con retraso
                 ├─ signalr-client.js     feed oficial de la F1: única fuente en vivo; graba todo
                 │    └─ signalr-processor.js   mensaje del feed → estado (vivo y replay)
                 ├─ radio-transcriber.js  radio → texto (OpenAI) con cache en SQLite
                 ├─ replay.js             demo: reproduce una grabación del feed
                 ├─ static-archive.js     archivo oficial de la F1: reemplaza grabaciones y completa la temporada
                 ├─ circuit-map.js        trazado de circuitos que multiviewer no tiene, desde el GPS grabado
                 └─ session-store.js      SQLite: grabaciones, caches y transcripciones
```

- El proxy normaliza todo en **un único stream SSE** compartido. El frontend nunca habla directamente con las APIs de la F1.
- **En vivo** todo sale de SignalR: tiempos, mini-sectores, neumáticos, banderas, reloj, GPS, telemetría, radios y clima.
- **Fuera de sesión**, el demo reproduce la última sesión **grabada del propio feed** por el mismo procesador que usa el vivo, al ritmo original.
- **Archivo**: se guarda una temporada (13 meses, ~2 GB). Cuando la F1 publica una sesión en su archivo oficial, reemplaza a la grabada en vivo, y las sesiones que faltan se bajan de ahí.
- El proxy le pregunta al feed cada minuto si hay sesión al aire y pasa solo de demo a vivo y de vuelta.
- El retraso de transmisión ocurre **en el browser**: el proxy manda un solo stream, y cada cliente retiene los frames el tiempo que eligió. Al conectarse, el proxy le entrega el estado de ese momento pasado, no el presente.

## Inicio rápido

### Desarrollo local

```bash
cp .env.example .env
cp proxy/.env.example proxy/.env

# Terminal 1 — proxy (puerto 4000)
cd proxy
npm install
npm run dev

# Terminal 2 — frontend (puerto 3000)
npm install
npm run dev
```

Abrir http://localhost:3000. El demo reproduce las sesiones guardadas en `proxy/data/f1-sessions.db`. Una base nueva no tiene ninguna: con una cuenta de F1, `node scripts/import-archive.js <session_key>` (desde `proxy/`) trae una del archivo oficial, y el proxy completa la temporada solo si `ARCHIVE_SYNC` no está en `false`.

### Docker Compose

```bash
docker-compose up
```

El compose usa una red externa `apps` (`docker network create apps` la primera vez) y guarda el SQLite en el volumen `proxy-data`.

## Modos del proxy

`PROXY_MODE` en `proxy/.env`:

| Modo | Fuente | Credenciales |
|---|---|---|
| `auto` / `signalr` | Feed oficial de la F1 en vivo; demo cuando no hay sesión | Cuenta de F1 (`F1_USERNAME` / `F1_PASSWORD`) |
| `replay` | Solo demo | No |

## Variables de entorno

### Frontend (`.env`)

| Variable | Descripción |
|---|---|
| `NEXT_PUBLIC_SITE_URL` | URL pública, para SEO (canonical, sitemap, OG). |
| `NEXT_PUBLIC_PROXY_URL` | URL del proxy desde el browser. **Vacío en producción**: se usa el rewrite `/api/proxy` de Next.js. |
| `NEXT_PUBLIC_STREAM_URL` | Opcional: origen público solo para el SSE, para que no pase por Next.js. |
| `INTERNAL_PROXY_URL` | Destino del rewrite. Se fija durante `next build`, así que en Docker va como build arg. |
| `NEXT_PUBLIC_PLACES_EVERY_MIN` | Cada cuántos minutos la tabla muestra las posiciones ganadas (default 5). |
| `RESEND_API_KEY`, `CONTACT_TO_EMAIL`, `CONTACT_FROM_EMAIL` | Formulario de contacto, vía [Resend](https://resend.com). |
| `REVALIDATE_SECRET` | Opcional: habilita `POST /api/revalidate` para refrescar calendario y standings. |

### Proxy (`proxy/.env`)

| Variable | Descripción |
|---|---|
| `PROXY_MODE` | `auto` (default) o `replay`. |
| `F1_USERNAME`, `F1_PASSWORD` | Cuenta de F1. El proxy inicia sesión y renueva el token solo (vence cada ~4 días). Probar con `node scripts/f1-login.js`. GPS y telemetría requieren suscripción a F1 TV. |
| `F1_LIVETIMING_TOKEN` | Respaldo: token copiado del browser, si no se usa la cuenta. |
| `OPENAI_API_KEY` | Habilita la transcripción de radios. Sin key, los clips se muestran sin texto. |
| `OPENAI_TRANSCRIBE_MODEL` / `OPENAI_TRANSLATE_MODEL` | Modelos de transcripción y traducción (default `gpt-transcribe` / `gpt-4o-mini`). |
| `RADIO_TRANSCRIBE` | `false` apaga la transcripción sin sacar la key. |
| `DB_PATH` | Ruta del SQLite (default `proxy/data/f1-sessions.db`). |
| `RECORDING_RETENTION_DAYS` | Días de sesiones guardadas (default 395). |
| `ARCHIVE_SYNC` | `false` desactiva la descarga automática del archivo oficial (~2 GB por temporada). |
| `SSE_GZIP` | `false` manda el stream sin comprimir (por defecto va con gzip, ~7× menos subida por espectador). |

El detalle de cada una está en los `.env.example`.

## Endpoints del proxy

| Ruta | Descripción |
|---|---|
| `GET /api/sse?delay=<ms>` | Stream de estado. `delay` define desde qué momento empieza. |
| `GET /api/state` | Estado actual completo. |
| `GET /status` | Modo del proxy y espectadores (liviano). |
| `GET /health` | Diagnóstico: fuentes, sesión, grabaciones, transcripción. |
| `GET /replay/status`, `POST /replay/seek` | Posición del demo y salto a un instante (solo desarrollo). |
| `GET /replay/recordings`, `POST /replay/select` | Sesiones reproducibles y cambio de la que pasa el demo (solo desarrollo). |
| `GET /api/{sessions,meetings,drivers,championship_*}` | Passthrough a OpenF1 con cache persistido (OpenF1 rechaza pedidos durante las sesiones en vivo). |

## Scripts

| Comando | Dónde | Descripción |
|---|---|---|
| `npm run dev` / `build` / `start` / `lint` | raíz | Frontend |
| `npm run dev` / `npm start` | `proxy/` | Proxy con o sin recarga automática |
| `node scripts/f1-login.js` | `proxy/` | Prueba el login con la cuenta de F1 |
| `node scripts/verify-replay.js [key]` | `proxy/` | Pasa una grabación entera por el procesador y muestra el estado |
| `node scripts/import-archive.js [key]` | `proxy/` | Trae del archivo oficial una sesión, o sin `key` todas las de la ventana de retención |

## Tecnologías

**Frontend**: Next.js 14 (App Router), React 18, TypeScript estricto, Tailwind CSS, componentes al estilo shadcn/ui, Framer Motion, lucide-react, react-joyride y las fuentes Formula1 Display.

**Proxy**: Node.js 20 (ES modules), `ws` para el WebSocket de SignalR, `better-sqlite3` para grabaciones, caches y transcripciones, y la API de OpenAI para speech-to-text y traducción.

**Infra**: Docker Compose y GitHub Actions. Solo las ramas `release/*` disparan un deploy.

## Fuentes de datos

- **Feed oficial de la F1** (`livetiming.formula1.com/signalrcore`): datos por evento con ~200 ms de latencia. Requiere iniciar sesión con una cuenta de F1, y los datos de GPS y telemetría requieren además una suscripción a F1 TV. Su archivo estático (`/static`) guarda la transmisión completa de cada sesión terminada.
- **[OpenF1](https://openf1.org)**, solo su REST gratuita: calendario y campeonato, que el feed no trae. Durante una sesión en vivo OpenF1 rechaza los pedidos anónimos, así que el proxy sirve su última copia cacheada.

## Apoyar el proyecto

Si te gusta este dashboard y querés ayudar a mantener el hosting y el dominio, podés invitarme un café en GitHub Sponsors:

[![Sponsor](https://img.shields.io/badge/Sponsor-%E2%99%A5-ea4aaa?style=flat-square&logo=github-sponsors)](https://github.com/sponsors/ivangillig)

## Contribuir

1. Hacé un fork del proyecto.
2. Creá una rama (`git checkout -b feature/mi-feature`).
3. Commiteá los cambios (`git commit -m 'feat: descripción'`).
4. Pusheá la rama (`git push origin feature/mi-feature`).
5. Abrí un Pull Request contra `main`.

## Disclaimer

Este proyecto no está afiliado, asociado, autorizado ni respaldado por Formula 1, la FIA ni ninguna de sus subsidiarias. Todos los nombres, marcas y logotipos pertenecen a sus respectivos dueños. Es un proyecto educativo y de código abierto.

## Licencia

MIT
