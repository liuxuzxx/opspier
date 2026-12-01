import test from "node:test";
import assert from "node:assert/strict";
import { importOpenApi } from "../src/openapi-model.ts";
test("OpenAPI import creates editable requests without fetching servers or external references", () => {
  const result = importOpenApi(
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Local API" },
      servers: [{ url: "https://example.test/api" }],
      components: {
        schemas: {
          Body: {
            type: "object",
            properties: { name: { type: "string", example: "demo" } },
          },
        },
      },
      paths: {
        "/items/{id}": {
          parameters: [{ in: "path", name: "id", required: true }],
          post: {
            summary: "Write",
            parameters: [{ in: "query", name: "filter" }],
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Body" },
                },
              },
            },
          },
        },
      },
    }),
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].url, "https://example.test/api/items/{{id}}");
  assert.equal(result[0].query[0].name, "filter");
  assert.deepEqual(result[0].body, {
    kind: "json",
    text: '{\n  "name": "demo"\n}',
  });
});
test("OpenAPI accepts YAML and rejects remote refs without network activity", () => {
  assert.equal(
    importOpenApi(
      "openapi: 3.1.0\npaths:\n  /status:\n    get:\n      summary: Health\n",
    )[0].url,
    "{{baseUrl}}/status",
  );
  assert.throws(
    () =>
      importOpenApi(
        '{"openapi":"3.0.0","paths":{},"components":{"schemas":{"x":{"$ref":"https://example.test/schema"}}}}',
      ),
    /外部引用/,
  );
  assert.throws(() => importOpenApi('swagger: "2.0"\npaths: {}'), /OpenAPI 3/);
});
test("required raw body is retained and unsupported required media is rejected", () => {
  const document = (content: unknown) =>
    JSON.stringify({
      openapi: "3.0.3",
      paths: {
        "/write": { post: { requestBody: { required: true, content } } },
      },
    });
  assert.deepEqual(
    importOpenApi(document({ "text/plain": { example: "hello" } }))[0].body,
    { kind: "raw", text: "hello", contentType: "text/plain" },
  );
  assert.deepEqual(
    importOpenApi(
      document({
        "application/problem+json": { example: { message: "hello" } },
      }),
    )[0].body,
    {
      kind: "raw",
      text: '{\n  "message": "hello"\n}',
      contentType: "application/problem+json",
    },
  );
  assert.throws(
    () =>
      importOpenApi(
        document({
          "application/octet-stream": {
            schema: { type: "string", format: "binary" },
          },
        }),
      ),
    /Body/,
  );
});
test("relative servers require explicit baseUrl and unresolved local references are rejected", () => {
  assert.equal(
    importOpenApi(
      "openapi: 3.1.0\nservers:\n  - url: /api\npaths:\n  /health:\n    get: {}",
    )[0].url,
    "{{baseUrl}}/api/health",
  );
  assert.throws(
    () =>
      importOpenApi('{"openapi":"3.0.0","paths":{"/x":{"$ref":"#/missing"}}}'),
    /引用/,
  );
});
