/// <reference types="@capacitor/local-notifications" />
/// <reference types="@capacitor/push-notifications" />

import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.zizaapp.app",
  appName: "ZizaApp",
  webDir: "out",
  backgroundColor: "#101728",
  plugins: {
    SystemBars: {
      insetsHandling: "css",
      initialViewportFitValueHint: "cover",
    },
    LocalNotifications: {
      smallIcon: "ic_stat_ziza",
      iconColor: "#8b5cf6",
    },
    PushNotifications: {
      presentationOptions: ["alert", "sound", "banner", "list"],
    },
  },
};

export default config;
