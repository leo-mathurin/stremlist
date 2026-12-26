import { useEffect, type ReactNode } from "react";
import { Outlet, ScrollRestoration } from "react-router";
import { Analytics } from "@vercel/analytics/react";
import { Toaster } from "sonner";
import { CircleCheck, CircleX, Info, TriangleAlert } from "lucide-react";
import { replayEarlyInput } from "./lib/early-input";

/** What every page shares. */
export function RootLayout() {
  return (
    <>
      <Outlet />
      <ScrollRestoration />
    </>
  );
}

/** The app around its router: the browser's, or the build's static one. */
export default function App({ children }: { children: ReactNode }) {
  useEffect(replayEarlyInput, []);
  return (
    <>
      {children}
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
