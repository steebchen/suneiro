import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installErrorReporting } from "./lib/errorReports";
import { platform } from "./lib/platform";
import "./styles.css";

const boot = () => createRoot(document.getElementById("root")!).render(<App />);

if (import.meta.env.MODE === "web") {
  // Web build: cloud tasks only, straight to Phantom (see docs/WEB.md).
  void import("./lib/web/boot").then(({ bootWeb }) => bootWeb()).then(boot);
} else if (import.meta.env.DEV && !("__TAURI_INTERNALS__" in window)) {
  // In a plain browser during development, fake the backend (see dev/mock.ts).
  void import("./dev/mock").then(boot);
} else {
  installErrorReporting((error) => platform.reportError(error));
  boot();
}
