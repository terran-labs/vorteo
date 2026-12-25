import type { FlowBoardStrings } from "./en";

export const flowBoard: FlowBoardStrings = {
  title: "Tablero",
  work: "Trabajo",
  openFlow: "Abrir flujo",
  tasksFrom: "Tareas de",
  columns: {
    needsInput: "Necesita tu respuesta",
    waiting: "En espera",
    elsewhere: "Fuera de este flujo",
    finished: "Terminadas",
  },
  fixedOrder:
    "Factory sigue ejecutándolas en su propio orden fijo. Este flujo es un dibujo de ese orden; cambiarlo todavía no cambia Factory.",
  sampleNotice:
    "Datos de ejemplo. Estas incidencias e hilos son inventados, así que nada se abre aquí.",
  noTasks:
    "Aún no hay tareas. Las ejecuciones de este flujo aparecerán aquí tras la próxima instalación.",
  noReason: "No se indicó el motivo. Abre la incidencia para averiguarlo.",
  reviewReason: "Esperando tu revisión.",
  factoryOff: "Factory está desactivado en este proyecto.",
  notRead: "No se pudieron leer las incidencias de Factory.",
  notKnown: "Se desconoce hasta leer la cola",
  notFound: "Este flujo no está guardado en este dispositivo.",
  statistics: {
    title: "Estadísticas",
    notYet: "Las estadísticas de este flujo llegarán con la próxima instalación.",
    finished: "Terminadas, 7 días",
    finishedDetail: "Se cuentan cuando salen en una beta",
    waiting: "En espera",
    waitingDetail: "Necesitan tu respuesta: {{number}}",
    inProgress: "En curso",
    inProgressDetail: "En un paso de este flujo",
    perIssue: "Tiempo por incidencia",
    notRecorded: "Factory aún no registra este dato",
    repairing: "En reparación",
    repairingDetail: "Aún no se registra con qué frecuencia",
    perDay: "Terminadas por día",
    perDayLabel: "Incidencias terminadas en {{days}} días: {{total}}",
  },
};
