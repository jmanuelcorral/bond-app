---
id: "2026-12-07-memoria-por-ticket-columna-memory-gib-gib-minimo-2-aplicada-con-docker-update-sin-reiniciar"
title: "Memoria por ticket: columna memory_gib (GiB, mínimo 2) aplicada con docker update sin reiniciar"
status: "proposed"
date: "2026-12-07"
decided_by: "agent:pi/gru"
accepted_by: ""
accepted_via: ""
supersedes: ""
superseded_by: ""
links:
  - "ticket: 4ba169ec"
  - "branch: feat/ticket-4ba169ec"
  - "head: 8b765d3"
---


## Context

Ticket 4ba169ec: bond-orchestrator lanza todos los contenedores con la memoria global (BOND_APP_MEMORY, default 2g) y no hay forma de dar más memoria a un ticket concreto. Hace falta un tamaño mínimo (2GiB) cambiable en el ticket y desde el menú del botón derecho del tablero.

## Decision

Añadir columna memory_gib (INTEGER, NULL = hereda la memoria del orquestador) a tickets. Validación: entero de 2 a 64 GiB cuando se fija (mínimo 2, tope 64 por seguridad). El contenedor se crea con la memoria del ticket si la tiene; el menú del botón derecho («Memoria del contenedor…») permite cambiarla y, si hay un run vivo con contenedor, se aplica en caliente con docker update --memory sin reiniciar el contenedor.

## Rejected alternatives

Almacenar la memoria como string docker ('2g','512m'): se descarta para que el mínimo (2GiB) sea inequívoco. Migrar la columna con NOT NULL DEFAULT 2: se descarta porque pisaría un BOND_APP_MEMORY global mayor que 2g en tickets existentes.
