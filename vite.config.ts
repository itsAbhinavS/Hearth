import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const shim = fileURLToPath(new URL("./src/web/tauri-shim.ts", import.meta.url));

// `vite build --mode web` (npm run build:web) makes the web version for GitHub Pages:
// served from /Hearth/, every Tauri module swapped for src/web/tauri-shim.ts, and
// VITE_HEARTH_WEB set so the desktop-only paths drop out (src/platform.ts).
export default defineConfig(({ mode }) => {
  const web = mode === "web";
  return {
    plugins: [react()],
    clearScreen: false,
    base: web ? "/Hearth/" : "/",
    define: web ? { "import.meta.env.VITE_HEARTH_WEB": JSON.stringify("1") } : {},
    resolve: web
      ? {
          alias: [
            { find: /^@tauri-apps\/api\/(core|event|window|webview)$/, replacement: shim },
            { find: /^@tauri-apps\/plugin-dialog$/, replacement: shim },
          ],
        }
      : {},
    build: web
      ? {
          outDir: "dist-web",
          emptyOutDir: true,
          target: "es2022",
          // The avatar file is mostly the five styles' drawings (63 kB gzipped), not code.
          chunkSizeWarningLimit: 600,
          // Libraries in their own files, so a new Hearth build doesn't make browsers
          // download React or the avatar drawings again.
          rollupOptions: {
            output: {
              manualChunks(id: string) {
                if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return "react";
                if (id.includes("@dicebear")) return "avatars";
                if (id.includes("@phosphor-icons")) return "icons";
              },
            },
          },
        }
      : {},
    server: {
      port: 1420,
      strictPort: true,
      watch: { ignored: ["**/src-tauri/**"] },
    },
    preview: { port: 4173, strictPort: true },
  };
});
