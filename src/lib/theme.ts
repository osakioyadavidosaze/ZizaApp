export type ColorScheme = "dark" | "light";

export function applyColorScheme(scheme: ColorScheme, persist = true) {
  if (typeof document === "undefined") return;
  const isLight = scheme === "light";
  const root = document.documentElement;
  root.dataset.colorScheme = scheme;
  root.classList.toggle("light-theme", isLight);
  document.body?.classList.toggle("light-theme", isLight);
  if (persist && typeof window !== "undefined") {
    window.localStorage.setItem("ziza-theme", scheme);
  }
}
