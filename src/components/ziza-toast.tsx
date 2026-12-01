"use client";

import { useEffect, useState } from "react";
import { Sparkles } from "lucide-react";

export function ZizaToast() {
  const [message, setMessage] = useState("");

  useEffect(() => {
    let timeout: number | null = null;
    const showToast = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== "string" || !detail) return;
      setMessage(detail);
      if (timeout) window.clearTimeout(timeout);
      timeout = window.setTimeout(() => setMessage(""), 5000);
    };
    window.addEventListener("ziza-toast", showToast);
    return () => {
      window.removeEventListener("ziza-toast", showToast);
      if (timeout) window.clearTimeout(timeout);
    };
  }, []);

  if (!message) return null;
  return <div className="ziza-toast" role="status" aria-live="polite"><Sparkles size={16} />{message}</div>;
}
