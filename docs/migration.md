# Migración del coordinador a Workflow App

## Piloto de observación

Workflow App usa su propio estado local, consultas Trello de lectura y, si se configura, lecturas de los dos checkpoints del coordinador. El coordinador instalado conserva la autoridad de ejecución durante todo el piloto. Usar para el piloto credenciales de lectura, almacenadas fuera del repositorio. El lector de estado local abre los JSON en modo lectura y restringe los recibos al árbol de estado configurado.

Para contrastar el piloto, tomar una tarjeta en su primer ingreso y otra con una devolución verificada. Comparar el ID y la fecha de entrada, los nombres de las listas, el comentario de devolución y la fecha de la guía posterior con el historial de Trello. Si la tarjeta ya salió de Desarrollo, repetir la clasificación en el momento del ingreso histórico y comprobar el estado actual por separado. Cerrar y reabrir la aplicación, confirmar que se conserve el último resultado, y refrescar dos veces para comprobar que la misma acción conserva identidad. Repetir con Trello no disponible y comprobar que la observación previa se muestra con su fecha y el error del nuevo intento.

Para comprobar el estado atribuido, comparar los campos de la misma tarjeta en ambos checkpoints. Una etapa de otra tarjeta, una aprobación de un ingreso anterior o un recibo externo al árbol permitido deben quedar fuera de una atribución verificada. El piloto conserva su función de observación si falta una de esas fuentes.

## Ensayo local de migración

El importador se ejecuta en Windows con Node 24.15 o posterior de la rama 24. Puede iniciar sin la ventana de Workflow App y sin un chat de Codex. Lee los checkpoints y recibos del coordinador, el último sondeo del piloto y el estado del apagado único. Obtiene una copia consistente de SQLite mediante su API de respaldo, que incluye transacciones confirmadas en el WAL. Guarda la captura y su manifiesto SHA-256 en un directorio privado y la importa en una transacción de su propio diario. Una repetición con el mismo ID y contenido conserva un solo registro.

```powershell
node .\src\WorkflowApp.Runner\migration.mjs audit
node .\src\WorkflowApp.Runner\migration.mjs status
node .\src\WorkflowApp.Runner\migration.mjs replay --capture <id-de-captura>
```

Si el Node del PATH es antiguo, ejecutar los mismos comandos con la ruta absoluta de una instalación compatible. Por defecto, el ensayo escribe bajo `%LOCALAPPDATA%\WorkflowApp\migration`. Las opciones `--state-dir`, `--legacy-root`, `--sqlite`, `--observations` y `--shutdown-dir` permiten configurar otra ruta. Para incluir un recibo externo explícitamente verificado, pasar `--receipt <ruta.json>` en `audit`. Se puede repetir esta opción. Los archivos y el diario incluyen datos operativos privados. Mantenerlos fuera de Git y bajo el usuario de Windows que opera WORKFLOW.

`replay` comprueba el manifiesto y relee las copias ya capturadas, incluso si el coordinador anterior está fuera de línea. `status` presenta el ID, los conteos y los códigos de discrepancias sin imprimir comentarios, adjuntos, rutas privadas ni credenciales. Los comprobantes de una tarjeta, los destinos del artefacto, los recibos de aprobación y las reservas conservan identidades separadas. Las discrepancias o efectos inciertos requieren contraste con su proveedor. Una caché Trello sólo acredita lo observado en su fecha; antes del traspaso hay que releer Trello y la bandeja CTO.

La autorización del ensayo es `executionAuthorized: false`. Sus registros sirven para preparar el traspaso y conservar historial. La recuperación de la entrega requiere los adaptadores de ejecución y la reconciliación de proveedor descritos a continuación.

## Ensayo de recuperación pos-QA

El ejecutor de ensayo carga una captura del importador y exige una coincidencia de tanda, tarjeta, rama LTS, SHA y reserva liberada. Conserva la evidencia original y crea un escenario aislado en que quedan confirmados el JAR, los dos pasos de QA, el instalador sellado y su destino Drive. El único pendiente simulado es FTPS del instalador. El proveedor de ensayo guarda sus efectos en SQLite y el ejecutor los relee desde un diario separado.

La política de transición proviene de `mcp/workflow/src/delivery-cycle.mjs` en la revisión `09351c343a08da38dd8478d1513959f82d727318` de `xsoft-skills`. Exportar ese archivo con `git -c core.autocrlf=false archive` desde la revisión indicada y extraerlo fuera de Git. El importador de reglas verifica los 16.811 bytes del blob Git y SHA-256 `cdca7e1717a3fa92bd85f5adb5d8d866aed1c97b40446606bb07f0bc0ebf108f` antes de cargarlo.

```powershell
$alcance = @(
  '--run-id', 'posqa-prueba',
  '--capture', $captura,
  '--cycle', $tanda,
  '--card', $tarjeta,
  '--commit', $sha,
  '--policy', $archivoDePolitica
)
node .\src\WorkflowApp.Runner\migration.mjs rehearse-prepare @alcance
node .\src\WorkflowApp.Runner\migration.mjs rehearse-run @alcance
node .\src\WorkflowApp.Runner\migration.mjs rehearse-status --run-id posqa-prueba
```

Usar los identificadores de la misma captura. El directorio privado `isolated-recovery` guarda el escenario, el diario y el proveedor sintético. Un bloqueo SQLite de escritura permanece abierto durante la ejecución e impide que otro proceso actúe desde ese directorio. La prueba de recuperación finaliza un proceso después de que el proveedor simulado guardó FTPS y antes de confirmar el recibo en el diario. Una segunda instancia concurrente recibe `RECOVERY_BUSY`. Al reiniciar, el ejecutor relee el efecto persistido y cierra la tanda con un único envío simulado. Una ausencia que contradice un comprobante confirmado o una lectura de resultado desconocido deja la operación en espera.

Los comandos `rehearse-prepare` y `rehearse-run` usan el proveedor SQLite del ensayo y reportan `executionAuthorized: false`. El bloqueo cubre los procesos que usan el mismo estado privado de Workflow App. El traspaso real requiere además detener la capacidad de ejecutar del coordinador anterior en el límite previsto.

## Ensayo de transportes

El modo de transportes usa las mismas ocho operaciones y el mismo diario de recuperación, con adaptadores específicos para servicios locales de ensayo. `rehearse-inspect` sólo consulta los destinos y los sellos. `rehearse-transports` puede aplicar los efectos que las consultas hayan verificado como ausentes. Cada escritura se registra como intención y se comprueba con una lectura independiente. Los dos modos reportan `executionAuthorized: false`.

```powershell
$env:WORKFLOWAPP_FTPS_PYTHON = 'C:\ruta\a\python.exe'
node .\src\WorkflowApp.Runner\migration.mjs rehearse-inspect @alcance --sandbox-config $configPrivada
node .\src\WorkflowApp.Runner\migration.mjs rehearse-transports @alcance --sandbox-config $configPrivada
```

Usar un `--run-id` exclusivo para el escenario de transportes. Guardar el JSON y los sellos fuera de Git, en un directorio local con permisos de Windows limitados al operador. La ejecución queda vinculada al SHA-256 del JSON y a la captura importada. El operador configura el intérprete instalado en `WORKFLOWAPP_FTPS_PYTHON`. Si el JSON antiguo incluye `pythonExecutable`, su ruta debe coincidir con la del operador.

| Bloque | Datos de la configuración |
| --- | --- |
| `artifacts` | `jar` e `installer` con `path`, `sizeBytes` y `sha256`. El instalador incluye `sourceJarSha256` del JAR. Los sellos son de muestras de hasta 16 MiB. |
| `drive` | `origin` HTTP loopback, `folderId`, `sandboxKey` y `files.jar` y `files.installer` con `fileId`, `name` y `mode` (`create` o `replace`). Una sustitución exige también un `baseline` con `version`, `etag`, `sha256` y `sizeBytes`. |
| `ftps` | `port`, `caPath`, `username`, `password` de la fixture y dos nombres de destino distintos en `files`. El cliente fija la IP a `127.0.0.1` y exige certificado válido y promoción sin sobrescritura. |
| `trello` | `baseUrl` HTTP loopback, `boardId`, `sourceListId`, `qaListId`, `position` numérica y `commentText`. La tarjeta se toma de la captura y se representa en la fixture local. |

Los destinos locales hablan los contratos de archivos de Drive y de tarjetas y acciones de Trello. Los marcadores del servidor, las condiciones de escritura y la promoción FTPS sin sobrescritura son garantías proporcionadas por las fixtures. El ensayo completo verificó los dos sellos, las dos publicaciones en Drive, las dos descargas finales FTPS, un comentario y un movimiento. Una respuesta de Drive perdida se recuperó por lectura. Una segunda ejecución conservó el conteo original de intentos.

La prueba reproducible crea una captura sintética y destinos loopback descartables. Requiere Node 24, Python y OpenSSL. Para probar los comandos de la CLI, `WORKFLOWAPP_REHEARSAL_POLICY` debe apuntar al archivo de política sellado que acepta `--policy`. Sin ese archivo se prueba la API interna con una transición de prueba. La prueba verifica que inspeccionar no crea un diario ni cambia destinos y que reiniciar conserva los ocho comprobantes y el conteo de intentos.

```powershell
$env:WORKFLOWAPP_FTPS_OPENSSL = 'C:\ruta\a\openssl.exe'
node --test .\tests\WorkflowApp.Runner\transport-flow.test.mjs
```

En recursos privados creados para el ensayo se verificó, mediante los conectores, un reemplazo de Drive que conservó ID, tamaño y SHA al descargar, y un comentario y movimiento de Trello que dejaron la tarjeta primera en la lista de QA. El paso anterior a la escritura y la comprobación posterior se observaron por separado. Las pruebas de FTPS usaron un servidor TLS local. Los adaptadores de la aplicación siguen restringidos a loopback. [Archivos de Drive](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/update) · [Tarjetas de Trello](https://developer.atlassian.com/cloud/trello/rest/api-group-cards/) · [FTPS](https://www.rfc-editor.org/info/rfc4217/)

Antes de ampliar el ensayo, completar estas pruebas con recursos exclusivos para QA.

- **Drive.** Usar la sesión Chrome Dario, el tamaño real y una descarga independiente. Verificar ID del archivo, revisión y SHA. Si una guía necesita una versión específica, comprobar que se pueda volver a descargar esa revisión y que quien hace QA tenga acceso a sus bytes. El ID del archivo por sí solo puede apuntar a otra revisión. [Descarga de revisiones de Drive](https://developers.google.com/workspace/drive/api/guides/manage-downloads)
- **FTPS.** Para autorizar la prueba remota, registrar el host, puerto, modo TLS y cadena de confianza, junto con el directorio exclusivo de ensayo y la referencia privada a su cuenta restringida. La cuenta necesita consultar estado y descargar (`RETR`), subir con un nombre temporal (`STOR`) y promoverlo sin sobrescribir otro archivo. Limitar esos permisos al directorio de ensayo. El recibo debe identificar el destino, la subida y la descarga independiente que verificó el SHA-256. Probar una respuesta perdida después de la promoción y comprobar que dos intentos concurrentes preserven el archivo existente. Para validar un instalador real, extraer el JAR de su payload y comparar su SHA con el JAR sellado. `sourceJarSha256` en el JSON sólo describe la fixture.
- **Trello.** Repetir comentario administrado y movimiento con los permisos y contratos del Backend en un tablero privado. Conciliar por separado la publicación del comentario y la lista y posición de la tarjeta.

El adaptador FTPS de loopback usa respuestas propias del servidor de ensayo. Para integrar el proveedor remoto, comprobar cómo distingue un archivo ausente de un acceso denegado y qué operación garantiza la promoción sin sobrescritura. Los recibos de entrega del coordinador anterior se conservan como evidencia histórica. La habilitación de Workflow App requiere un recibo de su propia prueba aislada.

## Implementación necesaria para activar ejecución

### Ejecutor Windows para preparación local

La tarea programada `XSoft-WorkflowApp-Runner` inicia el ejecutor en la sesión de Windows. Su diario SQLite y su exclusión viven en `%LOCALAPPDATA%/WorkflowApp/live`. La tarea y cada pasada comprueban que el supervisor anterior no tenga autoridad. El ejecutor relee Trello, conserva la cola si la consulta falla y registra la intención por tarjeta e ingreso antes de iniciar Codex sin interfaz. Una devolución ya asignada puede conservar su turno y su reserva mediante un recibo importado. La resolución de un intento requiere verificar su salida, checkout y recibo.

Si una tarjeta de XGestión tiene varias etiquetas de versión y el operador ya eligió una, registrar `branchSelections` en `%LOCALAPPDATA%/WorkflowApp/pilot.local.json`. Cada entrada vincula `cardId`, `entryActionId` y `branch`. La rama elegida debe corresponder a una etiqueta vigente del ingreso. Si existe un correctivo local que espera una comprobación manual, agregar `pendingValidation` con `reason` y `next` para mostrar esa espera y evitar que el ejecutor vuelva a preparar o publicar el mismo trabajo. Retirar sólo `pendingValidation` al verificar la comprobación y conciliar el trabajo local.

Cuando una tarjeta queda bloqueada después de terminar su trabajo local, el ejecutor vuelve a verificar el recibo y la limpieza del checkout. Si confirma el cierre sin cambios, libera la reserva y conserva el motivo del bloqueo. Las tarjetas que comparten una reserva vigente muestran qué tarjeta tiene el checkout y se revisan automáticamente. Las de otros checkouts pueden avanzar.

El regreso desde una lista de QA habilita un diagnóstico de sólo lectura cuando el historial acredita un informe, aunque el informe sea incompleto o tenga una introducción antes del encabezado. Si la persona que devuelve la tarjeta aporta evidencia en un comentario sin encabezado durante ese ciclo de QA, el diagnóstico también puede usarla. El diagnóstico conserva el comentario y el ingreso exactos y devuelve la evidencia que falta y el próximo paso. Un intento finalizado sin cambios se reanuda una vez al cambiar la devolución o la evidencia del ingreso actual. El recibo previo queda en el historial privado. Los intentos inciertos, los archivos preparados y las aprobaciones vigentes se concilian antes de abrir otro intento.

En un primer ingreso, una decisión material que pueda formularse con la evidencia disponible se presenta como propuesta para la bandeja. La revisión identifica qué se aprueba, qué otra opción se puede pedir y qué debe comprobar Desarrollo. Si requiere un prototipo, el envío espera su adjunto verificado. Si el intento anterior terminó en sólo lectura, sin cambios ni aprobación, Workflow App puede volver a preparar la propuesta cuando cambia la descripción y el recibo previo queda verificado.

Con `mobileApprovals: true` en la configuración privada, el ejecutor envía las propuestas de texto preparadas del ingreso vigente a la bandeja CTO de XSoft. Usa la credencial de servicio existente y una identidad estable por tarjeta e ingreso. Antes de registrar la solicitud consulta la revisión y sólo muestra una aprobación pendiente cuando el backend devuelve la propuesta esperada. El recibo conserva el ID, la revisión y el hash. Las respuestas se comprueban contra esa misma revisión. El envío de propuestas que requieren aprobación visual queda pendiente de integrar el adjunto verificado.

Una aprobación vigente habilita la implementación local de la primera iteración en el checkout de su rama. El ejecutor relee la aprobación, verifica que el ingreso, la evidencia y la rama coincidan y usa la reserva existente del checkout. Si cambia el ingreso mientras se verifica el despacho, la aprobación anterior se conserva en el historial. El despacho guarda su intención y concilia el resultado antes de reintentar. Los commits y la entrega siguen sus etapas de autorización y verificación.

`decisionPlans` registra decisiones puntuales de tarjetas bloqueadas con un recibo cerrado y sin cambios. Cada plan identifica la tarjeta, el ingreso y la huella del trabajador. Puede adjuntar un PNG verificado en `live/decision-plans/assets`. El ejecutor consulta la revisión anterior antes de enviar y conserva los mismos controles de aprobación y despacho. Una decisión pendiente no toma la reserva del checkout.

La configuración privada `live/executor.json` usa `schemaVersion: 1`, `localPreparation: true`, `publicationAuthorized: false`, la ruta absoluta de Codex, rutas `routes` por rama con `checkout`, `branch`, `repository` y `remote`, y `adoptions` con los nombres de recibos privados importados. Las rutas apuntan a checkouts autorizados. Una rama atrasada, un checkout ocupado, una aprobación que aún deba tramitarse o un resultado incierto se registra en la tarjeta correspondiente. El observador muestra el estado de esta ejecución cuando la tarjeta y su ingreso coinciden.

Instalar con `scripts/Install-WorkflowRunner.ps1 -Node <ruta a Node 24>`. Verificar en Windows que quede una instancia, que `live/status.json` tenga sondeos recientes y que la tarjeta importada conserve el mismo ingreso. Para detener el ejecutor, deshabilitar su tarea programada y esperar el cierre de la preparación actual antes de detener el proceso. Conservar el diario y los recibos para la reanudación. En este alcance se habilitan propuestas y preparación local. La entrega administrada y las escrituras en proveedores se habilitan después de validar el circuito independiente descrito abajo.

### Planes de entrega verificados

El ejecutor acepta planes privados bajo `live/delivery-plans` y conserva sus efectos en `live/deliveries.sqlite`. Cada plan fija tarjeta, ingreso, devolución, rama, SHA y destinos. El diario puede adoptar una compilación iniciada y verificar su sello al terminar. Un plan nuevo puede usar el generador oficial mediante `live-build.mjs` al contar con un commit publicado y su autorización de worktree. Las escrituras se habilitan por etapa. El pase a QA requiere el mismo JAR verificado por descarga en Drive y FTPS. La publicación de la guía y el movimiento se concilian por separado.

El plan histórico de la 25782 conserva la subida atendida desde el perfil Chrome **Dario** y verifica los archivos de Drive por la API oficial. La verificación posterior puede continuar desde el mismo ID sin repetir FTPS, la guía ni el movimiento. FTPS usa el publicador oficial, verifica el SHA remoto anterior del alias y vuelve a descargar el archivo final. Un resultado incierto conserva la intención y espera la conciliación.

### Cierre automático de XGestión

Los planes de cierre registrados en `executor.json` y guardados en `live/xgestion-deliveries` tienen prioridad. Cada plan fija la tarjeta y su ingreso, la rama, la aprobación, el SHA de preparación, la novedad y los destinos autorizados. Workflow App verifica las huellas del trabajo preparado y registra sólo esos archivos. Un avance compatible de la misma rama puede integrarse conservando las dos entradas de Novedades. Después de verificar el push, el generador oficial prepara el FAT JAR desde el worktree de compilación aislado y deja su recibo.

### Plan automático de XGestión

Al trasladar el ejecutor, conservar `xgestionAutoPlan` y los perfiles privados de las ramas habilitadas en `live/xgestion-profiles`. Por ejemplo, `189-lts.json` contiene `branch`, las listas y el tablero en `qa` y los ajustes de compilación, destinos y efectos autorizados en `release`. El trabajador aporta la guía completa y, en la primera entrega, la matriz. El ejecutor verifica el ingreso, la rama y el vínculo con QA antes de generar el plan. En una devolución conserva la matriz vigente.

Si la opción está activa y no hay un plan explícito, consultar `live/xgestion-operations/<huella del ingreso>/delivery-plan.json`. El ejecutor guarda el plan antes de registrar el commit y lo recupera al reiniciar, incluso si la rama ya quedó libre. Conservar el directorio junto a los diarios y los comprobantes. Si cambió la base, verificar la copia resguardada y el recibo de restitución, incluida la huella actual de Novedades.

Una preparación anterior sin guía estructurada puede completarse con `review.json` en ese directorio. Debe identificar tarjeta, ingreso, rama, pin, base y huella de los archivos efectivos. El campo `delivery` contiene `qaManual` y `qaBaseline`. Si interviene sincronización, conservar la evidencia de V1, V2, integridad y revisión independiente en `v1.json`, `v2.json`, `integrity.json` e `independent.json` y sus SHA-256 en `checks`. Ante una discrepancia, revisar el motivo en el estado del ejecutor y conciliar ese ingreso sin borrar los recibos ni volver a publicar.

El ejecutor actualiza la versión del alias existente por Chrome Dario, con verificación previa de cuenta, carpeta e ID. La descarga por la API oficial verifica el SHA y el tamaño. FTPS comprueba por separado la huella previa del alias y la descarga final. Cada entrega conserva el orden de publicación de su plan. En las tandas que difieren FTPS al cierre, se verifica Drive antes del pase a QA. En las demás entregas se verifican ambos destinos antes de publicar la guía. Para una primera iteración se registra la matriz antes de escribir la guía. Para una devolución se conserva la matriz vigente. El diario registra el comentario y el movimiento por separado. Si la devolución deja de figurar como pendiente al publicar la guía, se verifica ese mismo comentario antes de completar el movimiento.

En LTS el instalador continúa después del pase a QA y usa el mismo JAR sellado. La siguiente entrega de v189 espera el cierre de LTS. Una resolución que modifica sincronización requiere un resultado aislado de V1, V2 e integridad ligado al árbol exacto y a ambos padres Git. El ejecutor compara las etapas de conflicto y las huellas de los archivos resueltos antes de tocar el checkout. La autorización queda limitada a los ingresos enumerados en los planes.

### Validación y entrega automática de XPortal

La ruta privada para la etiqueta XPORTAL identifica el producto `portal` y el checkout principal `master`. Una etiqueta de versión para QA no cambia la rama de XPortal. El ejecutor sella el conjunto de archivos de la preparación aprobada, registra el commit y conserva las validaciones, el despliegue y los recibos QA en `live/portal-deliveries`, por ingreso y revisión. Un checkout modificado fuera de esa preparación requiere conciliación antes de generar el commit.

El laboratorio usa PHP, MariaDB y los fixtures sintéticos instalados en la PC. Las pruebas de Contable usan su distribución WSL y la instancia aislada del laboratorio. Los procesos comprueban el puerto local, la carpeta de datos y la identidad de la instancia. El laboratorio ejecuta el selector compartido de XSoft y los controles de cierre de XPortal, confirma el apagado y deja el recibo del SHA. Si algún control falla, la tarjeta conserva el motivo y su evidencia para corregirlo. No se conectan bases productivas como sustituto de un fixture.

### Backend XGestión y reproducción aislada

Los planes privados nombrados en `backendDeliveries` vinculan un único commit de Backend y su padre con una devolución de QA vigente, un recibo del ejecutor y los efectos autorizados. El runner relee la referencia remota para conciliar el push, verifica el pipeline habitual y el SHA servido por HTTPS, y usa la publicación administrada de QA. Los recibos se guardan en `live/backend-deliveries`. El JAR existente se identifica en la guía cuando sólo cambia Backend.

Como parte de una entrega de Backend autorizada que todavía carece de matriz administrada, el runner puede calcular la matriz del retest a partir de la guía del correctivo. El plan conserva `qaReturnId`, indica `qa.ticketId` y `qa.retestEffortMinutes` (estimación del correctivo para Fibonacci), y deja sin completar los identificadores de la matriz administrada. La guía cita la devolución e incluye un bloque `Preparación — 6 min` y bloques como `E1 — PDF real, 9 min`, cada uno con acciones y una línea `Esperado:`. Los tiempos del ejemplo se ajustan a los casos reales. XPortal prepara la matriz prospectiva junto a la guía durante el trabajo local y sólo la usa si falta el registro administrado.

La recuperación usa Trello y el ticket vinculado para verificar el ingreso, la última devolución y el alcance del retest. Registra la intención antes de crear la matriz. Una respuesta incierta vuelve a consultarse por la misma tarjeta y entrega. La guía histórica y las matrices existentes se preservan. Si se publica la primera guía administrada de un retest, queda vinculada a la devolución original y figura como primera iteración administrada. El movimiento a QA se ejecuta después de releer la guía publicada. El retest funcional queda a cargo de QA.

Los planes de `backendPdfReplays` vinculan el PDF sellado, el comentario de QA y la revisión del Backend. Para la 25849, Workflow App comprueba el sello del adjunto y el contexto de Compras de Empresa 1 con su PDF sintético. QA ejecuta «Cargar con IA» desde el puesto autorizado de XGestión y registra el resultado en el comentario estructurado de Trello. La asignación privada `contexto-recibo-xgestion.json` vincula el pedido de esta devolución, los miembros y puestos autorizados y las revisiones esperadas. El ejecutor comprueba la autoría de Trello, la cronología, el puesto, los SHA, los importes y la cancelación de la compra. El pase a QA sigue condicionado a un correctivo entregable verificado. Los planes de diagnóstico técnico con otro alcance conservan el recibo y la conciliación de intentos de su laboratorio.

Para reproducir desde Desarrollo, la asignación del PDF puede incluir PC9, Empresa 1, Sucursal 4, con su operador autorizado y los SHA esperados. El runner registra el resultado como una prueba de Desarrollo. La guía administrada indica el puesto donde QA repetirá el caso con el artefacto publicado.

Cuando la validación de XGestión obliga a ajustar una preparación ya aprobada, el plan puede incluir `candidateReview`. El recibo identifica la preparación original, los hashes de los archivos ajustados y los controles focales aprobados. Workflow App conserva el comprobante de aprobación y verifica el candidato revisado antes del commit. La entrega final registra también el hash de esa revisión.

Si una primera implementación aprobada termina con código 0, cambios locales y un resultado `blocked` sin recibo final, el ejecutor puede recuperar la misma reserva con `approved-preparation-review.json` y `approved-preparation-junit.log` en el directorio privado del intento. La revisión vincula la aprobación, el resultado original, la rama y los hashes actuales. El informe focal debe acreditar el número de pruebas ejecutadas. Workflow App conserva los archivos originales del intento, verifica que el proceso terminó y registra la preparación para la entrega habitual. Los controles de publicación y el QA funcional siguen la secuencia normal.

Para una devolución de QA, Workflow App lee el informe y vincula hasta dos capturas originales de la misma tarjeta con el comentario vigente. El ejecutor verifica y sella esas imágenes antes de iniciar el trabajo aislado. El intento de desarrollo recibe el informe y las capturas sin credenciales de Trello. Al retomar, el ejecutor comprueba los hashes de las capturas junto con el resto del recibo. Puede recuperar un intento cerrado sin cambios cuando detecta esa evidencia adicional.

El laboratorio de PDF puede comparar el documento sellado con una copia cuya orientación se verificó por OCR local. La prueba original conserva su identidad y su recibo. Sólo si confirma el fallo, el laboratorio puede iniciar la segunda extracción con la credencial de QA, con intención y recibo propios. El resultado comparativo sirve para diagnosticar el correctivo que se deberá validar antes de mover la tarjeta.

La configuración privada mantiene la activación general de publicaciones en `false`. Para esta ruta se define `portal.enabled`, `portal.workflowRoot`, `portal.tools` y `portal.publish`, con rutas locales de herramientas, fuentes de datos sintéticos, observer de sólo lectura, repositorio y listas de Trello. El ejecutor chequea la autoridad exclusiva y el ingreso antes de actuar. Cuando pasan los controles, publica el SHA exacto en `master`, espera el deploy habitual y verifica la revisión activa y la novedad. Luego usa el flujo QA administrado, verifica el comentario en Trello y confirma la lista y posición. Una devolución conserva su matriz previa.

Cuando una devolución queda a la espera de evidencia que sólo QA puede capturar, `qaEvidenceRequests` habilita un plan privado de `qa-evidence-plans` para ese ingreso y esa devolución. Workflow App verifica la matriz administrada, publica un pedido de evidencia y comprueba la lista y posición antes de guardar los recibos. Si se pierde la respuesta del comentario, busca su referencia en Trello antes de seguir. El informe de QA que acompaña el siguiente ingreso vuelve a habilitar el diagnóstico.

Para probar el circuito sin escrituras externas, usar `node --test tests/WorkflowApp.Runner/live-portal*.test.mjs` y lanzar `portal-lab/validate.mjs --request <configuración privada>` contra el SHA local con un directorio de ensayo exclusivo. El instalador permite comprobar la configuración del ejecutor con `node live.mjs --verify-configuration`. Antes de actualizar la tarea de Windows, esperar el cierre verificable de los procesos en curso y conservar una copia de la configuración y del paquete instalado. Los archivos de configuración y recibos son privados.

1. Implementar un ejecutor Windows que viva fuera del chat y un diario transaccional propio. La aplicación de escritorio consulta ese estado. Las tareas de desarrollo pueden invocar Codex headless en Windows desde el checkout autorizado y registrar proceso, identidad de sesión, salida estructurada y cierre. Antes de producir efectos, el ejecutor verifica aprobación, rama, exclusión del recurso, estado del proveedor y alcance. El arranque y la recuperación del ejecutor deben funcionar con la interfaz y el chat de Codex cerrados.
2. Reutilizar la bandeja CTO y el Backend actual como transporte durable. Aplicar las identidades y permisos CTO vigentes. El operador puede aprobar o pedir cambios con comentario y solicitar pausa, reanudación o reintento. Cada decisión de diseño vincula pregunta, tarjeta, revisión, hash de alcance y adjuntos. Cada comando operativo vincula tarjeta o alcance global autorizado, ejecución, operación objetivo y estado esperado. El servicio confirma recepción de forma idempotente y el ejecutor devuelve el resultado tras comprobar precondiciones. Una pausa detiene pasos nuevos dentro de su alcance. La reanudación y el reintento continúan a partir del diario y sus pruebas.
3. Implementar un registro de operaciones con clave estable por tarjeta o tanda, iteración, etapa, destino y huella de inputs cuando aplique. Guardar intención antes de ejecutar, registrar confirmación independiente y conciliar resultados desconocidos. La respuesta de la API, la finalización de un proceso o el cierre de un turno alimentan la revisión del recibo. Repetir un efecto requiere prueba de ausencia y autorización vigente. Procesos, sesiones, archivos sellados, repositorios y destinos tienen reglas de exclusión propias.
4. Conservar versiones de reglas según el [inventario](rules.md). Proyectar etapa, espera, próximo paso y responsable en Windows y en un registro gestionado de Trello. Registrar su identificador una vez y verificar la lectura de las actualizaciones. Mantener el bloque `text` de los comentarios de QA administrados y sus identificadores de entrega. Guardar credenciales en almacenamiento privado de Windows y usar autenticación de servicio existente para hablar con Backend.

El motor versionado de Lotes ofrece SQLite, diario de operaciones, adaptadores de QA y publicación y un runner estructurado de Codex CLI. Integrarlo desde una revisión sellada y fijar la configuración privada por producto. La admisión actual y las decisiones CTO deben reemplazar las autorizaciones de lotes históricos antes de invocar una operación. Drive exige la transferencia por el perfil de Chrome autorizado y un comprobante de descarga con SHA. Probar ese recorrido en una sesión operable de Windows y verificar también FTPS. Conservar el corte de fuente, el JAR y el pase a QA si queda pendiente sólo el instalador.

Para ampliar el ensayo a proveedores, implementar consultas sin efectos para cada paso. El conciliador heredado puede completar una publicación de artefacto o enviar una actualización de QA durante la conciliación. FTPS requiere una consulta de un solo destino y la huella del archivo final. Drive requiere la sesión Chrome autorizada, el mismo ID y una descarga separada con el SHA del artefacto; el adaptador compartido de Drive cubre JAR y deja el instalador a cargo de la transferencia por la interfaz. QA requiere comprobar por separado el comentario administrado y el movimiento con lista y posición. Validar luego cada consulta y su operación exacta contra endpoints, tarjetas y destinos de prueba antes de considerar el corte.

## Preparación y traspaso

El punto de cambio es el cierre verificado de una tanda, incluida la publicación posterior al pase a QA si corresponde. Ambos checkpoints deben concordar. Verificar que la última lectura de Trello sea posterior al cierre y que el chat de despacho, los trabajadores y las reservas estén liberados. Releer las aprobaciones pendientes, los destinos y la orden de apagado antes de sellar el manifiesto final. Una cola vacía por sí sola no autoriza el cambio.

1. Ejecutar una importación de ensayo con observación y conciliación de lectura. Comparar las ejecuciones activas de ambas fuentes por tarjeta, retorno, etapa, responsable, rama, SHA y último paso verificado. Comparar también los efectos que Workflow App propone realizar y su justificación. Resolver las discrepancias antes de habilitar ejecución.
2. Acordar el momento de cambio. Suspender nuevas admisiones o pasos del coordinador en un límite verificable. Conservar o esperar los procesos activos y sus recibos. Confirmar que no queda un ejecutor, publicador, generador ni heartbeat alternativo capaz de iniciar efectos. Mantener detenidas las escrituras de Workflow App mientras se consolida esta condición.
3. Capturar un manifiesto privado con fecha, rango de cursores y hashes. Incluir `setup-state.json`, `branch-patches/integration-checkpoint.json`, `local-coordinator/state.json`, diario y recibos de despacho; preguntas móviles y sus adjuntos, respaldos consistentes de SQLite incluyendo las transacciones confirmadas del WAL, y los recibos y artefactos referidos. Conservar los originales y sus rutas. Validar semánticamente el acuerdo entre los checkpoints por entidad y preservar los conflictos para conciliación. Un sello de fecha global de archivo no demuestra vigencia de una etapa.
4. Importar en orden. Cargar las revisiones de reglas y la autoridad de ejecución. Importar tarjetas, último ingreso, última devolución, casos QA vigentes, propuestas y composición de tandas. Importar decisiones verificadas y pendientes por su ID y revisión ya publicados, en el estado actual del Backend. Importar reservas, identificadores de procesos, huellas de Git y cortes exactos. Por último, importar los comprobantes individuales y el diario de intenciones como estados de operación, incluyendo referencias históricas. Los datos de Lotes previos conservan su origen y alcance.
5. Releer las pruebas del proveedor para pasos importados con resultado incierto. Trello requiere verificar comentario administrado y movimiento por separado. Drive requiere la identidad habitual y recibo verificable. FTPS requiere su propia prueba. Una compilación requiere proceso o salida verificable e inputs exactos. Un EXE posterior a QA conserva el JAR ya entregado, el pase a QA y cada destino exitoso. Una aprobación móvil pendiente conserva su misma revisión y despierta únicamente su ejecución al verificarse la respuesta.
6. Verificar que quede un solo ejecutor con autoridad persistida. Deshabilitar las activaciones automáticas del coordinador anterior durante el traspaso acordado y conservar su configuración para reversión. Activar Workflow App con un identificador de autoridad exclusivo y comprobar que una segunda instancia se rechaza. Verificar las tarjetas importadas y esperar el primer avance desde un recibo, con Trello y bandeja móvil releídos.
7. Conciliar el apagado único por ID de solicitud. Registrar por separado la orden de checkpoint y la tarea programada de Windows cuando correspondan a pedidos distintos. Conservar el estado pendiente, revocado o consumido, el alcance y el marcador de intento. Transferir una orden pendiente sólo después de comprobar que el actor anterior dejó de poder ejecutarla. La evidencia de cola vacía debe incluir el cierre de cada entrega y sus artefactos posteriores.
8. Comprobar la autonomía con la interfaz y el chat cerrados. Reiniciar el ejecutor con una aprobación pendiente y otra respondida, una entrega con el comentario registrado y el movimiento incierto, y un instalador con un destino confirmado. Verificar que únicamente se procesen los efectos faltantes, que las reservas sigan vinculadas al SHA y que otro proceso independiente pueda avanzar. Archivar el chat WORKFLOW sólo después de verificar el traspaso y que quede un único ejecutor activo.

## Reversión

Pausar el ejecutor de Workflow App en un límite seguro y conciliar los procesos y operaciones inciertas. Capturar un manifiesto de retorno con sus nuevos recibos, decisiones, reservas y cursores. Importar o adaptar esas operaciones verificadas al formato del coordinador anterior y releer cada proveedor para resolver discrepancias. Conservar la cola, el manifiesto y el diario de Workflow App como evidencia.

Revocar la autoridad de ejecución de la aplicación, comprobar que sus activaciones quedaron detenidas y restaurar la autoridad única del coordinador anterior. Releer las tarjetas, destinos y respuestas móviles antes de continuar. Ensayar de antemano este intercambio con una tarjeta en desarrollo, una aprobación pendiente, un movimiento de QA incierto y un instalador posterior a QA con un destino ya verificado. El criterio de aceptación es retomar desde la operación pendiente sin duplicar efectos confirmados.
