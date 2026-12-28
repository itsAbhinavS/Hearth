import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `vite build --mode web` (npm run build:web) makes Hearth web for GitHub Pages:
// served from /Hearth/, with VITE_HEARTH_WEB set so only the web screens are built
// (src/platform.ts, src/main.tsx). The plain build is Hearth Server, the Windows app.
export default defineConfig(({ mode }) => {
  const web = mode === "web";
  return {
    plugins: [react()],
    clearScreen: false,
    base: web ? "/Hearth/" : "/",
    define: web ? { "import.meta.env.VITE_HEARTH_WEB": JSON.stringify("1") } : {},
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
