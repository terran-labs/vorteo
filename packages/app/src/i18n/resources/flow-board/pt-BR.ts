import type { FlowBoardStrings } from "./en";

export const flowBoard: FlowBoardStrings = {
  title: "Quadro",
  work: "Trabalho",
  openFlow: "Abrir fluxo",
  tasksFrom: "Tarefas de",
  columns: {
    needsInput: "Precisa de você",
    waiting: "Aguardando",
    elsewhere: "Fora deste fluxo",
    finished: "Concluídas",
  },
  fixedOrder:
    "O Factory ainda executa estas tarefas em sua própria ordem fixa. Este fluxo é um desenho dessa ordem; alterá-lo ainda não altera o Factory.",
  sampleNotice: "Dados de exemplo. Estas issues e conversas são inventadas, então nada aqui abre.",
  noTasks:
    "Ainda não há tarefas. As execuções deste fluxo aparecem aqui após a próxima instalação.",
  noReason: "Nenhum motivo foi informado. Abra a issue para descobrir.",
  reviewReason: "Aguardando sua revisão.",
  factoryOff: "O Factory está desativado neste projeto.",
  notRead: "Não foi possível ler as issues do Factory.",
  notKnown: "Desconhecido até a fila ser lida",
  notFound: "Este fluxo não está salvo neste dispositivo.",
  statistics: {
    title: "Estatísticas",
    notYet: "As estatísticas deste fluxo chegam com a próxima instalação.",
    finished: "Concluídas, 7 dias",
    finishedDetail: "Contadas quando saem em um beta",
    waiting: "Aguardando",
    waitingDetail: "Precisam de você: {{number}}",
    inProgress: "Em andamento",
    inProgressDetail: "Em uma etapa deste fluxo",
    perIssue: "Tempo por issue",
    notRecorded: "O Factory ainda não registra isso",
    repairing: "Em reparo",
    repairingDetail: "A frequência ainda não é registrada",
    perDay: "Concluídas por dia",
    perDayLabel: "Issues concluídas em {{days}} dias: {{total}}",
  },
};
