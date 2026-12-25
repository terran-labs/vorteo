import type { FlowChatWords } from "./en";

export const flowChat: FlowChatWords = {
  loading: "Procurando o chat deste fluxo…",
  unreachable: "O Host não respondeu. O chat abre quando ele responder.",
  disconnected: "O Host não está conectado. Tente de novo quando estiver.",
  intro:
    "Converse com um agente sobre este fluxo. Ele vê o fluxo como você o tem agora, diz o que mudaria e só salva quando você concorda.",
  lost: "O chat anterior sobre este fluxo não pode mais ser usado aqui. Sua mensagem começa um novo.",
  unsent:
    "Sua última mensagem pode não ter chegado ao agente. Enviá-la de novo não começará um segundo chat.",
  stillStarting:
    "O Host ainda está processando sua última mensagem. Tente de novo em alguns minutos.",
  placeholder: "Por exemplo: adicione uma segunda revisão por outra conta antes do merge.",
  message: "Sua mensagem",
  agent: "Agente",
  noAgents: "Nenhum perfil salvo",
  send: "Enviar",
  back: "Voltar ao chat",
  startNew: "Recomeçar",
  openThread: "Abrir a conversa completa",
  threadTitle: "Fluxo: {{name}}",
  attachment: "O fluxo",
  proposed: "O agente propõe um fluxo alterado",
  saved: "O agente salvou este fluxo como versão {{version}}",
  savedNotListed:
    "Está no Host. Esta página ainda não consegue mostrar sozinha as versões do Host.",
  draftKept:
    "Suas alterações não salvas continuam nesta página. Abrir esta versão as substitui, e Desfazer as traz de volta.",
  sameAsPage: "É igual ao fluxo desta página.",
  added: "Adiciona {{names}}.",
  changed: "Altera {{names}}.",
  removed: "Remove {{names}}.",
  reordered: "Os mesmos passos, em outra disposição.",
  otherAgent:
    "Outro agente também escreveu neste chat, então confira as mudanças antes de usá-las.",
  openInEditor: "Abrir no editor",
  unreadable: "Não foi possível ler esta proposta. Peça ao agente que envie o fluxo de novo.",
  pageChanged: "O agente não viu o fluxo como ele está nesta página.",
  sendFlow: "Enviar a ele",
  updateMessage: "Este é o fluxo como eu o tenho agora.",
};
