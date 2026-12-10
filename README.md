# Workflow App

Workflow App observa las tareas de WORKFLOW XSoft en Windows y permite responder en la bandeja compartida con XPortal. Cruza los ingresos y devoluciones de Trello con checkpoints y recibos del coordinador instalado. El coordinador sigue a cargo del trabajo y las entregas.

## Preparar la lectura

1. Instalá el SDK de .NET 10 en Windows. Para una instalación por usuario podés usar el [script oficial de .NET](https://learn.microsoft.com/dotnet/core/tools/dotnet-install-script). Los comandos de abajo suponen que el `dotnet` de esa sesión encuentra el SDK 10.
2. Copiá `pilot.example.json` a `%LOCALAPPDATA%\WorkflowApp\pilot.local.json`. Completá el ID del tablero, el de Desarrollo y los de las listas de QA del mismo tablero. `coordinatorRoot` es la carpeta privada que contiene `setup-state.json` y `branch-patches\integration-checkpoint.json`. Si trabajás con otra captura local, usá su ruta absoluta. `pollSeconds` admite de 30 a 600 segundos.
3. Autorizá un token Trello propio con alcance **read**. En el **Administrador de credenciales → Credenciales de Windows → Agregar una credencial genérica**, usá `WorkflowApp/Trello` como dirección, la API key como usuario y el token como contraseña. [Autorización oficial de Trello](https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/)

Para una prueba controlada se puede pasar la ruta privada mediante `WORKFLOWAPP_CONFIG` y las credenciales mediante `WORKFLOWAPP_TRELLO_KEY` y `WORKFLOWAPP_TRELLO_TOKEN` en el entorno del proceso. La aplicación usa `GET` sobre `api.trello.com`, envía la autorización en cabecera y deshabilita las redirecciones. Los archivos con configuración efectiva, caché y evidencia real van fuera del repositorio.

```powershell
dotnet test WorkflowApp.slnx -c Release
dotnet publish src/WorkflowApp.Desktop -c Release -o artifacts/pilot
.\scripts\Install-WorkflowApp.ps1 -StartChatGPT
```

La instalación es por usuario. Agrega **Workflow App** a Aplicaciones instaladas, Inicio y Escritorio. Al iniciar sesión, Windows abre el piloto en el área de notificación. Si el icono aparece agrupado, se encuentra bajo la flecha junto al reloj. Cerrar la ventana la oculta y la lectura continúa. Abrila de nuevo desde el icono o el acceso directo. **Salir** en el menú del icono cierra el proceso.

`-StartChatGPT` usa el acceso de inicio existente cuando apunta al mismo ChatGPT. La apertura automática de la sesión de Windows se configura por separado mediante [Microsoft Sysinternals Autologon](https://learn.microsoft.com/en-us/sysinternals/downloads/autologon).

## Probar en Windows

| Comprobación | Resultado esperado |
| --- | --- |
| Abrir con tarjetas ya presentes | La vista **En columna** las muestra como presentes en la primera lectura. Cada fila muestra la clasificación y el detalle distingue la evidencia de Trello de la del coordinador. |
| Contrastar el historial de una tarjeta real | En **Consultar un ingreso anterior**, pegar el enlace corto o el ID de la tarjeta y el ID de la acción por la que entró. Elegir un ingreso inicial y una vuelta desde QA. Comparar cada clasificación con el historial hasta esa acción. El panel identifica un pase posterior a QA cuando encuentra la guía y el movimiento. |
| Actualizar y reiniciar | El historial conserva los ingresos ya leídos. Una entrada se identifica por la acción, de modo que dos ingresos de la misma tarjeta pueden convivir y repetir la lectura no agrega filas. |
| Revisar evidencia incompleta | Ante una devolución sin número, buscar el movimiento de QA en Trello. Si hay una falla explícita asociada, se muestra como corrección. Si hay un regreso con evidencia y queda por precisar la intervención, se muestra como diagnóstico. Si faltan datos para saber la iteración, figura como revisión pendiente. |
| Revisar una espera o un error | Si la red falla, la última lectura queda visible y marcada como antigua. Si falla una tarjeta, las otras se actualizan. Si divergen los checkpoints, el detalle indica qué no pudo confirmar. |

Para el ensayo con checkpoints ya capturados, usá la misma estructura de directorios y conservá sólo los recibos que corresponden a la prueba. Tras reiniciar, **Historial local** conserva los ingresos que detectó el sondeo. **Consultar ingreso anterior** permite repetir consultas puntuales de Trello.

## Aprobar revisiones

1. En Windows, abrí **Aprobaciones** e ingresá con tu cuenta de XPortal habilitada para el Área CTO. El botón muestra el total de pendientes a partir de la lectura de la bandeja. La sesión queda en la memoria de Workflow App y podés cerrarla desde la bandeja.
2. En **Pendientes**, abrí una consulta. Revisá la propuesta, la revisión y las imágenes del prototipo cuando estén adjuntas. Elegí **Aprobar esta revisión** o **Pedir cambios**. Para pedir cambios, indicá qué querés modificar.
3. Abrí **Historial** para verificar la respuesta. En el teléfono, usá **XPortal → Área CTO → WORKFLOW** para ver la misma bandeja. Si cambia la revisión o el envío queda incierto, actualizá la consulta antes de responder otra vez.

En el panel de tarjetas, el distintivo resume si la tarea está en proceso, en espera, pausada o entregada a QA. El detalle muestra quién actúa y la duración acreditada por los checkpoints. Cuando sólo está registrada la hora de apertura de la tanda o de ingreso, muestra ese tiempo con su etiqueta.

## Reemplazo

- [Inventario de reglas vigentes](docs/rules.md)
- [Guía de migración y vuelta atrás](docs/migration.md)
- [Estado de tareas en XSoft Mobile](docs/mobile-status.md)
