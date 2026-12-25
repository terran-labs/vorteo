import type { FlowChatWords } from "./en";

export const flowChat: FlowChatWords = {
  loading: "이 플로의 채팅을 찾는 중…",
  unreachable: "Host가 응답하지 않았습니다. 응답하면 채팅이 열립니다.",
  disconnected: "Host에 연결되어 있지 않습니다. 연결된 뒤 다시 시도하세요.",
  intro:
    "이 플로에 대해 에이전트와 이야기하세요. 에이전트는 지금의 플로를 보고, 무엇을 바꿀지 말하며, 동의할 때만 저장합니다.",
  lost: "이 플로의 이전 채팅은 여기에서 더 이상 사용할 수 없습니다. 메시지를 보내면 새 채팅이 시작됩니다.",
  unsent:
    "마지막 메시지가 에이전트에게 전달되지 않았을 수 있습니다. 다시 보내도 두 번째 채팅은 시작되지 않습니다.",
  stillStarting: "Host가 아직 마지막 메시지를 처리하고 있습니다. 몇 분 후에 다시 시도하세요.",
  placeholder: "예: 병합 전에 다른 계정의 두 번째 검토를 추가해 줘.",
  message: "메시지",
  agent: "에이전트",
  noAgents: "저장된 프로필이 없습니다",
  send: "보내기",
  back: "채팅으로 돌아가기",
  startNew: "새로 시작",
  openThread: "전체 스레드 열기",
  threadTitle: "플로: {{name}}",
  attachment: "플로",
  proposed: "에이전트가 바뀐 플로를 제안합니다",
  saved: "에이전트가 이 플로를 버전 {{version}}(으)로 저장했습니다",
  savedNotListed: "Host에 있습니다. 이 페이지는 아직 Host의 버전을 스스로 보여 주지 못합니다.",
  draftKept:
    "저장하지 않은 변경 사항은 이 페이지에 그대로 있습니다. 이 버전을 열면 바뀌지만 실행 취소로 되돌릴 수 있습니다.",
  sameAsPage: "이 페이지의 플로와 같습니다.",
  added: "추가: {{names}}.",
  changed: "변경: {{names}}.",
  removed: "제거: {{names}}.",
  reordered: "단계는 같고 배치만 다릅니다.",
  otherAgent: "다른 에이전트도 이 채팅에 글을 썼으니 변경 사항을 사용하기 전에 확인하세요.",
  openInEditor: "편집기에서 열기",
  unreadable: "이 제안을 읽을 수 없습니다. 에이전트에게 플로를 다시 보내 달라고 요청하세요.",
  pageChanged: "에이전트는 이 페이지의 현재 플로를 아직 보지 못했습니다.",
  sendFlow: "보내기",
  updateMessage: "지금 제가 가진 플로입니다.",
};
