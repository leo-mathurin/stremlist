import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { createBrowserRouter, RouterProvider } from "react-router";
import "./index.css";
import App from "./App.tsx";
import { loadFirstPage, routes } from "./routes.tsx";

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element.");

function app() {
  return (
    <StrictMode>
      <App>
        <RouterProvider router={createBrowserRouter(routes)} />
      </App>
    </StrictMode>
  );
}

if (root.hasChildNodes()) {
  void loadFirstPage(window.location.pathname).then((loaded) => {
    if (loaded) hydrateRoot(root, app());
    else createRoot(root).render(app());
  });
} else createRoot(root).render(app());
