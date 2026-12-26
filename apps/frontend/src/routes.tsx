import { createRoutesFromElements, Route } from "react-router";
import { ConfigureRoute, RootLayout } from "./App";
import Changelog from "./pages/Changelog";
import Home from "./pages/Home";
import NotFound from "./pages/NotFound";
import Terms from "./pages/Terms";

export const routes = createRoutesFromElements(
  <Route element={<RootLayout />}>
    <Route path="/" element={<Home />} />
    <Route path="/terms" element={<Terms />} />
    <Route path="/changelog" element={<Changelog />} />
    <Route path="/configure" element={<ConfigureRoute />} />
    <Route path="*" element={<NotFound />} />
  </Route>,
);
