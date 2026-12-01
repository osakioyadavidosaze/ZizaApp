"use client";

import { useEffect, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Download, Monitor, Smartphone } from "lucide-react";

export function AppDownloads({ landing = false }: { landing?: boolean }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const isElectron = navigator.userAgent.toLowerCase().includes("electron") || "electronAPI" in window;
    setVisible(!Capacitor.isNativePlatform() && !isElectron);
  }, []);

  if (!visible) return null;

  return (
    <section className={`app-download-card${landing ? " app-download-card-landing" : ""}`} aria-labelledby="app-download-title">
      <div className="app-download-copy">
        <span className="auth-kicker">ZIZA ON EVERY DEVICE</span>
        <h2 id="app-download-title">Apps &amp; Downloads</h2>
        <p>Get the Ziza experience on your phone or desktop.</p>
      </div>
      <div className="app-download-actions">
        <a className="app-download-button" href="https://github.com" target="_blank" rel="noopener noreferrer">
          <Smartphone size={19} aria-hidden="true" />
          <span>Download for Android (APK)</span>
          <Download size={15} aria-hidden="true" />
        </a>
        <a className="app-download-button" href="https://github.com" target="_blank" rel="noopener noreferrer">
          <Monitor size={19} aria-hidden="true" />
          <span>Download for Windows</span>
          <Download size={15} aria-hidden="true" />
        </a>
        <a className="app-download-quick" href="https://github.com" target="_blank" rel="noopener noreferrer">
          <Download size={14} aria-hidden="true" /> Download APK (v1.0.0)
        </a>
      </div>
    </section>
  );
}
