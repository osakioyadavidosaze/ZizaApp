"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Phone, PhoneOff, Video } from "lucide-react";
import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { PushNotifications } from "@capacitor/push-notifications";
import type { CallSignal, Message } from "@/lib/database.types";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { formatZizaNumber } from "@/lib/auth";
import { Avatar } from "@/components/ui/avatar";
import { setIncomingCallHandoff } from "@/lib/call-handoff";
import { publishUnreadConversationCount } from "@/lib/unread-count";
import { applyColorScheme } from "@/lib/theme";
import {
  LIVE_MESSAGE_NOTIFICATION_ERROR,
  NOTIFICATION_REALTIME_RECOVERED_EVENT,
  notificationsAreEnabled,
  PUSH_TOKEN_KEY,
  reportNotificationError,
  showZizaNotification,
} from "@/lib/notifications";
import { setNativeAppIcon } from "@/lib/native-app-icon";

type IncomingCall = {
  conversation_id: string;
  signal_id: string;
  call_id: string;
  from_user_id: string;
  from_name: string;
  from_ziza_number: string | null;
  from_avatar_url: string | null;
  to_user_id: string;
  mode: "audio" | "video";
};

const CALL_SIGNAL_MAX_AGE_MS = 45_000;

function isRecentCallSignal(createdAt: unknown): boolean {
  if (typeof createdAt !== "string") return false;
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp <= CALL_SIGNAL_MAX_AGE_MS;
}

function isIncomingMessage(value: unknown): value is Message {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string"
    && typeof row.conversation_id === "string"
    && typeof row.sender_id === "string"
    && (typeof row.type === "string");
}

function getIncomingCallSignal(value: unknown, userId: string, conversationId: string) {
  if (typeof value !== "object" || value === null) return null;
  const signal = value as Record<string, unknown>;
  const isRow = typeof signal.id === "string"
    && signal.status === "ringing"
    && isRecentCallSignal(signal.created_at)
    && signal.callee_id === userId
    && (signal.call_type === "audio" || signal.call_type === "video");
  const signalId = isRow ? signal.id : signal.signal_id;
  const fromUserId = isRow ? signal.caller_id : signal.from_user_id;
  const toUserId = isRow ? signal.callee_id : signal.to_user_id;
  const mode = isRow ? signal.call_type : signal.mode;
  if (signal.conversation_id !== conversationId
    || (signal.kind !== "invite" && !isRow)
    || typeof signalId !== "string"
    || typeof signal.call_id !== "string"
    || typeof fromUserId !== "string"
    || fromUserId === userId
    || toUserId !== userId
    || (mode !== "audio" && mode !== "video")) return null;
  return {
    conversation_id: conversationId,
    signal_id: signalId,
    call_id: signal.call_id,
    from_user_id: fromUserId,
    from_name: typeof signal.from_name === "string" ? signal.from_name : "",
    to_user_id: userId,
    mode,
  } as const;
}

async function sendCallResponse(
  supabase: NonNullable<ReturnType<typeof getSupabaseBrowserClient>>,
  call: IncomingCall,
) {
  const { data, error } = await supabase.rpc("respond_to_call_signal", {
    p_signal_id: call.signal_id,
    p_status: "ended",
  });
  if (error) throw error;
  if (!data) throw new Error("The call has already ended or could not be declined.");
}

export function NotificationRuntime() {
  const router = useRouter();
  const supabase = getSupabaseBrowserClient();
  const [userId, setUserId] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [incomingCall, setIncomingCall] = useState<IncomingCall | null>(null);
  const [acceptingCall, setAcceptingCall] = useState(false);
  const [incomingCallError, setIncomingCallError] = useState("");
  const incomingCallRef = useRef<IncomingCall | null>(null);
  const ringtoneContextRef = useRef<AudioContext | null>(null);

  useLayoutEffect(() => {
    const syncTheme = () => {
      applyColorScheme(window.localStorage.getItem("ziza-theme") === "light" ? "light" : "dark", false);
    };
    syncTheme();
    window.addEventListener("storage", syncTheme);
    return () => window.removeEventListener("storage", syncTheme);
  }, []);

  useEffect(() => {
    const syncEnabled = () => setEnabled(notificationsAreEnabled());
    syncEnabled();
    window.addEventListener("ziza-notifications-changed", syncEnabled);
    return () => window.removeEventListener("ziza-notifications-changed", syncEnabled);
  }, []);

  useEffect(() => {
    if (window.electronAPI) {
      return window.electronAPI.onNotificationClick((route) => {
        window.location.assign(route.startsWith("/") && !route.startsWith("//") ? route : "/chat/");
      });
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setUserId(session?.user.id ?? "");
    });
    void supabase.auth.getUser().then(({ data, error }) => {
      if (error) throw error;
      if (active) setUserId(data.user?.id ?? "");
    }).catch(reportNotificationError);
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [supabase]);

  useEffect(() => {
    if (!supabase || !userId) return;
    let active = true;
    const conversations = new Set<string>();
    let messageChannel: ReturnType<typeof supabase.channel> | null = null;
    let messageRetryTimer: number | null = null;
    let unreadRefreshTimer: number | null = null;
    let pendingCallRefreshTimer: number | null = null;
    let messageRetryCount = 0;
    let messageErrorReported = false;
    let pendingCallRefreshErrorReported = false;
    const callChannels = new Map<string, ReturnType<typeof supabase.channel>>();
    let addCallChannel: (conversationId: string) => void = () => {};
    let refreshUnreadCount: () => Promise<void> = async () => {};
    publishUnreadConversationCount(0);

    refreshUnreadCount = async () => {
      const { data: memberships, error: membershipsError } = await supabase
        .from("conversation_members")
        .select("conversation_id,last_read_at")
        .eq("user_id", userId);
      if (membershipsError) throw membershipsError;
      if (!active) return;
      const readAtByConversation = new Map<string, string>();
      for (const membership of memberships ?? []) {
        conversations.add(membership.conversation_id);
        addCallChannel(membership.conversation_id);
        if (membership.last_read_at) readAtByConversation.set(membership.conversation_id, membership.last_read_at);
      }
      if (!readAtByConversation.size) {
        publishUnreadConversationCount(0);
        return;
      }
      const oldestReadAt = [...readAtByConversation.values()].sort()[0];
      let offset = 0;
      const unreadConversations = new Set<string>();
      while (active) {
        const { data: rows, error: messageError } = await supabase
          .from("messages")
          .select("conversation_id,sender_id,created_at")
          .in("conversation_id", [...readAtByConversation.keys()])
          .neq("sender_id", userId)
          .gt("created_at", oldestReadAt)
          .order("created_at", { ascending: false })
          .range(offset, offset + 999);
        if (messageError) throw messageError;
        for (const row of rows ?? []) {
          const lastReadAt = readAtByConversation.get(row.conversation_id);
          if (lastReadAt && row.created_at > lastReadAt) unreadConversations.add(row.conversation_id);
        }
        if (!rows || rows.length < 1000) break;
        offset += 1000;
      }
      if (active) publishUnreadConversationCount(unreadConversations.size);
    };

    const scheduleUnreadRefresh = () => {
      if (unreadRefreshTimer !== null) window.clearTimeout(unreadRefreshTimer);
      unreadRefreshTimer = window.setTimeout(() => {
        unreadRefreshTimer = null;
        void refreshUnreadCount().catch(reportNotificationError);
      }, 250);
    };
    const handleAppResume = () => {
      if (document.visibilityState === "visible") scheduleUnreadRefresh();
    };
    document.addEventListener("visibilitychange", handleAppResume);
    window.addEventListener("focus", handleAppResume);

    const showIncomingCall = async (value: unknown, conversationId: string) => {
      const callSignal = getIncomingCallSignal(value, userId, conversationId);
      if (!callSignal || !conversations.has(conversationId) || incomingCallRef.current) return;
      const { data: currentSignal, error: signalError } = await supabase
        .from("call_signals")
        .select("status,created_at")
        .eq("id", callSignal.signal_id)
        .maybeSingle();
      if (signalError) throw signalError;
      if (!currentSignal || currentSignal.status !== "ringing" || !isRecentCallSignal(currentSignal.created_at)) return;
      const caller = await supabase
        .from("profiles")
        .select("display_name,ziza_number,avatar_url")
        .eq("id", callSignal.from_user_id)
        .maybeSingle();
      if (caller.error) {
        console.error("Could not load the incoming caller profile.", caller.error);
      }
      if (!active) return;
      const incoming: IncomingCall = {
        ...callSignal,
        from_name: caller.data?.display_name || callSignal.from_name || "A conversation member",
        from_ziza_number: caller.data?.ziza_number ?? null,
        from_avatar_url: caller.data?.avatar_url ?? null,
      };
      if (incomingCallRef.current) return;
      incomingCallRef.current = incoming;
      setIncomingCallError("");
      setAcceptingCall(false);
      setIncomingCall(incoming);
      if (notificationsAreEnabled()
        && !(document.visibilityState === "visible" && document.hasFocus())
        && !(Capacitor.getPlatform() === "android" && window.localStorage.getItem(PUSH_TOKEN_KEY))) {
        void showZizaNotification({
          id: `call:${incoming.call_id}`,
          title: `Incoming Ziza ${incoming.mode} call`,
          body: `${incoming.from_name} is calling you.`,
          route: "/chat/",
        }).catch(reportNotificationError);
      }
    };

    const refreshPendingCalls = async () => {
      if (!active) return;
      const { data: pendingCalls, error } = await supabase
        .from("call_signals")
        .select("*")
        .eq("callee_id", userId)
        .eq("status", "ringing")
        .gt("created_at", new Date(Date.now() - 45_000).toISOString())
        .order("created_at", { ascending: false });
      if (error) {
        if (!pendingCallRefreshErrorReported) {
          pendingCallRefreshErrorReported = true;
          console.warn("Could not refresh pending call signals.", error);
        }
        return;
      }
      pendingCallRefreshErrorReported = false;
      for (const call of pendingCalls ?? []) {
        await showIncomingCall(call, call.conversation_id);
      }
    };

    let subscribeToMessageChannel: () => void = () => {};
    const scheduleMessageRetry = () => {
      if (!active || messageRetryTimer !== null) return;
      messageRetryCount += 1;
      if (messageRetryCount > 3 && !messageErrorReported) {
        messageErrorReported = true;
        reportNotificationError(new Error(LIVE_MESSAGE_NOTIFICATION_ERROR));
      }

      const delay = Math.min(1000 * (2 ** (messageRetryCount - 1)), 15000);
      messageRetryTimer = window.setTimeout(() => {
        messageRetryTimer = null;
        const previousChannel = messageChannel;
        messageChannel = null;
        void (async () => {
          if (previousChannel) await supabase.removeChannel(previousChannel);
          if (active) subscribeToMessageChannel();
        })().catch((error: unknown) => {
          console.error("Could not reconnect the notification message channel.", error);
          scheduleMessageRetry();
        });
      }, delay);
    };

    addCallChannel = (conversationId: string) => {
      if (callChannels.has(conversationId)) return;
      const callChannel = supabase
        .channel(`ziza:call-notifications:${conversationId}`, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "invite" }, ({ payload }) => {
          void showIncomingCall(payload, conversationId).catch(reportNotificationError);
        })
        .subscribe();
      callChannels.set(conversationId, callChannel);
    };

    subscribeToMessageChannel = () => {
      if (!active) return;
      try {
        const channel = supabase
          .channel(`ziza:notifications:${userId}:${crypto.randomUUID()}`, { config: { private: false } })
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "conversation_members", filter: `user_id=eq.${userId}` }, (payload) => {
            const row = payload.new as { conversation_id?: unknown };
            if (active && typeof row.conversation_id === "string") {
              conversations.add(row.conversation_id);
              addCallChannel(row.conversation_id);
              scheduleUnreadRefresh();
            }
          })
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "conversation_members", filter: `user_id=eq.${userId}` }, scheduleUnreadRefresh)
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "call_signals", filter: `callee_id=eq.${userId}` }, (payload) => {
            const row = payload.new as CallSignal;
            void showIncomingCall(row, row.conversation_id).catch(reportNotificationError);
          })
          .on("postgres_changes", { event: "UPDATE", schema: "public", table: "call_signals", filter: `callee_id=eq.${userId}` }, (payload) => {
            const row = payload.new as CallSignal;
            if (!isRecentCallSignal(row.created_at)) return;
            if (row.status !== "ringing" && incomingCallRef.current?.signal_id === row.id) {
              incomingCallRef.current = null;
              setAcceptingCall(false);
              setIncomingCall(null);
            }
          })
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (payload) => {
            const row = payload.new;
            if (!isIncomingMessage(row) || row.sender_id === userId || !conversations.has(row.conversation_id)) return;
            const activeConversationId = document.documentElement.dataset.zizaActiveConversation;
            const conversationIsOpen = activeConversationId === row.conversation_id;
            if (!conversationIsOpen) {
              const body = row.deleted_at ? "A message was deleted"
                : row.body?.trim() || (row.type === "voice" ? "Voice message"
                  : row.type === "image" ? "Photo"
                    : row.type === "video" ? "Video"
                      : row.type === "call" ? "Call update" : "Attachment");
              if (document.visibilityState === "visible" && document.hasFocus()) {
                window.dispatchEvent(new CustomEvent("ziza-toast", { detail: "You have a new message." }));
                if (notificationsAreEnabled()) {
                  try {
                    const audioContext = new AudioContext();
                    const oscillator = audioContext.createOscillator();
                    const gain = audioContext.createGain();
                    oscillator.frequency.value = 660;
                    gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
                    gain.gain.exponentialRampToValueAtTime(0.06, audioContext.currentTime + 0.02);
                    gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.16);
                    oscillator.connect(gain);
                    gain.connect(audioContext.destination);
                    oscillator.start();
                    oscillator.stop(audioContext.currentTime + 0.17);
                    oscillator.onended = () => { void audioContext.close(); };
                  } catch (error) {
                    console.warn("Could not play the message notification sound.", error);
                  }
                }
              }
              if (notificationsAreEnabled()
                && !(document.visibilityState === "visible" && document.hasFocus())
                && !(Capacitor.getPlatform() === "android" && window.localStorage.getItem(PUSH_TOKEN_KEY))) {
                void showZizaNotification({
                  id: `message:${row.id}`,
                  title: "New message",
                  body,
                  route: "/chat/",
                }).catch(reportNotificationError);
              }
            }
            scheduleUnreadRefresh();
          });
        messageChannel = channel;
        channel.subscribe((status) => {
          if (!active || messageChannel !== channel) return;
          if (status === "SUBSCRIBED") {
            if (messageRetryTimer !== null) {
              window.clearTimeout(messageRetryTimer);
              messageRetryTimer = null;
            }
            messageRetryCount = 0;
            if (messageErrorReported) {
              messageErrorReported = false;
              window.dispatchEvent(new CustomEvent(NOTIFICATION_REALTIME_RECOVERED_EVENT, {
                detail: LIVE_MESSAGE_NOTIFICATION_ERROR,
              }));
            }
            scheduleUnreadRefresh();
            void refreshPendingCalls().catch(reportNotificationError);
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            scheduleMessageRetry();
          }
        });
      } catch (error) {
        console.error("Could not subscribe to the notification message channel.", error);
        scheduleMessageRetry();
      }
    };

    void (async () => {
      try {
        const { data, error } = await supabase.from("conversation_members").select("conversation_id").eq("user_id", userId);
        if (error) throw error;
        if (!active) return;
        for (const membership of data ?? []) {
          conversations.add(membership.conversation_id);
          addCallChannel(membership.conversation_id);
        }
        subscribeToMessageChannel();
        void refreshPendingCalls().catch(reportNotificationError);
        pendingCallRefreshTimer = window.setInterval(() => {
          void refreshPendingCalls().catch(reportNotificationError);
        }, 1500);
        await refreshUnreadCount();
      } catch (error) {
        reportNotificationError(error);
      }
    })();

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", handleAppResume);
      window.removeEventListener("focus", handleAppResume);
      if (messageRetryTimer !== null) window.clearTimeout(messageRetryTimer);
      if (unreadRefreshTimer !== null) window.clearTimeout(unreadRefreshTimer);
      if (pendingCallRefreshTimer !== null) window.clearInterval(pendingCallRefreshTimer);
      if (messageChannel) void supabase.removeChannel(messageChannel);
      for (const channel of callChannels.values()) void supabase.removeChannel(channel);
    };
  }, [supabase, userId]);

  useEffect(() => {
    if (!supabase || !incomingCall) return;
    let active = true;
    let readErrorReported = false;
    const pollCallStatus = async () => {
      const { data, error } = await supabase
        .from("call_signals")
        .select("status,created_at")
        .eq("id", incomingCall.signal_id)
        .maybeSingle();
      if (error) {
        if (!readErrorReported) {
          readErrorReported = true;
          console.warn("Could not check the incoming call status.", error);
        }
        return;
      }
      if (active && data && (data.status !== "ringing" || !isRecentCallSignal(data.created_at))) {
        incomingCallRef.current = null;
        setAcceptingCall(false);
        setIncomingCall(null);
      }
    };
    const interval = window.setInterval(() => { void pollCallStatus(); }, 1500);
    void pollCallStatus();
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [incomingCall, supabase]);

  useEffect(() => {
    if (!supabase || !userId) return;
    let active = true;
    void (async () => {
      try {
        const { data, error } = await supabase.from("profiles").select("is_pro,selected_theme,selected_icon").eq("id", userId).single();
        if (error) throw error;
        if (!active || !data) return;
        document.documentElement.dataset.zizaTheme = data.selected_theme ?? "obsidian";
        if (data.is_pro && Capacitor.getPlatform() === "android") {
          await setNativeAppIcon(data.selected_icon ?? "default");
        }
      } catch (error) {
        console.error("Could not load the saved Ziza Pro appearance.", error);
      }
    })();
    return () => { active = false; };
  }, [supabase, userId]);

  useEffect(() => {
    if (!incomingCall) return;
    let audioContext: AudioContext | null = null;
    let ringTimer: number | null = null;
    const stopRingtone = () => {
      if (ringTimer !== null) window.clearInterval(ringTimer);
      ringTimer = null;
      window.navigator.vibrate?.(0);
      if (audioContext && audioContext.state !== "closed") void audioContext.close();
      audioContext = null;
      ringtoneContextRef.current = null;
    };
    const ring = () => {
      if (!audioContext || audioContext.state === "closed") return;
      const startAt = audioContext.currentTime;
      for (const offset of [0, 0.42]) {
        for (const frequency of [440, 480]) {
          const oscillator = audioContext.createOscillator();
          const gain = audioContext.createGain();
          oscillator.frequency.value = frequency;
          gain.gain.setValueAtTime(0.0001, startAt + offset);
          gain.gain.exponentialRampToValueAtTime(0.035, startAt + offset + 0.025);
          gain.gain.exponentialRampToValueAtTime(0.0001, startAt + offset + 0.28);
          oscillator.connect(gain);
          gain.connect(audioContext.destination);
          oscillator.start(startAt + offset);
          oscillator.stop(startAt + offset + 0.29);
        }
      }
      window.navigator.vibrate?.([500, 300, 500]);
    };
    if (typeof window.AudioContext === "function") {
      try {
        audioContext = new window.AudioContext();
        ringtoneContextRef.current = audioContext;
        void audioContext.resume().catch((error: unknown) => {
          console.warn("Could not start the incoming call ringtone.", error);
        });
        ring();
        ringTimer = window.setInterval(ring, 2200);
      } catch (error) {
        console.warn("Could not initialize the incoming call ringtone.", error);
      }
    }
    const timeout = window.setTimeout(() => {
      stopRingtone();
      window.dispatchEvent(new CustomEvent("ziza-call-finished", { detail: incomingCall.call_id }));
      if (supabase) {
        void sendCallResponse(supabase, incomingCall).catch((error: unknown) => {
          console.warn("Could not send the timed-out call response.", error);
        });
      }
      incomingCallRef.current = null;
      setAcceptingCall(false);
      setIncomingCall(null);
    }, 45_000);
    return () => {
      window.clearTimeout(timeout);
      stopRingtone();
    };
  }, [incomingCall, supabase, userId]);

  useEffect(() => {
    if (!supabase || !userId || !enabled || Capacitor.getPlatform() !== "android") return;
    let active = true;
    const listeners: Array<{ remove: () => Promise<void> }> = [];
    void (async () => {
      listeners.push(await PushNotifications.addListener("registration", async ({ value }) => {
        if (!active) return;
        const { error } = await supabase.from("push_tokens").upsert({
          user_id: userId,
          token: value,
          platform: "android",
          updated_at: new Date().toISOString(),
        }, { onConflict: "user_id,token" });
        if (error) reportNotificationError(error);
        else window.localStorage.setItem(PUSH_TOKEN_KEY, value);
      }));
      listeners.push(await PushNotifications.addListener("registrationError", ({ error }) => {
        reportNotificationError(new Error(error));
      }));
      listeners.push(await PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
        const route = notification.data?.route;
        window.location.assign(typeof route === "string" && route.startsWith("/") ? route : "/chat/");
      }));
      listeners.push(await LocalNotifications.addListener("localNotificationActionPerformed", ({ notification }) => {
        const route = notification.extra?.route;
        window.location.assign(typeof route === "string" && route.startsWith("/") ? route : "/chat/");
      }));
      if (!active) {
        await Promise.all(listeners.map((listener) => listener.remove()));
        return;
      }
      await PushNotifications.register();
    })().catch(reportNotificationError);

    return () => {
      active = false;
      void Promise.all(listeners.map((listener) => listener.remove()));
    };
  }, [enabled, supabase, userId]);

  async function declineIncomingCall() {
    if (!incomingCall || !supabase) return;
    const call = incomingCall;
    incomingCallRef.current = null;
    setAcceptingCall(false);
    setIncomingCall(null);
    setIncomingCallError("");
    window.dispatchEvent(new CustomEvent("ziza-call-finished", { detail: call.call_id }));
    try {
      await sendCallResponse(supabase, call);
    } catch (error) {
      console.warn("Could not decline the incoming call.", error);
      window.dispatchEvent(new CustomEvent("ziza-toast", { detail: "The call response could not be delivered." }));
    }
  }

  async function acceptIncomingCall() {
    if (!incomingCall || !userId || !supabase) return;
    setAcceptingCall(true);
    setIncomingCallError("");
    try {
      const { data: signal, error: signalError } = await supabase
        .from("call_signals")
        .select("*")
        .eq("id", incomingCall.signal_id)
        .eq("callee_id", userId)
        .maybeSingle();
      if (signalError) throw signalError;
      if (!signal || signal.status !== "ringing" || !isRecentCallSignal(signal.created_at)
        || signal.call_id !== incomingCall.call_id
        || signal.conversation_id !== incomingCall.conversation_id
        || signal.caller_id !== incomingCall.from_user_id) {
        throw new Error("This call has already ended or expired.");
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error("Microphone and camera access is not available in this app.");
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: signal.call_type === "video",
      });
      const call = incomingCall;
      if (incomingCallRef.current?.call_id !== call.call_id) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      setIncomingCallHandoff({
        conversationId: call.conversation_id,
        callId: call.call_id,
        signalId: signal.id,
        callerId: call.from_user_id,
        callerName: call.from_name,
        mode: signal.call_type,
        stream,
      });
      window.sessionStorage.setItem("ziza-open-conversation", call.conversation_id);
      incomingCallRef.current = null;
      setIncomingCall(null);
      if (window.location.pathname.replace(/\/$/, "") === "/chat") {
        window.dispatchEvent(new CustomEvent("ziza-open-conversation", { detail: call.conversation_id }));
        window.dispatchEvent(new Event("ziza-call-handoff"));
      }
      router.push("/chat");
    } catch (error) {
      setIncomingCallError(error instanceof Error ? error.message : "Could not answer the call.");
    } finally {
      setAcceptingCall(false);
    }
  }

  return incomingCall ? (
    <div
      className="incoming-call-overlay"
      role="dialog"
      aria-modal="true"
      aria-labelledby="incoming-call-title"
      onPointerDownCapture={() => {
        const context = ringtoneContextRef.current;
        if (context?.state === "suspended") {
          void context.resume().catch((error: unknown) => console.warn("Could not resume the incoming call ringtone.", error));
        }
      }}
    >
      <section className="incoming-call-card">
        <div className="incoming-call-avatar">
          <span className="incoming-call-ring incoming-call-ring-one" />
          <span className="incoming-call-ring incoming-call-ring-two" />
          <Avatar name={incomingCall.from_name} url={incomingCall.from_avatar_url} className="incoming-call-photo" />
        </div>
        <span className="incoming-call-kicker">ZIZA CALL</span>
        <h2 id="incoming-call-title">{incomingCall.from_name}</h2>
        <p>{incomingCall.from_ziza_number ? formatZizaNumber(incomingCall.from_ziza_number) : "Private Ziza Number"}</p>
        <strong className="incoming-call-description">
          Incoming Ziza {incomingCall.mode === "video" ? "Video" : "Voice"} Call...
        </strong>
        {incomingCallError && <p className="incoming-call-error" role="alert">{incomingCallError}</p>}
        <div className="incoming-call-actions">
          <button type="button" className="incoming-call-decline" aria-label="Decline call" onClick={() => void declineIncomingCall()}>
            <PhoneOff size={23} />
            <span>Decline</span>
          </button>
          <button type="button" className="incoming-call-accept" aria-label="Accept call" disabled={acceptingCall} onClick={() => void acceptIncomingCall()}>
            {incomingCall.mode === "video" ? <Video size={23} /> : <Phone size={23} />}
            <span>{acceptingCall ? "Connecting..." : "Accept"}</span>
          </button>
        </div>
      </section>
    </div>
  ) : null;
}
