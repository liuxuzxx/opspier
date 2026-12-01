import test from "node:test";
import assert from "node:assert/strict";
import {
  newRequest,
  resolveRequest,
  parseCurl,
  validateLibrary,
} from "../src/http-model.ts";

test("environment replacement freezes request and rejects missing variables without echoing secrets", () => {
  const draft = newRequest();
  draft.url = "{{base}}/v1";
  draft.auth = { kind: "bearer", token: "{{token}}" };
  const resolved = resolveRequest(draft, [
    { enabled: true, name: "base", value: "http://localhost:8900" },
    { enabled: true, name: "token", value: "private-value" },
  ]);
  assert.equal(resolved.url, "http://localhost:8900/v1");
  assert.deepEqual(resolved.auth, { kind: "bearer", token: "private-value" });
  assert.equal(draft.url, "{{base}}/v1");
  assert.throws(() => resolveRequest(draft, []), /未定义/);
  assert.throws(
    () =>
      resolveRequest(draft, [
        { enabled: true, name: "base", value: "{{other}}" },
      ]),
    /未定义/,
  );
});
test("curl imports quoting, duplicate headers, form and basic auth without execution", () => {
  const request = parseCurl(
    `curl 'http://localhost/a?q=1' -X POST -H 'X-Label: two words' -H 'X-Label: second' --data-raw '{"a":"x y"}' -u 'name:password:tail'`,
  );
  assert.equal(request.method, "POST");
  assert.equal(request.headers.length, 2);
  assert.deepEqual(request.auth, {
    kind: "basic",
    username: "name",
    password: "password:tail",
  });
  assert.deepEqual(request.body, {
    kind: "raw",
    text: '{"a":"x y"}',
    contentType: "application/x-www-form-urlencoded",
  });
  assert.equal(
    parseCurl('curl http://localhost -G --data-urlencode "q=a b"').query[0]
      .value,
    "a b",
  );
  assert.equal(parseCurl("curl http://localhost --data ''").method, "POST");
});
test("curl rejects shell programs and unsupported options rather than silently changing request", () => {
  for (const input of [
    "curl $(cat secret)",
    "curl http://localhost | sh",
    "curl http://localhost; echo x",
    "curl `id`",
    'curl "$TOKEN"',
    "curl http://localhost --insecure",
    "curl http://localhost --config file",
    "curl http://localhost --data @secret",
    "curl http://localhost --next http://other",
  ])
    assert.throws(() => parseCurl(input));
  assert.equal(
    parseCurl("curl 'http://localhost/a;b'").url,
    "http://localhost/a;b",
  );
});
test("multipart paths remain literal while fields resolve, library schema rejects malformed saved content", () => {
  const request = newRequest();
  request.body = {
    kind: "multipart",
    fields: [
      { enabled: true, name: "file", value: "", filePath: "/{{secret}}" },
    ],
  };
  assert.equal(
    (resolveRequest(request, []).body as { fields: { filePath: string }[] })
      .fields[0].filePath,
    "/{{secret}}",
  );
  assert.throws(() =>
    validateLibrary({ version: 1, requests: [{}], environments: [] }),
  );
  const doc = { version: 1, requests: [request], environments: [] };
  assert.deepEqual(validateLibrary(doc), doc);
});

test("curl preserves form content type, attached short flags and cookie headers", () => {
  const request = parseCurl(
    "curl http://localhost -XPOST -d'q=a+b' -H'X-Test:yes' -b'sid=test'",
  );
  assert.equal(request.method, "POST");
  assert.equal(request.body.kind, "raw");
  assert.equal(
    (request.body as { contentType: string }).contentType,
    "application/x-www-form-urlencoded",
  );
  assert.deepEqual(
    request.headers.map((p) => [p.name, p.value]),
    [
      ["X-Test", "yes"],
      ["Cookie", "sid=test"],
    ],
  );
});
test("curl refuses file-reading data-urlencode syntax instead of changing its meaning", () => {
  assert.throws(() =>
    parseCurl("curl http://localhost --data-urlencode name@private-file"),
  );
  assert.throws(() =>
    parseCurl(
      "curl http://localhost --data-urlencode raw-content-without-name",
    ),
  );
  assert.throws(() =>
    parseCurl("curl http://localhost -F 'note=<fixture.txt'"),
  );
});

test("cURL imports repeated headers in order, including an explicitly empty value", () => {
  const request = parseCurl("curl http://localhost -H 'X-Repeat: first:with-colon' -H 'x-repeat: second' -H 'X-Repeat;'");
  assert.deepEqual(resolveRequest(request, []).headers, [
    { enabled: true, name: "X-Repeat", value: "first:with-colon" },
    { enabled: true, name: "x-repeat", value: "second" },
    { enabled: true, name: "X-Repeat", value: "" },
  ]);
});
