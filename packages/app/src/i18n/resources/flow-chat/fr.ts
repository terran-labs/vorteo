import type { FlowChatWords } from "./en";

export const flowChat: FlowChatWords = {
  loading: "Recherche de la discussion de ce flux…",
  unreachable: "L'Host n'a pas répondu. La discussion s'ouvrira dès qu'il répondra.",
  disconnected: "L'Host n'est pas connecté. Réessayez quand il le sera.",
  intro:
    "Parlez de ce flux avec un agent. Il voit le flux tel que vous l'avez maintenant, dit ce qu'il changerait et n'enregistre qu'avec votre accord.",
  lost: "La discussion précédente sur ce flux ne peut plus être utilisée ici. Votre message en commence une nouvelle.",
  unsent:
    "Votre dernier message n'est peut-être pas arrivé à l'agent. Le renvoyer ne commencera pas une deuxième discussion.",
  stillStarting: "L'Host traite encore votre dernier message. Réessayez dans quelques minutes.",
  placeholder: "Par exemple : ajoute une deuxième relecture par un autre compte avant la fusion.",
  message: "Votre message",
  agent: "Agent",
  noAgents: "Aucun profil enregistré",
  send: "Envoyer",
  back: "Revenir à la discussion",
  startNew: "Recommencer",
  openThread: "Ouvrir le fil complet",
  threadTitle: "Flux : {{name}}",
  attachment: "Le flux",
  proposed: "L'agent propose un flux modifié",
  saved: "L'agent a enregistré ce flux comme version {{version}}",
  savedNotListed:
    "Il est sur l'Host. Cette page ne peut pas encore afficher d'elle-même les versions de l'Host.",
  draftKept:
    "Vos modifications non enregistrées sont toujours sur cette page. Ouvrir cette version les remplace, et Annuler les rétablit.",
  sameAsPage: "Il est identique au flux de cette page.",
  added: "Ajoute {{names}}.",
  changed: "Modifie {{names}}.",
  removed: "Retire {{names}}.",
  reordered: "Les mêmes étapes, disposées autrement.",
  otherAgent:
    "Un autre agent a aussi écrit dans cette discussion : vérifiez les modifications avant de les utiliser.",
  openInEditor: "Ouvrir dans l'éditeur",
  unreadable: "Cette proposition n'a pas pu être lue. Demandez à l'agent de renvoyer le flux.",
  pageChanged: "L'agent n'a pas vu le flux tel qu'il est sur cette page.",
  sendFlow: "Le lui envoyer",
  updateMessage: "Voici le flux tel que je l'ai maintenant.",
};
