import { createRoot } from "react-dom/client";
import { App } from "./App";
import "highlight.js/styles/github-dark.css";
import "./styles.css";

// No StrictMode: Tauri event listeners are not idempotent under the
// dev double-mount, and this is a single-window desktop app.
createRoot(document.getElementById("root") as HTMLElement).render(<App />);
