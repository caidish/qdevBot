import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The webview bundle must stay transport-agnostic: it mounts in the Vite dev
// server (mock transport), in jsdom tests, and inside the Desktop extension
// webview (real adapter bridge). No Node or VS Code APIs in src/.
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    // Production ships no source maps: maps would embed the dev-only mock
    // branch and test hooks into the packaged webview-ui.
    sourcemap: false,
    rollupOptions: {
      output: {
        // Stable names: the extension host references assets/index.js and
        // assets/index.css directly (no hash lookup).
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name].js",
        assetFileNames: "assets/[name].[ext]",
        // Keep the sizeable Station Assistant workflow out of the shell chunk.
        // The static import still loads it before render, so this changes only
        // artifact layout and preserves webview/test behaviour.
        manualChunks(id) {
          if (id.includes("/src/features/station/")) return "station";
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
          if (id.includes("/node_modules/katex/")) return "katex";
          if (id.includes("/node_modules/marked/")) return "markdown";
        },
      },
    },
  },
  server: {
    port: 5273,
    strictPort: true,
  },
});
