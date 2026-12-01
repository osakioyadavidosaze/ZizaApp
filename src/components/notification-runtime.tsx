"use client";

import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { PushNotifications } from "@capacitor/push-notifications";
import type { Message } from "@/lib/database.types";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import {
  LIVE_MESSAGE_NOTIFICATION_ERROR,
  NOTIFICATION_REALTIME_RECOVERED_EVENT,
  notificationsAreEnabled,
  PUSH_TOKEN_KEY,
  reportNotificationError,
  showZizaNotification,
} from "@/lib/notifications";
import { setNativeAppIcon } from "@/lib/native-app-icon";

function isIncomingMessage(value: unknown): value is Message {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === "string"
    && typeof row.conversation_id === "string"
    && typeof row.sender_id === "string"
    && (typeof row.type === "string");
}

function isIncomingCall(value: unknown, userId: string, conversationId: string): value is {
  kind: "invite";
  conversation_id: string;
  call_id: string;
  from_user_id: string;
  from_name?: string;
  to_user_id: string;
  mode: "audio" | "video";
} {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Record<string, unknown>;
  return signal.kind === "invite"
    && signal.conversation_id === conversationId
    && typeof signal.call_id === "string"
    && typeof signal.from_user_id === "string"
    && signal.from_user_id !== userId
    && signal.to_user_id === userId
    && (signal.mode === "audio" || signal.mode === "video")
    && (signal.from_name === undefined || typeof signal.from_name === "string");
}

export function NotificationRuntime() {
  const supabase = getSupabaseBrowserClient();
  const [userId, setUserId] = useState("");
  const [enabled, setEnabled] = useState(false);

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
    if (!supabase || !userId || !enabled) return;
    let active = true;
    const conversations = new Set<string>();
    let messageChannel: ReturnType<typeof supabase.channel> | null = null;
    let messageRetryTimer: number | null = null;
    let messageRetryCount = 0;
    let messageErrorReported = false;
    const callChannels = new Map<string, ReturnType<typeof supabase.channel>>();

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

    const addCallChannel = (conversationId: string) => {
      if (callChannels.has(conversationId)) return;
      const callChannel = supabase
        .channel(`ziza:call-notifications:${conversationId}`, { config: { private: true, broadcast: { self: false } } })
        .on("broadcast", { event: "invite" }, ({ payload }) => {
          if (!notificationsAreEnabled()
            || !isIncomingCall(payload, userId, conversationId)
            || !conversations.has(conversationId)
            || (document.visibilityState === "visible" && document.hasFocus())) return;
          if (Capacitor.getPlatform() === "android" && window.localStorage.getItem(PUSH_TOKEN_KEY)) return;
          void showZizaNotification({
            id: `call:${payload.call_id}`,
            title: "Incoming Ziza call",
            body: `${payload.from_name || "A conversation member"} is calling you.`,
            route: "/chat/",
          }).catch(reportNotificationError);
        })
        .subscribe((status) => {
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            reportNotificationError(new Error("Private call notifications are unavailable. Apply supabase/push_notifications.sql."));
          }
        });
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
            }
          })
          .on("postgres_changes", { event: "INSERT", schema: "public", table: "messages" }, (payload) => {
            if (!notificationsAreEnabled()) return;
            const row = payload.new;
            if (!isIncomingMessage(row) || row.sender_id === userId || !conversations.has(row.conversation_id)) return;
            if (document.visibilityState === "visible" && document.hasFocus()) return;
            if (Capacitor.getPlatform() === "android" && window.localStorage.getItem(PUSH_TOKEN_KEY)) return;
            const body = row.deleted_at ? "A message was deleted"
              : row.body?.trim() || (row.type === "voice" ? "Voice message"
                : row.type === "image" ? "Photo"
                  : row.type === "video" ? "Video"
                    : row.type === "call" ? "Call update" : "Attachment");
            void showZizaNotification({
              id: `message:${row.id}`,
              title: "New message",
              body,
              route: "/chat/",
            }).catch(reportNotificationError);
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
      } catch (error) {
        reportNotificationError(error);
      }
    })();

    return () => {
      active = false;
      if (messageRetryTimer !== null) window.clearTimeout(messageRetryTimer);
      if (messageChannel) void supabase.removeChannel(messageChannel);
      for (const channel of callChannels.values()) void supabase.removeChannel(channel);
    };
  }, [enabled, supabase, userId]);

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

  return null;
}
