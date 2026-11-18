import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Tauri dev-server conventions: fixed port, no screen clearing.
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { target: "esnext" },
});
