import { useEffect, useRef, useState } from "react";
import {
  CopyOutlined,
  DownOutlined,
  EllipsisOutlined,
  PlusOutlined,
  SettingOutlined,
} from "@ant-design/icons";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  Input,
  InputNumber,
  Modal,
  Popover,
  Select,
  Space,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import { importOpenApi } from "./openapi-model";
import {
  newRequest,
  pair,
  parseCurl,
  resolveRequest,
  validateLibrary,
  type HttpPair,
  type HttpDraft,
  type HttpBody,
  type HttpAuth,
  type HttpResponse,
  type HttpLibrary,
  type LibraryMeta,
  type LibraryResult,
} from "./http-model";

function PairEditor({
  value,
  onChange,
  files = false,
}: {
  value: (HttpPair & { filePath?: string | null })[];
  onChange: (value: (HttpPair & { filePath?: string | null })[]) => void;
  files?: boolean;
}) {
  const update = (
    index: number,
    patch: Partial<HttpPair & { filePath?: string | null }>,
  ) => onChange(value.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  return (
    <div className="http-pairs">
      {value.map((entry, index) => (
        <Space.Compact key={index} block style={{ marginBottom: 6 }}>
          <Checkbox
            aria-label={`启用第 ${index + 1} 项`}
            checked={entry.enabled}
            onChange={(e) => update(index, { enabled: e.target.checked })}
            style={{ padding: 7 }}
          />
          <Input
            aria-label={`第 ${index + 1} 项名称`}
            placeholder="名称"
            value={entry.name}
            onChange={(e) => update(index, { name: e.target.value })}
          />
          <Input
            aria-label={`第 ${index + 1} 项值`}
            placeholder="值，支持 {{变量}}"
            value={entry.filePath ?? entry.value}
            readOnly={!!entry.filePath}
            onChange={(e) => update(index, { value: e.target.value })}
          />
          {files && (
            <Button
              onClick={() =>
                void open({ multiple: false, directory: false })
                  .then((path) => {
                    if (typeof path === "string")
                      update(index, { filePath: path, value: "" });
                  })
                  .catch(() => {})
              }
            >
              {entry.filePath ? "更换文件" : "选择文件"}
            </Button>
          )}
          {entry.filePath && (
            <Button onClick={() => update(index, { filePath: null })}>
              改为文本
            </Button>
          )}
          <Button
            danger
            aria-label={`删除第 ${index + 1} 项`}
            onClick={() => onChange(value.filter((_, i) => i !== index))}
          >
            ×
          </Button>
        </Space.Compact>
      ))}
      <Button
        size="small"
        onClick={() =>
          onChange([
            ...value,
            { ...pair(), ...(files ? { filePath: null } : {}) },
          ])
        }
      >
        添加字段
      </Button>
    </div>
  );
}
const emptyLibrary = (): HttpLibrary => ({
  version: 1,
  requests: [newRequest()],
  environments: [],
});
export default function HttpPanel() {
  const [doc, setDoc] = useState<HttpLibrary>(emptyLibrary);
  const docRef = useRef(doc);
  docRef.current = doc;
  const [selected, setSelected] = useState(doc.requests[0].id);
  const [environment, setEnvironment] = useState("");
  const [libraries, setLibraries] = useState<LibraryMeta[]>([]);
  const [library, setLibrary] = useState<LibraryMeta | null>(null);
  const [libraryName, setLibraryName] = useState("我的 API 集合");
  const libraryNameRef = useRef(libraryName);
  libraryNameRef.current = libraryName;
  const [savedSignature, setSavedSignature] = useState(JSON.stringify(doc));
  const [savedName, setSavedName] = useState("我的 API 集合");
  const dirty =
    JSON.stringify(doc) !== savedSignature || libraryName !== savedName;
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [storageBusy, setStorageBusy] = useState(false);
  const storageLock = useRef(false);
  const [runs, setRuns] = useState<Record<string, string>>({});
  const activeRuns = useRef(new Map<string, string>());
  const [responses, setResponses] = useState<Record<string, HttpResponse>>({});
  const [requestErrors, setRequestErrors] = useState<Record<string, string>>(
    {},
  );
  const [curl, setCurl] = useState<string | null>(null);
  const [openapi, setOpenapi] = useState<string | null>(null);
  const [importError, setImportError] = useState("");
  const [envOpen, setEnvOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pretty, setPretty] = useState(true);
  const [modal, holder] = Modal.useModal();
  const request = doc.requests.find((r) => r.id === selected);
  const response = responses[selected];
  const sending = !!runs[selected];
  const busy = storageBusy || Object.keys(runs).length > 0;
  useEffect(() => {
    void refresh();
    return () => {
      for (const runId of activeRuns.current.values())
        void invoke("http_cancel", { runId }).catch(() => {});
    };
  }, []);
  useEffect(() => {
    const handler = (event: BeforeUnloadEvent) => {
      if (dirty) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);
  async function refresh() {
    try {
      setLibraries(await invoke<LibraryMeta[]>("http_library_list"));
    } catch {
      setNotice("暂时无法读取已保存集合，仍可在内存中调试请求。");
    }
  }
  function edit(patch: Partial<HttpDraft>) {
    setDoc((old) => ({
      ...old,
      requests: old.requests.map((r) =>
        r.id === selected ? { ...r, ...patch } : r,
      ),
    }));
  }
  function auth(kind: HttpAuth["kind"]): HttpAuth {
    return kind === "basic"
      ? { kind, username: "", password: "" }
      : kind === "bearer"
        ? { kind, token: "" }
        : kind === "apiKey"
          ? { kind, name: "X-API-Key", value: "", location: "header" }
          : { kind: "none" };
  }
  function body(kind: HttpBody["kind"]): HttpBody {
    return kind === "none"
      ? { kind }
      : kind === "raw"
        ? { kind, text: "", contentType: "text/plain" }
        : kind === "json"
          ? { kind, text: "" }
          : kind === "urlencoded"
            ? { kind, fields: [] }
            : { kind, fields: [] };
  }
  const confirmDiscard = () =>
    !dirty
      ? Promise.resolve(true)
      : new Promise<boolean>((resolve) =>
          modal.confirm({
            title: "放弃当前未保存的修改？",
            content: "当前请求和环境变量尚未保存到系统凭据服务。",
            okText: "放弃修改",
            cancelText: "继续编辑",
            onOk: () => resolve(true),
            onCancel: () => resolve(false),
          }),
        );
  function replaceDocument(next: HttpLibrary, meta: LibraryMeta | null) {
    setDoc(next);
    setSavedSignature(JSON.stringify(next));
    setSelected(next.requests[0]?.id ?? "");
    setEnvironment("");
    setLibrary(meta);
    setLibraryName(meta?.name ?? "我的 API 集合");
    setSavedName(meta?.name ?? "我的 API 集合");
    setResponses({});
    setRequestErrors({});
    setError("");
    setNotice("");
  }
  async function load(id: string) {
    if (busy || storageLock.current) return;
    storageLock.current = true;
    try {
      if (!(await confirmDiscard())) return;
      setStorageBusy(true);
      const meta = libraries.find((l) => l.id === id);
      if (!meta) return;
      const startDocument = JSON.stringify(docRef.current),
        startName = libraryNameRef.current;
      const result = await invoke<LibraryResult>("http_library_load", {
        id,
        revision: meta.revision,
      });
      if (
        JSON.stringify(docRef.current) !== startDocument ||
        libraryNameRef.current !== startName
      ) {
        setNotice(
          "加载期间检测到新修改，已保留当前编辑内容。请保存或处理修改后重新打开集合。",
        );
        return;
      }
      replaceDocument(validateLibrary(result.document), result);
    } catch {
      setError("读取集合失败：请解锁系统凭据服务，或刷新列表后重试。");
      await refresh();
    } finally {
      storageLock.current = false;
      setStorageBusy(false);
    }
  }
  async function save(asNew = false) {
    if (busy || storageLock.current) return;
    storageLock.current = true;
    setStorageBusy(true);
    setError("");
    try {
      const snapshot = validateLibrary(docRef.current);
      const result = await invoke<LibraryResult>("http_library_save", {
        id: asNew ? null : (library?.id ?? null),
        revision: asNew ? null : (library?.revision ?? null),
        name: libraryName,
        document: snapshot,
      });
      setLibrary({
        id: result.id,
        name: result.name,
        revision: result.revision,
      });
      setSavedSignature(JSON.stringify(snapshot));
      setSavedName(result.name);
      setNotice(
        result.durabilityConfirmed === false
          ? "集合已更新，但磁盘持久性尚未确认，请刷新检查，勿重复新建。"
          : result.cleanupPending
            ? "集合已保存，部分旧凭据待清理，可在连接页重试清理。"
            : "集合已保存到系统凭据服务。",
      );
      await refresh();
    } catch {
      setError(
        "保存失败：检查系统凭据服务是否解锁、名称是否合法或集合是否已被其他窗口修改。当前内容仍保留在编辑器中。",
      );
      await refresh();
    } finally {
      storageLock.current = false;
      setStorageBusy(false);
    }
  }
  function removeSavedLibrary() {
    if (busy || !library) return;
    const saved = library;
    modal.confirm({
      title: "删除已保存的集合？",
      content: "将删除系统凭据服务中的集合。编辑器中的副本仍保留。",
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          const result = await invoke<{
            durabilityConfirmed: boolean;
            cleanupPending: number;
          }>("http_library_remove", {
            id: saved.id,
            revision: saved.revision,
          });
          setLibrary(null);
          setSavedSignature("");
          setNotice(
            result.durabilityConfirmed
              ? "已删除保存版本，当前编辑内容保留。"
              : "删除结果尚未确认，请刷新检查。",
          );
          await refresh();
        } catch {
          setError("删除失败，请刷新集合列表后重试。");
        }
      },
    });
  }
  async function send() {
    if (!request || storageLock.current || activeRuns.current.has(request.id))
      return;
    const id = request.id,
      runId = crypto.randomUUID();
    try {
      const resolved = resolveRequest(
        request,
        doc.environments.find((e) => e.id === environment)?.variables ?? [],
      );
      const {
        id: _id,
        name: _name,
        collection: _collection,
        ...payload
      } = resolved;
      setResponses((old) => {
        const next = { ...old };
        delete next[id];
        return next;
      });
      activeRuns.current.set(id, runId);
      setRuns((old) => ({ ...old, [id]: runId }));
      setRequestErrors((old) => ({ ...old, [id]: "" }));
      const result = await invoke<HttpResponse>("http_execute", {
        request: { ...payload, runId },
      });
      if (
        activeRuns.current.get(id) === runId &&
        docRef.current.requests.some((r) => r.id === id)
      )
        setResponses((old) => ({ ...old, [id]: result }));
    } catch (e) {
      if (!activeRuns.current.has(id) || activeRuns.current.get(id) === runId) {
        const reason =
          e instanceof Error
            ? e.message
            : typeof e === "string"
              ? e
              : "请求未完成";
        setRequestErrors((old) => ({
          ...old,
          [id]:
            reason + "。取消或超时后服务器仍可能完成处理，请确认结果后再重试。",
        }));
      }
    } finally {
      if (activeRuns.current.get(id) === runId) {
        activeRuns.current.delete(id);
        setRuns((old) => {
          const next = { ...old };
          delete next[id];
          return next;
        });
      }
    }
  }
  async function cancel() {
    const runId = activeRuns.current.get(selected);
    if (runId)
      try {
        await invoke("http_cancel", { runId });
      } catch {
        setError("取消请求失败，请等待超时结束。");
      }
  }
  async function closeTab(id: string) {
    if (activeRuns.current.has(id)) return;
    if (
      !(await new Promise<boolean>((resolve) =>
        modal.confirm({
          title: "从集合中移除此请求？",
          content: "移除后保存集合才会更新已保存版本。",
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        }),
      ))
    )
      return;
    if (activeRuns.current.has(id)) return;
    setDoc((old) => ({
      ...old,
      requests: old.requests.filter((r) => r.id !== id),
    }));
    if (id === selected)
      setSelected(doc.requests.find((r) => r.id !== id)?.id ?? "");
    setResponses((old) => {
      const next = { ...old };
      delete next[id];
      return next;
    });
  }
  let responseText = response?.body ?? "";
  if (response?.bodyEncoding === "utf8" && pretty)
    try {
      responseText = JSON.stringify(JSON.parse(responseText), null, 2);
    } catch {
      /* Plain response remains text. */
    }
  const matches = search ? responseText.split(search).length - 1 : 0;
  const fieldProps = { style: { width: "100%" }, size: "small" as const };
  return (
    <div className="http-panel">
      {holder}
      <aside className="http-sidebar">
        <div className="http-sidebar-heading">
          <Typography.Text strong>集合</Typography.Text>
          <Dropdown
            trigger={["click"]}
            placement="bottomRight"
            disabled={busy}
            menu={{
              items: [
                { key: "new", label: "新集合" },
                { key: "saveAs", label: "另存为" },
                { type: "divider" },
                { key: "refresh", label: "刷新列表" },
                {
                  key: "delete",
                  label: "删除已保存集合",
                  disabled: !library,
                  danger: true,
                },
              ],
              onClick: ({ key }) => {
                switch (key) {
                  case "new":
                    void confirmDiscard().then((discard) => {
                      if (discard) replaceDocument(emptyLibrary(), null);
                    });
                    break;
                  case "saveAs":
                    void save(true);
                    break;
                  case "refresh":
                    void refresh();
                    break;
                  case "delete":
                    removeSavedLibrary();
                    break;
                }
              },
            }}
          >
            <Button
              size="small"
              aria-label="集合操作"
              aria-haspopup="menu"
              title="集合操作"
              icon={<EllipsisOutlined />}
            />
          </Dropdown>
        </div>
        <Select
          aria-label="打开已保存API集合"
          {...fieldProps}
          placeholder="打开已保存集合"
          value={library?.id}
          disabled={busy}
          onChange={(id) => void load(id)}
          options={libraries.map((l) => ({ value: l.id, label: l.name }))}
        />
        <Space.Compact block>
          <Input
            aria-label="API集合名称"
            placeholder="集合名称"
            value={libraryName}
            maxLength={80}
            onChange={(e) => setLibraryName(e.target.value)}
          />
          <Button
            type="primary"
            aria-label="保存集合"
            title="保存集合到系统凭据服务"
            disabled={busy}
            onClick={() => void save()}
          >
            保存{dirty ? " *" : ""}
          </Button>
        </Space.Compact>
        <Space.Compact block>
          <Select
            aria-label="API环境"
            {...fieldProps}
            value={environment}
            onChange={setEnvironment}
            options={[
              { value: "", label: "无环境" },
              ...doc.environments.map((e) => ({ value: e.id, label: e.name })),
            ]}
          />
          <Button
            size="small"
            aria-label="管理环境变量"
            title="管理环境变量"
            icon={<SettingOutlined />}
            onClick={() => setEnvOpen(true)}
          />
        </Space.Compact>
        <div className="http-request-list">
          {Array.from(new Set(doc.requests.map((r) => r.collection))).map(
            (collection) => (
              <div key={collection}>
                <Typography.Text type="secondary">
                  {collection || "未分组"}
                </Typography.Text>
                {doc.requests
                  .filter((r) => r.collection === collection)
                  .map((r) => (
                    <Button
                      type={r.id === selected ? "primary" : "text"}
                      key={r.id}
                      block
                      style={{ textAlign: "left" }}
                      onClick={() => setSelected(r.id)}
                    >
                      {r.method} {r.name}
                      {runs[r.id] ? " …" : ""}
                    </Button>
                  ))}
              </div>
            ),
          )}
        </div>
      </aside>
      <div className="http-main">
        {error && (
          <Alert
            type="error"
            title={error}
            closable
            onClose={() => setError("")}
          />
        )}{" "}
        {notice && (
          <Alert
            type="info"
            title={notice}
            closable
            onClose={() => setNotice("")}
          />
        )}
        <Tabs
          className="http-request-tabs"
          tabBarExtraContent={{
            right: (
              <Space size={6} className="http-request-tools">
                <Button
                  size="small"
                  icon={<PlusOutlined />}
                  disabled={doc.requests.length >= 200}
                  onClick={() => {
                    const next = newRequest();
                    setDoc((old) => ({
                      ...old,
                      requests: [...old.requests, next],
                    }));
                    setSelected(next.id);
                  }}
                >
                  新请求
                </Button>
                <Dropdown
                  trigger={["click"]}
                  placement="bottomRight"
                  menu={{
                    items: [
                      { key: "curl", label: "导入 cURL" },
                      { key: "openapi", label: "导入 OpenAPI" },
                    ],
                    onClick: ({ key }) => {
                      setImportError("");
                      if (key === "curl") setCurl("");
                      if (key === "openapi") setOpenapi("");
                    },
                  }}
                >
                  <Button
                    size="small"
                    aria-label="导入请求"
                    aria-haspopup="menu"
                  >
                    导入 <DownOutlined />
                  </Button>
                </Dropdown>
              </Space>
            ),
          }}
          activeKey={selected}
          type="editable-card"
          hideAdd
          onChange={setSelected}
          onEdit={(id, action) => {
            if (action === "remove" && typeof id === "string")
              void closeTab(id);
          }}
          items={doc.requests.map((r) => ({
            key: r.id,
            label: `${r.name}${runs[r.id] ? " …" : ""}`,
            closable: !runs[r.id],
          }))}
        />
        {request && (
          <>
            <Space.Compact block>
              <Input
                aria-label="请求名称"
                placeholder="请求名称"
                value={request.name}
                onChange={(e) => edit({ name: e.target.value })}
              />
              <Input
                aria-label="请求分组"
                value={request.collection}
                placeholder="集合分组"
                onChange={(e) => edit({ collection: e.target.value })}
              />
              <Popover
                trigger="click"
                placement="bottomRight"
                title="请求设置"
                content={
                  <div className="http-request-settings">
                    <Space>
                      <label htmlFor="http-request-timeout">超时（毫秒）</label>
                      <InputNumber
                        id="http-request-timeout"
                        aria-label="HTTP超时毫秒"
                        min={1}
                        max={300000}
                        value={request.timeoutMs}
                        onChange={(value) =>
                          edit({ timeoutMs: value ?? 30000 })
                        }
                      />
                    </Space>
                    <Typography.Text type="secondary">
                      校验 TLS 证书，发送后使用当前参数和环境变量的快照。
                    </Typography.Text>
                    <Typography.Text type="secondary">
                      请求不会自动重试或跟随重定向。
                    </Typography.Text>
                  </div>
                }
              >
                <Button
                  aria-label="请求设置"
                  title="请求设置"
                  icon={<SettingOutlined />}
                />
              </Popover>
            </Space.Compact>
            <Space.Compact block className="http-address-bar">
              <Select
                aria-label="HTTP方法"
                value={request.method}
                onChange={(method) => edit({ method })}
                options={[
                  "GET",
                  "POST",
                  "PUT",
                  "PATCH",
                  "DELETE",
                  "HEAD",
                  "OPTIONS",
                ].map((value) => ({ value, label: value }))}
                style={{ width: 104, flexShrink: 0 }}
              />
              <Input
                aria-label="请求URL"
                placeholder="https://example.com 或 {{baseUrl}}/path"
                value={request.url}
                onChange={(e) => edit({ url: e.target.value })}
                onPressEnter={() => void send()}
              />
              <Button
                className="http-send-action"
                type={sending ? "default" : "primary"}
                aria-label={sending ? "取消请求" : "发送请求"}
                disabled={!sending && storageBusy}
                onClick={() => void (sending ? cancel() : send())}
              >
                {sending ? "取消" : "发送"}
              </Button>
            </Space.Compact>
            <Tabs
              items={[
                {
                  key: "query",
                  label: `Query (${request.query.filter((p) => p.enabled).length})`,
                  children: (
                    <PairEditor
                      value={request.query}
                      onChange={(query) => edit({ query })}
                    />
                  ),
                },
                {
                  key: "headers",
                  label: `Headers (${request.headers.filter((p) => p.enabled).length})`,
                  children: (
                    <PairEditor
                      value={request.headers}
                      onChange={(headers) => edit({ headers })}
                    />
                  ),
                },
                {
                  key: "auth",
                  label: "认证",
                  children: (
                    <Space orientation="vertical" style={{ width: "100%" }}>
                      <Select
                        aria-label="HTTP认证类型"
                        value={request.auth.kind}
                        onChange={(kind) => edit({ auth: auth(kind) })}
                        options={[
                          { value: "none", label: "无认证" },
                          { value: "basic", label: "Basic" },
                          { value: "bearer", label: "Bearer Token" },
                          { value: "apiKey", label: "API Key" },
                        ]}
                      />
                      {request.auth.kind === "basic" && (
                        <>
                          <Input
                            aria-label="Basic用户名"
                            placeholder="用户名"
                            value={request.auth.username}
                            onChange={(e) =>
                              edit({
                                auth: {
                                  ...(request.auth as Extract<
                                    HttpAuth,
                                    { kind: "basic" }
                                  >),
                                  username: e.target.value,
                                },
                              })
                            }
                          />
                          <Input.Password
                            aria-label="Basic密码"
                            placeholder="密码"
                            value={request.auth.password}
                            onChange={(e) =>
                              edit({
                                auth: {
                                  ...(request.auth as Extract<
                                    HttpAuth,
                                    { kind: "basic" }
                                  >),
                                  password: e.target.value,
                                },
                              })
                            }
                          />
                        </>
                      )}
                      {request.auth.kind === "bearer" && (
                        <Input.Password
                          aria-label="Bearer Token"
                          value={request.auth.token}
                          onChange={(e) =>
                            edit({
                              auth: { kind: "bearer", token: e.target.value },
                            })
                          }
                        />
                      )}{" "}
                      {request.auth.kind === "apiKey" && (
                        <>
                          <Select
                            aria-label="API Key位置"
                            value={request.auth.location}
                            onChange={(location) =>
                              edit({
                                auth: {
                                  ...(request.auth as Extract<
                                    HttpAuth,
                                    { kind: "apiKey" }
                                  >),
                                  location,
                                },
                              })
                            }
                            options={[
                              { value: "header", label: "Header" },
                              { value: "query", label: "Query" },
                            ]}
                          />
                          <Input
                            aria-label="API Key名称"
                            value={request.auth.name}
                            onChange={(e) =>
                              edit({
                                auth: {
                                  ...(request.auth as Extract<
                                    HttpAuth,
                                    { kind: "apiKey" }
                                  >),
                                  name: e.target.value,
                                },
                              })
                            }
                          />
                          <Input.Password
                            aria-label="API Key值"
                            value={request.auth.value}
                            onChange={(e) =>
                              edit({
                                auth: {
                                  ...(request.auth as Extract<
                                    HttpAuth,
                                    { kind: "apiKey" }
                                  >),
                                  value: e.target.value,
                                },
                              })
                            }
                          />
                        </>
                      )}
                    </Space>
                  ),
                },
                {
                  key: "body",
                  label: "Body",
                  children: (
                    <Space orientation="vertical" style={{ width: "100%" }}>
                      <Select
                        aria-label="Body类型"
                        value={request.body.kind}
                        onChange={(kind) => edit({ body: body(kind) })}
                        options={[
                          { value: "none", label: "无 Body" },
                          { value: "json", label: "JSON" },
                          { value: "raw", label: "Raw 文本" },
                          {
                            value: "urlencoded",
                            label: "x-www-form-urlencoded",
                          },
                          {
                            value: "multipart",
                            label: "multipart/form-data（含文件）",
                          },
                        ]}
                      />
                      {request.body.kind === "raw" && (
                        <Input
                          aria-label="Body Content-Type"
                          placeholder="Content-Type"
                          value={request.body.contentType}
                          onChange={(e) =>
                            edit({
                              body: {
                                ...(request.body as Extract<
                                  HttpBody,
                                  { kind: "raw" }
                                >),
                                contentType: e.target.value,
                              },
                            })
                          }
                        />
                      )}{" "}
                      {(request.body.kind === "raw" ||
                        request.body.kind === "json") && (
                        <Input.TextArea
                          aria-label="请求Body"
                          rows={7}
                          value={request.body.text}
                          onChange={(e) =>
                            edit({
                              body: {
                                ...(request.body as Extract<
                                  HttpBody,
                                  { kind: "raw" | "json" }
                                >),
                                text: e.target.value,
                              },
                            })
                          }
                        />
                      )}{" "}
                      {(request.body.kind === "urlencoded" ||
                        request.body.kind === "multipart") && (
                        <PairEditor
                          files={request.body.kind === "multipart"}
                          value={request.body.fields}
                          onChange={(fields) =>
                            edit({
                              body:
                                request.body.kind === "multipart"
                                  ? {
                                      kind: "multipart",
                                      fields: fields.map((f) => ({
                                        ...f,
                                        filePath: f.filePath ?? null,
                                      })),
                                    }
                                  : { kind: "urlencoded", fields },
                            })
                          }
                        />
                      )}
                    </Space>
                  ),
                },
              ]}
            />
            {requestErrors[selected] && (
              <Alert type="error" title={requestErrors[selected]} />
            )}
            <div className="http-response">
              <div className="http-response-heading">
                <Typography.Text strong>响应</Typography.Text>
                {response && (
                  <>
                    <Space className="http-response-meta" wrap>
                      <Tag color={response.status < 400 ? "green" : "red"}>
                        {response.status} {response.statusText}
                      </Tag>
                      <Typography.Text>
                        {response.elapsedMs} ms ·{" "}
                        {response.bytes.toLocaleString()} bytes
                      </Typography.Text>
                      {response.truncated && (
                        <Tag color="orange">已截断至 8 MiB</Tag>
                      )}
                      {response.bodyEncoding === "base64" && (
                        <Tag>二进制（Base64）</Tag>
                      )}
                    </Space>
                    <Tooltip title="复制响应">
                      <Button
                        size="small"
                        aria-label="复制响应"
                        icon={<CopyOutlined />}
                        onClick={() =>
                          void writeText(responseText).catch(() =>
                            setError("复制失败"),
                          )
                        }
                      />
                    </Tooltip>
                  </>
                )}
              </div>
              {response ? (
                <Tabs
                  items={[
                    {
                      key: "responseBody",
                      label: "Body",
                      children: (
                        <>
                          <Space style={{ marginBottom: 8 }}>
                            <Checkbox
                              checked={pretty}
                              onChange={(e) => setPretty(e.target.checked)}
                            >
                              格式化 JSON
                            </Checkbox>
                            <Input
                              aria-label="搜索响应"
                              placeholder="搜索文本"
                              value={search}
                              onChange={(e) => setSearch(e.target.value)}
                            />
                            {search && (
                              <Typography.Text>{matches} 处</Typography.Text>
                            )}
                          </Space>
                          <Input.TextArea
                            aria-label="响应Body"
                            readOnly
                            value={responseText}
                            rows={12}
                          />
                        </>
                      ),
                    },
                    {
                      key: "responseHeaders",
                      label: `Headers (${response.headers.length})`,
                      children: (
                        <Input.TextArea
                          aria-label="响应Headers"
                          readOnly
                          rows={8}
                          value={response.headers
                            .map((h) => `${h.name}: ${h.value}`)
                            .join("\n")}
                        />
                      ),
                    },
                  ]}
                />
              ) : (
                <Typography.Text type="secondary">
                  发送后显示结果
                </Typography.Text>
              )}
            </div>
          </>
        )}
      </div>
      <Modal
        open={curl !== null}
        title="导入 cURL"
        width={760}
        onCancel={() => setCurl(null)}
        onOk={() => {
          try {
            const next = parseCurl(curl ?? "");
            setDoc((old) => ({ ...old, requests: [...old.requests, next] }));
            setSelected(next.id);
            setCurl(null);
            setError("");
          } catch (e) {
            setImportError(e instanceof Error ? e.message : "cURL 格式不正确");
          }
        }}
        okButtonProps={{ disabled: doc.requests.length >= 200 }}
      >
        {importError && <Alert type="error" title={importError} />}
        <Typography.Paragraph>
          仅解析文字，不执行 shell。暂不支持的选项会明确拒绝。
        </Typography.Paragraph>
        <Input.TextArea
          aria-label="cURL内容"
          rows={9}
          value={curl ?? ""}
          onChange={(e) => setCurl(e.target.value)}
        />
      </Modal>
      <Modal
        open={openapi !== null}
        title="导入 OpenAPI 3"
        width={800}
        onCancel={() => setOpenapi(null)}
        onOk={() => {
          try {
            const requests = importOpenApi(openapi ?? "");
            if (doc.requests.length + requests.length > 200)
              throw Error("集合上限为 200 个请求");
            setDoc((old) => ({
              ...old,
              requests: [...old.requests, ...requests],
            }));
            setSelected(requests[0].id);
            setOpenapi(null);
          } catch (e) {
            setImportError(
              e instanceof Error ? e.message : "OpenAPI 文档格式不正确",
            );
          }
        }}
      >
        {importError && <Alert type="error" title={importError} />}
        <Typography.Paragraph>
          粘贴 JSON/YAML
          文档，仅在本地解析，不读取远程引用或发送请求。导入后请检查路径变量、认证与请求示例。
        </Typography.Paragraph>
        <Input.TextArea
          aria-label="OpenAPI文档"
          rows={12}
          value={openapi ?? ""}
          onChange={(e) => setOpenapi(e.target.value)}
        />
      </Modal>
      <Modal
        open={envOpen}
        title="环境变量"
        width={850}
        footer={<Button onClick={() => setEnvOpen(false)}>完成</Button>}
        onCancel={() => setEnvOpen(false)}
      >
        <Alert
          type="info"
          title="使用 {{变量名}} 引用，主动保存集合时一起保存到系统凭据服务。"
        />
        <Tabs
          type="editable-card"
          activeKey={environment || undefined}
          onChange={setEnvironment}
          onEdit={(id, action) => {
            if (action === "add") {
              if (doc.environments.length >= 50) return;
              const next = {
                id: crypto.randomUUID(),
                name: "新环境",
                variables: [],
              };
              setDoc((old) => ({
                ...old,
                environments: [...old.environments, next],
              }));
              setEnvironment(next.id);
            } else {
              setDoc((old) => ({
                ...old,
                environments: old.environments.filter((e) => e.id !== id),
              }));
              if (environment === id) setEnvironment("");
            }
          }}
          items={doc.environments.map((e) => ({
            key: e.id,
            label: e.name,
            children: (
              <Space orientation="vertical" style={{ width: "100%" }}>
                <Input
                  aria-label="环境名称"
                  value={e.name}
                  onChange={(event) =>
                    setDoc((old) => ({
                      ...old,
                      environments: old.environments.map((item) =>
                        item.id === e.id
                          ? { ...item, name: event.target.value }
                          : item,
                      ),
                    }))
                  }
                />
                <PairEditor
                  value={e.variables}
                  onChange={(variables) =>
                    setDoc((old) => ({
                      ...old,
                      environments: old.environments.map((item) =>
                        item.id === e.id ? { ...item, variables } : item,
                      ),
                    }))
                  }
                />
              </Space>
            ),
          }))}
        />
      </Modal>
    </div>
  );
}
