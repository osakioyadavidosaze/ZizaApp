"use client";

import { Capacitor } from "@capacitor/core";
import { LocalNotifications } from "@capacitor/local-notifications";
import { PushNotifications } from "@capacitor/push-notifications";

export const NOTIFICATIONS_ENABLED_KEY = "ziza-notifications-enabled";
export const PUSH_TOKEN_KEY = "ziza-push-token";
export const NOTIFICATION_CHANNEL_ID = "ziza_messages";
export const LIVE_MESSAGE_NOTIFICATION_ERROR = "Live notification updates are unavailable. Check your Supabase Realtime configuration.";
export const NOTIFICATION_REALTIME_RECOVERED_EVENT = "ziza-notification-realtime-recovered";

type ZizaNotification = {
  id: string;
  title: string;
  body: string;
  route?: string;
};

declare global {
  interface Window {
    electronAPI?: {
      showNotification: (notification: ZizaNotification) => void;
      onNotificationClick: (callback: (route: string) => void) => () => void;
    };
  }
}

export function notificationsAreEnabled() {
  return typeof window !== "undefined"
    && window.localStorage.getItem(NOTIFICATIONS_ENABLED_KEY) === "true";
}

export function reportNotificationError(error: unknown) {
  if (typeof window === "undefined") return;
  const message = error instanceof Error ? error.message : String(error);
  console.error("Ziza notification error:", error);
  window.dispatchEvent(new CustomEvent("ziza-notification-error", { detail: message }));
}

export async function requestNotificationPermissions() {
  if (Capacitor.isNativePlatform()) {
    const localStatus = await LocalNotifications.requestPermissions();
    if (localStatus.display !== "granted") {
      throw new Error("Allow notifications in your device settings to enable Ziza alerts.");
    }

    if (Capacitor.getPlatform() === "android") {
      const pushStatus = await PushNotifications.requestPermissions();
      if (pushStatus.receive !== "granted") {
        throw new Error("Push notification permission was not granted.");
      }
      const channel = {
        id: NOTIFICATION_CHANNEL_ID,
        name: "Ziza messages and calls",
        description: "New messages and incoming calls",
        importance: 5 as const,
        sound: "ziza_notification",
        vibration: true,
        visibility: 1 as const,
      };
      await LocalNotifications.createChannel(channel);
      await PushNotifications.createChannel(channel);
    }
    return;
  }

  if (window.electronAPI) return;
  if (!("Notification" in window)) {
    throw new Error("This browser does not support desktop notifications.");
  }
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error("Notification permission was not granted.");
  }
}

function notificationId(value: string) {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (Math.imul(hash, 31) + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) || 1;
}

export async function showZizaNotification(notification: ZizaNotification) {
  if (Capacitor.isNativePlatform()) {
    await LocalNotifications.schedule({
      notifications: [{
        id: notificationId(notification.id),
        title: notification.title,
        body: notification.body,
        channelId: NOTIFICATION_CHANNEL_ID,
        sound: "ziza_notification",
        extra: { route: notification.route ?? "/chat/" },
      }],
    });
    return;
  }

  if (window.electronAPI) {
    window.electronAPI.showNotification(notification);
    return;
  }

  if (!("Notification" in window) || Notification.permission !== "granted") {
    throw new Error("Enable browser notifications in Settings to receive Ziza alerts.");
  }
  const browserNotification = new Notification(notification.title, {
    body: notification.body,
    tag: notification.id,
    icon: "/icons/icon-192.png",
  });
  browserNotification.onclick = () => {
    window.focus();
    window.location.assign(notification.route ?? "/chat/");
  };
}
