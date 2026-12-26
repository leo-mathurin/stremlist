import { expect, it } from "vite-plus/test";
import app from "../index";

const ORIGIN = "https://www.example.com";

it("lets browsers reuse a preflight answer for 2 hours", async () => {
  const response = await app.request("/lists/preview", {
    method: "OPTIONS",
    headers: {
      Origin: ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type",
    },
  });

  expect(response.status).toBe(204);
  expect(Object.fromEntries(response.headers)).toEqual({
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "GET,HEAD,PUT,POST,DELETE,PATCH,QUERY",
    "access-control-allow-origin": "*",
    "access-control-max-age": "7200",
    vary: "Access-Control-Request-Headers",
  });
});

it("sends no preflight lifetime on a normal GET", async () => {
  const response = await app.request("/any-key/configure", {
    headers: { Origin: ORIGIN },
  });

  expect(response.status).toBe(302);
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(response.headers.has("Access-Control-Max-Age")).toBe(false);
});
