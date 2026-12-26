import { useEffect, useMemo, type ReactNode } from "react";
import { Outlet, ScrollRestoration, useLocation } from "react-router";
import { Analytics } from "@vercel/analytics/react";
import { Toaster } from "sonner";
import { CircleCheck, CircleX, Info, TriangleAlert } from "lucide-react";
import Configure from "./pages/Configure";
import ConnectReturn from "./pages/ConnectReturn";
import { parseConnectAnswer } from "./lib/connections";
import { replayEarlyInput } from "./lib/early-input";

/** Configure, or the return from a service's sign-in page. */
export function ConfigureRoute() {
  const { hash } = useLocation();
  const answer = useMemo(() => parseConnectAnswer(hash), [hash]);
  if (answer) return <ConnectReturn answer={answer} />;
  return <Configure />;
}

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
