import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Button,
  Input,
  InputNumber,
  QRCode,
  Select,
  Space,
  Typography,
} from "antd";
import {
  fileDataUrl,
  decodeFileDataUrl,
  rasterMime,
  rasterDimensions,
  qrPayload,
  MAX_FILE,
} from "./media-model.ts";
export async function copyText(text: string) {
  if (!text) throw new Error("没有可复制的内容");
  try {
    const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
    await writeText(text);
  } catch {
    if (!navigator.clipboard?.writeText)
      throw new Error("剪贴板不可用，请选中文本手动复制");
    await navigator.clipboard.writeText(text);
  }
}
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function MediaTools({ mode }: { mode: "file" | "compress" | "qr" }) {
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [text, setText] = useState("");
  const [source, setSource] = useState<File | null>(null);
  const [preview, setPreview] = useState("");
  const [result, setResult] = useState<Blob | null>(null);
  const [resultUrl, setResultUrl] = useState("");
  const [quality, setQuality] = useState(80);
  const [dimension, setDimension] = useState(1280);
  const [mime, setMime] = useState("image/webp");
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState("");
  const qrRef = useRef<HTMLDivElement>(null);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  useEffect(() => {
    if (!result) {
      setResultUrl("");
      return;
    }
    let active = true;
    const reader = new FileReader();
    reader.onload = () => {
      if (active) setResultUrl(String(reader.result));
    };
    reader.readAsDataURL(result);
    return () => {
      active = false;
      reader.abort();
    };
  }, [result]);
  useEffect(() => {
    setError("");
    setNotice("");
    setText("");
    setSource(null);
    setPreview("");
    setResult(null);
    setQr("");
    generation.current++;
  }, [mode]);
  async function read(file?: File) {
    if (!file) return;
    const epoch = ++generation.current;
    setError("");
    setNotice("");
    setBusy(true);
    try {
      if (file.size > MAX_FILE) throw new Error("文件不能超过8MiB");
      if (mode === "qr" && file.size > 1024)
        throw new Error("图片二维码仅支持1KiB以内的极小图片");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let type = file.type || "application/octet-stream";
      if (mode !== "file") type = rasterDimensions(bytes).mime;
      const data = fileDataUrl(bytes, type);
      if (epoch !== generation.current) return;
      setSource(file);
      setResult(null);
      setText(data);
      if (
        mode !== "file" ||
        ["image/png", "image/jpeg", "image/webp"].includes(type)
      ) {
        rasterDimensions(bytes);
        setPreview(data);
      } else setPreview("");
    } catch (e) {
      if (epoch === generation.current)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  async function compress() {
    if (!source) {
      setError("请先选择图片");
      return;
    }
    const epoch = ++generation.current;
    setBusy(true);
    setError("");
    let image: ImageBitmap | undefined;
    try {
      rasterDimensions(new Uint8Array(await source.arrayBuffer()));
      image = await createImageBitmap(source);
      if (image.width * image.height > 32_000_000)
        throw new Error("图片像素超过3200万，请先缩小原图");
      const scale = Math.min(
        1,
        dimension / Math.max(image.width, image.height),
      );
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas不可用");
      if (mime === "image/jpeg") {
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) =>
            value ? resolve(value) : reject(new Error("图片编码失败")),
          mime,
          quality / 100,
        ),
      );
      if (epoch !== generation.current) return;
      setResult(blob);
      setNotice(
        `原图 ${(source.size / 1024).toFixed(1)} KiB → ${(blob.size / 1024).toFixed(1)} KiB，${canvas.width} × ${canvas.height}；实际格式 ${blob.type}`,
      );
    } catch (e) {
      if (epoch === generation.current)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      image?.close();
      if (epoch === generation.current) setBusy(false);
    }
  }
  function decode() {
    setError("");
    try {
      const decoded = decodeFileDataUrl(text);
      const bytes = new Uint8Array(decoded.bytes);
      download(
        new Blob([bytes], { type: "application/octet-stream" }),
        "decoded-file.bin",
      );
      setNotice(
        `已生成 ${bytes.length} 字节文件下载；还原内容按二进制保存，不在页面执行。`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  function previewDecoded() {
    setError("");
    try {
      const decoded = decodeFileDataUrl(text);
      const type = rasterDimensions(decoded.bytes).mime;
      setPreview(fileDataUrl(decoded.bytes, type));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  const copy = async () => {
    try {
      await copyText(text);
      setNotice("已复制");
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <div className="toolbox-special">
      <Space wrap>
        <label className="toolbox-file-label">
          {mode === "file" ? "选择本地文件" : "选择PNG/JPEG/WebP图片"}
          <input
            aria-label={mode === "file" ? "工具箱文件" : "工具箱图片"}
            type="file"
            accept={
              mode === "file" ? undefined : "image/png,image/jpeg,image/webp"
            }
            onChange={(e) => {
              void read(e.target.files?.[0]);
              e.target.value = "";
            }}
            disabled={busy}
          />
        </label>
        {source && (
          <Typography.Text type="secondary">
            {source.name} · {(source.size / 1024).toFixed(1)} KiB
          </Typography.Text>
        )}
      </Space>
      {error && <Alert type="error" title={error} showIcon />}
      {notice && <Alert type="success" title={notice} showIcon />}
      {mode === "compress" ? (
        <>
          <Space wrap>
            <Typography.Text>最长边</Typography.Text>
            <InputNumber
              aria-label="图片最长边"
              min={16}
              max={4096}
              value={dimension}
              onChange={(v) => setDimension(v || 1280)}
            />
            <Typography.Text>质量%</Typography.Text>
            <InputNumber
              aria-label="图片质量"
              min={1}
              max={100}
              value={quality}
              onChange={(v) => setQuality(v || 80)}
            />
            <Select
              aria-label="图片输出格式"
              value={mime}
              onChange={setMime}
              options={["image/webp", "image/jpeg", "image/png"].map(
                (value) => ({ value, label: value }),
              )}
            />
            <Button
              type="primary"
              onClick={() => void compress()}
              loading={busy}
              disabled={!source}
            >
              压缩图片
            </Button>
            <Button
              disabled={!result}
              onClick={() => {
                if (result)
                  download(
                    result,
                    "compressed." +
                      (result.type === "image/png"
                        ? "png"
                        : result.type === "image/jpeg"
                          ? "jpg"
                          : "webp"),
                  );
              }}
            >
              下载结果
            </Button>
          </Space>
          <Typography.Text type="secondary">
            PNG为无损格式，质量参数通常不起作用。JPEG透明区域填白。编码后文件可能比原图大，请看实际大小。
          </Typography.Text>
          <div className="toolbox-image-pair">
            {preview && (
              <figure>
                <figcaption>原图</figcaption>
                <img src={preview} alt="本地原图" />
              </figure>
            )}
            {resultUrl && (
              <figure>
                <figcaption>压缩结果</figcaption>
                <img src={resultUrl} alt="本地压缩图片" />
              </figure>
            )}
          </div>
        </>
      ) : (
        <>
          <Input.TextArea
            aria-label={mode === "qr" ? "二维码内容" : "文件Base64内容"}
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={mode === "qr" ? 5 : 10}
            spellCheck={false}
            placeholder={
              mode === "qr"
                ? "输入文本或URL；也可选择极小图片写入Data URL"
                : "选择文件后生成Data URL，或粘贴标准Base64还原"
            }
          />
          <Space wrap>
            {mode === "file" ? (
              <>
                <Button onClick={() => void copy()} disabled={!text}>
                  复制Base64
                </Button>
                <Button onClick={decode} disabled={!text}>
                  还原并下载文件
                </Button>
                <Button onClick={previewDecoded} disabled={!text}>
                  预览本地图片
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="primary"
                  onClick={() => {
                    setError("");
                    try {
                      setQr(qrPayload(text));
                    } catch (e) {
                      setError(String((e as Error).message));
                    }
                  }}
                >
                  生成二维码
                </Button>
                <Button
                  disabled={!qr}
                  onClick={() => {
                    const canvas = qrRef.current?.querySelector("canvas");
                    canvas?.toBlob((blob) => {
                      if (blob) download(blob, "opspier-qrcode.png");
                    });
                  }}
                >
                  下载PNG
                </Button>
              </>
            )}
          </Space>
          {mode === "file" && preview && (
            <img
              className="toolbox-local-image"
              src={preview}
              alt="Base64本地图片预览"
            />
          )}
          {mode === "qr" && qr && (
            <div ref={qrRef} className="toolbox-qr">
              <QRCode
                color="#111111"
                bgColor="#ffffff"
                value={qr}
                size={280}
                errorLevel="M"
                type="canvas"
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
