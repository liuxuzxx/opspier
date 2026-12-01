export type HttpPair = { enabled: boolean; name: string; value: string };
export type HttpAuth =
  | { kind: "none" }
  | { kind: "basic"; username: string; password: string }
  | { kind: "bearer"; token: string }
  | {
      kind: "apiKey";
      name: string;
      value: string;
      location: "header" | "query";
    };
export type HttpBody =
  | { kind: "none" }
  | { kind: "raw"; text: string; contentType: string }
  | { kind: "json"; text: string }
  | { kind: "urlencoded"; fields: HttpPair[] }
  | { kind: "multipart"; fields: (HttpPair & { filePath: string | null })[] };
export type HttpDraft = {
  id: string;
  name: string;
  collection: string;
  method: string;
  url: string;
  query: HttpPair[];
  headers: HttpPair[];
  auth: HttpAuth;
  body: HttpBody;
  timeoutMs: number;
};
export type HttpEnvironment = {
  id: string;
  name: string;
  variables: HttpPair[];
};
export type HttpLibrary = {
  version: 1;
  requests: HttpDraft[];
  environments: HttpEnvironment[];
};
export type HttpResponse = {
  runId: string;
  status: number;
  statusText: string;
  headers: { name: string; value: string }[];
  body: string;
  bodyEncoding: "utf8" | "base64";
  elapsedMs: number;
  bytes: number;
  truncated: boolean;
};
export type LibraryMeta = { id: string; name: string; revision: number };
export type LibraryResult = LibraryMeta & {
  document: HttpLibrary;
  durabilityConfirmed?: boolean;
  cleanupPending?: number;
};
export const pair = (): HttpPair => ({ enabled: true, name: "", value: "" });
export function newRequest(): HttpDraft {
  return {
    id: crypto.randomUUID(),
    name: "新请求",
    collection: "默认集合",
    method: "GET",
    url: "",
    query: [],
    headers: [],
    auth: { kind: "none" },
    body: { kind: "none" },
    timeoutMs: 30000,
  };
}
export function resolveRequest(
  draft: HttpDraft,
  variables: HttpPair[],
): HttpDraft {
  const values = new Map(
    variables.filter((x) => x.enabled).map((x) => [x.name, x.value]),
  );
  const sub = (text: string) =>
    text.replace(/\{\{([^{}]+)\}\}/g, (_all, name: string) => {
      const value = values.get(name.trim());
      if (value === undefined)
        throw Error("存在未定义的环境变量，请检查当前环境。");
      return value;
    });
  const result = structuredClone(draft);
  result.url = sub(result.url);
  const pairs = (items: HttpPair[]) =>
    items.map((x) => ({ ...x, value: x.enabled ? sub(x.value) : x.value }));
  result.query = pairs(result.query);
  result.headers = pairs(result.headers);
  if (result.auth.kind === "basic") {
    result.auth.username = sub(result.auth.username);
    result.auth.password = sub(result.auth.password);
  } else if (result.auth.kind === "bearer")
    result.auth.token = sub(result.auth.token);
  else if (result.auth.kind === "apiKey")
    result.auth.value = sub(result.auth.value);
  if (result.body.kind === "raw" || result.body.kind === "json")
    result.body.text = sub(result.body.text);
  else if (result.body.kind === "urlencoded")
    result.body.fields = pairs(result.body.fields);
  else if (result.body.kind === "multipart")
    result.body.fields = result.body.fields.map((x) => ({
      ...x,
      value: x.enabled ? sub(x.value) : x.value,
    }));
  return result;
}

// Parse literal cURL syntax only. Never expand shell variables or execute a command.
function curlTokens(input: string): string[] {
  if (input.length > 2 * 1024 * 1024) throw Error("cURL 内容过大");
  const tokens: string[] = [];
  let token = "",
    state: "plain" | "single" | "double" = "plain",
    started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (state === "single") {
      if (c === "'") state = "plain";
      else token += c;
      continue;
    }
    if (c === "`" || c === "$") throw Error("不支持 shell 展开，请粘贴实际值");
    if (state === "double") {
      if (c === '"') state = "plain";
      else if (c === "\\" && i + 1 < input.length) {
        const next = input[++i];
        if (["$", "`", '"', "\\"].includes(next)) token += next;
        else token += "\\" + next;
      } else token += c;
      continue;
    }
    if (c === "'" || c === '"') {
      state = c === "'" ? "single" : "double";
      started = true;
    } else if (c === "\\") {
      if (i + 1 >= input.length) throw Error("cURL 转义未结束");
      const next = input[++i];
      if (next !== "\n") token += next;
      started = true;
    } else if (/[\s]/.test(c)) {
      if (started) {
        tokens.push(token);
        token = "";
        started = false;
      }
    } else if (/[|;&<>\r\n()]/.test(c)) throw Error("不支持 shell 操作符");
    else {
      token += c;
      started = true;
    }
  }
  if (state !== "plain") throw Error("cURL 引号未结束");
  if (started) tokens.push(token);
  return tokens;
}
export function parseCurl(input: string): HttpDraft {
  const args = curlTokens(input.trim());
  if (args.shift() !== "curl") throw Error("请以 curl 开头");
  const request = newRequest();
  let url = "",
    explicitMethod = false,
    get = false,
    data: string[] = [];
  let form = false;
  const take = (i: number) => {
    if (i >= args.length) throw Error("cURL 参数缺少值");
    return args[i];
  };
  const add = (list: HttpPair[], text: string, separator: string) => {
    const pos = text.indexOf(separator);
    if (pos < 0) throw Error("cURL 参数格式不正确");
    list.push({
      enabled: true,
      name: text.slice(0, pos).trim(),
      value: text.slice(pos + separator.length).trimStart(),
    });
  };
  for (let i = 0; i < args.length; i++) {
    let flag = args[i],
      inline: string | undefined;
    if (/^-[XHdubF].+/.test(flag)) {
      inline = flag.slice(2);
      flag = flag.slice(0, 2);
    }
    if (flag.startsWith("--") && flag.includes("=")) {
      const pos = flag.indexOf("=");
      inline = flag.slice(pos + 1);
      flag = flag.slice(0, pos);
    }
    const value = () => inline ?? take(++i);
    if (flag === "-X" || flag === "--request") {
      request.method = value().toUpperCase();
      explicitMethod = true;
    } else if (flag === "-H" || flag === "--header") {
      const header = value();
      // cURL uses "Name;" to send a header with an explicitly empty value.
      const empty = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+);$/.exec(header);
      if (empty) request.headers.push({ enabled: true, name: empty[1], value: "" });
      else add(request.headers, header, ":");
    } else if (flag === "-b" || flag === "--cookie") {
      const text = value();
      if (!text.includes("=")) throw Error("不支持读取 Cookie 文件");
      request.headers.push({ enabled: true, name: "Cookie", value: text });
    } else if (flag === "--url") {
      if (url) throw Error("仅支持一个 URL");
      url = value();
    } else if (flag === "-u" || flag === "--user") {
      const text = value(),
        pos = text.indexOf(":");
      request.auth = {
        kind: "basic",
        username: pos < 0 ? text : text.slice(0, pos),
        password: pos < 0 ? "" : text.slice(pos + 1),
      };
    } else if (
      [
        "-d",
        "--data",
        "--data-raw",
        "--data-binary",
        "--data-urlencode",
      ].includes(flag)
    ) {
      const text = value();
      if (flag !== "--data-raw" && text.startsWith("@"))
        throw Error("文件内容请在 Body 中明确选择");
      if (flag === "--data-urlencode" && !text.includes("="))
        throw Error("data-urlencode 仅支持 name=value，文件请明确选择");
      if (form) throw Error("不能混合多种 Body");
      data.push(
        flag === "--data-urlencode"
          ? new URLSearchParams([
              [
                text.split("=")[0],
                text.includes("=") ? text.slice(text.indexOf("=") + 1) : "",
              ],
            ]).toString()
          : text,
      );
    } else if (flag === "-F" || flag === "--form") {
      if (data.length) throw Error("不能混合多种 Body");
      form = true;
      const text = value(),
        pos = text.indexOf("=");
      if (pos < 1 || text.includes(";"))
        throw Error("仅支持简单 multipart 字段");
      if (request.body.kind !== "multipart")
        request.body = { kind: "multipart", fields: [] };
      const content = text.slice(pos + 1);
      if (content.startsWith("<"))
        throw Error("不支持读取文件作为纯表单字段，请直接填写内容");
      request.body.fields.push({
        enabled: true,
        name: text.slice(0, pos),
        value: content.startsWith("@") ? "" : content,
        filePath: content.startsWith("@") ? content.slice(1) : null,
      });
    } else if (flag === "-G" || flag === "--get") get = true;
    else if (flag === "-I" || flag === "--head") {
      request.method = "HEAD";
      explicitMethod = true;
    } else if (flag === "--max-time") {
      const seconds = Number(value());
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 300)
        throw Error("超时须在 0–300 秒内");
      request.timeoutMs = Math.round(seconds * 1000);
    } else if (
      ["--compressed", "--silent", "-s", "--show-error", "-S"].includes(flag)
    ) {
      if (inline !== undefined) throw Error("cURL 选项不接受值");
    } else if (flag.startsWith("-"))
      throw Error("存在尚不支持的 cURL 选项，请改用请求编辑器");
    else {
      if (url) throw Error("仅支持一个 URL");
      url = flag;
    }
  }
  if (!/^https?:\/\//i.test(url)) throw Error("仅支持 HTTP/HTTPS URL");
  request.url = url;
  request.name = "导入的请求";
  if (get) {
    if (form) throw Error("GET 不能携带 multipart 表单");
    for (const [name, value] of new URLSearchParams(data.join("&")))
      request.query.push({ enabled: true, name, value });
    if (!explicitMethod) request.method = "GET";
  } else if (data.length) {
    request.body = {
      kind: "raw",
      text: data.join("&"),
      contentType: "application/x-www-form-urlencoded",
    };
    if (!explicitMethod) request.method = "POST";
  } else if (form && !explicitMethod) request.method = "POST";
  return request;
}
export function validateLibrary(value: unknown): HttpLibrary {
  const fail = () => {
    throw Error("集合文件格式不正确或内容过大");
  };
  if (!value || typeof value !== "object") return fail();
  const doc = value as HttpLibrary;
  if (
    doc.version !== 1 ||
    !Array.isArray(doc.requests) ||
    !Array.isArray(doc.environments) ||
    doc.requests.length > 200 ||
    doc.environments.length > 50 ||
    JSON.stringify(doc).length > 2 * 1024 * 1024
  )
    return fail();
  const pairs = (x: unknown): x is HttpPair[] =>
    Array.isArray(x) &&
    x.length <= 256 &&
    x.every(
      (p) =>
        p &&
        typeof p === "object" &&
        typeof p.name === "string" &&
        typeof p.value === "string" &&
        typeof p.enabled === "boolean",
    );
  const ids = new Set<string>();
  for (const r of doc.requests) {
    if (
      !r ||
      ["id", "name", "collection", "method", "url"].some(
        (k) => typeof (r as unknown as Record<string, unknown>)[k] !== "string",
      ) ||
      ids.has(r.id) ||
      !pairs(r.query) ||
      !pairs(r.headers) ||
      !Number.isFinite(r.timeoutMs) ||
      r.timeoutMs < 1 ||
      r.timeoutMs > 300000
    )
      return fail();
    ids.add(r.id);
    if (!r.auth || !["none", "basic", "bearer", "apiKey"].includes(r.auth.kind))
      return fail();
    if (
      r.auth.kind === "basic" &&
      (typeof r.auth.username !== "string" ||
        typeof r.auth.password !== "string")
    )
      return fail();
    if (r.auth.kind === "bearer" && typeof r.auth.token !== "string")
      return fail();
    if (
      r.auth.kind === "apiKey" &&
      (typeof r.auth.name !== "string" ||
        typeof r.auth.value !== "string" ||
        !["header", "query"].includes(r.auth.location))
    )
      return fail();
    if (
      !r.body ||
      !["none", "raw", "json", "urlencoded", "multipart"].includes(r.body.kind)
    )
      return fail();
    if (
      (r.body.kind === "raw" || r.body.kind === "json") &&
      typeof r.body.text !== "string"
    )
      return fail();
    if (r.body.kind === "raw" && typeof r.body.contentType !== "string")
      return fail();
    if (
      (r.body.kind === "urlencoded" || r.body.kind === "multipart") &&
      !pairs(r.body.fields)
    )
      return fail();
    if (
      r.body.kind === "multipart" &&
      r.body.fields.some(
        (p) => p.filePath !== null && typeof p.filePath !== "string",
      )
    )
      return fail();
  }
  ids.clear();
  for (const e of doc.environments) {
    if (
      !e ||
      typeof e.id !== "string" ||
      ids.has(e.id) ||
      typeof e.name !== "string" ||
      !pairs(e.variables)
    )
      return fail();
    ids.add(e.id);
  }
  return structuredClone(doc);
}
