import { StrictMode } from "react";
import { renderToString } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
} from "react-router";
import App from "./App";
import { SITE } from "./content/site";
import { routes } from "./routes";

/** The HTML that a public page shows before its JavaScript has run. */
export async function renderPage(path: string) {
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(new URL(path, SITE.url)));
  if (context instanceof Response)
    throw new Error(`${path} redirects, so it has no HTML of its own.`);
  return renderToString(
    <StrictMode>
      <App>
        <StaticRouterProvider
          router={createStaticRouter(handler.dataRoutes, context)}
          context={context}
          hydrate={false}
        />
      </App>
    </StrictMode>,
  );
}
