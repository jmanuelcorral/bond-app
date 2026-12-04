---
name: bond-preview
description: Exponer una web o app dinámica (React, Vite, API, informe de QA interactivo) que corre dentro del contenedor hacia el navegador del usuario en el anfitrión sin publicar puertos Docker.
---

# Exponer una web o informe interactivo (`bond-app preview`)

Los contenedores de `bond-app` no publican puertos Docker (`-p`). Para mostrar una web (React, Vite, servidor HTTP o informe de QA dinámico) al usuario en su navegador:

1. **Arranca tu servidor escuchando en `127.0.0.1:<puerto>`** (o `0.0.0.0`) dentro del contenedor, en background para no bloquear tu turno:
   - Ejemplo Vite/React: `nohup npm run dev -- --host 127.0.0.1 --port 5173 >/tmp/preview.log 2>&1 &`
   - Ejemplo servidor Node/estático: `nohup npx serve -l tcp://127.0.0.1:4173 dist >/tmp/preview.log 2>&1 &`
2. **Abre el túnel hacia el anfitrión**:
   ```sh
   bond-app preview 5173          # puerto local automático en el host
   bond-app preview 13000 --same  # mismo puerto en el host (1:1 -> 127.0.0.1:13000)
   bond-app preview 5173 8080     # puerto local específico en el host (127.0.0.1:8080)
   ```
   Devuelve JSON con la URL local en el anfitrión (`{"ok":true,"url":"http://127.0.0.1:<local_port>",...}`).
   - El túnel reenvía TCP puro por `docker exec` (soporta HTTP, rutas absolutas y WebSockets/HMR).
   - Para listar túneles activos: `bond-app preview list`.
   - Para cerrar un túnel: `bond-app preview close 5173`.
3. **Comunica la URL al usuario** (o dile que también puede abrir/gestionar puertos web desde el menú **«⋯» → «Abrir puerto web…»** en `herdr-app`).

## Reglas importantes

- Nunca expongas credenciales, tokens ni `.env` en la web servida.
- Si es un reporte estático puntual (HTML/CSS/JS o ficheros sueltos) y prefieres no dejar un proceso servidor corriendo, usa `/workspace/artifacts` (skill `bond-artifacts`).
