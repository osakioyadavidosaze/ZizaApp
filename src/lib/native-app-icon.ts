"use client";

import { Capacitor, registerPlugin } from "@capacitor/core";

export type ZizaIcon = "default" | "gold" | "stealth" | "neon";

interface ZizaAppIconPlugin {
  setIcon(options: { icon: ZizaIcon }): Promise<void>;
}

const ZizaAppIcon = registerPlugin<ZizaAppIconPlugin>("ZizaAppIcon");

export async function setNativeAppIcon(icon: ZizaIcon) {
  if (Capacitor.getPlatform() !== "android") return;
  await ZizaAppIcon.setIcon({ icon });
}
