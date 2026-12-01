"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AppWindow, BellRing, Check, Crown, LoaderCircle, Moon, ShieldBan, Smartphone, Sparkles, Sun } from "lucide-react";
import { SubpageNav } from "@/components/subpage-nav";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import type { Profile } from "@/lib/database.types";
import { Avatar } from "@/components/ui/avatar";
import { AppDownloads } from "@/components/app-downloads";
import { ProUpgradeModal } from "@/components/pro-upgrade-modal";
import { Capacitor } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import {
  NOTIFICATIONS_ENABLED_KEY,
  LIVE_MESSAGE_NOTIFICATION_ERROR,
  NOTIFICATION_REALTIME_RECOVERED_EVENT,
  PUSH_TOKEN_KEY,
  requestNotificationPermissions,
  showZizaNotification,
} from "@/lib/notifications";
import { setNativeAppIcon, type ZizaIcon } from "@/lib/native-app-icon";

type BlockedProfile = { id: string; display_name: string; username: string; avatar_url: string | null };

const themes: Array<{ value: Profile["selected_theme"]; label: string; color: string }> = [
  { value: "obsidian", label: "Obsidian", color: "#8b5cf6" },
  { value: "royal-gold", label: "Royal Gold", color: "#d9aa47" },
  { value: "emerald-matrix", label: "Emerald Matrix", color: "#26c68c" },
  { value: "sunset-crimson", label: "Sunset Crimson", color: "#f06471" },
];

const appIcons: Array<{ value: ZizaIcon; label: string; color: string }> = [
  { value: "default", label: "Default", color: "#8b5cf6" },
  { value: "gold", label: "Gold", color: "#d9aa47" },
  { value: "stealth", label: "Stealth", color: "#536174" },
  { value: "neon", label: "Neon", color: "#34e5d2" },
];

export default function SettingsPage() {
  const router = useRouter();
  const supabase = getSupabaseBrowserClient();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [blocked, setBlocked] = useState<BlockedProfile[]>([]);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [themePreview, setThemePreview] = useState<Profile["selected_theme"]>("obsidian");
  const [iconPreview, setIconPreview] = useState<ZizaIcon>("default");
  const [notificationsEnabled, setNotificationsEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [notificationError, setNotificationError] = useState("");
  const [upgradeOpen, setUpgradeOpen] = useState(false);

  useEffect(() => {
    const storedTheme = localStorage.getItem("ziza-theme");
    if (storedTheme === "light") {
      setTheme("light");
      document.body.classList.add("light-theme");
    }
    const syncNotifications = () => setNotificationsEnabled(localStorage.getItem(NOTIFICATIONS_ENABLED_KEY) === "true");
    const handleNotificationError = (event: Event) => {
      const message = (event as CustomEvent<string>).detail;
      if (typeof message === "string") setNotificationError(message);
    };
    const handleNotificationRealtimeRecovered = (event: Event) => {
      const message = (event as CustomEvent<string>).detail;
      if (message === LIVE_MESSAGE_NOTIFICATION_ERROR) {
        setNotificationError((current) => current === message ? "" : current);
      }
    };
    syncNotifications();
    window.addEventListener("ziza-notifications-changed", syncNotifications);
    window.addEventListener("ziza-notification-error", handleNotificationError);
    window.addEventListener(NOTIFICATION_REALTIME_RECOVERED_EVENT, handleNotificationRealtimeRecovered);
    return () => {
      window.removeEventListener("ziza-notifications-changed", syncNotifications);
      window.removeEventListener("ziza-notification-error", handleNotificationError);
      window.removeEventListener(NOTIFICATION_REALTIME_RECOVERED_EVENT, handleNotificationRealtimeRecovered);
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.zizaTheme = themePreview;
  }, [themePreview]);

  useEffect(() => {
    if (!supabase) {
      setLoading(false);
      setError("Configure Supabase in .env.local to use account settings.");
      return;
    }
    let cancelled = false;
    void (async () => {
      const { data: authData, error: authError } = await supabase.auth.getUser();
      if (authError) throw authError;
      if (!authData.user) {
        router.replace("/");
        return;
      }
      const [profileResult, blocksResult] = await Promise.all([
        supabase.from("profiles").select("*").eq("id", authData.user.id).single(),
        supabase.from("blocks").select("blocked_id").eq("blocker_id", authData.user.id),
      ]);
      if (cancelled) return;
      if (profileResult.error || blocksResult.error) {
        setError(profileResult.error?.message ?? blocksResult.error?.message ?? "Could not load settings.");
        setLoading(false);
        return;
      }
      setProfile(profileResult.data);
      const initialTheme = profileResult.data.selected_theme ?? "obsidian";
      const initialIcon = profileResult.data.selected_icon ?? "default";
      setThemePreview(initialTheme);
      setIconPreview(initialIcon);
      document.documentElement.dataset.zizaTheme = initialTheme;
      if (profileResult.data.is_pro && Capacitor.getPlatform() === "android") {
        await setNativeAppIcon(initialIcon);
      }
      if (cancelled) return;
      const ids = (blocksResult.data ?? []).map((block) => block.blocked_id);
      if (ids.length) {
        const { data: profiles, error: profilesError } = await supabase.from("profiles").select("id,display_name,username,avatar_url").in("id", ids);
        if (profilesError) setError(profilesError.message);
        else setBlocked(profiles ?? []);
      }
      setLoading(false);
    })().catch((caught: unknown) => {
      if (cancelled) return;
      setError(caught instanceof Error ? caught.message : "Could not load settings.");
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [router, supabase]);

  type ProfileSettingUpdate =
    | { key: "hide_online_status"; value: boolean }
    | { key: "read_receipts_enabled"; value: boolean }
    | { key: "disappearing_messages"; value: Profile["disappearing_messages"] };

  async function updateProfile(update: ProfileSettingUpdate) {
    if (!supabase || !profile) return;
    setSaving(update.key);
    setError("");
    const result = update.key === "hide_online_status"
      ? await supabase.from("profiles").update({ hide_online_status: update.value }).eq("id", profile.id)
      : update.key === "read_receipts_enabled"
        ? await supabase.from("profiles").update({ read_receipts_enabled: update.value }).eq("id", profile.id)
        : await supabase.from("profiles").update({ disappearing_messages: update.value }).eq("id", profile.id);
    const updateError = result.error;
    if (updateError) setError(updateError.message);
    else setProfile({ ...profile, [update.key]: update.value });
    setSaving("");
  }

  function changeTheme(value: "dark" | "light") {
    setTheme(value);
    document.body.classList.toggle("light-theme", value === "light");
    localStorage.setItem("ziza-theme", value);
  }

  async function toggleNotifications() {
    setNotificationError("");
    setSaving("notifications");
    try {
      if (notificationsEnabled) {
        localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, "false");
        window.dispatchEvent(new Event("ziza-notifications-changed"));
        setNotificationsEnabled(false);
        const failures: string[] = [];
        if (Capacitor.getPlatform() === "android") {
          try {
            await PushNotifications.unregister();
          } catch (caught) {
            failures.push(caught instanceof Error ? caught.message : "Could not unregister Android push notifications.");
          }
        }
        const token = localStorage.getItem(PUSH_TOKEN_KEY);
        if (supabase && profile && token) {
          const { error: deleteError } = await supabase.from("push_tokens").delete()
            .eq("user_id", profile.id)
            .eq("token", token);
          if (deleteError) failures.push(deleteError.message);
        }
        localStorage.removeItem(PUSH_TOKEN_KEY);
        if (failures.length) throw new Error(failures.join(" "));
      } else {
        await requestNotificationPermissions();
        localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, "true");
        window.dispatchEvent(new Event("ziza-notifications-changed"));
        setNotificationsEnabled(true);
      }
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "Could not update notification settings.";
      setNotificationError(message);
      if (!notificationsEnabled) {
        localStorage.setItem(NOTIFICATIONS_ENABLED_KEY, "false");
        window.dispatchEvent(new Event("ziza-notifications-changed"));
      }
    } finally {
      setSaving("");
    }
  }

  async function testNotification() {
    setNotificationError("");
    try {
      await showZizaNotification({
        id: `test:${Date.now()}`,
        title: "Ziza notification test",
        body: "Notifications are ready on this device.",
      });
    } catch (caught) {
      setNotificationError(caught instanceof Error ? caught.message : "Could not show a test notification.");
    }
  }

  async function updateCosmetic(update:
    | { key: "selected_theme"; value: Profile["selected_theme"] }
    | { key: "selected_icon"; value: ZizaIcon }) {
    if (!supabase || !profile) return;
    setSaving(update.key);
    setError("");
    try {
      if (update.key === "selected_icon") await setNativeAppIcon(update.value);
      const result = update.key === "selected_theme"
        ? await supabase.from("profiles").update({ selected_theme: update.value }).eq("id", profile.id)
        : await supabase.from("profiles").update({ selected_icon: update.value }).eq("id", profile.id);
      if (result.error) {
        if (update.key === "selected_icon") await setNativeAppIcon(profile.selected_icon);
        throw result.error;
      }
      setProfile({ ...profile, [update.key]: update.value });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save your appearance.");
      if (update.key === "selected_theme") {
        setThemePreview(profile.selected_theme ?? "obsidian");
      } else {
        setIconPreview(profile.selected_icon ?? "default");
      }
    } finally {
      setSaving("");
    }
  }

  function chooseTheme(value: Profile["selected_theme"]) {
    setThemePreview(value);
    if (!profile?.is_pro) {
      setUpgradeOpen(true);
      return;
    }
    void updateCosmetic({ key: "selected_theme", value });
  }

  function chooseIcon(value: ZizaIcon) {
    setIconPreview(value);
    if (!profile?.is_pro) {
      setUpgradeOpen(true);
      return;
    }
    void updateCosmetic({ key: "selected_icon", value });
  }

  function closeUpgrade() {
    setUpgradeOpen(false);
    if (!profile || profile.is_pro) return;
    const savedTheme = profile.selected_theme ?? "obsidian";
    setThemePreview(savedTheme);
    setIconPreview(profile.selected_icon ?? "default");
  }

  async function unblock(person: BlockedProfile) {
    if (!supabase) return;
    setSaving(person.id);
    const { error: unblockError } = await supabase.rpc("unblock_user", { p_user_id: person.id });
    if (unblockError) setError(unblockError.message);
    else setBlocked((current) => current.filter((entry) => entry.id !== person.id));
    setSaving("");
  }

  return (
    <main className="page-shell">
      <SubpageNav />
      <section className="subpage-content">
        <div className="subpage-title"><span className="auth-kicker">YOUR SPACE, YOUR RULES</span><h1>Privacy & settings</h1><p>Choose what you share and how Ziza feels on this device.</p></div>
        {error && <div className="inline-error" role="alert">{error}</div>}
        {loading ? <div className="settings-skeleton-list" aria-label="Loading preferences">{Array.from({ length: 3 }, (_, index) => <div className="settings-skeleton-card" key={index}><b /><span /><span /></div>)}</div> : profile && (
          <>
            <section className="settings-card">
              <h2>Privacy</h2><p>Your choices are saved to your Ziza account.</p>
              <div className="setting-row"><div><strong>Hide online status</strong><span>Others won’t see when you’re active.</span></div><button className={`toggle ${profile.hide_online_status ? "on" : ""}`} role="switch" aria-checked={profile.hide_online_status} aria-label="Hide online status" onClick={() => void updateProfile({ key: "hide_online_status", value: !profile.hide_online_status })} /></div>
              <div className="setting-row"><div><strong>Read receipts</strong><span>Let contacts know when you’ve read messages.</span></div><button className={`toggle ${profile.read_receipts_enabled ? "on" : ""}`} role="switch" aria-checked={profile.read_receipts_enabled} aria-label="Read receipts" onClick={() => void updateProfile({ key: "read_receipts_enabled", value: !profile.read_receipts_enabled })} /></div>
              <div className="setting-row"><div><strong>Default disappearing timer</strong><span>Applied to new messages you send.</span></div><select className="select-control" value={profile.disappearing_messages} onChange={(event) => { if (["off", "1m", "1h", "24h", "7d"].includes(event.target.value)) void updateProfile({ key: "disappearing_messages", value: event.target.value as Profile["disappearing_messages"] }); }} aria-label="Default disappearing timer"><option value="off">Off</option><option value="1m">1 minute</option><option value="1h">1 hour</option><option value="24h">24 hours</option><option value="7d">7 days</option></select></div>
              {saving && <div className="saving-hint"><LoaderCircle size={13} className="spin-icon" /> Saving changes…</div>}
            </section>

            <section className="settings-card">
              <h2>Appearance</h2><p>Dark/light mode is device-local. Ziza Pro cosmetics are saved to your account.</p>
              <div className="setting-row"><div><strong>Color theme</strong><span>Dark-first, with a bright light mode.</span></div><div className="theme-options"><button className={theme === "dark" ? "active" : ""} onClick={() => changeTheme("dark")}><Moon size={13} /> Dark</button><button className={theme === "light" ? "active" : ""} onClick={() => changeTheme("light")}><Sun size={13} /> Light</button></div></div>
            </section>

            <section className="settings-card">
              <div className="pro-settings-heading">
                <div><h2>Notifications</h2><p>Get alerts for new messages and incoming calls when Ziza is in the background.</p></div>
                <BellRing size={18} />
              </div>
              <div className="setting-row">
                <div><strong>Message and call alerts</strong><span>{Capacitor.isNativePlatform() ? "Native notifications use device sound and vibration." : "Notifications appear when this app window is unfocused."}</span></div>
                <button className={`toggle ${notificationsEnabled ? "on" : ""}`} role="switch" aria-checked={notificationsEnabled} aria-label="Message and call notifications" onClick={() => void toggleNotifications()} disabled={saving === "notifications"} />
              </div>
              <div className="notification-test-row">
                <button className="secondary-button" type="button" onClick={() => void testNotification()} disabled={!notificationsEnabled || Boolean(saving)}>
                  <BellRing size={14} /> Send test notification
                </button>
                {Capacitor.isNativePlatform() && <span>Android background delivery also requires Firebase and Supabase push setup.</span>}
              </div>
              {notificationError && <div className="inline-error settings-inline-error" role="alert">{notificationError}</div>}
            </section>

            <section className="settings-card">
              <div className="pro-settings-heading">
                <div><h2>Custom themes & app icons</h2><p>Preview every look. Ziza Pro saves your choice across devices.</p></div>
                {profile.is_pro ? <span className="pro-badge"><Crown size={12} /> Ziza Pro</span> : <Sparkles size={18} />}
              </div>
              <div className="cosmetic-section">
                <strong>Chat theme</strong>
                <div className="cosmetic-options">
                  {themes.map((option) => <button type="button" key={option.value} className={`cosmetic-option ${themePreview === option.value ? "active" : ""}`} onClick={() => chooseTheme(option.value)}>
                    <i style={{ background: option.color }} /><span>{option.label}</span>{themePreview === option.value && <Check size={13} />}
                  </button>)}
                </div>
              </div>
              <div className="cosmetic-section">
                <strong>App icon</strong>
                <div className="cosmetic-options icon-options">
                  {appIcons.map((option) => <button type="button" key={option.value} className={`cosmetic-option ${iconPreview === option.value ? "active" : ""}`} onClick={() => chooseIcon(option.value)}>
                    <i className="app-icon-preview" style={{ background: option.color }}><AppWindow size={15} /></i><span>{option.label}</span>{iconPreview === option.value && <Check size={13} />}
                  </button>)}
                </div>
                {Capacitor.getPlatform() === "android" && <span className="cosmetic-hint"><Smartphone size={12} /> Pro icon changes update the Android launcher alias.</span>}
              </div>
              {!profile.is_pro && <button className="secondary-button pro-inline-button" type="button" onClick={() => setUpgradeOpen(true)}><Crown size={14} /> Unlock with Ziza Pro</button>}
              {saving.startsWith("selected_") && <div className="saving-hint"><LoaderCircle size={13} className="spin-icon" /> Saving appearance…</div>}
            </section>

            <AppDownloads />

            <section className="settings-card">
              <h2>Blocked accounts</h2><p>Blocked people can’t send you requests or see your stories and presence.</p>
              {blocked.length ? blocked.map((person) => <div className="blocked-row" key={person.id}><Avatar name={person.display_name} url={person.avatar_url} /><div className="request-copy"><strong>{person.display_name}</strong><span>@{person.username}</span></div><button className="secondary-button" onClick={() => void unblock(person)} disabled={saving === person.id}>{saving === person.id ? <LoaderCircle size={13} className="spin-icon" /> : <Check size={14} />} Unblock</button></div>) : <div className="settings-empty"><ShieldBan size={15} /> No blocked accounts.</div>}
            </section>

            <div className="security-note"><ShieldBan size={15} /><span>Account passwords are separate from device settings. Avoid using a 4-digit PIN as your account password.</span></div>
          </>
        )}
      </section>
      {upgradeOpen && <ProUpgradeModal onClose={closeUpgrade} onVerified={setProfile} />}
    </main>
  );
}
