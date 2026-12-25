import type { FlowBoardStrings } from "./en";

export const flowBoard: FlowBoardStrings = {
  title: "Tableau",
  work: "Travail",
  openFlow: "Ouvrir le flux",
  tasksFrom: "Tâches de",
  columns: {
    needsInput: "Attend votre réponse",
    waiting: "En attente",
    elsewhere: "Hors de ce flux",
    finished: "Terminées",
  },
  fixedOrder:
    "Factory les traite toujours dans son propre ordre fixe. Ce flux est un dessin de cet ordre ; le modifier ne change pas encore Factory.",
  sampleNotice:
    "Données d'exemple. Ces tickets et ces fils sont inventés, donc rien ne s'ouvre ici.",
  noTasks:
    "Aucune tâche pour l'instant. Les exécutions de ce flux apparaîtront ici après la prochaine installation.",
  noReason: "Aucune raison n'a été donnée. Ouvrez le ticket pour la connaître.",
  reviewReason: "En attente de votre relecture.",
  factoryOff: "Factory est désactivé pour ce projet.",
  notRead: "Impossible de lire les tickets de Factory.",
  notKnown: "Inconnu tant que la file n'est pas lue",
  notFound: "Ce flux n'est pas enregistré sur cet appareil.",
  statistics: {
    title: "Statistiques",
    notYet: "Les statistiques de ce flux arriveront avec la prochaine installation.",
    finished: "Terminés, 7 jours",
    finishedDetail: "Comptés à leur sortie dans une bêta",
    waiting: "En attente",
    waitingDetail: "Attendent votre réponse : {{number}}",
    inProgress: "En cours",
    inProgressDetail: "À une étape de ce flux",
    perIssue: "Temps par ticket",
    notRecorded: "Factory n'enregistre pas encore cette donnée",
    repairing: "En réparation",
    repairingDetail: "La fréquence n'est pas encore enregistrée",
    perDay: "Terminés par jour",
    perDayLabel: "Tickets terminés en {{days}} jours : {{total}}",
  },
};
