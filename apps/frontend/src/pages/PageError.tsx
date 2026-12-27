import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useRouteError } from "react-router";
import Header from "../components/Header";
import { Button } from "@/components/ui/button";
import { claimAutomaticReload, refreshPageFiles } from "../lib/page-loading";
import { PageDownloadError } from "../lib/pages";

function reloadsByItself(error: unknown) {
  return (
    error instanceof PageDownloadError &&
    claimAutomaticReload(() => sessionStorage, navigator.onLine)
  );
}

async function reload() {
  const links = document.querySelectorAll<HTMLLinkElement>(
    'link[rel="modulepreload"]',
  );
  await refreshPageFiles(
    Array.from(links, (link) => link.href),
    (file, init) => fetch(file, init),
  );
  window.location.reload();
}

/**
 * Replaces a page that did not download or that crashed. The address and its
 * history state are already those of the new page, so a reload keeps a link
 * that the user pasted on Home.
 */
export default function PageError() {
  const error = useRouteError();
  const [reloading] = useState(() => reloadsByItself(error));
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    if (reloading) void reload();
    else console.error(error);
  }, [reloading, error]);
  if (reloading) return null;

  return (
    <div className="max-w-3xl mx-auto my-8 bg-white rounded-lg shadow-md p-8">
      <Header />

      <main className="py-12 text-center">
        <h2 className="text-2xl font-bold text-ink">
          This page could not load
        </h2>
        <p className="mx-auto mt-3 max-w-md text-black/60">
          {error instanceof PageDownloadError
            ? "Check your internet connection, then try again."
            : "Something went wrong. Please try again."}
        </p>
        <Button
          className="mt-6"
          aria-busy={retrying}
          onClick={() => {
            if (retrying) return;
            setRetrying(true);
            void reload();
          }}
        >
          Try again
          {retrying && <Loader2 className="size-4 animate-spin" />}
        </Button>
      </main>
    </div>
  );
}
