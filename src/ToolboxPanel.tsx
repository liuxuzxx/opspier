import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Empty,
  Input,
  Select,
  Space,
  Tag,
  Typography,
} from "antd";
import { tools, initialOptions, type Tool } from "./toolbox/catalog.ts";
import { runIsolated } from "./toolbox/worker-api.ts";
import { MediaTools, copyText } from "./toolbox/MediaTools.tsx";
import { SafeMarkdown } from "./toolbox/SafeMarkdown.tsx";
import { JsonTree } from "./toolbox/JsonTree.tsx";
import "./toolbox/toolbox.css";
type Draft = {
  input: string;
  secondary: string;
  options: Record<string, string>;
  output: string;
  error: string;
};
function fresh(tool: Tool): Draft {
  return {
    input: tool.sample || "",
    secondary: tool.secondarySample || "",
    options: initialOptions(tool),
    output: "",
    error: "",
  };
}
export default function ToolboxPanel() {
  const [selected, setSelected] = useState("format");
  const [query, setQuery] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState(false);
  const [outputView, setOutputView] = useState("text");
  const [notice, setNotice] = useState("");
  const abort = useRef<AbortController | null>(null);
  const epoch = useRef(0);
  const tool = tools.find((t) => t.id === selected)!;
  const draft = drafts[selected] || fresh(tool);
  const update = (patch: Partial<Draft>) =>
    setDrafts((old) => ({
      ...old,
      [selected]: { ...(old[selected] || fresh(tool)), ...patch },
    }));
  useEffect(
    () => () => {
      abort.current?.abort();
      epoch.current++;
    },
    [],
  );
  function select(id: string) {
    abort.current?.abort();
    epoch.current++;
    setBusy(false);
    setSelected(id);
    setOutputView("text");
    setNotice("");
  }
  async function run() {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    const generation = ++epoch.current;
    const key = selected;
    setBusy(true);
    update({ error: "", output: "" });
    setNotice("");
    try {
      const output = await runIsolated(
        {
          id: key,
          input: draft.input,
          secondary: draft.secondary,
          options: draft.options,
        },
        controller.signal,
        undefined,
        key === "regex" ? 1000 : 4000,
      );
      if (generation === epoch.current)
        setDrafts((old) => ({
          ...old,
          [key]: { ...(old[key] || draft), output, error: "" },
        }));
    } catch (e) {
      if (generation === epoch.current)
        setDrafts((old) => ({
          ...old,
          [key]: {
            ...(old[key] || draft),
            error: e instanceof Error ? e.message : String(e),
          },
        }));
    } finally {
      if (generation === epoch.current) setBusy(false);
    }
  }
  const visible = tools.filter(
    (item) =>
      !query ||
      `${item.name} ${item.description}`
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const groups = [...new Set(visible.map((item) => item.group))];
  const copy = async (text: string) => {
    try {
      await copyText(text);
      setNotice("已复制");
    } catch (e) {
      update({ error: String(e) });
    }
  };
  return (
    <div className="toolbox-panel" data-testid="toolbox-panel">
      <aside className="toolbox-sidebar">
        <div className="toolbox-brand">
          <Typography.Text strong style={{ fontSize: 16 }}>
            开发工具箱
          </Typography.Text>
          <span className="toolbox-local-badge">本机处理</span>
        </div>
        <Input
          aria-label="搜索工具"
          placeholder="搜索工具、格式或用途"
          allowClear
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {groups.map((group) => (
          <section key={group}>
            <div className="toolbox-group-title">{group}</div>
            {visible
              .filter((item) => item.group === group)
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-current={selected === item.id ? "page" : undefined}
                  className={
                    "toolbox-nav-button" +
                    (selected === item.id ? " active" : "")
                  }
                  onClick={() => select(item.id)}
                >
                  {item.name}
                </button>
              ))}
          </section>
        ))}
        {!visible.length && (
          <Empty
            description="未找到工具"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        )}
      </aside>
      <main className="toolbox-content">
        <div className="toolbox-title">
          <Typography.Title level={3} style={{ margin: 0, fontSize: 23 }}>
            {tool.name}
          </Typography.Title>
          <Tag>{tool.group}</Tag>
        </div>
        <div className="toolbox-description">{tool.description}</div>
        {tool.id === "adapters" ? (
          <Space direction="vertical" style={{ width: "100%" }} size={16}>
            <Card title="AI 对话：未接入模型服务">
              <Typography.Paragraph>
                参考项目仅有前端 /api/chat
                占位组件。当前工具箱不发送模型请求；需要明确服务、模型和凭据策略后再接入。
              </Typography.Paragraph>
            </Card>
            <Card title="OpenAPI：请前往 API 调试导入">
              <Typography.Paragraph>
                API 调试页面支持本地 OpenAPI 3 JSON/YAML
                文档导入，映射为可编辑请求；只有显式发送才会访问目标。未嵌入会自行联网的
                Scalar 实验页。
              </Typography.Paragraph>
            </Card>
          </Space>
        ) : tool.id === "markdown" ? (
          <SafeMarkdown
            value={draft.input}
            onChange={(input) => update({ input })}
          />
        ) : ["file", "compress", "qr"].includes(tool.id) ? (
          <MediaTools
            key={tool.id}
            mode={tool.id as "file" | "compress" | "qr"}
          />
        ) : (
          <>
            {!!tool.fields?.length && (
              <div className="toolbox-fields">
                {tool.fields.map((field) => (
                  <label className="toolbox-field" key={field.key}>
                    <span>{field.label}</span>
                    {field.values ? (
                      <Select
                        aria-label={field.label}
                        value={draft.options[field.key]}
                        onChange={(value) =>
                          update({
                            options: { ...draft.options, [field.key]: value },
                          })
                        }
                        options={field.values.map((value) => ({
                          value,
                          label: value,
                        }))}
                      />
                    ) : (
                      <Input
                        aria-label={field.label}
                        value={draft.options[field.key]}
                        onChange={(e) =>
                          update({
                            options: {
                              ...draft.options,
                              [field.key]: e.target.value,
                            },
                          })
                        }
                      />
                    )}
                  </label>
                ))}
              </div>
            )}
            <div className={tool.secondary ? "toolbox-edit-grid" : ""}>
              {tool.input !== "无需输入" && (
                <div>
                  <div className="toolbox-editor-label">
                    <span>输入内容</span>
                    <span>
                      {new TextEncoder()
                        .encode(draft.input)
                        .length.toLocaleString()}{" "}
                      字节
                    </span>
                  </div>
                  <Input.TextArea
                    aria-label="工具输入"
                    className="toolbox-code"
                    value={draft.input}
                    onChange={(e) => update({ input: e.target.value })}
                    rows={tool.secondary ? 12 : 14}
                    spellCheck={false}
                  />
                </div>
              )}
              {tool.secondary && (
                <div>
                  <div className="toolbox-editor-label">{tool.secondary}</div>
                  {["jwt", "hash"].includes(tool.id) ? (
                    <Input.Password
                      aria-label={tool.secondary}
                      value={draft.secondary}
                      autoComplete="off"
                      onChange={(e) => update({ secondary: e.target.value })}
                    />
                  ) : (
                    <Input.TextArea
                      aria-label={tool.secondary}
                      className="toolbox-code"
                      value={draft.secondary}
                      onChange={(e) => update({ secondary: e.target.value })}
                      rows={12}
                      spellCheck={false}
                    />
                  )}
                </div>
              )}
            </div>
            <div className="toolbox-runbar">
              {tool.id === "time" && (
                <Button
                  onClick={() => update({ input: new Date().toISOString() })}
                >
                  当前时间
                </Button>
              )}
              <Button
                type="primary"
                loading={busy}
                onClick={() => void run()}
                data-testid="toolbox-run"
              >
                运行
              </Button>
              {busy && (
                <Button onClick={() => abort.current?.abort()}>取消</Button>
              )}
              <Button
                onClick={() => {
                  abort.current?.abort();
                  epoch.current++;
                  setBusy(false);
                  update(fresh(tool));
                  setNotice("");
                }}
              >
                加载示例
              </Button>
              <Button
                onClick={() => {
                  abort.current?.abort();
                  epoch.current++;
                  setBusy(false);
                  update({ input: "", secondary: "", output: "", error: "" });
                  setNotice("");
                }}
              >
                清空
              </Button>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                草稿仅在当前窗口内存中保留，不自动保存或上传
              </Typography.Text>
            </div>
            {draft.error && (
              <Alert
                type="error"
                title="处理失败"
                description={draft.error}
                showIcon
                closable
                onClose={() => update({ error: "" })}
              />
            )}{" "}
            {notice && (
              <Alert
                type="success"
                title={notice}
                showIcon
                closable
                onClose={() => setNotice("")}
              />
            )}
            <div className="toolbox-output">
              <div className="toolbox-editor-label">
                <span>处理结果</span>
                <Space>
                  {tool.id === "format" &&
                    draft.options.format === "json" &&
                    draft.output && (
                      <Select
                        aria-label="JSON结果视图"
                        size="small"
                        value={outputView}
                        onChange={setOutputView}
                        options={[
                          { value: "text", label: "文本" },
                          { value: "tree", label: "结构树" },
                        ]}
                      />
                    )}
                  <Button
                    size="small"
                    disabled={!draft.output}
                    onClick={() => void copy(draft.output)}
                  >
                    复制结果
                  </Button>
                  <Button
                    size="small"
                    disabled={!draft.output}
                    onClick={() => {
                      update({ input: draft.output, output: "", error: "" });
                      setNotice("结果已移至输入，请按需切换转换方向");
                    }}
                  >
                    结果移至输入
                  </Button>
                </Space>
              </div>
              {outputView === "tree" &&
              tool.id === "format" &&
              draft.options.format === "json" &&
              draft.output ? (
                <JsonTree
                  text={draft.output}
                  onCopy={(text) => void copy(text)}
                />
              ) : (
                <Input.TextArea
                  aria-label="工具结果"
                  className="toolbox-code"
                  readOnly
                  value={draft.output}
                  rows={14}
                  spellCheck={false}
                  placeholder="运行后在这里查看结果"
                />
              )}
            </div>
          </>
        )}
      </main>
    </div>
  );
}
