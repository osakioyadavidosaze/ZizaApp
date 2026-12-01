export type IncomingCallHandoff = {
  conversationId: string;
  callId: string;
  signalId: string;
  callerId: string;
  callerName: string;
  mode: "audio" | "video";
  stream: MediaStream;
};

let pendingHandoff: IncomingCallHandoff | null = null;
let expiryTimer: ReturnType<typeof setTimeout> | null = null;

function discardPendingHandoff() {
  pendingHandoff?.stream.getTracks().forEach((track) => track.stop());
  pendingHandoff = null;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
}

export function setIncomingCallHandoff(handoff: IncomingCallHandoff) {
  discardPendingHandoff();
  pendingHandoff = handoff;
  expiryTimer = setTimeout(discardPendingHandoff, 60_000);
}

export function consumeIncomingCallHandoff(conversationId: string) {
  if (!pendingHandoff || pendingHandoff.conversationId !== conversationId) return null;
  const handoff = pendingHandoff;
  pendingHandoff = null;
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  return handoff;
}
