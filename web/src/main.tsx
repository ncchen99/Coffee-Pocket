import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { UserLocationProvider } from "./context/UserLocationContext";
import { AuthProvider } from "./hooks/useAuth";
import { registerServiceWorker } from "./registerServiceWorker";
import { scheduleAnalytics } from "./lib/firebase";
import App from "./App";
import "./styles/index.css";

// 主題(data-theme)與 PWA theme-color 已在 /public/init.js 於首次繪製前套用,
// 這裡不再重複,也避免 inline script 破壞 CSP。

registerServiceWorker();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 60_000, refetchOnWindowFocus: false },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <BrowserRouter>
          <UserLocationProvider>
            <App />
          </UserLocationProvider>
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);

// Firebase Analytics — dynamically imported once the browser is idle.
scheduleAnalytics();
