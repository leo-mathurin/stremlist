import type { ComponentType } from "react";
import {
  createBrowserRouter,
  createRoutesFromElements,
  Outlet,
  Route,
  RouterProvider,
  ScrollRestoration,
} from "react-router";
import { Analytics } from "@vercel/analytics/react";
import { Toaster } from "sonner";
import { CircleCheck, CircleX, Info, TriangleAlert } from "lucide-react";
import NotFound from "./pages/NotFound";
import PageError from "./pages/PageError";
import { allowAutomaticReload } from "./lib/page-loading";
import { loadChangelog, loadConfigure, loadHome, loadTerms } from "./lib/pages";

function page(load: () => Promise<{ default: ComponentType }>) {
  return async () => {
    const { default: Component } = await load();
    allowAutomaticReload(() => sessionStorage);
    return { Component };
  };
}

function RootLayout() {
  return (
    <>
      <Outlet />
      <ScrollRestoration />
    </>
  );
}

const router = createBrowserRouter(
  createRoutesFromElements(
    <Route
      element={<RootLayout />}
      errorElement={<PageError />}
      hydrateFallbackElement={<></>}
    >
      <Route path="/" lazy={page(loadHome)} />
      <Route path="/terms" lazy={page(loadTerms)} />
      <Route path="/changelog" lazy={page(loadChangelog)} />
      <Route path="/configure" lazy={page(loadConfigure)} />
      <Route path="*" element={<NotFound />} />
    </Route>,
  ),
);

export default function App() {
  return (
    <>
      <RouterProvider router={router} />
      <Toaster
        position="bottom-left"
        closeButton
        duration={6000}
        icons={{
          success: <CircleCheck className="size-4 text-success-600" />,
          error: <CircleX className="size-4 text-danger-600" />,
          info: <Info className="size-4 text-stremlist" />,
          warning: <TriangleAlert className="size-4 text-warning-600" />,
        }}
        toastOptions={{
          style: {
            fontFamily: "var(--font-rounded)",
            borderRadius: "var(--radius-xl)",
          },
        }}
      />
      <Analytics
        beforeSend={(event) => ({ ...event, url: event.url.split(/[?#]/)[0] })}
      />
    </>
  );
}
