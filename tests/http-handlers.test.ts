import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  newRequest,
  validateLibrary,
  resolveRequest,
} from "../src/http-model.ts";
function handler(name: string, bindings: Record<string, unknown>) {
  const source = ts.createSourceFile(
    "HttpPanel.tsx",
    readFileSync(new URL("../src/HttpPanel.tsx", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let node: ts.Node | undefined;
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name?.text === name) node = n;
    ts.forEachChild(n, visit);
  };
  visit(source);
  assert.ok(node);
  const js = ts.transpileModule(`const selected=${node.getText(source)};`, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
    },
  }).outputText;
  return new Function(...Object.keys(bindings), js + ";return selected;")(
    ...Object.values(bindings),
  );
}
test("loading a saved collection preserves edits made while the vault read was pending", async () => {
  const original = {
    version: 1 as const,
    requests: [newRequest()],
    environments: [],
  };
  const docRef = { current: original };
  let resolveRead!: (value: unknown) => void,
    replacements = 0;
  const notices: string[] = [];
  const bindings = {
    busy: false,
    storageLock: { current: false },
    confirmDiscard: async () => true,
    setStorageBusy: () => {},
    libraries: [{ id: "saved", revision: 1, name: "Saved" }],
    invoke: () => new Promise((resolve) => (resolveRead = resolve)),
    replaceDocument: () => replacements++,
    validateLibrary,
    setError: () => {},
    refresh: async () => {},
    docRef,
    libraryName: "Current",
    libraryNameRef: { current: "Current" },
    setNotice: (value: string) => notices.push(value),
  };
  const pending = handler("load", bindings)("saved");
  await new Promise((resolve) => setImmediate(resolve));
  docRef.current = {
    ...original,
    requests: original.requests.map((r) => ({
      ...r,
      url: "https://edited.example.test",
    })),
  };
  resolveRead({
    id: "saved",
    revision: 1,
    name: "Saved",
    document: { version: 1, requests: [newRequest()], environments: [] },
  });
  await pending;
  assert.equal(replacements, 0);
  assert.equal(docRef.current.requests[0].url, "https://edited.example.test");
  assert.ok(notices.some((n) => n.includes("修改")));
  assert.equal(bindings.storageLock.current, false);
});

test("real send handler binds out-of-order results to their originating request and ignores removed drafts", async () => {
  const a = newRequest(),
    b = newRequest();
  a.url = "http://localhost/a";
  b.url = "http://localhost/b";
  const doc = { version: 1, requests: [a, b], environments: [] };
  const docRef = { current: doc };
  const activeRuns = { current: new Map<string, string>() };
  const completed = new Map<string, (value: unknown) => void>();
  let responses: Record<string, unknown> = {};
  const bindings = {
    request: a,
    storageLock: { current: false },
    activeRuns,
    doc,
    docRef,
    environment: "",
    resolveRequest,
    setResponses: (
      update: (value: Record<string, unknown>) => Record<string, unknown>,
    ) => (responses = update(responses)),
    setRuns: () => {},
    setRequestErrors: () => {},
    invoke: (_command: string, args: any) =>
      new Promise((resolve) => completed.set(args.request.url, resolve)),
  };
  const one = handler("send", bindings)();
  const two = handler("send", { ...bindings, request: b })();
  completed.get(b.url)!({ body: "second-response" });
  await two;
  completed.get(a.url)!({ body: "first-response" });
  await one;
  assert.deepEqual(responses, {
    [a.id]: { body: "first-response" },
    [b.id]: { body: "second-response" },
  });
  const stale = handler("send", bindings)();
  docRef.current = { ...doc, requests: [b] };
  completed.get(a.url)!({ body: "must-not-apply" });
  await stale;
  assert.equal(responses[a.id], undefined);
  assert.deepEqual(responses[b.id], { body: "second-response" });
  assert.equal(activeRuns.current.size, 0);
});
