"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { HardDrive, MessageCircle } from "lucide-react";
import { UNREAD_CONVERSATIONS_EVENT, UNREAD_CONVERSATIONS_STORAGE_KEY } from "@/lib/unread-count";

export function SubpageNav() {
  const pathname = usePathname();
  const [unreadConversations, setUnreadConversations] = useState(0);

  useEffect(() => {
    const syncCount = (event?: Event) => {
      const detail = event ? (event as CustomEvent<unknown>).detail : null;
      const stored = window.localStorage.getItem(UNREAD_CONVERSATIONS_STORAGE_KEY);
      const count = typeof detail === "number" ? detail : Number(stored);
      setUnreadConversations(Number.isFinite(count) ? Math.max(0, count) : 0);
    };
    syncCount();
    window.addEventListener(UNREAD_CONVERSATIONS_EVENT, syncCount);
    return () => window.removeEventListener(UNREAD_CONVERSATIONS_EVENT, syncCount);
  }, []);

  return (
    <header className="subpage-head">
      <Link href="/chat" className="small-brand"><span className="brand-mark"><MessageCircle size={17} /></span><span>Ziza<span className="brand-dot">.</span></span></Link>
      <nav aria-label="Main navigation">
        <Link className={pathname === "/chat" ? "current" : ""} href="/chat"><MessageCircle size={12} /><span>Chats</span>{unreadConversations > 0 && <b className="nav-unread-count">{unreadConversations > 99 ? "99+" : unreadConversations}</b>}</Link>
        <Link className={pathname === "/vault" ? "current" : ""} href="/vault"><HardDrive size={12} /> Vault</Link>
        <Link className={pathname === "/stories" ? "current" : ""} href="/stories">Stories</Link>
        <Link className={pathname === "/settings" ? "current" : ""} href="/settings">Settings</Link>
      </nav>
    </header>
  );
}
