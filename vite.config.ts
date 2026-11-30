import { defineConfig } from "vite";

// Tauri expects a fixed dev port and does not want Vite to hide Rust errors.
export default defineConfig({
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: { ignored: ["**/src-tauri/**", "**/agent/**"] },
  },
  build: {
    target: "chrome105", // WebView2 is Chromium-based
    sourcemap: false,
    // Two pages: the side panel and the bottom profile bar.
    rolldownOptions: { input: ["index.html", "bar.html"] },
  },
});
