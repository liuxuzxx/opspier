import { useRef, useState } from "react";
import { Alert, Button, Input, Space } from "antd";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { writeHtml } from "@tauri-apps/plugin-clipboard-manager";
import { copyText } from "./MediaTools.tsx";
export function SafeMarkdown({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState("");
  async function richCopy() {
    try {
      if (!ref.current) throw new Error("预览尚未生成");
      const html = ref.current.innerHTML;
      const plain = ref.current.innerText;
      await writeHtml(html, plain);
      setNotice("已复制富文本，可粘贴到微信公众号编辑器");
    } catch (e) {
      setNotice(String((e as Error).message));
    }
  }
  const bounded = new TextEncoder().encode(value).length <= 64 * 1024;
  return (
    <div className="toolbox-special">
      {notice && (
        <Alert title={notice} closable onClose={() => setNotice("")} />
      )}
      <Space>
        <Button
          type="primary"
          onClick={() => void richCopy()}
          disabled={!bounded}
        >
          复制富文本
        </Button>
        <Button
          disabled={!bounded}
          onClick={() =>
            void copyText(ref.current?.innerHTML || "")
              .then(() => setNotice("已复制HTML代码"))
              .catch((e) => setNotice(String(e)))
          }
        >
          复制HTML
        </Button>
      </Space>
      <div className="toolbox-edit-grid">
        <Input.TextArea
          aria-label="Markdown源码"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={20}
          spellCheck={false}
        />
        <div
          ref={ref}
          className="toolbox-markdown"
          style={{
            fontSize: 15,
            lineHeight: 1.8,
            padding: 20,
            color: "#243047",
            background: "#fff",
          }}
        >
          {bounded ? (
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              skipHtml
              urlTransform={() => ""}
              components={{
                img: ({ alt }) => (
                  <span style={{ color: "#667085" }}>
                    [图片已阻止：{alt || "无说明"}]
                  </span>
                ),
                a: ({ children }) => (
                  <span style={{ color: "#2563eb" }}>{children}</span>
                ),
                h1: ({ children }) => (
                  <h1
                    style={{
                      fontSize: 26,
                      borderBottom: "2px solid #1677ff",
                      paddingBottom: 10,
                    }}
                  >
                    {children}
                  </h1>
                ),
                h2: ({ children }) => (
                  <h2
                    style={{
                      fontSize: 21,
                      borderLeft: "4px solid #1677ff",
                      paddingLeft: 10,
                    }}
                  >
                    {children}
                  </h2>
                ),
                table: ({ children }) => (
                  <table style={{ borderCollapse: "collapse", width: "100%" }}>
                    {children}
                  </table>
                ),
                th: ({ children }) => (
                  <th
                    style={{
                      border: "1px solid #d0d5dd",
                      padding: 8,
                      background: "#f2f4f7",
                    }}
                  >
                    {children}
                  </th>
                ),
                td: ({ children }) => (
                  <td style={{ border: "1px solid #d0d5dd", padding: 8 }}>
                    {children}
                  </td>
                ),
                code: ({ children }) => (
                  <code
                    style={{
                      fontFamily: "monospace",
                      background: "#f2f4f7",
                      padding: "2px 4px",
                    }}
                  >
                    {children}
                  </code>
                ),
              }}
            >
              {value}
            </ReactMarkdown>
          ) : (
            <Alert type="error" title="Markdown预览上限64KiB，请缩小输入" />
          )}
        </div>
      </div>
    </div>
  );
}
