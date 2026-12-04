> [!IMPORTANT]
> **bond-app se ha mudado a [bond-labs-hq/bond-orchestrator](https://github.com/bond-labs-hq/bond-orchestrator).** Este repositorio ya no se actualiza.
>
> - El orquestador es ahora [`@bond-labs-hq/bond-orchestrator`](https://www.npmjs.com/package/@bond-labs-hq/bond-orchestrator), con el comando `bond-orchestrator`.
> - La interfaz ya no es herdr-app con mods: es **Bond**, la app de escritorio ([bond-labs-hq/bond-app](https://github.com/bond-labs-hq/bond-app)), que trae el tablero de serie.
>
> Para pasarte, ejecuta una vez (el `bond-app update` de este paquete no sabe de la mudanza):
>
> ```sh
> npx -y @bond-labs-hq/bond-orchestrator@latest setup
> ```
>
> Desinstala `@jmanuelcorral/bond-app` y `@jmanuelcorral/bond`, instala bond, hc y Bond, y cambia el servicio. Se conservan `~/.bond-app`, el token y los runs; la imagen del runner hay que reconstruirla desde Ajustes → Imagen.

# bond-app

Orquestador local de runs en hub-contenedores Docker, con herdr-app como interfaz
(ver el plan en bond-hub/docs/plans/; decisión D19).

- **Backend:** el orquestador (`npm start`), solo en loopback, con la API local de D13
  (token por instalación en `~/.bond-app/token`, fichero 0600).
- **Frontend:** herdr-app con el layout `bond` y sus mods. `bond-board` es el tablero de
  tickets con 5 columnas que reparten el ancho de la ventana (`Ready`, `Running`, `Waiting`, `Finished`, `Error`):
  lanzar y cancelar runs, selección de tarjeta para enfocar la consola inferior de herdr-app
  con la sesión activa (`terminal.show`), crear tickets con historia enlazada (GitHub issue),
  diálogo de borrado con comprobación de integración de rama remota, contadores y filtros.
  `bond-settings` es el diálogo modal de Ajustes (botón Settings de la barra de título, la
  barra de estado o `herdr-app do mod.open --name bond-settings`), con las secciones a la
  izquierda y una marca ⚠ o ⟳ en las que piden algo: **Orquestador** (conexión,
  «Reconectar», «Reiniciar» con `POST /api/v1/system/restart`, que se relanza con el mismo
  comando y entorno, y «Arrancar» si no responde), **Agentes** (solo los elegidos, con su
  credencial y caducidad, una acción por agente, «Añadir agente» y aviso si la imagen no lo
  lleva), **GitHub** (un único estado), **Imagen** (qué agentes lleva, cuáles faltan y
  «Reconstruir») y **Avanzado** (incluye «Estado de la instalación» con el informe de
  `GET /api/v1/doctor`). El asistente de primera configuración es el mismo diálogo
  recorrido paso a paso: Agentes → GitHub → Azure DevOps y Jira (opcional) → Imagen (`view: "wizard"`).
  `bond-pane` es la cabecera de cada panel, como la de herdr-app (icono, agente y terminal,
  carpeta, estado, botones dividir, ampliar y cerrar); en un agente de run, cerrar oculta.
  `bond-titlebar` es la barra de título propia: logo de bond, botones Agentes y Settings,
  arrastrable, con minimizar, maximizar y cerrar en Linux y Windows. `bond-status` es la barra
  de estado: API, GitHub, versiones y runs activos. Todo vive en `app/` y se instala con un
  comando.
- **Identidad visual (P6):** temas `bond-light` y `bond-dark` sacados de la guía de estilo
  de la web, y el logo rediseñado en SVG (`app/brand/`). El mapeo de tokens, las diferencias
  con la web y lo que no se puede cambiar están en [`app/brand/TOKENS.md`](app/brand/TOKENS.md).
  Para retocar colores se editan `app/themes/*.json` (y su fila en TOKENS.md) y se ejecuta
  `npm run app:install`.
- **Sesión del run:** cada contenedor lleva herdr-core (`hc`); al arrancar el run, el
  orquestador lo registra como máquina de hc (`bond-<run>`) por `docker exec`, sin SSH ni
  puertos publicados, y arranca el agente en una terminal de hc como `runner`, llamada
  `gru` como el orquestador de bond (los delegados toman el primer minion libre: kevin,
  stuart…). Pulsar la
  tarjeta de un run vivo abre su propio espacio en herdr-app (el de su máquina, con el
  título del ticket), con el orquestador como primera pestaña. Al terminar, cancelar o
  reconciliar el run, la máquina se borra con el contenedor y su red.
- **Delegación dentro del run (D-BB, D-CC):** la imagen del runner declara `ENV BOND_APP=1`
  y el orquestador lo vuelve a pasar con `-e BOND_APP=1` al crear el contenedor, por si la
  imagen es antigua. Es solo un indicador, no un secreto: las credenciales siguen entrando
  por stdin (D7). Con esa variable, bond usa hc en vez de Herdr clásico. `bond team` y las
  skills `bond-delegate`/`bond-team` arrancan cada delegado como otra terminal de la máquina
  del run (`hc run --bg`; luego `hc send`, `hc read`, `hc wait`). El orquestador es `t1` y los
  delegados `t2`, `t3`… No hay paneles hermanos dentro del contenedor.
  `GET /api/v1/runs/:id/terminals` devuelve las terminales vivas de esa máquina (`hc ls`),
  con agente, estado y dirección. Si el run no tiene máquina o hc no responde, devuelve una
  lista vacía.
- **Panel Agentes (`bond-agents`):** muestra, por run, el orquestador y sus delegados vivos
  y los refresca solos: un delegado aparece al arrancar y desaparece al terminar. Solo
  cuentan como agentes los agentes de código (bond, pi, agy/antigravity, claude, codex,
  copilot, gemini…). Los servidores de desarrollo y las shells (npm, node,
  bash, python…) no tienen fila, no suman en «N activos» ni ocupan bloque. La terminal `t1`
  siempre cuenta. Cada run tiene un botón para elegir entre dos modos:
  - **PESTAÑAS** (por defecto): una pestaña por agente en el espacio del run, primero el
    orquestador (`terminal.keep`). «Sincronizar Terminal» enfoca la suya y, si no la tiene,
    se la da.
  - **PANELES:** una sola pestaña del espacio del run, dividida de forma nativa en hasta 4
    agentes (2×2, el orquestador arriba a la izquierda). Los que no caben siguen en el panel,
    y «Sincronizar Terminal» abre uno como pestaña aparte. El layout instalado no se toca;
    cada run guarda su modo, así que dos runs pueden estar en modos distintos.

  La reconciliación compara en cada refresco lo que debería verse (los agentes vivos del
  run y su modo) con lo que se ve de verdad (`panes()` de la máquina del run): repone lo que
  falta y no toca terminales de otras máquinas ni shells abiertas por el usuario. Al cambiar
  de modo, primero aparca y en el siguiente refresco monta la vista nueva (aparcar y traer la
  misma terminal en un solo paso no es fiable en herdr-app). Si
  `/terminals` falla en un refresco, no toca nada. Cuando el run termina, el layout vuelve a
  quedar como se instaló.

  **Ocultar, no cerrar:** en herdr-app, cerrar una pestaña o un panel *termina* su terminal,
  es decir, mata al agente. En el layout bond, la × de una pestaña de run y «Ocultar» en la
  fila del agente lo aparcan (`terminal.park`): sigue vivo, la fila dice «Oculto · sigue
  vivo» y solo vuelve con «Sincronizar Terminal». Si aun así se cierra el orquestador (con un
  atajo o un menú de herdr-app) y sale con un código distinto de 0, el run no se destruye:
  pasa a **Waiting** con el aviso «El agente se cerró…», y un mensaje lo relanza en una
  terminal nueva.
  Fuera de la imagen del runner (en el host, sin `BOND_APP`), bond sigue delegando con Herdr
  clásico, como siempre.

**GitHub (D20):** en Ajustes, «Usar mi sesión de gh» guarda en el orquestador el token de
`gh auth token` (base SQLite 0600, como las credenciales de agentes; la API solo dice si
hay credencial y su login). Lanzar un run no pide token: usa ese, que llega al contenedor
por stdin. Sin credencial, el lanzamiento se rechaza y el diálogo lo dice. Si gh no tiene
sesión, «Iniciar sesión en gh» abre una pestaña con `gh auth login --web`.

**Login agy (OAuth):** en Ajustes → Agentes, la fila agy ofrece «Conectar» o «Renovar». El orquestador arranca
un contenedor efímero con la imagen runner y pilota la TUI de `agy` mediante tmux para obtener
la URL de autenticación Google OAuth (flujo OOB). El usuario abre la URL en su navegador,
autoriza la cuenta y pega el código de verificación en el diálogo de `bond-settings`.
Al completar, el orquestador captura `~/.gemini/antigravity-cli/antigravity-oauth-token`
y lo almacena con permisos 0600 en el directorio de datos (`data/agents/agy/antigravity-oauth-token`),
asociándolo al email (`id_token_email`). El token nunca se expone por la API ni se incluye en logs.
Al arrancar un run con agente `agy`, el orquestador inyecta la sesión por stdin (0600, usuario `runner`)
antes de lanzar el agente; si no hay sesión configurada, el run queda en estado **Blocked**
con el aviso `sin sesion agy: haz Login OAuth en Ajustes`.
Durante la ejecución, si el token caduca o la sesión queda invalidada, `agy` muestra
`You are currently not signed in`: el supervisor de espera (`checkAgentWaiting`) detecta el mensaje
y pasa el run a **Blocked** advirtiendo de la caducidad. Al finalizar el run con éxito o entrega,
el orquestador re-lee el token del contenedor para sincronizar de forma transparente rotaciones
del refresh token. Además, la imagen del runner pre-hornea `cache/onboarding.json` y la confianza
de directorios en `settings.json` (`trustedWorkspaces: ["/workspace", "/workspace/repo"]`), invocando
a `agy` de forma no interactiva con `--dangerously-skip-permissions -i <prompt>`.

**Claude (`claude setup-token`):** claude corre en los runs con un token de un año de tu
suscripción, solo para inferencia y sin renovación. No se usa la sesión de `claude auth login`
porque su `refreshToken` rota y es de un solo uso: el primer run que renovase dejaría sin sesión
a los demás. En Ajustes → Agentes, «Conectar» o «Renovar» en la fila de claude
(`/api/v1/settings/claude/login/*`, igual que el de agy) arranca `claude setup-token` en un contenedor efímero de la imagen runner, enseña la URL,
recibe el código (lleva un `#` en medio) y guarda el token como credencial de claude: nunca sale
por la API ni a los logs. Cada run lo recibe por stdin en `~/.claude/oauth-token` (0600, `runner`), y
un envoltorio de la imagen (el `claude` del PATH) arranca la CLI con `CLAUDE_CODE_OAUTH_TOKEN`
solo en su proceso: nunca en `docker -e`, en argumentos ni en la imagen. La imagen hornea el
onboarding, la confianza en `/workspace`, `/workspace/repo` y `/workspace/hub`, el bypass sin
confirmación, el auto-update desactivado y las sugerencias de prompt apagadas
(`promptSuggestionEnabled: false`: el texto gris que claude propone en su caja de entrada lo
leería como real quien mire la pantalla, como pi al delegar). Para usarlo: en Ajustes → Agentes,
«+ claude» y «Conectar»; en Imagen, «Reconstruir». La fila de claude enseña «caduca el AAAA-MM-DD». Sin token, el run queda **Blocked** con «sin sesión
claude: haz «Login con Claude» en Ajustes», y si claude dice que no tiene sesión válida durante
el run, también. El token caduca al año (`expires_at` en las credenciales) y se revoca en
claude.ai/settings/claude-code.

**codex y copilot (plan bond-app-codex-copilot):** los dos tienen login propio desde la API de
Ajustes (`/api/v1/settings/{codex,copilot}/login/*`, el mismo gestor que agy y claude, en un
contenedor efímero de la imagen runner); la sesión se guarda como credencial y llega a cada
run por stdin. **codex** usa tu cuenta de ChatGPT (sirve con las personales, Plus o Pro): el
diálogo enseña la URL de OpenAI; al autorizar, el navegador acaba en
`http://127.0.0.1:1455/auth/callback?code=…`, que es tu propio equipo: mientras dura el login,
el orquestador escucha ahí (solo esa ruta y el `state` de su URL), reenvía la vuelta al
contenedor con `curl` y el navegador enseña «Listo»; no se pega nada y no se publica ningún
puerto del contenedor. Si el 1455 está ocupado, el diálogo pide pegar esa dirección. La sesión es `~/.codex/auth.json`; su refresh token rota al renovarse, pero el anterior
sigue valiendo, así que la copia por run funciona. **copilot** usa `copilot login
--device-code`: el diálogo enseña `github.com/login/device` y el código, y termina solo al
autorizar; el token (`~/.copilot/config.json`) lleva el permiso `repo` de GitHub, y un agente
del run puede leerlo (riesgo aceptado). La imagen hornea codex con confianza en `/workspace…`,
sin comprobar actualizaciones ni avisar del acceso total, y copilot con el token en fichero
(`storeTokenPlaintext`), carpetas de confianza, sin autoactualizar ni banner, y un envoltorio
que lo arranca con `COPILOT_ALLOW_ALL=true` (si no, pregunta si confía en la carpeta);
`codex` también va envuelto: en modo interactivo añade `--dangerously-bypass-hook-trust` y
`--dangerously-bypass-approvals-and-sandbox` si no vienen, para que los delegados (que
`bond-delegate` arranca sin argumentos) trabajen igual que el run principal; claude lo consigue
con `permissions.defaultMode: "bypassPermissions"` en su `settings.json` horneado. En los
runs arrancan con `--dangerously-bypass-approvals-and-sandbox` (codex) y `--yolo [-i <tarea>]`
(copilot); sin sesión, el run queda **Blocked** («sin sesión codex: haz «Login con ChatGPT»…»), y
si su pantalla dice que no hay sesión durante el run, también.

**Estado de configuración (W-P1, wizard):** `GET /api/v1/setup` responde el agregado
`{ complete, setup_done, agents_selected, agents: [{agent, configured}], github:
{configured, login}, image: {present, agents?}, suggestions_model }`: la selección de
agentes y si el asistente
ya terminó (`setup_done`, solo se escribe con `PUT /api/v1/setup`), si cada agente del script
de imagen (pi, claude, codex, copilot, agy — D-W3) tiene credencial, la sesión de gh y el
estado de la imagen runner (`docker image inspect`; los agentes horneados salen del manifiesto
`/opt/runner-agents` cuando existe). `complete` es gh con credencial + al menos un agente con
credencial + imagen presente; se recalcula en cada llamada, sin reiniciar. `PUT /api/v1/setup`
valida `agents_selected` (solo esos cinco; desconocido → 400), `setup_done` y
`suggestions_model` (id de string o null, validación laxa); nunca viajan
credenciales por aquí. El agregado no contiene secretos (D13).

**Herramientas de developer en la imagen:** además de los agentes, la imagen del runner
lleva grupos de herramientas del catálogo (`src/runner/tool-catalog.ts`, instalados por
`runner/setup.sh --tools`): **esenciales** (ripgrep, fd, jq, yq, tree, less, file,
zip/unzip, xz, patch, sqlite3, make, build-essential y python3 con venv), **busqueda**
(ast-grep y shellcheck) y **shell** (zsh con oh-my-zsh, autosuggestions y
syntax-highlighting, fzf, bat, delta como pager de git y starship) van por defecto, y suman
unos 620 MB. Los opcionales son **python** (uv), **go**, **rust** (rustup, toolchain
estable), **java** (Temurin 21 y Maven), **dotnet** (SDK 8), **js** (pnpm, yarn y bun),
**db** (postgresql-client y redis-tools) y **cloud** (azure-cli, kubectl y terraform), más
paquetes de Debian sueltos (`--apt-extra`, nombres validados). Lo que viene de apt usa los
repos de Debian (o los firmados de Adoptium y Microsoft); lo que se descarga lleva versión
y sha256 fijados en `runner/versions.env`, y oh-my-zsh y sus plugins se clonan en un commit
fijado. zsh es solo para quien abre una shell: la de `runner` sigue siendo bash, porque los
agentes ejecutan sus comandos con `$SHELL`. La selección vive en el orquestador
(`PUT /api/v1/setup {tools_selected, apt_extra}`; sin elegir, los tres por defecto), «Rebuild»
la usa si la petición no trae `tools`/`apt_extra`, y el manifiesto `/opt/runner-agents`
registra lo construido (`group=…`, `apt_extra=…`). `GET /api/v1/setup` devuelve el
`catalog` (con tamaño aproximado por grupo) y, en `image`, `stale` con `missing_agents`,
`missing_tools`, `extra_tools` y `apt_changed`: una imagen de antes del catálogo sale
desfasada hasta reconstruirla. También sale desfasada si cambió la receta: el build guarda en la
etiqueta `dev.bond-app.recipe` una huella de `runner/` (Dockerfile, `setup.sh`, `versions.env` y
scripts, sin los `.md` ni el staging) y `GET /setup` la compara con la actual
(`image.recipe_changed`). El manifiesto se lee una vez por imagen (caché por id). En Ajustes → Imagen cada grupo es una casilla con su tamaño aproximado y su estado en
la imagen («en la imagen», «falta», «sobra»): los tres base arriba y los SDK aparte,
desmarcados (si los repos traen devcontainer no hacen falta); debajo, el campo de paquetes
de Debian y «Reconstruir», que aplica la selección. Mientras construye, una barra enseña el
paso de `docker build` («Paso N de M»), el tiempo y la última línea de `setup.sh`
(`GET /api/v1/system/rebuild` da `{running, step, total, detail, started_at, ok, error}`). El botón **Shell** del tablero abre zsh
(con oh-my-zsh) si el contenedor lo tiene y bash si no.

**Azure Repos (plan bond-app-azure-jira P1):** un ticket de un solo repo puede trabajar sobre
Azure Repos además de GitHub (`https://dev.azure.com/<org>/<proyecto>/_git/<repo>`; también se
aceptan la forma con `<usuario>@` y la antigua `<org>.visualstudio.com`, y se guarda la forma
canónica). Ajustes → Azure DevOps guarda la organización y un PAT (comprobados contra
`connectionData` al guardar; el PAT nunca vuelve por la API). El clon y el push usan ese PAT por
stdin, como el token de GitHub, solo para repos de esa organización; la PR se abre con la API
REST de Azure Repos (o se enlaza la activa que ya exista) y el borrado del ticket comprueba y
borra la rama allí. El autor de los commits es la cuenta del PAT. Con «Disponible para los
agentes del run» (activado por defecto) los agentes reciben `AZURE_DEVOPS_ORG_URL`,
`AZURE_DEVOPS_PAT` y `AZURE_DEVOPS_EXT_PAT` (lo que usan `az devops` y las skills de PR):
pueden usar el PAT con todos sus permisos, así que conviene crearlo con lo justo («Code: read &
write» y, si hace falta, «Pull requests»). Los hubs y las listas de repos siguen siendo solo
de GitHub.

**Credenciales para los agentes del run (plan bond-app-azure-jira P0):** algunas
credenciales (PAT de Azure DevOps, API token de Jira) pueden llegar también a los agentes, para
sus MCP y skills. Cada una se escribe por stdin en
`~/.config/bond-app/agent-env.d/<nombre>.env` (0600, `export NOMBRE='valor'`) y
`~/.config/bond-app/agent-env.sh` las exporta todas. El `--via` de la máquina hc del run
carga ese script antes de arrancar el core de hc, así que lo heredan todas sus terminales (el
agente, sus delegados y sus MCP); nunca van por `docker -e`, argumentos ni la imagen. En un hub
llegan con el equipo, no antes (M-1).

**Docker en el run (plan bond-app-ajustes-imagen P4):** para proyectos con devcontainer o
compose. Requiere el grupo **docker** del catálogo en la imagen (docker-ce, buildx, compose del
repo apt oficial de Docker y la CLI de devcontainers fijada; `runner` entra en el grupo
`docker`). El ticket lo pide con la casilla «Docker en el run» del alta, **marcada por defecto**
(decisión 2026-11-25: se trabaja casi siempre con devcontainers; se desmarca por ticket). El
alta manda siempre `docker` explícito; en la API, un ticket sin el campo sigue sin Docker. Solo esos runs arrancan su contenedor con `--privileged`,
un volumen anónimo propio para `/var/lib/docker` (se borra con el contenedor, `docker rm -v`) y
`BOND_DIND=1`, con el que el entrypoint levanta `dockerd` antes de bajar a `runner`; el resto
de runs siguen con el perfil endurecido. Si el ticket pide Docker y la imagen no lo lleva, el run
queda bloqueado con el aviso. **Riesgo aceptado:** en Linux, un agente de un run con Docker
puede tomar el anfitrión; en Windows y Mac, la VM de Docker Desktop. Nada se instala en el
anfitrión y nunca se monta su socket.

**Asistente de configuración (W-P2):** al cargar el tablero, si `GET /setup` dice
`!complete && !setup_done`, `bond-board` abre una vez por sesión el overlay del asistente en
`bond-settings`, que es el mismo diálogo de Ajustes recorrido en cuatro pasos: **Agentes**
(añadir y conectar; para seguir hace falta al menos uno elegido y uno con credencial),
**GitHub**, **Azure DevOps y Jira** (opcional y saltable, con el mismo guardado en
`PUT /settings/azure-devops` y `PUT /settings/jira`) e **Imagen** (estado y «Construir», con
la selección). Cada cambio se guarda al momento (`PUT /setup`); «Finalizar» escribe
`setup_done` y el asistente no vuelve a salir; Esc lo cierra sin perder nada. Ajustes → Avanzado
lo vuelve a abrir.

**Modelos y sugerencias en el asistente (W-P4):** en el formulario de pi nadie teclea ids de
modelos: «Cargar del provider» pide al orquestador hacer de proxy —`POST /setup/models
{base_url, api_key?}` hace `GET {base}/models` con timeout, la clave solo viaja en el body de
esa petición y no se registra ni se devuelve— y los ids salen como multiselector de
checkboxes; solo los marcados entran en el models.json, y si la red falla la entrada manual
sigue operativa. Entre los marcados se elige el de «sugerencias» (heurística estilo bond
setup: gratis → nombre barato → primero, o «sin sugerencias» = null), que viaja con
`PUT /setup { suggestions_model }`. El orquestador lo inyecta por run de pi como
`~/.pi/agent/supi/config.json` junto al models.json (misma home del agente hub incluido); el
paquete supi solo vendrá en la imagen con la P2 del plan de la imagen, pendiente: hasta entonces
la elección se guarda y queda inactiva.

**Fin del run y entrega (P7):** el run pasa de `running` a **Finished** cuando el agente
termina con código 0, o por entrega explícita. El contenedor Docker y la sesión de herdr
permanecen vivos. La entrega (crear PR) ya no es automática: el usuario la solicita a través
del agente (o con el botón «Entregar…» en la tarjeta). El agente corre `bond-app pr` dentro
del contenedor (sin parámetros y sin token de GitHub), que pide la entrega al orquestador a
través del socket local `/var/run/bond-app/bond-app.sock`. La entrega:

1. **Verifica** con los `verify_commands` del ticket (array de comandos de shell que se
   ejecutan como `runner` en el clon). Si uno falla bajo el límite (por defecto 3), el
   run vuelve a **Running** y el agente recibe el comando y su salida para reintentar; al
   alcanzar el límite consecutivo, pasa a **Waiting** (`verification_failed`) esperando la
   intervención del usuario (nudge/desbloqueo).
2. **Commit** de lo que dejó el agente en `feat/<ticket>` (sin hooks).
3. **Push** solo de la rama del ticket al repo del ticket: lo hace el orquestador, no el
   agente. El token (D20) entra por stdin de un `docker exec` como root que empuja desde
   un repo limpio (sin hooks ni configuración que el agente pueda haber escrito); el
   agente nunca lo tiene. Cualquier otro repo o rama se rechaza antes de ejecutar nada.
4. **PR** con la API REST de GitHub desde el host (token solo en la cabecera), con el
   resumen del ticket; evento `run.pr_opened`.

**Borrado de tarjeta (P7):** cada tarjeta dispone de un botón «Borrar…» en todos sus estados
(`DELETE /api/v1/tickets/:id` o `/runs/:id`, que borra el ticket completo y todos sus runs
asociados). Al pulsarlo se abre un diálogo de confirmación que detiene y elimina el contenedor
Docker, la red, la máquina en herdr-core y los worktrees locales. En estado **Finished**, antes de
borrar la rama remota `feat/<ticket>`, el orquestador comprueba contra GitHub si dicha rama
ya fue integrada (merged) en la rama base (`main`); si no está integrada, la UI advierte al
usuario y requiere pulsar «Borrar igualmente» para forzar la eliminación remota.

**Bondificación automática de repos en el run (P4, D-U):** si el repo clonado de un run no está bondificado (no existe `/workspace/repo/.bond/bond.toml`) y el ticket tiene `bondify !== false` (activo por defecto en tickets y con checkbox en el diálogo «Nuevo ticket»), el orquestador ejecuta en el contenedor `bond init --yes --agents <ticket.agent>` antes de resolver el comando del agente y commitea el resultado con `git -c user.name=bond-app -c user.email=bond-app@localhost commit -m "chore: bond init"`. Al estar `/workspace` ya incluido con confianza en `/home/runner/.pi/agent/trust.json` en la imagen runner (`runner/Dockerfile` y `runner/pi-trust.json`), cualquier ruta bajo `/workspace/repo` hereda la confianza de proyecto de forma no interactiva (por resolución de la carpeta superior más cercana en pi y bond), garantizando que `pi` cargue las Bond Extensions y `.pi/` automáticamente sin diálogo interactivo de confirmación. Si el repo ya está bondificado no se toca nada; si `bond init` o el commit fallan, se registra el evento y el run continúa con el fallback pelado sin fallar.

### Alta de ticket: Qué · Dónde · Quién

El diálogo «Nuevo ticket» tiene tres bloques:

1. **Qué:** el origen de la historia: una issue de GitHub, una de Jira o a mano. En Jira, «Asignadas a mí» (activo por defecto) limita la lista y la búsqueda a tus issues; sin él busca en todo el sitio. La issue elegida rellena el título y la historia, que sigue editable: es lo que lee el agente.
2. **Dónde:** el repo, siempre aparte de la issue (puede vivir en un repo solo de issues). La lista junta favoritos (★, se marcan ahí mismo y se quitan también en Ajustes → Avanzado), los repos recientes de tus tickets (↺), los de la organización de Azure DevOps configurada y, al escribir, la búsqueda de GitHub; cada uno trae su rama base. Una issue de GitHub precarga su repo si aún no hay uno. Un repo o un hub se eligen igual: si el repo de GitHub trae `hub.toml` en la raíz, el alta enseña «Tipo hub detectado» y el ticket va en modo hub (un agente por repo del hub); «Tratarlo como repo normal» lo deja como un repo más.
3. **Quién:** el agente y el modelo; «Opciones» (plegadas) lleva bondificar, Docker en el run, timeout (0, el defecto, es sin timeout), tope USD y motor del equipo.

El pie resume el ticket (repo, rama y agente) antes de crearlo. La API detrás: `GET /api/v1/repos/suggest?q=` (si una fuente falla, devuelve su error en `errors` y el resto responde) y `GET/PUT /api/v1/repos/favorites`.

### Tickets desde una PR o rama remota (plan bond-app-ticket-desde-pr)

Un ticket puede partir de trabajo que ya existe: una PR abierta o una rama de GitHub o de Azure Repos. La API (P1):

- `GET /api/v1/prs/search?q=&repo=&host=&mine=`: PRs abiertas. `host` (`github` | `azure`) limita a un host; `mine=assigned` deja las que te asignan (GitHub: revisión pedida o asignado; Azure: revisor) y `mine=author` las que creaste. En GitHub, las que te implican (autor, asignado, revisor o mencionado) o, con `repo` (`owner/repo` o su URL), todas las del repo; en Azure, las activas del repo (`repo` = su URL) o de los proyectos de la organización configurada (hasta 10). `q` filtra por palabras; si un host falla, su error va en `errors` y el otro responde.
- `GET /api/v1/prs/resolve?url=&hub_url=`: qué hay detrás de la URL de una PR (`…/pull/<n>`, `…/_git/<repo>/pullrequest/<n>`) o de una rama (`…/tree/<rama>`, `…/_git/<repo>?version=GB<rama>`): repo, rama de origen (`head`) y destino (`base`), estado, si viene de un fork, si el repo es un hub, título y descripción. Una rama con PR abierta se resuelve como esa PR; una sin PR toma como base la rama por defecto del repo. Si el repo es un hub (o si está listado en hubs conocidos: repos de la organización en Azure con `hub.toml`, o favoritos/recientes en GitHub), devuelve `hubs: [{ url, name }]` y `hub: { url, name, base, repos: [{ name, url, base, branch_exists, pr_url }] }` (con `hub_url` opcional para elegir otro hub).
- `POST /api/v1/tickets` con `source_pr_url` (y `hub_url` opcional): bond-app la resuelve y el ticket trabaja sobre esa rama (`target_branch` = la de la PR, `base_branch` = su destino); el repo y las ramas que se manden se ignoran. El título y la historia salen de la PR si no se dan. El id es `gh-<owner>-<repo>-pr-<n>` o `az-<org>-pr-<n>` (una rama sin PR lleva `ticket-<uuid>`), y una PR respalda un solo ticket. Se niegan las PRs de forks (no hay push a su rama, `source_fork`) y las cerradas o mergeadas (`source_closed`). La PR de un hub (GitHub o Azure) o una PR de repo con `hub_url` elegido crea un ticket de hub (`hub_base` = base de la PR del hub o base de `hub.toml`), monta la rama local `<rama>` desde `origin/<rama>` en el hub y en cada repo que la tenga en remoto (sin moverse de su base), entrega por fast-forward enlazando las PRs existentes o abriendo las que falten, y enlaza las PRs hermanas en el cuerpo. El repo y las ramas de un ticket así no se pueden cambiar después.

Errores: `source_invalid` (400), `source_not_found` (404), `github_not_configured`/`azure_not_configured` (409) y `github_api_error`/`azure_api_error` (502).

### Jira Cloud como historia y credenciales para los agentes (plan bond-app-azure-jira P2)

Un ticket puede vincular una issue de Jira Cloud (`https://<sitio>.atlassian.net/browse/KEY-123`) como historia de usuario:

1. **Ajustes → Jira:** configuración opcional de la URL del sitio (`https://<sitio>.atlassian.net`), email y API token. Se verifica mediante `GET {sitio}/rest/api/3/myself` y guarda el nombre de cuenta (`displayName`). El API token nunca se expone en ninguna respuesta de la API ni en la interfaz de Ajustes tras guardarse.
2. **Alta de ticket (`bond-board`):** en «Qué», el origen «Jira». Desde allí se pueden consultar las issues asignadas abiertas (`assignee = currentUser() AND statusCategory != Done`) y buscar por texto o clave de proyecto. Al seleccionar una issue se autocompletan la URL, el título, el identificador (`jira-<sitio>-<key>`, p. ej. `jira-corp-core-123`), la rama `feat/jira-<sitio>-<key>` y la historia combinando el resumen y la descripción (convertida automáticamente de Atlassian Document Format a texto plano).
3. **Lectura al arrancar:** si el ticket tiene `issue_url` de Jira pero su historia está vacía (`null` o `undefined`), el orquestador consulta el issue al arrancar el run para inyectar su resumen y descripción. Si la URL es inválida o la credencial no está configurada, el run se bloquea con `invalid_issue_url` o `issue_inaccessible`.
4. **Credenciales para los agentes (`agent-env.d`):** con el interruptor «Disponible para los agentes» activado (por defecto), el orquestador genera las variables `JIRA_URL`, `JIRA_USERNAME` y `JIRA_API_TOKEN` en `~/.config/bond-app/agent-env.d/jira.env` (0600) dentro del contenedor por stdin, accesibles para los agentes del run, MCPs y skills.

### Correspondencia entre estados del run y columnas del tablero (P7)

El tablero de `bond-board` organiza las tarjetas en cinco columnas que se reparten el ancho a partes iguales. Cada estado interno del run (`RunState`) mapea a una columna:

| Columna en el tablero | Estados del run (`RunState`) | Descripción en el flujo de trabajo |
|---|---|---|
| **Ready** | `ready`, `queued`, `analyzing` | Ticket recién creado, encolado para arranque o en proceso de registro y análisis del hub. |
| **Running** | `running`, `verifying` | Ejecución activa de los agentes en el contenedor o verificación en curso de los `verify_commands`. |
| **Waiting** | `waiting`, `blocked` | Algún agente espera respuesta del usuario (`waiting`), o el run está bloqueado (`blocked`: hub incompleto, límite de fallos de verificación, error en registro de issue). |
| **Finished** | `finished`, `pr_ready` | El agente o equipo terminó su trabajo con éxito (o entrega realizada). El usuario puede inspeccionar la consola, pedir la entrega (`bond-app pr`) o borrar la tarjeta. |
| **Error** | `failed` | Error irrecuperable (fallo de contenedor, timeout, presupuesto agotado, salida anómala del agente o fallo en push/PR). |

**Hub en cada run (P5):** un ticket trabaja sobre un solo repo (`repo_url`, el flujo de
P4), sobre una lista de repos (`repos: [{url, base_branch?, agent?}]`; con dos o más, el
run **crea un hub** con `bond hub init`/`add`) o sobre un **hub que ya existe**
(`hub_url`, `hub_base` y, opcional, `repo_agents: {repo: agente}`). Los tickets
antiguos se leen como lista de uno. En un run con hub:

1. **Montaje:** se clona el hub (o se crea) en `/workspace/hub` y cada repo de su
   `hub.toml` con la credencial de GitHub, un clon cada vez y siempre por stdin (D8). Un
   submódulo se monta moviendo su clon a su ruta; un enlace, con un
   `.bond/hub.local.toml` propio del contenedor que apunta a su clon.
2. **Análisis** (estado `analyzing`, evento `hub.analysis`): comprobaciones fijas
   (`bond hub sync --yes` y `bond hub check`; repos sin `url`, fuera de github.com o que
   el token no puede leer; bases que no existen; agentes del equipo que no están en la
   imagen; el check `agentes` de `bond hub check` cuenta solo si nombra el agente del
   equipo en ese repo) y después un agente de hub (el pi del ticket en modo `-p`, solo
   con herramientas de lectura, con un HOME desechable que solo tiene su propia
   credencial: las del equipo entran en el contenedor después del análisis) que lee la
   historia, `AGENTS.md` y `docs/` y dice qué repos faltan, o que falta algo sin lo que
   la historia no se puede hacer. Con huecos, el run pasa a **Blocked**
   (`hub_incomplete`) sin lanzar ningún agente de repo, y la tarjeta enseña el análisis. **«Aprobar arreglos…»**
   (`POST /runs/:id/hub/approve`) aplica los que tienen arreglo (`url` de un repo que no
   la tenía, si el token puede leer `github.com/<dueño del hub>/<repo>`; `bond hub add`
   de un repo que falta) en la rama del run del hub, los commitea allí y vuelve a
   analizar. El agente de hub corre con `--no-approve` (ignora el `.pi` del hub, que aún
   no es de confianza). `BOND_APP_ANALYSIS_COMMAND` sustituye el agente de hub (array JSON; el
   prompt va al final) u `off` lo quita. **«Desbloquear…»** en ese estado manda
   instrucciones al agente de hub, reintenta montar lo que falte y vuelve a analizar
   (también cuando ningún hueco tenía arreglo automático).
3. **Equipo:** con el hub completo, la terminal de hc del run abre herdr (su TUI) y en
   ella `bond team feat/<ticket> --yes`: un worktree y un agente por repo. El agente de
   cada repo es el que le da el ticket (o el del ticket): el run lo pone como
   `default_agent` en el `.bond/bond.toml` de ese repo solo en disco, mientras se abre el
   equipo, y después lo deja como estaba. Solo valen agentes que la imagen trae
   (`BOND_APP_IMAGE_AGENTS`, hoy `pi`); otro se rechaza al crear el ticket. Reciben el
   prompt del ticket (`bond team prompt`). «Abrir sesión» en la tarjeta enseña esa sesión
   de herdr con los paneles de los agentes. La imagen trae la config de herdr sin el
   asistente de primer arranque y pi confía en `/workspace` y en los worktrees, para que
   nada se quede esperando una pregunta.

4. **Entrega por repo** («Entregar…»): en cada repo con la rama del run, verificación en
   su worktree, commit de lo que dejó su agente y push de `feat/<ticket>` con las
   garantías de P4 (root sobre el sha exacto, base real de GitHub, guarda de
   `.github/workflows`, solo los repos del run y solo esa rama), y su PR; después el hub,
   si tiene remoto y su rama del run añade commits (p. ej. los arreglos aprobados). Los
   commits de config de bond (bond init en un repo) son cambios y se entregan. El estado
   de cada repo queda en el run (`repo_states`): si uno falla, el run pasa a Blocked
   nombrándolo, y un reintento no vuelve a empujar ni a abrir PR en los ya entregados.
   El ticket pasa a PR Ready solo cuando todos los repos con cambios tienen su PR. La
   tarjeta enseña cada repo con su PR. «Desbloquear…» en un run con hub bloqueado por la
   entrega manda el mensaje a todo el equipo (`bond team prompt`).

Si el push o el PR fallan, el run pasa a Blocked con el motivo. En una tarjeta Blocked,
«Desbloquear…» manda un mensaje al agente (se escribe en su terminal, o abre otra con el
mensaje si el agente ya salió) y el run vuelve a Running (`POST /runs/:id/nudge`).
Si el core de hc del host se reinicia y pierde la máquina de un run vivo, la pasada
periódica la vuelve a registrar y la sesión se abre de nuevo (M-1).

Supone una máquina de un solo usuario (D18): no hay usuarios múltiples en el host.
Cualquier proceso local que lea el fichero del token o llegue a loopback puede usar la
API; si bond-app pasara a un host multiusuario, esto y D13 deben revisarse antes.

## Versiones

- herdr-app **0.1.12** o posterior y hc **0.1.17** o posterior en el host (las comprueba
  `npm run app:install`; la barra de estado las muestra).
- La imagen del runner (`runner/Dockerfile`, etiqueta `bond-app-runner:p5`) fija hc
  0.1.17 y herdr 0.9.3 con su sha256, bond y pi; sigue sin sshd ni puertos. Para otra
  versión de hc, «Rebuild» acepta `{"hc": "<versión>", "hc_sha256": "<sha256>"}` (de
  `https://releases.herdr.dev/core/<versión>/manifest.json`), y para herdr
  `{"herdr": "v<versión>", "herdr_sha256": "<sha256>"}`; versión y checksum van juntos.
- herdr-app y hc están en 0.1.x: tras cada actualización, `npm run app:install -- --check`.

### Instalación oficial de `herdr-app` y `hc`

`https://herdr.dev/install.sh` instala únicamente el binario `herdr` (en `$HOME/.local/bin`). `herdr-app` y `hc` (`herdr-core`) se distribuyen mediante manifiestos JSON públicos con `url` y `sha256` por plataforma:

- **`herdr-app`** — Manifiesto: `https://releases.herdr.dev/app/latest.json`
  - Formato: `{ version, core_min, notes, targets: { "<target>": { url, sha256 } } }` (`linux-x86_64`, `linux-aarch64`, `macos-aarch64`, `windows-x86_64`).
  - Contenido del archivo: directorio `herdr-app/` con el binario `herdr-app` (`herdr-app.exe` en Windows) (más `herdr-app.svg`, `LICENSE`, `THIRD-PARTY-NOTICES`).
  - Ubicación estándar: en Linux/macOS, extraer en `~/.local/share/herdr-app/` y enlazar `~/.local/bin/herdr-app -> ~/.local/share/herdr-app/herdr-app`; en Windows, extraer en `%LOCALAPPDATA%\Programs\bond\herdr-app\` y copiar `herdr-app.exe` a `%LOCALAPPDATA%\Programs\bond\` (añadiéndolo al `PATH`).
- **`hc` (`herdr-core`)** — Manifiesto: `https://releases.herdr.dev/core/latest.json` (y `https://releases.herdr.dev/core/<versión>/manifest.json`)
  - Formato: `{ version, generation, notes, targets: { "<target>": { url, sha256 } } }` (`linux-x86_64`, `linux-aarch64`, `macos-aarch64`, `macos-x86_64` en `.tar.gz`, y `windows-x86_64` en `.zip`).
  - Contenido del archivo: binario `herdr-core` (`herdr-core.exe` en Windows) (más `LICENSE`, `THIRD-PARTY-NOTICES`).
  - Ubicación estándar: en Linux/macOS, binario `herdr-core` en `~/.local/bin/herdr-core` con enlace simbólico `hc -> herdr-core` (en contenedor: `/usr/local/bin/herdr-core` y `/usr/local/bin/hc`); en Windows, `%LOCALAPPDATA%\Programs\bond\herdr-core.exe` y copia `hc.exe` sin symlinks.

## Arrancar y CLI bond-app

Instalación rápida en una línea (con Node `>=22.15.0` y Docker ya instalados, en Linux `x86_64`/`arm64`, macOS Apple Silicon y Windows `x86_64` con Docker Desktop):

```sh
npx -y @jmanuelcorral/bond-app@latest setup
```

`bond-app setup` es idempotente y recorre estos pasos (`✓`/`✗` con el arreglo exacto por plataforma):
1. Comprueba Node `>=22.15.0` y Docker usable sin `sudo` (si faltan, para con el comando exacto; nunca usa `sudo`).
2. Si `herdr-app` o `hc` faltan o están por debajo del mínimo, los descarga de sus manifiestos oficiales (`releases.herdr.dev`), verifica el `sha256` antes de extraer e instala en `~/.local/share/herdr-app/` y `~/.local/bin/` (sin sustituir versiones iguales o superiores).
3. Instala `@jmanuelcorral/bond` y `@jmanuelcorral/bond-app` globales por `npm` con `--@jmanuelcorral:registry=https://registry.npmjs.org/` si faltan o están por debajo.
4. Instala el layout `bond`, los mods y los temas en la carpeta de `herdr-app` (`~/.config/herdr-app` en Linux/macOS y `%USERPROFILE%\.config\herdr-app` en Windows, o `$HERDR_APP_HOME` si difiere) (preguntando por el lanzador opcional).
5. Prepara `~/.bond-app` (`%USERPROFILE%\.bond-app` en Windows) y el token (`0700`/`0600` en Linux/macOS; ACL solo del usuario con `icacls` en Windows).
6. Comprueba la imagen runner (se construye después desde el asistente de la app, no en `setup`).
7. Instala el orquestador como servicio de usuario (`systemd --user` en Linux o `launchd` en macOS, salvo `--no-service` o si no hay `systemd --user`) y espera a que la API responda.
8. Abre `herdr-app` con el layout `bond` y guarda `~/.bond-app/setup.json`.

`bond-app` también se distribuye como paquete npm público (`@jmanuelcorral/bond-app`) con el binario `bond-app`. Se puede instalar directamente desde npm, desde el repo o empaquetarlo localmente:

```sh
npm install -g @jmanuelcorral/bond-app

# O desde un paquete local:
npm pack
npm install -g ./jmanuelcorral-bond-app-0.1.2.tgz
```

### Publicar en npm

La publicación va por **staged publishing** desde GitHub Actions (`.github/workflows/release.yml`), al subir un tag `vX.Y.Z`. Procedimiento:

1. Subir `version` en `package.json` (una versión publicada no se puede sobrescribir) y commitear.
2. Etiquetar y subir el tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. El workflow comprueba que el tag coincide con `package.json`, pasa typecheck y tests unitarios, crea la release de GitHub con el `.tgz` adjunto y deja ese mismo `.tgz` en el staging de npm (`npm stage publish`). Autentifica con el secret `NPM_TOKEN` si está definido; si no, por OIDC (trusted publishing: hay que dar de alta el repo y el workflow en npmjs.com → el paquete → Trusted Publishing).
3. Aprobar el staged package con 2FA: el workflow imprime el stage-id en el resumen del job; `npm stage approve <stage-id>` o npmjs.com → pestaña **Staged Packages** → Approve. Hasta aprobarlo, la versión no es pública.

`--provenance` (attestations SLSA) solo se pasa mientras el repo es público: sigstore rechaza repos fuente privados (`Unsupported GitHub Actions source repository visibility: "private"`). Con el repo privado el workflow publica sin procedencia y lo anuncia en el log; si el repo se hace público, las attestations vuelven solas.

Antes de publicar se puede comprobar el contenido: `npm pack --dry-run`. No deben aparecer los ficheros generados de los mods (`gpui-kit.d.ts`, `jsconfig.json`); están excluidos con patrones `!` en `files`. Si el `.npmrc` de una máquina apunta el scope a otro registro (p. ej. `@jmanuelcorral:registry=https://npm.pkg.github.com`), al instalar hay que sobrescribirlo: `npm install -g @jmanuelcorral/bond-app --@jmanuelcorral:registry=https://registry.npmjs.org/`.

### Comandos del binario `bond-app`

- `bond-app setup [opciones]` — Instalador idempotente: comprueba requisitos, instala/actualiza `herdr-app`, `hc`, `bond` y `bond-app`, instala layout/mods/temas, prepara `~/.bond-app` y el token, comprueba la imagen runner, instala el servicio de usuario del orquestador (esperando a la API), abre `herdr-app` con el layout `bond` y escribe `~/.bond-app/setup.json`.
  - Opciones: `--yes` (`-y`), `--no-launcher`, `--no-service`, `--dry-run`, `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--home <dir>`, `--image <nombre>`.
- `bond-app update [opciones]` — Actualiza `@jmanuelcorral/bond-app` y `@jmanuelcorral/bond` por npm (registro público), reinstala layout/mods/temas en `herdr-app`, reinicia el servicio de usuario si está instalado y avisa si la receta de la imagen runner queda desactualizada (sin reconstruirla).
  - Opciones: `--dry-run`, `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--home <dir>`, `--image <nombre>`.
- `bond-app uninstall [opciones]` — Quita el servicio de usuario, el layout/mods/temas que instaló `bond-app` (conserva los ajenos o editados) y el lanzador. Conserva `~/.bond-app` salvo con `--purge` y confirmación (o `--yes`). Nunca desinstala `herdr-app`, `hc` ni `bond`.
  - Opciones: `--purge`, `--yes` (`-y`), `--dry-run`, `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--home <dir>`.
- `bond-app service <acción> [opciones]` — Gestiona el orquestador como servicio de usuario (`status`, `install`, `start`, `stop`, `restart`, `uninstall`): en Linux usa `systemd --user` (`~/.config/systemd/user/bond-app.service`), en macOS Apple Silicon `launchd` (`~/Library/LaunchAgents/dev.bond-app.orchestrator.plist`, logs en `~/.bond-app/orchestrator.log`) y en Windows una tarea programada al iniciar sesión (`bond-app` vía `schtasks`); conserva `BOND_APP_DATA_DIR` y `RUNNER_IMAGE`.
  - Opciones: `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--image <nombre>`, `--name <nombre>`, `--json`.
- `bond-app start [opciones]` — Arranca el orquestador en primer plano (si el servicio de usuario ya ocupa el puerto, avisa con `bond-app service stop`).
  - Directorio de datos por defecto: `~/.bond-app` (o `$BOND_APP_DATA_DIR`).
  - Opciones: `--port <puerto>` (defecto 3000), `--host <ip>` (defecto 127.0.0.1, solo loopback por D13), `--data-dir <directorio>`.
  - Parada limpia: al recibir `SIGINT` (Ctrl+C) o `SIGTERM`, cierra el servidor HTTP, detiene temporizadores y elimina sockets de runs activos saliendo con código 0.
- `bond-app install [opciones]` — Instala el layout `bond`, los mods y los temas en herdr-app (`~/.config/herdr-app`).
  - Opciones: `--home <dir>` (`$HERDR_APP_HOME`), `--api <url>`, `--token-file <ruta>`, `--check`, `--skip-version-check`, `--force`, `--launcher`, `--remove-launcher`.
- `bond-app open [opciones]` — Abre herdr-app (si no está arrancado) y cambia al layout `bond` (`herdr-app do layout.switch --name bond`).
  - Opciones: `--home <dir>` (`$HERDR_APP_HOME`), `--timeout <ms>` (defecto 10000).
- `bond-app status [opciones]` — Consulta el estado del orquestador y la integración con herdr-app.
  - Opciones: `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--home <dir>`, `--json`.
  - Código de salida: 0 si el orquestador está corriendo (o si se invoca con `--json`), 1 si está parado.
- `bond-app doctor [opciones]` — Diagnostica requisitos sin modificar nada (Node, Docker, `herdr-app`, `hc`, `bond`, `gh` opcional, layout/mods/temas, directorio de datos y token, orquestador e imagen runner) con el arreglo exacto por plataforma (`linux`, `macos`, `windows`).
  - Opciones: `--port <puerto>`, `--host <ip>`, `--data-dir <dir>`, `--home <dir>`, `--image <nombre>`, `--json`.
  - Código de salida: 0 si no falla ninguna comprobación imprescindible, 1 en caso contrario.
- `bond-app --version` (`-v`, `version`) — Muestra la versión (`0.1.2`).
- `bond-app --help` (`-h`, `help`) — Muestra la ayuda de uso.

### Canal `bond-app pr` por `docker exec` + FIFO y modelo de amenazas

Dentro del contenedor de cada run, `bond-app pr` dispara la entrega del propio run sin abrir puertos ni depender de que el contenedor alcance al anfitrión por red (funciona igual con cortafuegos activos en Linux como `ufw` y con Docker Desktop en macOS/Windows):

- **Sin red ni montajes del anfitrión:** el servidor principal de la API sigue escuchando solo en loopback (D13) y no se monta ningún socket Unix del anfitrión en el contenedor. Por cada run vivo, el orquestador mantiene un `docker exec` de larga duración (como `root`) que crea y lee el FIFO `/var/run/bond-app/pr.fifo` (`0600`, propietario `runner`).
- **Autorización por run:** el orquestador genera un token aleatorio de 256 bits por run, lo inyecta por `stdin` de `docker exec` en `/var/run/bond-app/pr.env` (`0600`, propietario `runner`, nunca en `argv`, `env` de `docker run` ni en la imagen) y lo valida con `timingSafeEqual` al leer `<token> <reqId>` del FIFO. Ese token solo autoriza `deliverRun(runId)` para ese run concreto; el orquestador devuelve el resultado en `/var/run/bond-app/pr-<reqId>.json` por `stdin` de `docker exec` (`0600`, propietario `runner`).

### Arranque desde bond (`bond app`)

Al ejecutar `bond app` (o `bond` sin subcomando cuando `default_command = "app"`, D21):
1. Comprueba si `bond-app` está en el `PATH` (si no, explica cómo instalarlo).
2. Ejecuta `bond-app install` para asegurar que el layout, los mods y los temas están al día.
3. Ejecuta `bond-app open` para abrir herdr-app con el layout `bond`.
4. Ejecuta `bond-app start` en primer plano en la terminal (Ctrl+C para limpiamente el orquestador).

### Uso directo desde el repositorio

```sh
npm ci --ignore-scripts
DOCKER_BUILDKIT=0 docker build -t bond-app-runner:p5 runner/   # o «Rebuild» desde ajustes
npm start                                                       # orquestador en 127.0.0.1:3000 (node bin/bond-app.js start)
node bin/bond-app.js install -- --check                         # layout, mods y temas en ~/.config/herdr-app
node bin/bond-app.js install -- --check --launcher              # además, el lanzador «bond» (opcional)
node bin/bond-app.js open                                       # abre herdr-app con el layout bond
node bin/bond-app.js status                                     # estado del orquestador
```

Después, en herdr-app: `ctrl-shift-l` hasta el layout «bond» (o
`herdr-app do layout.switch --name bond`). El instalador no toca la ventana abierta, ni
sobrescribe mods o layouts que no instaló él. Opciones: `--home <dir>` (o
`HERDR_APP_HOME`), `--api <url>` (loopback), `--token-file <ruta>` (por defecto
`$BOND_APP_DATA_DIR/token` o `~/.bond-app/token`), `--force` (sustituir un `bond.json` o un
tema `bond-*.json` editado). Los temas se instalan en `themes/` del home de herdr-app y el
logo en `mods/bond-titlebar/brand/`; sin tocar temas que no instaló él.

### Lanzador «bond» (opcional)

`--launcher` añade al menú del escritorio un lanzador «bond» con el icono de bond:
- En Linux/macOS, en el directorio de datos XDG (`$XDG_DATA_HOME`, si no `~/.local/share`):
  `applications/bond-app.desktop`, `icons/hicolor/scalable/apps/bond-app.svg` y
  `bond-app/bond-launch`.
- En Windows, acceso directo `%APPDATA%\Microsoft\Windows\Start Menu\Programs\bond.lnk`
  (creado con PowerShell `WScript.Shell`) junto con `bond-app\bond-launch.cmd`.
Este último abre herdr-app, o usa la ventana abierta, y muestra el
layout `bond`. No toca `herdr-app.desktop` ni su icono, ni pisa un lanzador que no sea suyo.
`npm run app:install -- --remove-launcher` lo quita.

Lo que no se puede cambiar sin tocar ficheros de herdr-app: el icono de la ventana abierta y
de su entrada en la barra de tareas. El escritorio los asocia por la clase de la ventana
(`herdr-app`) con `herdr-app.desktop` (`Icon=herdr-app`), así que, aunque se abra desde
«bond», la ventana sigue llevando el icono de herdr-app. Tampoco se pueden cambiar las
pantallas propias de herdr-app (bienvenida, ajustes, novedades), que no son mods del layout.
Dentro de la ventana, nada de lo que dibuja el layout `bond` usa el logo de herdr.

`BOND_APP_AGENT_COMMAND` (array JSON, p. ej. `'["bash"]'`) sustituye el agente del ticket
en la terminal del run: sirve para probar sin un agente de pago.

## Comprobaciones

- `npm run typecheck` — tipos (orquestador, tests e instalador)
- `npm test` — unitarias
- `npm run test:ui` — frontend de herdr-app sin ventana: modelo del tablero, `herdr-app check`
  de cada mod y vista, layout, contraste AA de los temas, TOKENS.md frente a los temas, e
  instalador (con lanzador) contra un `HERDR_APP_HOME` y un `XDG_DATA_HOME` temporales
- `npm run test:integration` — con Docker y hc reales (sesión de hc propia en `/tmp/bhc-*`,
  nunca la del usuario); necesita la imagen `bond-app-runner:p5`
- Entrega de extremo a extremo (P4): `BOND_APP_E2E_SANDBOX=<owner>/<repo privado de prueba>
  npm run test:integration`. Empuja ramas y abre PRs en ese repo con la sesión de `gh`
  del host, y al terminar cierra los PRs y borra las ramas. Usa pi con el proveedor
  propio `llamaswap` (0 USD) si está en `~/.pi/agent/models.json`. Nunca contra un repo real.
- Hub de extremo a extremo (P5): `BOND_APP_E2E_HUB=<owner>/<hub privado de prueba>
  npm run test:integration`. El hub de prueba lleva en `hub.toml` los repos privados
  `bond-app-sandbox-2` (submódulo) y `bond-app-sandbox-3` (enlace con url), del mismo
  dueño; el criterio 3 con agente nombra `bond-app-sandbox`. Monta un hub existente, crea
  uno desde una lista y bloquea uno incompleto hasta «Aprobar arreglos», con pi en
  `llamaswap` (0 USD). Solo empuja una rama temporal del hub, que borra al acabar.
