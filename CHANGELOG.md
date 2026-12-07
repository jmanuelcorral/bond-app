# Changelog

## v0.3.31 — 2026-12-07

### Novedades

- **Memoria del contenedor por ticket.** Los tickets llevan ahora una columna `memory_gib` (entero de 2 a 64 GiB, `NULL` = la memoria del orquestador, `BOND_APP_MEMORY`): el contenedor se crea con ese tamaño al lanzar el run y el menú `⋯` de cada tarjeta del tablero añade **«Memoria del contenedor…»**, que la cambia en cualquier momento y, si hay run vivo, la aplica en caliente con `docker update --memory` sin reiniciar el contenedor. El formulario de nuevo ticket incluye el campo **«Memoria GiB»** (vacío = por defecto).

## v0.3.30 — 2026-12-04

### Novedades

- **Túnel web por `docker exec` (`bond-app preview` y «Abrir puerto web…»).** Añadido [src/core/port-tunnel.ts](src/core/port-tunnel.ts), rutas `GET/POST /api/v1/runs/:id/tunnels` y `DELETE /api/v1/runs/:id/tunnels/:port`, el comando `bond-app preview <puerto>` dentro del contenedor, la skill inyectada [.agents/skills/bond-preview/SKILL.md](.agents/skills/bond-preview/SKILL.md) y el diálogo **«Abrir puerto web…»** en el menú `⋯` de `bond-board` para exponer apps React/Vite/API o informes QA al navegador del anfitrión en `127.0.0.1:<efímero>` sin publicar puertos Docker.

## v0.3.29 — 2026-12-03

### Cambios

- **Puerto por defecto `6969`.** Cambiado el puerto por defecto de `bond-app` de `3000` a `6969` en configuración, CLI, servicio, instalador (`app:install`) y `config.js` de los mods para evitar colisiones con apps web locales en el `3000` (`BOND_APP_PORT` y `--port` siguen teniendo prioridad).

## v0.3.28 — 2026-12-03

### Cambios

- **SDK de .NET 10 en el runner.** `install_tool_dotnet()` en [runner/setup.sh](runner/setup.sh) instala `dotnet-sdk-10.0` (actualizada también su descripción en [src/runner/tool-catalog.ts](src/runner/tool-catalog.ts)).

### Correcciones

- **Lanzar tickets de Azure Repos sin credencial de GitHub.** El diálogo de lanzamiento en [app/mods/bond-board/main.js](app/mods/bond-board/main.js) ahora comprueba las credenciales según los hosts reales del ticket (`github.com` y/o `dev.azure.com` / `*.visualstudio.com`) en lugar de exigir siempre GitHub.

## v0.3.27 — 2026-12-03

### Novedades

- **Limpieza de recursos huérfanos (`Ajustes → Avanzado` y `bond-app clean`).** Añadidos `GET/POST /api/v1/cleanup`, el bloque **Limpieza** en [app/mods/bond-settings/main.js](app/mods/bond-settings/main.js) y el subcomando `bond-app clean` (`--dry-run`, `--images`, `--all-instances`, `--json`) en [src/cli.ts](src/cli.ts) para detectar y eliminar contenedores, volúmenes colgantes (`bond-ws-run-*`), redes, máquinas `hc`, capturas antiguas e imágenes `<none>` de runs ya cerrados sin tocar runs activos.

### Correcciones

- **Navegador del host (Playwright MCP) en Windows (#15).** `ensureFfmpeg()` y `startRunMcp()` en [src/core/host-browser.ts](src/core/host-browser.ts) pasan `shell: process.platform === 'win32'` (entrecomillando argumentos con espacios) al lanzar `npx.cmd` para evitar el error `spawn EINVAL` en Node 22 sobre Windows.

## v0.3.26 — 2026-12-03

### Correcciones

- **Importar `window as win` en `app/mods/*/api.js`.** `bondAppCommand()` comprobaba `win()?.platform === "windows"` sin haber importado `window as win` desde `"herdr"`, por lo que en Windows seguía cayendo en `sh -c` al pulsar *actualizar* o *diagnóstico* desde la app.

## v0.3.25 — 2026-12-03

### Novedades

- **Actualizar pin de `pi` a `1.7.0`.** Actualizado `PI_VERSION=1.7.0` (`@earendil-works/pi-coding-agent`) en [runner/versions.env](runner/versions.env).

## v0.3.24 — 2026-12-03

### Novedades

- **`bond-app diagnose --issue` abre la issue y la carpeta del `.zip`.** Al crear una issue con `gh`, `revealIssueAndZipCommands()` en [src/cli.ts](src/cli.ts) abre la URL en el navegador y muestra el `.zip` ya seleccionado en el explorador (`explorer /select,<zip>` en Windows, `open -R` en macOS, `xdg-open` en Linux) para arrastrarlo directamente.

## v0.3.23 — 2026-12-03

### Correcciones

- **Arranque de runs en Windows (`hc machine add --via`).** `viaCommandFor()` en [src/runner/hc-client.ts](src/runner/hc-client.ts) invoca ahora `/home/runner/.config/bond-app/via.sh` (inyectado con permisos `0755` por `prepareAgentEnv()` en [src/core/orchestrator.ts](src/core/orchestrator.ts)), eliminando las comillas simples y espacios del `--via` que `CreateProcess` en Windows dividía provocando `Syntax error: Unterminated quoted string` al conectar `hc`.

## v0.3.22 — 2026-12-03

### Correcciones

- **`bond-app diagnose --issue` y comandos de mods en Windows.** Eliminado `shell: process.platform === 'win32'` al invocar `gh` en [src/cli.ts](src/cli.ts) para no romper títulos con espacios ni `&`, y actualizado `bondAppCommand()` en los mods (`app/mods/*/api.js`) para usar `powershell -NoProfile -NoExit -Command` en lugar de `sh -c` cuando la ventana corre en Windows.

## v0.3.21 — 2026-12-02

### Correcciones

- **Reintentos en descargas del build de la imagen runner (#12).** `fetch_verified()` en [runner/setup.sh](runner/setup.sh) añade `--retry 4 --retry-delay 2 --retry-all-errors` a `curl` para absorber errores transitorios del CDN de GitHub (p. ej. HTTP `618`) al construir `bond-app-runner:p5`.

## v0.3.20 — 2026-12-02

### Correcciones

- **Ruta de `herdr-app` en Windows (`~/.config/herdr-app`).** Confirmado en Windows 11 que `herdr-app.exe` guarda su socket, layouts y mods en `%USERPROFILE%\.config\herdr-app` (como en Linux/macOS) y no en `%APPDATA%\herdr-app`. Actualizado `defaultHerdrAppHome()` en [src/core/paths.ts](src/core/paths.ts) y [README.md](README.md) para instalar y abrir el layout `bond` en la ruta real.

## v0.3.19 — 2026-12-02

### Correcciones

- **Resolver `herdr-app` en `defaultLocalBinDir()` aunque no esté en `PATH`.** `openHerdrApp()` ([src/cli.ts](src/cli.ts)) y `herdrAppPath()` ([scripts/app-install.ts](scripts/app-install.ts)) buscan ahora en `%LOCALAPPDATA%\Programs\bond` (Windows) / `~/.local/bin` (POSIX) como fallback cuando `herdr-app` aún no figura en el `PATH` de la sesión actual.

## v0.3.18 — 2026-12-02

### Correcciones

- **Icono de `bond` en el lanzador de Windows (`bond.lnk`).** Añadido [app/brand/bond-app.ico](app/brand/bond-app.ico) (16/32/48/256 px) y configurado `$s.IconLocation` en [scripts/app-install.ts](scripts/app-install.ts) para que el acceso directo del menú Inicio en Windows muestre el icono de `bond` en lugar del icono genérico de `.cmd`.

## v0.3.17 — 2026-12-02

### Correcciones

- **Arranque del servicio y logs del orquestador en Windows (#11).** `defaultNpmGlobalRoot()` en [src/core/service.ts](src/core/service.ts) pasa `shell: true` al invocar `npm.cmd root -g` en `win32` para que la tarea programada de `schtasks` apunte al paquete global en lugar de la caché efímera de `_npx`, y [src/cli.ts](src/cli.ts) copia también la salida a `orchestrator.log` cuando el servicio corre en Windows con `--as-service`.

## v0.3.16 — 2026-12-02

### Correcciones

- **Añadir `%LOCALAPPDATA%\Programs\bond` al `PATH` de usuario en Windows.** `bond-app setup` registra automáticamente la carpeta de binarios (`herdr-app.exe`, `hc.exe`, `herdr-core.exe`) en el `PATH` de usuario de Windows mediante PowerShell (`[Environment]::SetEnvironmentVariable('Path', ..., 'User')`) cuando aún no está presente, evitando que falle al ejecutar `herdr-app` o `hc` tras la instalación.

## v0.3.15 — 2026-12-01

### Novedades

- **Abrir contenedor en VS Code.** Nuevo botón **«VS Code»** junto a `Shell` en la cabecera de sesión y opción **«Abrir en VS Code»** en el menú de tarjetas/`⋯` (`POST /api/v1/runs/:id/vscode`). Configura `remoteUser: "runner"` en Dev Containers (`nameConfigs/<containerName>.json`) para conservar los permisos de los agentes y abre `code --folder-uri vscode-remote://attached-container+...` directamente sobre `/workspace/hub` o `/workspace/repo`.

## v0.3.14 — 2026-12-01

### Correcciones

- **Docker-in-Docker con cgroup v2 (`kind` / `systemd`).** [runner/entrypoint.sh](runner/entrypoint.sh) mueve los procesos iniciales a `/sys/fs/cgroup/init` y habilita los controladores en `cgroup.subtree_control` antes de arrancar `dockerd`, evitando que el cgroup raíz pase a `domain threaded` y permitiendo crear `/init.scope` en nodos `kind` dentro de «Docker en el run».

## v0.3.13 — 2026-12-01

### Correcciones

- **Login de agentes sin `tmux` en el host (macOS, #10).** Cuando `tmux` no está instalado (`spawn tmux ENOENT`), `DefaultAgyLoginDriver` arranca un demonio PTY `512x60` con `python3` dentro del propio contenedor de login (`src/core/login-pty.ts`), enviando teclas y códigos OAuth por `stdin` al FIFO para que funcionen `claude`, `agy`, `codex`, `copilot` y `az login` sin instalar `tmux` en el equipo.
- **Abrir «Artefactos…» desde el menú.** `openArtifacts()` mantiene vivo el cierre del overlay hasta completar `POST /api/v1/runs/:id/artifacts/session` para abrir el navegador sin cancelar la petición.

## v0.3.12 — 2026-12-01

### Correcciones

- Incluida `.agents/skills/bond-artifacts/SKILL.md` en el paquete npm (`package.json`) para que la inyección automática de la skill funcione también al instalar vía `npm`.

## v0.3.11 — 2026-12-01

### Novedades

- **Visor web de artefactos y skill `bond-artifacts`.** Nueva acción **«Artefactos…»** en el menú de tarjetas y sesión (`POST /api/v1/runs/:id/artifacts/session`, `GET /api/v1/runs/:id/artifacts` y visor web `/runs/:id/artifacts/`) que lista, previsualiza (para ver o imprimir reportes HTML, capturas, PDFs y logs), descarga individualmente o empaqueta en `.tar.gz` los ficheros de `/workspace/artifacts` vía `docker exec`, sin abrir puertos en Docker. La skill `bond-artifacts` se inyecta automáticamente en el contenedor al arrancar (`startRun` / `launchHubTeam`) y al recargarlo con una nueva imagen (`upgradeRunContainer`).
- **Detección de límites semanales con fecha, auto-reanudación y avisos de cooldown.** `stuck.ts` detecta frases como *«hit your weekly limit»* y parsea fechas con mes, día y zona horaria (`Dec 1, 1pm (Europe/Madrid)`). `checkStuckAgents()` programa `resume_at` automáticamente, registra el cooldown por agente y la UI avisa en **Nuevo ticket**, **Lanzar run** y **Relanzar con resumen** sin bloquear el lanzamiento.
- **Análisis de hub agnóstico de agente.** `analyzeHub` elige un agente configurado disponible (`pi`, `claude`, `codex`, `agy`, `copilot`) sin asumir que todo usuario tiene `pi`, inyecta sus credenciales en el `HOME` temporal y, si falla por límite de presupuesto, deja el run en `waiting` con `resume_at` programado para reintentar el análisis.

## v0.3.10 — 2026-11-30

### Novedades

- **Activar capacidades nuevas y defaults actuales al actualizar un contenedor.** El diálogo **«Actualizar contenedor…»** (disponible en `waiting` y `blocked` también con la imagen al día) muestra las casillas de **Navegador del host (Playwright MCP)**, **Comprimir contexto (headroom)** y **Docker en el run** pre-marcadas según los valores por defecto actuales del tipo de ticket (en hubs antiguos deja marcado «Navegador del host» por defecto). `POST /api/v1/runs/:id/upgrade-container` acepta `{ host_browser, compress_context, docker, apply_defaults }` y solo guarda los cambios en el ticket cuando el nuevo contenedor arranca con éxito.

## v0.3.9 — 2026-11-30

### Novedades

- **Actualizar contenedores de runs en caliente.** Los runs en `waiting` o `blocked` con una imagen distinta a la actual muestran *«Imagen desactualizada»* en la tarjeta y la acción **«Actualizar contenedor…»** en el menú `⋯` (`POST /api/v1/runs/:id/upgrade-container`). Reemplaza el contenedor de forma atómica con rollback si falla, conservando `/workspace` (mediante volumen exclusivo `bond-ws-<runId>` en runs nuevos o *tar stream* en runs anteriores) y las sesiones de los agentes.
- **Acciones directas y scroll en «Análisis del hub».** El diálogo «Análisis del hub» fija cabecera y botones, muestra su contenido con scroll y ofrece directamente **«Aprobar arreglos»**, **«Seguir sin ellos»** y **«Desbloquear…»** según corresponda (también disponibles en el diálogo «Desbloquear…»).

### Correcciones

- Al actualizar el contenedor de un run, el relé de «Navegador del host» se desacopla del contenedor anterior antes de eliminarlo.

## v0.3.8 — 2026-11-30

### Novedades

- **«Nuevo hub…» y «Nuevo catálogo…» desde el menú `☰`.** Diálogo guiado para crear el repo en GitHub o Azure (o usar uno vacío), elegir la rama base por repo y abrir las PRs de configuración de `bond` en hubs, o preparar un catálogo (`bond catalog create`).
- **Ahorro de contexto en la imagen (`rtk` y `headroom`).** Nuevo grupo opcional «Ahorro de contexto» en Ajustes → Imagen: `rtk 1.2.1` (edición OSS) con hooks/plugins en los cinco agentes (`pi`, Claude Code, Codex, Copilot y `agy`), y `headroom 0.45.0` (con su modelo Kompress pre-cacheado para trabajar offline, sin telemetría ni acceso a tokens de suscripción) con su MCP local en `pi`, Claude Code y Codex.
- **«Comprimir contexto (headroom)» en «Nuevo ticket».** Pasa los proveedores propios de `pi` (API compatible con OpenAI y clave propia) por el proxy de `headroom` en `127.0.0.1:8787`; se desactiva con su motivo cuando el agente usa login de suscripción.
- **«Navegador del host».** Chrome propio de la máquina para los agentes del run conectado mediante `@playwright/mcp` y relé `docker exec`, con carpetas de descargas y capturas en solo lectura por run.
- **Menú `☰` y diálogo «Tema…».** Nuevo menú con acceso a Hubs, Catálogos y Tema (modo claro/oscuro, temas instalados y «Más temas» desde terminalcolors.com).
- **Opciones de «Nuevo ticket» por tipo.** En un hub vienen marcadas por defecto las opciones de equipo (Docker, Navegador del host, Modo loop, Comprimir contexto y Login de Azure si hay sesión); en un repo suelto solo Bondificar.

### Correcciones

- Los diálogos **«Desbloquear»** (`nudge`) y **«Análisis del hub»** ofrecen el botón **«Seguir sin ellos»** cuando los huecos pendientes son solo opinión del agente de hub (`missing_repo`, `agent_not_ready`).
- «Aprobar arreglos» indica qué arreglos fallaron y por qué; `bond-app diagnose` incluye los últimos runs y los eventos del run más reciente.
- Ajustes de alineación y disposición en la barra de título y en el diálogo de temas.

## v0.3.7 — 2026-11-27

### Cambios

- La imagen del runner instala bond 1.17.1: la skill `loop-lead` ya no da por hecho que bond-app limita el push dentro del run. Reconstruye la imagen para tenerla.

## v0.3.6 — 2026-11-27

### Novedades

- **Tenant y suscripción de Azure en «Nuevo ticket».** Con «Login de Azure» marcado, eliges el tenant y la suscripción entre los que ve tu sesión de Azure. Los tenants aparecen por su nombre, que bond-app pide a `az` al iniciar sesión. Por defecto se usan la suscripción por defecto de la sesión y su tenant. Si tu sesión ya existía, vuelve a iniciar sesión una vez para que se guarden los nombres.
- **Ajustes → Azure → «Tenant» (opcional):** indica en qué tenant inicia sesión `az` (`az login --tenant`). Úsalo si tus suscripciones están en otro tenant que tu cuenta. Azure DevOps va aparte, con su PAT.
- **Sin restricciones de bond-app a `git push` dentro del run.** Ya no se instala el hook `pre-push` que solo dejaba subir la rama del run. En los runs existentes se quita, así que los hooks propios de los repos vuelven a funcionar. La entrega que hace bond-app (su push y la PR) mantiene sus comprobaciones.

### Correcciones

- El orquestador arrancado a mano (`bond-app start`) también escribe en `orchestrator.log`, así que `bond-app diagnose` recoge sus errores.

## v0.3.5 — 2026-11-27

### Correcciones

- **Equipos de hub con agentes distintos de pi.** Al crear un ticket de hub, bond-app comprobaba los agentes del equipo contra `BOND_APP_IMAGE_AGENTS`, que por defecto solo lleva pi, y daba «The runner image has no codex (it carries pi)» aunque la imagen los llevara. Ahora usa los agentes que la imagen trae de verdad, según su manifiesto. `BOND_APP_IMAGE_AGENTS` sigue mandando si está definida.
- **azure-cli en la imagen cuando se usa Azure.** La imagen se construye sin azure-cli por defecto y Ajustes no tenía forma de pedirlo, así que el login de Azure acababa en timeout con la pantalla en blanco. Ahora la reconstrucción incluye azure-cli si hay Azure DevOps o una sesión de Azure configurados, o si ya se intentó el login de Azure sin él.
- **Login de un agente que no está en la imagen.** Antes esperaba 2 minutos con la pantalla en blanco y acababa en timeout. Ahora lo dice al momento («codex no está en la imagen del runner: márcalo en Ajustes → Agentes y reconstruye la imagen»). Si el comando falla nada más arrancar, el error queda en pantalla y en el rastro del login.
- **Issues de `bond-app diagnose --issue`:** el texto lleva el último intento de login de cada agente, por si el zip no llega a adjuntarse.

## v0.3.4 — 2026-11-27

### Novedades

- **Rastro de los logins de los agentes.** Cada intento (Claude, codex, copilot, agy, Azure) queda en `login-<agente>.log`, en la carpeta de datos. Se guarda cuándo empezó, si apareció la URL y cómo terminó. Si falla, también el final de la pantalla del agente, sin códigos OAuth, tokens ni claves. `bond-app diagnose` los incluye, junto con la versión de `tmux`.

## v0.3.3 — 2026-11-27

### Correcciones

- **La imagen del runner se construye en arm64 (Mac con Apple Silicon)** ([#6](https://github.com/jmanuelcorral/bond-app/issues/6)). `setup.sh` descargaba las herramientas para developer en su versión amd64 y el build fallaba con «package architecture (amd64) does not match system (arm64)». Ahora cada descarga (hc, herdr, yq, delta, starship, uv, go, rustup, bun, kubectl y terraform) usa la arquitectura de la imagen, con su sha256 arm64 de la misma fuente oficial. La receta cambia, así que Ajustes marcará la imagen como desactualizada hasta reconstruirla.
- **Los logins de los agentes sin la imagen construida** ya no fallan con «pull access denied». Nunca intentan descargarla de Docker Hub y dicen que la construyas primero; Ajustes y el asistente te llevan a Imagen.

## v0.3.2 — 2026-11-27

### Correcciones

- **macOS: el orquestador no arrancaba como servicio** ([#5](https://github.com/jmanuelcorral/bond-app/issues/5)). `bond-app start` se niega a arrancar si el servicio de usuario está activo, para no tener dos orquestadores en el mismo puerto. Pero launchd da el servicio por activo mientras lo arranca, así que el servicio se veía a sí mismo, salía y launchd lo relanzaba en bucle. Ahora el servicio arranca con `bond-app start --as-service`. En macOS también se reconoce el nombre que launchd da al proceso, así que basta con actualizar y reiniciar el servicio (`bond-app service restart`).
- **`bond-app update` con bond de Homebrew:** antes fallaba con `EEXIST` y se paraba sin actualizar bond-app. Ahora actualiza bond por la misma vía por la que se instaló: `brew upgrade jmanuelcorral/tap/bond`, npm o `bond update` para su binario. Si bond no se puede actualizar, avisa y sigue con bond-app. `bond-app setup` hace lo mismo cuando bond está por debajo del mínimo.
- **Ajustes → Avanzado:** «Actualizar», «Exportar diagnóstico» y «Abrir issue en GitHub» abrían su espacio detrás del diálogo y parecía que no hacían nada. Ahora Ajustes se cierra, el espacio sale delante y, si algo falla, aparece un aviso.

## v0.3.1 — 2026-11-27

### Novedades

- **Aviso de versión nueva.** El orquestador consulta en npm la última versión de bond-app y de bond al arrancar y después una vez al día. Si hay una nueva, la barra de estado lo dice («bond-app 0.3.2 disponible: actualizar») y al pulsarlo se ejecuta `bond-app update` en un espacio propio. En Ajustes → Avanzado, el bloque **Versiones** muestra la versión instalada y la última, con «Comprobar ahora» y «Actualizar». Se desactiva con `BOND_APP_UPDATE_CHECK=0`.
- **Informar de un problema.** `bond-app diagnose` reúne en un zip:
  - los logs del orquestador y de herdr-app;
  - `doctor` y las versiones (bond, hc, herdr-app, docker);
  - el servicio y los últimos runs, sin títulos ni historias.

  Los tokens y las credenciales se sustituyen por `***`, y funciona aunque el orquestador no arranque. Con `--issue` enseña lo que va a enviar y, si lo confirmas, abre una issue en GitHub con `gh`; el zip lo arrastras tú a la issue. Los dos están también en Ajustes → Avanzado.
- **Relanzado automático cuando falla la compactación.** Si la compactación de pi no cabe en el máximo de salida del modelo, pi avisa con «Auto-compaction failed» y el agente sigue hasta llenar el contexto. Ahora bond-app lo relanza solo con un traspaso, con el mismo tipo y nombre. Si al mismo agente le vuelve a pasar en menos de 30 minutos, el run espera a la persona. El presupuesto agotado nunca se relanza solo. Se desactiva con `BOND_APP_AUTO_RELAUNCH=0`.

### Correcciones

- **macOS:** el orquestador no arrancaba como servicio. launchd lo lanza con un PATH mínimo, sin `docker` (OrbStack, Docker Desktop), `hc` ni `bond`, y ahora el servicio guarda el PATH con el que se instaló. Al pasar de 0.3.0 a 0.3.1, ejecuta una vez `bond-app service install` después de `bond-app update`: el `update` de la 0.3.0 solo reinicia el servicio. Desde la 0.3.1, `bond-app update` reescribe el servicio antes de reiniciarlo, así que los arreglos del servicio llegan solos.
- El panel Agentes ya no muestra como segundo orquestador a un delegado que trabaja en la raíz del hub.
- En Ajustes → Avanzado, el botón del estado de la instalación se llama «Volver a comprobar»: «Actualizar» parecía actualizar bond-app.

## v0.3.0 — 2026-11-27

### Novedades

- **Modo loop** (tickets de hub): gru ejecuta un plan aprobado con el equipo sin que estés delante, una vuelta de revisión por iteración.
  - Se activa por ticket («Nuevo ticket» → Opciones → «Modo loop», con sus iteraciones o sin límite) y se arranca desde el run con **«Iniciar loop»**. Ahí eliges el plan («Historia del ticket» o un fichero de `docs/plans/`), las iteraciones y tus instrucciones para gru, que quedan al principio del registro del loop (`docs/loops/<run>.md`).
  - Con el loop en marcha: **«Mensaje a gru»**, Pausar, Reanudar y Parar en el panel Agentes. El equipo pregunta a gru con `bond-app ask`. gru cierra cada vuelta con `bond-app loop next`, te pide ayuda con `bond-app loop needs-human` (el run queda en espera hasta que tú lo decidas) y termina con `bond-app loop finish`: con `pass` se entrega como siempre; con `fail`, el run espera.
  - bond-app lleva la cuenta: al llegar al máximo de iteraciones pide la evaluación, y tras varias vueltas seguidas sin avance (Ajustes → Avanzado) para el loop. gru puede subir las ramas del run para probarlas en entornos, nunca a una rama principal.
  - Necesita bond 1.17.0 (skills `loop-lead` y `loop-member`), que la imagen del runner ya instala. Si el hub ya tiene su propia copia de esas skills, se respeta, y lo que añade bond-app no entra en el git del hub.
- **Login de Azure en los runs:**
  - Ajustes → Azure → «Iniciar sesión en Azure…» inicia sesión con código de dispositivo (`az login` en un contenedor efímero). Desde ahí se elige la suscripción por defecto y se cierra la sesión. `bond-app doctor` muestra la cuenta, la suscripción y cuándo caduca (unos 90 días).
  - «Nuevo ticket» → Opciones → **«Login de Azure»**, marcado cuando hay sesión, con la suscripción si hay varias. Los agentes del run usan `az` sin `az login`, con tus permisos (la casilla lo avisa). La sesión llega al run por stdin (ficheros 0600 en `~/.azure`) y se va con el contenedor.
- **Relanzar un agente con resumen** (clic derecho sobre el agente): se cierra y arranca otro, del mismo tipo o de otro, que lee un traspaso de lo hecho (sesión, git y decisiones, sin secretos). Funciona aunque el agente se haya quedado sin contexto o sin presupuesto.
- **Agentes atascados:** el run avisa cuando un agente se queda con el contexto lleno o sin presupuesto, y ofrece relanzarlo con resumen o **reanudarlo solo** cuando vuelva su presupuesto.
- **Análisis del hub:**
  - Si lo que falta es solo la opinión del agente de análisis, «Seguir sin ellos…» arranca el equipo igualmente.
  - Los resultados salen como una línea de avisos en el panel Agentes, con un diálogo de detalle.
  - Mientras se analiza, el panel muestra «Analizando el hub · m:ss» y la pestaña inicial explica qué está pasando.

### Cambios

- gru, el líder de un run de hub, arranca sin pedir permisos (como el resto de agentes del run).
- pi compacta antes en modelos de contexto pequeño también dentro de los runs.

### Correcciones

- Los hubs de Azure Repos se detectan en «Nuevo ticket», y su URL se acepta en el campo del hub. El análisis del hub propone repos de Azure.
- El panel Agentes enseña el espacio donde está gru y cierra el de `bond-init` que sobra si abriste el run mientras se analizaba. Cancelar o borrar un run cierra todos sus espacios.
- El aviso de gru pidiendo a una persona ya no desaparece a los dos segundos.

## v0.2.2 — 2026-11-26

### Correcciones

- `bond-app doctor` y «Estado de la instalación» (Ajustes → Avanzado) ya no dan `mod:bond-titlebar` como desactualizado justo después de instalar: comparaban el `version.js` generado (con la versión real) con el de ejemplo del paquete.

## v0.2.1 — 2026-11-26

### Correcciones

- **`npx @jmanuelcorral/bond-app setup` deja bond-app instalado de verdad.** Hasta ahora, en una máquina limpia el instalador quedaba con bond-app 0.1.6 en el PATH (sin `doctor`, `service`, `update` ni `uninstall`): bond 1.16.8 traía su propio comando `bond-app` con una bond-app 0.1.x dentro, y el instalador, ejecutado con `npx`, se daba por instalado al ver la copia temporal de npx. Ahora:
  - comprueba bond-app en la instalación global de npm (`npm ls -g`), no en el PATH;
  - exige bond 1.16.9, que ya no trae el comando `bond-app`, y lo pone al día antes que bond-app;
  - `bond-app update` actualiza también bond primero: antes npm se negaba a instalar bond-app encima del comando de bond (`EEXIST`).
- **`bond-app doctor` distingue herdr-app sin librerías del sistema:** «installed but cannot start: missing system library libxcb.so.1», con los paquetes que faltan (Debian/Ubuntu `libxcb1 libxkbcommon0`, Arch `libxcb libxkbcommon`). Antes decía «not found».
- Sin el aviso «SQLite is an experimental feature» de Node 22 al ejecutar `bond-app`.
- La imagen del runner instala bond 1.16.9 (`runner/versions.env`): reconstrúyela desde el asistente o Ajustes → Imagen.

Verificado en contenedores limpios de Debian (node:22, con bond 1.16.8 previo) y Arch (Node 26, máquina nueva): setup instala bond y bond-app globales, `bond-app doctor` funciona y la segunda ejecución no cambia nada.

## v0.2.0 — 2026-11-25

### Novedades

- **Tickets desde una PR o rama remota (GitHub y Azure DevOps):**
  - «Nuevo ticket» empieza con **De cero** | **Desde una PR**. Desde una PR se busca (filtros: dónde —Todas, GitHub, Azure— y de quién —Todas, Asignadas a mí, Mías—) o se pega la URL de una PR o de una rama; título e historia salen de la PR y siguen editables, repo y ramas quedan fijos. Las PRs de forks y las cerradas salen deshabilitadas con el motivo.
  - El run trabaja sobre la rama de la PR (checkout de `origin/<rama>`) y la entrega solo avanza esa rama (fast-forward, nunca fuerza): la PR existente se actualiza. Si la rama remota avanzó, la entrega se detiene con un mensaje claro y conserva el trabajo.
  - API: `GET /api/v1/prs/search?q=&repo=&host=&mine=`, `GET /api/v1/prs/resolve?url=` y `source_pr_url` en `POST /api/v1/tickets` (id `gh-<owner>-<repo>-pr-<n>` o `az-<org>-pr-<n>`; una PR respalda un solo ticket).
- **Hubs desde una PR, también en Azure DevOps:**
  - El modo hub funciona con hubs y repos de Azure Repos, y entiende las URLs relativas de `hub.toml` (`url = "../repo"`), como git con los submódulos. Cada repo se monta y se entrega con la credencial de su host.
  - La PR del propio hub monta el hub en su rama; la PR de un repo que está en un hub propone ese hub (selector **Hub** en el alta). Los repos con la rama de la PR van en ella y el resto en su base; las PRs asociadas se enseñan en el alta, se actualizan al entregar y cada PR enlaza a sus hermanas.
- **Un run de hub abre una sola sesión: gru.** El líder trabaja desde el hub con la historia y el estado de cada repo, en su propia pestaña, y solo abre agentes por repo con `bond team` si se lo pides (antes se abría un agente por repo sin preguntar).
- **Instalador:**
  - `npx -y @jmanuelcorral/bond-app@latest setup`: comprueba los requisitos (si falta Node 22.15+ o Docker usable sin sudo, dice cómo arreglarlo), instala o actualiza herdr-app y hc desde `releases.herdr.dev` verificando el sha256, instala bond y bond-app, el layout, los mods y los temas (y el lanzador si quieres), prepara `~/.bond-app`, deja el orquestador como servicio de usuario y abre herdr-app con el asistente. Se puede repetir; el primer `bond-app` sin setup lo propone.
  - `bond-app doctor [--json]`: el mismo diagnóstico sin tocar nada, con el arreglo de cada fallo; también en Ajustes → Avanzado («Estado de la instalación») y en `GET /api/v1/doctor`.
  - `bond-app service status|install|start|stop|restart|uninstall`: systemd `--user` en Linux, launchd en macOS y tarea programada al iniciar sesión en Windows.
  - `bond-app update` (bond-app, bond, mods y servicio; avisa si la imagen queda vieja) y `bond-app uninstall [--purge]` (quita solo lo que instaló; los datos, solo con `--purge`).
  - El asistente de primer arranque añade un paso opcional de **Azure DevOps y Jira**.
- **Windows** (x86_64, con Docker Desktop): rutas propias, permisos del token y la base de datos con ACL del usuario, acceso directo en el menú Inicio, tarea programada y CI en `windows-latest`. La carpeta de herdr-app se toma de `%APPDATA%\herdr-app` (o `HERDR_APP_HOME`). macOS, solo Apple Silicon (herdr-app no publica Intel).

### Cambios

- **«Docker en el run» marcado por defecto** en «Nuevo ticket»: se trabaja casi siempre con devcontainers. Se desmarca por ticket; el contenedor de un run con Docker va privilegiado (el aviso sigue en las opciones). En la API, un ticket sin `docker` sigue sin Docker.
- **Los skills nuevos de bond quedan en el repo:** antes de arrancar el agente, el run hace `bond sync` con el bond de la imagen y lo que reescribe va en su propio commit, `chore: bond sync (bond X.Y.Z)`, con tu identidad. La PR lo lleva aparte del trabajo del ticket y el agente empieza con el árbol limpio (antes, `bond tui` sincronizaba después de arrancar y esos cambios se mezclaban en la entrega).
- **Git dentro del run:** los agentes hacen commit con tu identidad (la misma que firma la entrega: la cuenta del PAT de Azure o tu login de GitHub con su noreply) y llegan al remoto con el token del run (un credential helper con un fichero 0600 por host, escrito por stdin). Pueden hacer `fetch`, `pull` y `push`, pero un hook `pre-push` solo deja pasar la rama del run: ni la base ni otras ramas, ni borrarla, ni pushes que no sean fast-forward, ni cambios en `.github/workflows`. La rama del run ya no sigue a la base (`--no-track`); la de una PR sigue a su rama remota. Antes no había identidad (`git commit` fallaba con «Author identity unknown») ni credenciales.
- `bond-app pr` dentro del run va por `docker exec` y un FIFO del contenedor, con un token propio del run: sin sockets montados ni puertos, así que funciona con cortafuegos (`ufw`) y con Docker Desktop.
- El análisis de un hub ya no bloquea el run por la configuración que el propio bond regenera al sincronizar (bond más nuevo en la imagen que en el hub): queda como aviso. Un cambio en cualquier otro fichero sigue bloqueando.
- Panel de Agentes: el líder de un run de hub tiene su pestaña aunque la shell `bond-init` sea el primer terminal, y esa pestaña se cierra cuando el líder ya se ve.

### Arreglos

- Seis pruebas de Jira arrancaban runs con el Docker real y cada `npm test` dejaba un contenedor y su red, hasta agotar las subredes de Docker.
- El servicio de usuario apunta a la instalación global de bond-app, no a la caché de `npx`.

## v0.1.6 — 2026-11-24

### Novedades

- **Sin timeout por defecto:** `timeout_minutes = 0` (el defecto) significa que el watchdog no termina nunca el run por tiempo, tampoco en cola; antes, al llegar al timeout se destruía el contenedor aunque el agente siguiera trabajando. En «Nuevo ticket» el campo vale 0 y el resumen dice «sin timeout».
- **Pantalla principal más limpia:**
  - Todo en español: columnas Listos, En curso, En espera, Terminados y Con error; «Ajustes»; el estado del run.
  - Las columnas se reparten todo el ancho; una vacía enseña solo una línea corta («Nada en espera»), y «Con error» solo aparece si tiene algo.
  - Los contadores de la barra de título llevan nombre («1 listo», «2 en curso») y filtran el tablero: queda solo esa columna, con sus tarjetas en rejilla y «Ver todas las columnas».
  - Tarjeta compacta:
    - estado y chip de la issue (VEL-123 o #42), que la abre;
    - título en dos líneas;
    - host, repo y rama;
    - agente y tiempo;
    - la acción principal (Lanzar, Entregar, Desbloquear…) al pasar el ratón.
  - Fuera de la tarjeta, el «Haz clic para…», la historia y las etiquetas «repo:» y «hub:».
  - La barra de estado enseña Azure DevOps y Jira cuando están configurados, y avisa si hay un herdr-app más nuevo esperando a reiniciar.
  - Las pestañas sin nombre se llaman por su agente («gru · pi»), no por su posición.
  - El panel de Agentes ya no repite el título y la rama de la cabecera.
- **Modo claro:** el botón del sol cambia la apariencia de herdr-app (`appearance` en su settings.json, al momento), que es lo que elige entre `bond-light` y `bond-dark`; antes no hacía nada. Los colores fijos de los mods (insignias de GitHub y Azure, estrella de favoritos, sol) salen ahora de una paleta con versión clara y oscura.
- **Alta de ticket en tres bloques (Qué · Dónde · Quién):** el diálogo «Nuevo ticket» se
  rehace. *Qué*: el origen (issue de GitHub, issue de Jira o a mano) con sus issues
  asignadas y su buscador; al elegir una se pliega y su texto queda como historia editable
  (lo que lee el agente). *Dónde*: el repo se elige aparte, porque no tiene por qué ser el
  de la issue (hay repos solo de issues); una lista con favoritos (★), recientes (↺), los
  repos de la organización de Azure DevOps y la búsqueda de GitHub, filtrable por origen,
  con la rama base por defecto de cada uno; una issue de GitHub precarga su repo, que se
  puede cambiar. Ya no se elige «Un repo» o «Hub existente»: si el repo trae `hub.toml`,
  el alta enseña «Tipo hub detectado» y el ticket va en modo hub (o, si se pide, como repo
  normal). En Jira, el filtro «Asignadas a mí» (activo por defecto) se aplica también a la
  búsqueda (`mine=1`, `assignee = currentUser()`). *Quién*: agente y modelo, y unas «Opciones» plegadas (bondificar, Docker
  en el run, timeout, tope y motor del equipo) con su resumen a la vista. El pie resume el
  ticket (repo, rama, agente) antes de crearlo. API nueva: `GET /api/v1/repos/suggest?q=`
  y `GET/PUT /api/v1/repos/favorites`; los favoritos se quitan también desde
  Ajustes → Avanzado.
- **Jira Cloud como historia y credenciales para los agentes (plan bond-app-azure-jira P2):**
  los tickets pueden vincular issues de Jira Cloud (`https://<sitio>.atlassian.net/browse/KEY-123`)
  como historia de usuario del run, con rama `feat/jira-<sitio>-<key>`.
  Ajustes añade la sección «Jira» (entre GitHub e Imagen) para configurar el sitio, email y API
  token (verificado mediante `/rest/api/3/myself`), con interruptor «Disponible para los agentes»
  activado por defecto.
  El alta de ticket en `bond-board` permite listar issues asignadas abiertas y buscar en Jira por texto
  o clave, rellenando la URL, el título y la historia (resumen + descripción en texto plano convertida
  desde Atlassian Document Format).
  Con «Disponible para los agentes» activado, las variables `JIRA_URL`, `JIRA_USERNAME` y `JIRA_API_TOKEN`
  se inyectan a los agentes del run por stdin en ficheros 0600 (`agent-env.d/jira.env`), sin pasar por
  `docker -e` ni argumentos.
- **Azure Repos:** tickets sobre repos de Azure DevOps (`dev.azure.com/<org>/<proyecto>/_git/<repo>`)
  con clon, push, PR (API REST de Azure Repos) y borrado de la rama al borrar el ticket.
  Ajustes → Azure DevOps guarda la organización y el PAT, que se comprueba al guardar y, si
  está activado «Disponible para los agentes del run», llega a los agentes como
  `AZURE_DEVOPS_ORG_URL`, `AZURE_DEVOPS_PAT` y `AZURE_DEVOPS_EXT_PAT` (`az devops`, skills de PR).
- **Base para dar credenciales a los agentes del run:** ficheros `agent-env.d/*.env` (0600,
  por stdin) que la máquina hc del run carga al arrancar su core, así que los heredan el
  agente, sus delegados y sus MCP. Sin `docker -e`. La usan las integraciones de Azure DevOps
  y Jira.
- **Docker en el run:** casilla «Docker en el run» al crear un ticket (marcada sola si el repo
  trae devcontainer) y grupo «Docker en el run» en Ajustes → Imagen (docker, buildx, compose y
  la CLI de devcontainers). Solo esos runs van con `--privileged`, su propio volumen para
  `/var/lib/docker` y `dockerd` dentro; dentro funcionan `docker run`, compose y
  `devcontainer up`. Si la imagen no lleva Docker, el run se bloquea con el aviso. El riesgo
  (el contenedor puede tomar el anfitrión en Linux) está documentado en AGENTS.md.
- **La imagen sale desfasada cuando cambia su receta:** el build guarda como etiqueta una huella
  de `runner/` (Dockerfile, `setup.sh`, `versions.env`, scripts; sin los `.md` ni el staging) y
  Ajustes → Imagen marca ⟳ «receta de la imagen actualizada en bond-app» si no coincide con la
  actual. Antes, un arreglo en `setup.sh` no avisaba de que había que reconstruir. Las imágenes
  sin la etiqueta salen desfasadas una vez.
- **El login de codex ya no pide pegar nada:** mientras dura, el orquestador escucha en
  `127.0.0.1:1455` (la vuelta que admite OpenAI, en tu propio equipo), recoge el regreso del
  navegador (solo la ruta esperada y el `state` de su propia URL), lo reenvía al contenedor y el
  navegador enseña «Listo». Si el puerto está ocupado, el diálogo pide pegar la dirección como
  antes.
- **«Login con ChatGPT…» y «Login con Copilot…» en Ajustes → Agentes:** el de codex enseña la
  URL de OpenAI y pide la dirección `127.0.0.1:1455/…` en la que acaba el navegador; el de
  copilot enseña el enlace de GitHub y el código en grande, con «Copiar código», y se cierra
  solo al autorizar. El de copilot avisa de que su token lleva permiso `repo`.
- **codex y copilot en los runs (backend):** login desde la API de Ajustes, como claude.
  codex, con la cuenta de ChatGPT (también las personales): URL de OpenAI y «pega la dirección
  a la que te llevó el navegador», que se reenvía dentro del contenedor sin abrir puertos.
  copilot, con código de dispositivo de GitHub, sin nada que pegar. La sesión se custodia y se
  inyecta por stdin (`~/.codex/auth.json`, `~/.copilot/config.json`); la imagen los hornea para
  que arranquen sin preguntar (confianza, sin autoactualizar) y copilot va envuelto con
  `COPILOT_ALLOW_ALL=true`. Arrancan con `--dangerously-bypass-approvals-and-sandbox` y
  `--yolo`; sin sesión, el run queda bloqueado. Corrige la inyección de codex, que iba a un
  `~/.codex/config.json` que codex no lee.
- **Progreso del build de la imagen:** Ajustes → Imagen enseña una barra con «Paso N de M»,
  el tiempo y lo que está haciendo (lo que narra `setup.sh`: «agente instalado: claude…»),
  también si abres Ajustes con un build ya en marcha; si falla, lo dice. Nuevo
  `GET /api/v1/system/rebuild` con el estado del build en curso o del último.
- **Fuera opencode y crush:** dejan de ser agentes de bond-app (tickets, Ajustes, tablero);
  quedan pi, claude, codex, copilot y agy.
- **Ajustes → Imagen con herramientas:** casillas por grupo (los tres base arriba y los SDK
  aparte, desmarcados), con tamaño aproximado y si cada uno está en la imagen, «falta» o
  «sobra»; campo de paquetes de Debian; «⟳ Cambios sin aplicar» con lo que cambiaría y
  «Reconstruir» para aplicarlo. El botón Shell abre zsh si el contenedor lo trae.
- **Herramientas de developer en la imagen del runner:** `setup.sh --tools` instala grupos
  de un catálogo. Por defecto van esenciales (ripgrep, fd, jq, yq, build-essential, python3…),
  búsqueda (ast-grep, shellcheck) y shell (zsh con oh-my-zsh, fzf, bat, delta, starship);
  los opcionales son Python (uv), Go, Rust, Java, .NET, JS extra, clientes de bases de datos
  y cloud, más paquetes apt sueltos. Versiones y sha256 fijados; zsh solo para la shell
  humana, los agentes siguen con bash. La selección se guarda en el orquestador, el rebuild
  la usa y `GET /setup` dice si la imagen está desfasada respecto a ella. Las imágenes
  anteriores salen desfasadas: hay que reconstruir.
- **`GET /setup` más barato:** el manifiesto de la imagen se lee una vez por imagen en lugar
  de lanzar un `docker run` en cada consulta (Ajustes la hace cada pocos segundos).
- **Ajustes en un diálogo:** el botón Settings abre un diálogo modal en lugar del panel
  lateral de 320 px. Secciones a la izquierda (Orquestador, Agentes, GitHub, Imagen,
  Avanzado), con ⚠ o ⟳ en las que piden algo. Agentes enseña solo los elegidos, con su
  icono, credencial, caducidad y una acción, más «Añadir agente» y el aviso si la imagen no
  lo lleva. GitHub tiene un único estado, sin el «gh no tiene sesión» contradictorio. Imagen
  dice qué agentes lleva y cuáles faltan. Fuera los códigos internos (D7, W-P2) y los párrafos
  fijos, que pasan a tooltips. El asistente de primera configuración es el mismo diálogo en
  tres pasos (Agentes → GitHub → Imagen). El bloque `settings` sale del layout.
- **Icono de pi en el tema claro:** era blanco sobre blanco; ahora se tiñe como copilot.
- **Claude en los runs (Ajustes y asistente):** «Login con Claude…» en la fila de claude de
  Ajustes y del asistente, con el mismo diálogo que agy (enlace, código, éxito o error), cómo
  revocar el token y «caduca el AAAA-MM-DD» en la fila. Probado con runs reales: claude como
  agente principal y como delegado de pi. La imagen apaga las sugerencias de prompt de claude,
  que dejaban texto gris en su caja de entrada y confundían a quien lee la pantalla.
- **Claude en los runs (backend):** login con `claude setup-token` desde la API de Ajustes
  (`/api/v1/settings/claude/login/*`, el mismo pilotaje que agy), el token custodiado como
  credencial de claude, inyectado por stdin en `~/.claude/oauth-token` y leído por un envoltorio
  de la imagen que pone `CLAUDE_CODE_OAUTH_TOKEN` solo en el proceso de claude. La imagen
  hornea onboarding, confianza y bypass; los runs sin token o con la sesión inválida quedan
  bloqueados, y claude arranca con `--dangerously-skip-permissions`. Corrige la inyección, que
  escribía en `~/.claude/config.json` (claude no lee la sesión de ahí).
- **Cabecera de sesión en una línea:** «←» para volver, el estado, el título (recortado, con el
  título completo, el repo y la rama en el tooltip) y la rama corta; a la derecha solo «Shell»,
  la acción principal del estado (Desbloquear, Aprobar, Entregar o Lanzar) y «⋯» con el resto:
  Terminado, PR, copiar el `docker exec`, Cancelar y Borrar (estos dos, solo dentro del menú).
- **Panel Agentes rediseñado (lista compacta):** sin tarjetas anidadas. Cabecera del run con
  el título en dos líneas, la rama, el estado y un conmutador segmentado Pestañas | Paneles; un
  único aviso «gru te necesita» con la pregunta y «Responder →»; una fila por agente con su
  icono, nombre, «programa · rol» y el estado con ancho fijo (ya no se sale de la tarjeta);
  commits y ficheros solo cuando hay datos; clic en la fila para ir a su terminal, ocultar con
  el icono del ojo, y los ocultos agrupados aparte.
- **Iconos de agente en el panel Agentes:** cada fila lleva el icono de su agente (pi, agy,
  Claude, Codex, Copilot…), el que herdr-app detecta para su terminal o, si no, el de su tipo;
  las iniciales quedan para los que no tienen icono.
- **gru y minions:** la terminal del orquestador de cada run se llama `gru` (como en bond) y
  el panel Agentes y la cabecera de panel muestran el nombre delante del programa («gru ·
  pi», «kevin · antigravity»). Con bond 1.16.7 o posterior, los delegados toman el primer
  minion libre. `agent` se sigue reconociendo como orquestador en los runs anteriores.
- **Cabecera de panel (`bond-pane`):** cada panel del layout bond lleva la cabecera de
  herdr-app: icono del programa, nombre del agente y de su terminal («agy · tester-1»),
  carpeta, estado y botones dividir, ampliar y cerrar. En un agente de run, el botón de
  cerrar oculta en su lugar (cerrar lo mataría).
- **Ajustes → «Orquestador»:** muestra por qué los mods no conectan: no responde, falta el
  fichero del token o el token es de otro `--data-dir`. Tiene tres botones:
  - «Reconectar» vuelve a leer el token.
  - «Reiniciar orquestador» llama a `POST /api/v1/system/restart`: el orquestador se para
    como con Ctrl+C y se relanza con el mismo comando y el mismo entorno. Su salida va a
    `<data-dir>/orchestrator.log`.
  - «Arrancar orquestador», si no responde, abre una pestaña con el comando que deja
    `app:install` en `config.js`.
- **Delegación por hc dentro del run (D-BB):** `ENV BOND_APP=1` en la imagen del runner y
  `-e BOND_APP=1` al crear el contenedor. Con bond 1.16.5 o posterior, los delegados son
  terminales de la máquina hc del run (`t2`, `t3`…), no paneles de Herdr clásico. Fuera de la
  imagen no cambia nada.
- **`GET /api/v1/runs/:id/terminals`:** las terminales vivas de la máquina hc del run
  (`hc ls`), con agente, estado y dirección. Devuelve una lista vacía si no hay máquina o hc.
- **Panel Agentes con delegados:** una fila por agente de código vivo del run (orquestador y
  delegados), que aparece y desaparece sola. npm, node, las shells y similares no cuentan
  como agentes.
- **Modos PESTAÑAS/PANELES por run:** delegados espejados como pestañas, o como bloques del
  layout (hasta 4, orquestador primero). La reconciliación es idempotente y aparca los
  espejados muertos o de otro run.
- **Login OAuth para agy**: flujo de autenticación Google OAuth OOB pilotado en contenedor efímero mediante tmux desde Ajustes (`bond-settings`).
- **Custodia e inyección segura de credenciales de agy**: almacenamiento de `antigravity-oauth-token` (0600) en el directorio de datos del orquestador, e inyección en el contenedor vía stdin antes de arrancar. Sincronización automática de rotaciones del refresh token al terminar el run.
- **Protección contra falta o caducidad de sesión**: detección de ausencia de token antes del lanzamiento y de mensajes `You are currently not signed in` durante la ejecución, marcando el run como `blocked` con aviso directo al usuario (`sin sesion agy: haz Login OAuth en Ajustes`).
- **Ejecución desatendida de agy**: invocación mediante `bond tui --agent agy -- --dangerously-skip-permissions -i <prompt>`, con bypass de onboarding (`cache/onboarding.json`) y pre-configuración de carpetas de confianza (`trustedWorkspaces` en `settings.json`) en `runner/setup.sh`.

### Arreglos

- **Revisión P2 (Jira):** el API token no viaja a un sitio distinto del configurado (el run
  se bloquea con `jira_site_mismatch` y el cliente rechaza hosts que no sean
  `https://<sitio>.atlassian.net`); no se siguen redirecciones (el `Authorization` no salta
  de host). La búsqueda del alta reconoce claves `KEY-123` (`key = … OR text ~ …`), sigue la
  paginación de `/search/jql` hasta 200 issues y escapa barras invertidas en la JQL. El id
  del ticket de Jira incluye el sitio (`jira-<sitio>-<key>`) para que no colisionen claves
  repetidas entre sitios. En Ajustes se puede guardar con el token vacío para conservarlo,
  y el alta ya no muestra resultados de búsqueda de Jira obsoletos.
- **Reconfigurar pi ya no borra su clave:** Ajustes no enseña la clave guardada, y guardar
  el formulario con el campo vacío dejaba el provider sin `apiKey` (pi no arranca: «No API key
  found»). Ahora un provider guardado sin clave conserva la que tenía, y si nunca tuvo se guarda
  `none`, que pi acepta con servidores que no la comprueban.
- **codex no se para en «Hooks need review»:** arranca con `--dangerously-bypass-hook-trust`
  (el hook de estado de bond lo frenaba).
- **Los delegados también trabajan sin preguntar:** `bond-delegate` arranca codex y claude sin
  argumentos, así que pedían permiso para cada comando. Ahora la imagen envuelve `codex` (en
  modo interactivo añade `--dangerously-bypass-hook-trust` y
  `--dangerously-bypass-approvals-and-sandbox`, si no vienen ya) y hornea claude con
  `permissions.defaultMode: "bypassPermissions"`. copilot ya lo tenía con su envoltorio.
- **Login de copilot que no terminaba:** `copilot login` se cierra al autorizar y su pantalla
  desaparece; ahora basta con que aparezca el fichero del token.
- **Runs de agy sin historia:** con un ticket sin historia ni prompt, agy se lanzaba con `-i`
  sin argumento, salía con código 2 y el run moría al arrancar como `container_error`. Ahora
  `-i` solo va cuando hay primer mensaje.
- **El error de arranque ya no se pierde:** se guarda como evento `run.start_failed` y en el
  log del orquestador; si el agente muere al arrancar, el motivo es `agent_exited` (no el
  genérico `container_error`), y el tablero lo avisa también con una notificación aunque el
  diálogo de lanzamiento ya no esté abierto.
- **Cada run vivo en su espacio:** pulsar la tarjeta abre el espacio de la máquina del run,
  con el orquestador como primera pestaña. Antes, la terminal se ponía encima de la pestaña
  que estuviera abierta (a veces una shell del host).
- **PESTAÑAS fiable:** el panel Agentes compara en cada refresco lo que debería verse con lo
  que se ve. Volver de PANELES recupera también el orquestador, y una pestaña aparcada o
  perdida se repone. Se elimina la memoria de espejados (`bond.agents.mirrored`).
- **PANELES con divisiones nativas:** una pestaña del espacio del run dividida en hasta 4
  agentes, en vez de bloques `bond-runterm` escritos en el layout (que quedaban apretados
  bajo la pestaña activa). Pasar de PESTAÑAS a PANELES y volver deja siempre la misma vista,
  y cada run guarda su modo. `app:install` reconoce como suyo un layout que solo tenga esos
  bloques antiguos y lo limpia sin `--force`.
- **Kanban:** las cinco columnas se reparten todo el ancho (antes eran de 270 px fijos y
  dejaban un hueco a la derecha); la etiqueta de la rama se recorta dentro de la tarjeta en vez
  de salirse; la columna WAITING ya no se enmarca en rojo, y desaparece «Abrir sesión →», que
  repetía el pie de la tarjeta. La barra de color de la izquierda de cada tarjeta (que asomaba
  por las esquinas redondeadas) se sustituye por el borde en el color del estado en RUNNING,
  WAITING y ERROR. Los avisos de columna vacía tienen todos la misma altura.
- **Menos rojo en el tablero:** RUNNING pasa a verde y WAITING (y blocked) a amarillo;
  FINISHED y PR lista, a azul para no confundirse con RUNNING. Solo ERROR sigue en rojo. Con
  un tema sin colores `bond_*`, RUNNING y WAITING usan también verde y amarillo (antes caían
  en el `working` amarillo y el `blocked` rojo de herdr).
- **La rejilla de PANELES no vacía el espacio:** el orquestador ya no se aparca al montarla
  (herdr-app cerraba el espacio vacío y los agentes quedaban vivos pero invisibles). Si el
  espacio del run desaparece, el panel Agentes lo vuelve a crear, y la pestaña `bond-init`
  no se cierra si contiene un agente.
- **Ocultar sin matar:** la × de una pestaña de run y «Ocultar» en la fila del agente lo
  aparcan; solo vuelve con «Sincronizar Terminal».
- **Agente cerrado:** si el agente del run sale con un código distinto de 0 (por ejemplo,
  porque se cerró su pestaña en herdr-app), el run pasa a Waiting con aviso en vez de fallar
  y destruir el contenedor; un mensaje lo relanza.
- **Skills hc en la imagen:** `ENV BOND_APP=1` va ahora antes del `RUN` de `setup.sh`. Antes,
  `bond setup` se ejecutaba sin la variable y la imagen llevaba las skills de delegación
  clásicas (Herdr), así que los delegados acababan en paneles de Herdr dentro del contenedor y
  no aparecían en el panel Agentes. Hay que reconstruir la imagen.
- **«Rebuild…» de Ajustes conserva los agentes:** pedía la imagen sin lista de agentes y
  `setup.sh` construía la mínima (solo pi), así que un rebuild quitaba agy o claude de la
  imagen. Ahora, sin lista explícita, se usan los agentes elegidos en el asistente.
- **Barra de título:** pasa de 44 a 36 px. La versión se toma de `package.json`: el
  instalador escribe `mods/bond-titlebar/version.js` y ya no sale «v0.1.20» fijo.

## v0.1.5 — 2026-11-20

Incluido vía PR #1.

### Novedades

- **Modelo por defecto de pi** (`default_model`) en la configuración de setup: se elige en el wizard
  (solo con pi) y es editable en Ajustes; el lanzador inyecta `--model` cuando el ticket no trae
  modelo (D-M1/D-M2). Lista de modelos del proveedor cargada vía orquestador (sin exponer claves).
- **Selector de modelo en «Nuevo ticket»**: con agente pi, desplegable con los modelos configurados
  más «(por defecto)»; oculto para otros agentes (D-M3).
- **Botón «⋯» visible en cada tarjeta** que abre el menú de la tarjeta, incluido «Borrar ticket…»
  (D-S). El menú contextual por click derecho sigue igual.
- **Bondificación automática de repos en el run** (D-U): si el repo clonado no tiene
  `.bond/bond.toml`, el runner ejecuta `bond init --yes --agents <agente>` y lo commitea como
  «chore: bond init» en la rama de feature (solo `.bond/bond.toml` y `AGENTS.md` si procede; los
  ficheros de runtime `.agents/`, `.pi/`… van a `.git/info/exclude` y nunca llegan al PR).
  Toggle «Bondificar el repo si no lo está» por ticket, activado por defecto.
- **Panel de agentes siempre muestra el orquestador** (D-O); nombre del agente tomado de `hc ls`
  (D-P); terminales vivos sin hook muestran «live» (D-Q).
- El cuerpo del issue de GitHub/Jira viaja como `story` al primer mensaje del agente, con checkbox
  «Llevar el cuerpo del issue» en el diálogo (D-L).

### Arreglos

- Diálogos zombi desde el menú «⋯»: los ítems que abren diálogo no cierran antes el overlay del
  menú (D-T); afectaba a Lanzar, Entregar, Desbloquear, Terminado, Aprobar, Cancelar y Borrar.
- Consola maximizada en modo sesión (`min: 38` en el bloque del tablero).
- Ids de modelo siempre con el proveedor (`llamaswap/flash-halogen`, no `flash-halogen` a secas).
- Borrado de tickets desde la tarjeta con preview y confirmación por título; sondeo y cleanup de
  contenedor, red y ramas locales.

## v0.1.4 — 2026-11-18

Véase `git log v0.1.3..v0.1.4`.
