import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

// Vendor chunk groups. Heavy libs (mapbox-gl, firebase, pinyin-pro) are only ever
// reached through dynamic import(), so their chunks stay OFF the critical path —
// splitting them here just gives them stable, independently-cacheable filenames.
const VENDOR_CHUNKS: Record<string, string[]> = {
  "react-vendor": ["react", "react-dom", "react-router-dom", "react-router", "@remix-run/router", "scheduler"],
  supabase: ["@supabase/"],
  tanstack: ["@tanstack/react-query", "@tanstack/query-core"],
  mapbox: ["mapbox-gl"],
  firebase: ["firebase", "@firebase/"],
  pinyin: ["pinyin-pro"],
};

function vendorChunkFor(id: string): string | undefined {
  const idx = id.lastIndexOf("node_modules/");
  if (idx === -1) return undefined;
  const pkgPath = id.slice(idx + "node_modules/".length);
  for (const [chunk, pkgs] of Object.entries(VENDOR_CHUNKS)) {
    for (const pkg of pkgs) {
      if (pkg.endsWith("/") ? pkgPath.startsWith(pkg) : pkgPath === pkg || pkgPath.startsWith(`${pkg}/`)) {
        return chunk;
      }
    }
  }
  return undefined;
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    target: "es2020",
    rollupOptions: {
      output: {
        manualChunks: vendorChunkFor,
      },
    },
  },
});
