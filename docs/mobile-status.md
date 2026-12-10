# Estado de WORKFLOW en XSoft Mobile

El Área CTO utiliza la sesión móvil y la bandeja de aprobaciones existentes. La vista **Tareas** lee una proyección de la columna configurada, con etapa, pendiente, responsable y fecha de la última observación. Si se queda sin actualizaciones, muestra la antigüedad de ese dato. El coordinador existente mantiene la ejecución y las entregas.

**Aprobaciones** en Workflow App abre la misma bandeja que **Área CTO → WORKFLOW** en XPortal. Ambos clientes usan la sesión de revisor y el recibo de una sola respuesta por revisión. Windows conserva la sesión en memoria y relee la consulta ante un resultado incierto. Trello sigue en lectura y el coordinador consume el recibo para continuar la tarea.

## Activar la consulta interna

1. Publicar el Backend y verificar el SHA activo en su endpoint de salud. Provisionar `WORKFLOW_STATUS_FILE` en almacenamiento persistente privado compartido por los workers del API. Configurar la credencial de publicación del Backend y guardarla como credencial genérica `WorkflowApp/Status` del usuario que ejecuta el observador.
2. Activar `publishStatus` en el `pilot.local.json` privado de esa instalación de Workflow App. Confirmar que una lectura correcta actualiza **Tareas** con las mismas tarjetas y fechas que la ventana de Windows. Verificar que se rechacen solicitudes sin autenticación y que sólo el revisor CTO autorizado pueda leer la vista.
3. Compilar y firmar la app habitual de XSoft bajo el equipo aprobado en la Mac. Para la distribución interna usar el grupo de TestFlight de la organización. Probar desde una red distinta y confirmar una aprobación real únicamente sobre la revisión que el operador elija de la bandeja vigente.

La proyección sólo contiene identificadores y títulos de tarjetas, su último ingreso identificado y un resumen de estado. Las fuentes, rutas locales, tokens y recibos privados se conservan en la PC. La API y la app muestran el último dato conocido cuando el Windows que observa la cola se desconecta.

## Controles por tarjeta

El coordinador instalado aplica una pausa global al inicio de nuevos trabajos. Para operar por tarjeta hace falta que el ejecutor consuma una orden con ID estable, tarjeta, ingreso y versión esperada. Pausar debe impedir los siguientes pasos de esa tarjeta en todas las rutas de despacho. Reanudar conserva decisiones y reservas. Reintentar requiere primero verificar, por operación y destino, qué efecto ocurrió y qué falta ejecutar. La aceptación de una orden y su aplicación son estados diferentes.

Los botones operativos se habilitan cuando el coordinador puede comprobar y aplicar esos contratos bajo su propia autoridad de ejecución. La vista `Tareas` y las aprobaciones existentes se pueden entregar de forma independiente. Antes de mover la ejecución a Workflow App, seguir la [migración](migration.md).
