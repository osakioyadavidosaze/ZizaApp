export const UNREAD_CONVERSATIONS_EVENT = "ziza-unread-conversations-changed";
export const UNREAD_CONVERSATIONS_STORAGE_KEY = "ziza-unread-conversations";

export function publishUnreadConversationCount(count: number) {
  if (typeof window === "undefined") return;
  const safeCount = Math.max(0, Math.floor(count));
  window.localStorage.setItem(UNREAD_CONVERSATIONS_STORAGE_KEY, String(safeCount));
  window.dispatchEvent(new CustomEvent(UNREAD_CONVERSATIONS_EVENT, { detail: safeCount }));
}
