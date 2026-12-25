import type { FlowChatWords } from "./en";

export const flowChat: FlowChatWords = {
  loading: "Buscando el chat de este flujo…",
  unreachable: "El Host no respondió. El chat se abrirá cuando responda.",
  disconnected: "El Host no está conectado. Inténtalo de nuevo cuando lo esté.",
  intro:
    "Habla con un agente sobre este flujo. Ve el flujo tal como lo tienes ahora, dice qué cambiaría y solo guarda cuando estás de acuerdo.",
  lost: "El chat anterior sobre este flujo ya no se puede usar aquí. Tu mensaje empieza uno nuevo.",
  unsent:
    "Puede que tu último mensaje no haya llegado al agente. Enviarlo de nuevo no empezará un segundo chat.",
  stillStarting:
    "El Host todavía está procesando tu último mensaje. Inténtalo de nuevo en unos minutos.",
  placeholder: "Por ejemplo: añade una segunda revisión con otra cuenta antes de fusionar.",
  message: "Tu mensaje",
  agent: "Agente",
  noAgents: "No hay perfiles guardados",
  send: "Enviar",
  back: "Volver al chat",
  startNew: "Empezar de nuevo",
  openThread: "Abrir el hilo completo",
  threadTitle: "Flujo: {{name}}",
  attachment: "El flujo",
  proposed: "El agente propone un flujo modificado",
  saved: "El agente guardó este flujo como versión {{version}}",
  savedNotListed:
    "Está en el Host. Esta página todavía no puede mostrar por sí sola las versiones del Host.",
  draftKept:
    "Tus cambios sin guardar siguen en esta página. Al abrir esta versión se sustituyen, y Deshacer los recupera.",
  sameAsPage: "Es igual que el flujo de esta página.",
  added: "Añade {{names}}.",
  changed: "Cambia {{names}}.",
  removed: "Quita {{names}}.",
  reordered: "Los mismos pasos, en otra disposición.",
  otherAgent:
    "Otro agente también ha escrito en este chat, así que revisa los cambios antes de usarlos.",
  openInEditor: "Abrir en el editor",
  unreadable: "No se pudo leer esta propuesta. Pide al agente que envíe el flujo de nuevo.",
  pageChanged: "El agente no ha visto el flujo tal como está en esta página.",
  sendFlow: "Enviárselo",
  updateMessage: "Este es el flujo tal como lo tengo ahora.",
};
