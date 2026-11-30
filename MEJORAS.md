# Mejoras pendientes

Revisión del 2026-11-29, enfocada en cómo recibimos y mostramos los datos y en
preparar la app para más espectadores. Complementa `PERFORMANCE.md` (local,
gitignoreado), que tiene las mediciones del stream y el plan de infraestructura
(gzip, sacar Next del camino del SSE, `nofile`, fan-out en el edge): eso no se
repite acá.

Orden: primero lo que pesa por espectador, después la estructura.

---

## 1. Proxy: costo por espectador

### 1.1 ✅ `/health` se usa como polling de estado, y es caro
**Hecho (2026-11-30):** evento `status` en el SSE, `/status` sin SQLite, `/health` cacheado. También se fue el polling de `/api/viewers` de `TopBar`.

Cada pestaña del dashboard pega a `/health` dos veces al montar y después cada
15 s (`useF1DataSSE.ts`). La landing pollea cada 15 s, y cada **5 s** cuando
la cuenta regresiva llega a cero (`src/app/page.tsx`): justo el pico de
arranque de sesión, cuando entran todos juntos. Cada llamada ejecuta
en el hilo del fan-out `listSessions()` (`SELECT *` + `JSON.parse` de cada
payload) y un `COUNT` sobre `radio_transcripts`, ambos síncronos
(better-sqlite3). A 5.000 espectadores son ~330 req/s bloqueantes.

- Corto plazo: cachear el objeto de `/health` 10–30 s.
- Mejor: un endpoint liviano `/status` (`mode`, `signalrRunning`, viewers)
  para el front, y dejar `/health` para monitoreo.
- Lo ideal: que el modo viaje por el propio SSE (evento `status` cuando
  cambia). El dashboard deja de pollear del todo.

### 1.2 La grabación de SignalR: todavía no la consume el replay
`persistMessage()` (signalr-client.js) guarda cada mensaje del feed como
`signalr:<Topic>` en `session_events`, pero el replay sigue leyendo el archivo
de OpenF1 (`laps`, `location`, …). Las dos cosas conviven en la misma tabla.

**Hecho en `feature/signalr-replay`**: el replay reproduce la grabación por
el mismo procesador que el vivo, se graba el snapshot y la escritura va en
lotes. Ver CLAUDE.md, "Replay desde la grabación del feed".

Pendiente: borrar el archivo de OpenF1 (`session-downloader.js` y el replay
REST) cuando haya sesiones grabadas nativamente con snapshot (Abu Dhabi), y
pasar a `Position.z` el trazado de circuitos nuevos (`circuit-map.js`).

### 1.3 ✅ Reconexión sin jitter
**Hecho (2026-11-30):** backoff exponencial 2 s → 30 s con jitter ×0,5–1,5.

`onerror` reconecta a 5 s fijos. Después de un deploy o un reinicio del proxy
todos los clientes vuelven en la misma ventana, y cada uno se lleva un snapshot
completo (~33 KB), o snapshot + 60 s de frames si tiene delay. Backoff
exponencial con jitter (p. ej. 1–10 s al azar, tope 30 s).

### 1.4 Eventos de control y backlog sin backpressure
`broadcastSSE()` escribe `initial`/`reset` con `client.write()` directo, sin
pasar por `writeFrame()`. En cada vuelta del loop de replay sale el estado
completo a todos de golpe. Lo mismo pasa con el arranque con delay en
`/api/sse` (snapshot + todos los frames de la ventana). Pasarlos por la misma
lógica de `MAX_PENDING_BYTES`.

### 1.5 Passthrough de OpenF1 sin coalescing
En un cache miss, N pedidos simultáneos al mismo `cacheKey` salen todos hacia
OpenF1. Guardar la promesa en vuelo por key y que los demás la esperen.

### 1.6 ✅ Endpoints de debug abiertos en producción
**Hecho (2026-11-30):** `/api/debug/*` da 403 en producción; las rutas comparan `pathname`. `/api/state` sigue abierto (lo usa `useNextF1Session`).

`/api/state` (estado completo, ~45 KB, serializado en cada pedido),
`/api/debug/signalr` (20 mensajes por topic, pretty-printed) y
`/api/debug/retired` responden en prod. Hoy el proxy no está expuesto, pero el
punto 4 de `PERFORMANCE.md` lo expondría. Cerrarlos como `/replay/*`
(`NODE_ENV`). De paso: comparan `req.url ===` en vez de `pathname`, así que
cualquier query string los rompe.

### 1.7 `clientId` sin validar
Viene del query string tal cual. `landingViewers` tiene TTL pero no tope de
tamaño, y el conteo de espectadores se puede inflar. Validar formato UUID y
limitar el tamaño del Map.

### 1.8 `fetchJSON` de OpenF1 sin timeout
`openf1-rest.js` no pone `AbortSignal.timeout`. Un fetch colgado frena la
descarga del archivo o el replay REST sin límite. El passthrough sí tiene 8 s.

---

## 2. Frontend: render

### 2.1 Se reconstruye y reordena toda la tabla en cada frame
`processData()` rehace los 22 `Driver`, recalcula colores y reordena en cada
frame (hasta 10 Hz), aunque el frame traiga solo GPS. `drivers` es un array
nuevo cada vez y no hay ningún `React.memo` en la app, así que `TimingBoard`,
`TrackMap`, `TeamRadios` y `MobileTimingBoard` se re-renderizan enteros 10
veces por segundo.

- Sacar las posiciones GPS (`trackX/Y/T`, `trackFixes`) de `Driver`: que el
  mapa las lea de un store/ref propio. Es lo que más frames dispara.
- Recalcular orden y derivados solo cuando cambió `timing`.
- `React.memo` en `DriverRow` con comparación por piloto.

### 2.2 `car_data` de los 22 autos en estado de React
Se hace `setCarData()` con el objeto completo en cada frame que lo trae, y la
UI muestra un solo piloto. Mínimo: guardarlo en un ref y exponer solo el
seleccionado. (El filtrado en el proxy es el punto 1 de `PERFORMANCE.md`.)

### 2.3 El reloj re-renderiza todo lo que usa `sessionInfo`
`setSessionInfo()` corre cada segundo solo para `remainingTime`. Darle su
propio estado o componente.

### 2.4 `useF1DataSSE.ts` hace tres trabajos en 1.300 líneas
Partirlo en:
1. **Transporte**: EventSource, cola, delay, watchdog, reconexión.
2. **Reducer del protocolo**: frame → estado acumulado. Puro, y testeable con
   frames grabados (hoy no hay tests).
3. **Derivados**: orden, colores de sector, gaps de qualy, vuelta más rápida.

El protocolo ya está tipado (`ProxyState` en `types/f1.ts`), así que el corte
es mecánico.

### 2.5 Autos sin GPS en el mapa
`Position.z` manda `0,0` para los autos en el garage. El mapa los ubica por
estimación y aparecen repartidos por la pista (visto en el replay de la Qualy
de Lusail, y pasa igual en vivo). Deberían ir al pit lane o no dibujarse.

### 2.6 Menores
- Dedupe de race control con `findIndex` dentro de `filter` (O(n²) sobre 200).
  Usar un `Set` de claves.
- `formatLapTime` arma strings que después `parseLapTime` vuelve a parsear
  para ordenar. Ordenar por los segundos crudos de `timingRef`.

---

## 3. Proxy: estructura

### 3.1 Estado global mutable + `broadcastSSE("update", payload)`
Todas las fuentes mutan `currentState` en el lugar y llaman
`broadcastSSE("update", x)`, pero el payload se ignora: el flush lee
`currentState`. Una API `markDirty()` explícita dejaría claro el contrato.

### 3.2 Duplicaciones
- `replay.js` tiene su propio `retryStartReplay()`, que duplica
  `startReplaySupervised()` de server.js. Su loop limpia el estado a mano en
  vez de usar `clearCurrentState()`, y por eso no vacía la cola de
  transcripción.
- Decodificación base64 + inflate repetida en `processPosition` y
  `processCarData`.
- El parseo de mensajes SignalR está duplicado entre `connect()` y
  `probeLiveSession()`.
- `calendar.ts` y `championship.ts` tienen cada uno su fetch con
  reintentos y fallback al proxy. Unificar en un helper.

### 3.3 El loop del replay rehace trabajo en cada vuelta
Cada vuelta llama `startReplay()`, que vuelve a preguntarle a OpenF1 la última
sesión (`findLatestFinishedSession`) y relee topics enteros de SQLite (`laps`
se lee completo en `findRaceStart` y en `resolveTotalLaps`). Cachear por
`session_key`.

### 3.4 SQLite
- `session-store.js` hace `prepare()` en cada llamada (solo el insert de
  SignalR está cacheado). Preparar una vez.
- `listSessions()` parsea el JSON de todas las sesiones para cualquier uso.

### 3.5 Menores
- `session-downloader.js` loguea con el tag `[session-db]`, que no está en la
  tabla de tags de CLAUDE.md.
- `processPitStopSeries` sigue procesando un topic que `/signalrcore` no
  entrega (verificado en Lusail 2026). Es inocuo; borrarlo si se confirma que
  no vuelve.
- `eslint-config-next@16` con `next@14`: verificar que `npm run lint` corra.

---

## Hecho en esta pasada

- **Código muerto borrado**: `Header.tsx`, `SessionInfo.tsx`, `TrackStatus.tsx`,
  `ui/separator.tsx` y la dependencia `@radix-ui/react-separator`;
  `COUNTRY_FLAGS`; los tipos `TeamRadio` y `F1State`; en el proxy,
  `deepMerge`, `getPitWindowStatus`, `keepFirstSegment` y `getSignalRWindow`;
  props y locals sin uso en `DriverRow`, `TimingBoard` y `TrackMap`.
- **Protocolo SSE tipado**: `ProxyState` ahora describe el frame real (deltas
  parciales, `location_fixes`, transcripciones, `qualifying_part`), y
  `useF1DataSSE` lo usa en vez de `any`. No queda ningún `any` en `src/`.
- **Bug**: un `connect()` del watchdog de conexión podía ser cerrado 5 s
  después por un reconnect que `onerror` ya había agendado. Ahora `connect()`
  cancela el pendiente.
- **Comentarios**: se sacaron las referencias a MQTT, tier pago y
  credenciales que ya no existen, y se acortaron los comentarios que contaban
  la historia del bug en vez del porqué (la historia queda en CLAUDE.md y en
  git). Se corrigieron dos JSDoc que habían quedado arriba de la función
  equivocada.
