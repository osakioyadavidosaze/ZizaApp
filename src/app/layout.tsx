import type { Metadata, Viewport } from "next";
import { NotificationRuntime } from "@/components/notification-runtime";
import { ZizaToast } from "@/components/ziza-toast";
import "./globals.css";

export const metadata: Metadata = {
  title: "ZizaApp",
  description: "A private, real-time messenger powered by your Ziza Number.",
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "Ziza",
    statusBarStyle: "black-translucent",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#101728",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body><NotificationRuntime /><ZizaToast />{children}</body>
    </html>
  );
}
