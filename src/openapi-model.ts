import { parse as parseYaml } from "yaml";
import { newRequest, type HttpDraft } from "./http-model.ts";
type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Obj)
    : {};
export function importOpenApi(input: string): HttpDraft[] {
  if (input.length > 1024 * 1024) throw Error("OpenAPI 文档上限为 1 MiB");
  const root = obj(parseYaml(input, { maxAliasCount: 50 }));
  if (typeof root.openapi !== "string" || !/^3\./.test(root.openapi))
    throw Error("仅支持 OpenAPI 3 JSON/YAML 文档");
  let nodes = 0;
  const check = (value: unknown, depth = 0) => {
    if (++nodes > 50000 || depth > 64) throw Error("OpenAPI 文档结构过于复杂");
    if (value && typeof value === "object") {
      const record = value as Obj;
      if (typeof record.$ref === "string" && !record.$ref.startsWith("#/"))
        throw Error("不支持外部引用，请先合并为本地文档");
      for (const v of Object.values(record)) check(v, depth + 1);
    }
  };
  check(root);
  const resolve = (value: unknown): Obj => {
    let r = obj(value);
    const seen = new Set<string>();
    while (typeof r.$ref === "string") {
      const ref = r.$ref;
      if (seen.has(ref)) return {};
      seen.add(ref);
      let target: unknown = root;
      for (const part of ref.slice(2).split("/"))
        target = obj(target)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
      if (!target || typeof target !== "object")
        throw Error("OpenAPI 本地引用不存在或格式无效");
      r = obj(target);
    }
    return r;
  };
  const sample = (value: unknown, depth = 0): unknown => {
    if (depth > 6) return null;
    const s = resolve(value);
    if (s.example !== undefined) return s.example;
    if (s.default !== undefined) return s.default;
    if (Array.isArray(s.enum)) return s.enum[0];
    if (Array.isArray(s.allOf))
      return Object.assign(
        {},
        ...s.allOf.map((v) => obj(sample(v, depth + 1))),
      );
    if (s.type === "object" || s.properties)
      return Object.fromEntries(
        Object.entries(obj(s.properties)).map(([k, v]) => [
          k,
          sample(v, depth + 1),
        ]),
      );
    if (s.type === "array") return [sample(s.items, depth + 1)];
    if (s.type === "boolean") return false;
    if (s.type === "integer" || s.type === "number") return 0;
    return "";
  };
  const serverUrl = (scope: Obj): string => {
    const server = obj(Array.isArray(scope.servers) ? scope.servers[0] : null);
    if (typeof server.url !== "string") return "";
    const variables = obj(server.variables);
    return server.url.replace(/\{([^{}]+)\}/g, (_m, name: string) => {
      const value = obj(variables[name]).default;
      return typeof value === "string" ? value : `{{${name}}}`;
    });
  };
  const output: HttpDraft[] = [];
  for (const [path, item] of Object.entries(obj(root.paths))) {
    const pathItem = resolve(item);
    for (const method of [
      "get",
      "post",
      "put",
      "patch",
      "delete",
      "head",
      "options",
    ]) {
      if (!pathItem[method]) continue;
      if (output.length >= 200) throw Error("最多导入 200 个接口，请拆分文档");
      const operation = resolve(pathItem[method]);
      const request = newRequest();
      request.method = method.toUpperCase();
      request.name = String(operation.summary ?? operation.operationId ?? path);
      request.collection =
        typeof obj(root.info).title === "string"
          ? String(obj(root.info).title)
          : "OpenAPI";
      let server =
        serverUrl(operation) ||
        serverUrl(pathItem) ||
        serverUrl(root) ||
        "{{baseUrl}}";
      if (!/^(?:https?:\/\/|\{\{)/i.test(server))
        server = "{{baseUrl}}" + (server.startsWith("/") ? "" : "/") + server;
      request.url =
        server.replace(/\/$/, "") + path.replace(/\{([^{}]+)\}/g, "{{$1}}");
      const parameters = new Map<string, Obj>();
      for (const p of [
        ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
        ...(Array.isArray(operation.parameters) ? operation.parameters : []),
      ]) {
        const param = resolve(p);
        parameters.set(`${param.in}:${param.name}`, param);
      }
      for (const parameter of parameters.values()) {
        if (typeof parameter.name !== "string") continue;
        const val = parameter.example ?? sample(parameter.schema);
        const field = {
          enabled: parameter.required === true,
          name: parameter.name,
          value:
            val === null || typeof val === "object" ? "" : String(val ?? ""),
        };
        if (parameter.in === "query") request.query.push(field);
        else if (parameter.in === "header") request.headers.push(field);
      }
      const content = obj(resolve(operation.requestBody).content);
      if (content["application/json"]) {
        const spec = obj(content["application/json"]);
        request.body = {
          kind: "json",
          text: JSON.stringify(spec.example ?? sample(spec.schema), null, 2),
        };
      } else if (content["application/x-www-form-urlencoded"]) {
        const schema = resolve(
          obj(content["application/x-www-form-urlencoded"]).schema,
        );
        request.body = {
          kind: "urlencoded",
          fields: Object.entries(obj(schema.properties)).map(([name, v]) => ({
            enabled: true,
            name,
            value: String(sample(v) ?? ""),
          })),
        };
      } else if (content["multipart/form-data"]) {
        const schema = resolve(obj(content["multipart/form-data"]).schema);
        request.body = {
          kind: "multipart",
          fields: Object.entries(obj(schema.properties)).map(([name, v]) => ({
            enabled: true,
            name,
            value: String(sample(v) ?? ""),
            filePath: null,
          })),
        };
      }
      if (request.body.kind === "none" && Object.keys(content).length) {
        const media = Object.keys(content).find(
          (k) =>
            /^application\/[^;]+\+json$/i.test(k) ||
            /^text\//i.test(k) ||
            [
              "application/xml",
              "application/graphql",
              "application/javascript",
            ].includes(k),
        );
        if (!media)
          throw Error("存在不支持的请求 Body 媒体类型，请先手动调整文档");
        const spec = obj(content[media]);
        const example = spec.example ?? sample(spec.schema);
        if (media.endsWith("+json"))
          request.body = {
            kind: "raw",
            text: JSON.stringify(example, null, 2),
            contentType: media,
          };
        else {
          if (example !== null && typeof example === "object")
            throw Error("文本 Body 示例必须是字符串");
          request.body = {
            kind: "raw",
            text: String(example ?? ""),
            contentType: media,
          };
        }
      }
      const security = Array.isArray(operation.security)
        ? operation.security
        : Array.isArray(root.security)
          ? root.security
          : [];
      const first = obj(security[0]);
      const schemeName = Object.keys(first)[0];
      const scheme = resolve(
        obj(obj(root.components).securitySchemes)[schemeName],
      );
      if (scheme.type === "http" && scheme.scheme === "basic")
        request.auth = { kind: "basic", username: "", password: "" };
      else if (scheme.type === "http" && scheme.scheme === "bearer")
        request.auth = { kind: "bearer", token: "" };
      else if (
        scheme.type === "apiKey" &&
        typeof scheme.name === "string" &&
        (scheme.in === "header" || scheme.in === "query")
      )
        request.auth = {
          kind: "apiKey",
          name: scheme.name,
          value: "",
          location: scheme.in,
        };
      output.push(request);
    }
  }
  if (!output.length) throw Error("文档未包含可导入的 HTTP 接口");
  return output;
}
