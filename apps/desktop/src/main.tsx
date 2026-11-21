import { createRoot } from "react-dom/client";
import { App } from "./App";
import { shell } from "./api";
import "highlight.js/styles/github-dark.css";
import "./styles.css";

// Keep the webview on the app origin. External links are handed to the OS
// browser instead of navigating the Tauri window.
document.addEventListener("click", (event) => {
  const anchor = (event.target as Element | null)?.closest("a");
  if (!anchor) return;
  const href = anchor.getAttribute("href");
  if (!href || href.startsWith("#")) return;
  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return;
  }
  if (url.origin === window.location.origin) return;
  event.preventDefault();
  if (url.protocol === "http:" || url.protocol === "https:") {
    void shell.openExternal(url.href).catch(() => undefined);
  }
});

// No StrictMode: Tauri event listeners are not idempotent under the
// dev double-mount, and this is a single-window desktop app.
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
