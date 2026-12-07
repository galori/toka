import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import { startDiagnostics } from "./diagnostics";

if (import.meta.env.VITE_E2E) {
  await import("@wdio/tauri-plugin");
}

startDiagnostics();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
