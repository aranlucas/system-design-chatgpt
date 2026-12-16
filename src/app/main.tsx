import { requiredValue } from "../shared/required-value.ts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Suspense } from "react";
import { LazyCanvas } from "./lazy-canvas.tsx";
import { createRoot } from "react-dom/client";
import { Home } from "./home.tsx";
import "./styles.css";

const queryClient = new QueryClient();

const m = location.pathname.match(/^\/d\/([A-Za-z0-9_-]{8,64})$/);

createRoot(
  requiredValue(document.querySelector("#root"), 'document.querySelector("#root")'),
).render(
  <QueryClientProvider client={queryClient}>
    {m ? (
      // Excalidraw cannot show its loading UI until the editor module has downloaded.
      <Suspense
        fallback={
          <main className="home">
            <output>Loading canvas…</output>
          </main>
        }
      >
        <LazyCanvas id={m[1]} />
      </Suspense>
    ) : (
      <Home />
    )}
  </QueryClientProvider>,
);
