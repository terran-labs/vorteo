import type { FlowChatWords } from "./en";

export const flowChat: FlowChatWords = {
  loading: "このフローのチャットを探しています…",
  unreachable: "Host から応答がありません。応答があればチャットが開きます。",
  disconnected: "Host に接続していません。接続してからもう一度お試しください。",
  intro:
    "このフローについてエージェントと話せます。エージェントは今のフローを見て、変更したい点を伝え、あなたが同意したときだけ保存します。",
  lost: "このフローの以前のチャットは、ここではもう使えません。メッセージを送ると新しいチャットが始まります。",
  unsent:
    "前回のメッセージはエージェントに届いていない可能性があります。もう一度送っても、2 つ目のチャットは始まりません。",
  stillStarting: "Host は前回のメッセージをまだ処理しています。数分後にもう一度お試しください。",
  placeholder: "例: マージの前に、別のアカウントによる 2 回目のレビューを追加して。",
  message: "メッセージ",
  agent: "エージェント",
  noAgents: "保存済みのプロファイルがありません",
  send: "送信",
  back: "チャットに戻る",
  startNew: "最初からやり直す",
  openThread: "スレッド全体を開く",
  threadTitle: "フロー: {{name}}",
  attachment: "フロー",
  proposed: "エージェントがフローの変更を提案しています",
  saved: "エージェントがこのフローをバージョン {{version}} として保存しました",
  savedNotListed:
    "Host に保存されています。このページはまだ Host のバージョンを自動で表示できません。",
  draftKept:
    "保存していない変更はこのページに残っています。このバージョンを開くと置き換わりますが、「元に戻す」で戻せます。",
  sameAsPage: "このページのフローと同じです。",
  added: "追加: {{names}}。",
  changed: "変更: {{names}}。",
  removed: "削除: {{names}}。",
  reordered: "ステップは同じで、並びが異なります。",
  otherAgent:
    "別のエージェントもこのチャットに書き込んでいます。変更を確認してから使ってください。",
  openInEditor: "エディターで開く",
  unreadable:
    "この提案を読み取れませんでした。フローをもう一度送るようエージェントに頼んでください。",
  pageChanged: "エージェントは、このページの今のフローをまだ見ていません。",
  sendFlow: "送る",
  updateMessage: "これが今のフローです。",
};
