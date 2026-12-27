import { strict as assert } from "node:assert";
import {
  type FixtureRequest,
  installFetchFixture,
  unsupported,
} from "./fetch.fixture.js";
import { isRecord } from "./json.js";

const NEWSLETTER_ERRORS = new Map([
  [
    "duplicate",
    {
      statusCode: 409,
      name: "validation_error",
      message: "Contact already exists",
    },
  ],
  [
    "invalid",
    {
      statusCode: 422,
      name: "validation_error",
      message: "Invalid email address",
    },
  ],
  [
    "unauthorized",
    {
      statusCode: 401,
      name: "validation_error",
      message: "Invalid API key",
    },
  ],
  [
    "unavailable",
    {
      statusCode: 503,
      name: "application_error",
      message: "Provider unavailable",
    },
  ],
]);

function post(
  path: string,
  answer: (body: Record<string, unknown>) => Response,
) {
  return ({ request, url, body }: FixtureRequest) => {
    if (request.method !== "POST" || url.pathname !== path)
      unsupported(request, "No fixture answers this request");
    assert.ok(isRecord(body), "Expected a JSON object body");
    return answer(body);
  };
}

function newsletter(body: Record<string, unknown>) {
  assert.equal(body.unsubscribed, false);
  const { email } = body;
  assert.ok(typeof email === "string", "Expected an email");
  assert.match(email, /@example\.test$/);
  const scenario = email.split("@")[0];
  if (scenario === "offline") return Response.error();
  if (scenario === "success") return Response.json({ id: "fixture-contact" });
  const error = NEWSLETTER_ERRORS.get(scenario);
  assert.ok(error, `Unexpected newsletter scenario ${scenario}`);
  return Response.json(error, { status: error.statusCode });
}

function imdb(body: Record<string, unknown>) {
  const { operationName, query, variables } = body;
  assert.ok(typeof query === "string", "Expected a GraphQL query");
  assert.match(query, /list\(id: \$listId\)/);
  assert.ok(isRecord(variables), "Expected GraphQL variables");
  const id = variables.listId;
  assert.ok(typeof id === "string", "Expected a list ID");
  const isPage = operationName === "ListPage";
  if (!isPage) assert.equal(operationName, "ValidateList");
  if (isPage && id === "ls99000001") {
    assert.match(query, /titleListItemSearch\(/);
    assert.ok(!variables.after);
    return Response.json({
      data: {
        list: {
          id,
          visibility: { id: "PUBLIC" },
          titleListItemSearch: {
            total: 0,
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: [],
          },
        },
      },
    });
  }
  switch (id) {
    case "ls99000001":
      return Response.json({
        data: { list: { id, visibility: { id: "PUBLIC" } } },
      });
    case "ls99000002":
      return Response.json({
        data: { list: { id, visibility: { id: "PRIVATE" } } },
      });
    case "ls99000003":
      return Response.json({
        errors: [
          { message: "Not permitted", extensions: { code: "FORBIDDEN" } },
        ],
      });
    case "ls99000004":
      return Response.json({ data: { list: null } });
    default:
      throw new Error(`Unexpected IMDb list ${id}`);
  }
}

installFetchFixture({
  hosts: {
    "api.resend.com": post("/audiences/fixture-audience/contacts", newsletter),
    "api.graphql.imdb.com": post("/", imdb),
  },
});
