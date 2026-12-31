import { defineConfig } from "vite";

// The web Worker (`dev:workers`) is the front door for every Worker in development.
const frontDoor = { target: "http://localhost:8787", ws: true };

export default defineConfig({
  build: { outDir: "dist/client", emptyOutDir: true },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": frontDoor,
      "/rt": frontDoor,
      "/jobs": frontDoor,
      "/healthz": frontDoor,
      "/.well-known": frontDoor,
    },
  },
});
