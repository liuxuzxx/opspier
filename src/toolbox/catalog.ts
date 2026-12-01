export type Field = {
  key: string;
  label: string;
  values?: string[];
  type?: "password" | "number";
  default?: string;
  hint?: string;
};
export type Tool = {
  id: string;
  group: string;
  name: string;
  description: string;
  input?: string;
  secondary?: string;
  sample?: string;
  secondarySample?: string;
  fields?: Field[];
  special?: boolean;
};
const select = (
  key: string,
  label: string,
  values: string[],
  value = values[0],
): Field => ({ key, label, values, default: value });
const text = (key: string, label: string, value: string): Field => ({
  key,
  label,
  default: value,
});
const formats = ["json", "xml", "yaml", "toml"];
export const tools: Tool[] = [
  {
    id: "format",
    group: "格式与数据",
    name: "格式化",
    description:
      "JSON / XML / YAML / TOML / SQL / Markdown。XML拒绝DTD，混合文本保持紧凑以免插入空白；SQL、TOML和Markdown不做有损压缩。Markdown使用Prettier，嵌套代码块文档保留原文。escape/unescape仅用于JSON字符串。",
    sample: '{"hello":"OpsPier","items":[1,true]}',
    fields: [
      select("format", "格式", [...formats, "sql", "markdown"]),
      select("action", "操作", ["format", "minify", "escape", "unescape"]),
      select("dialect", "SQL方言", [
        "sql",
        "mysql",
        "postgresql",
        "sqlite",
        "tsql",
        "plsql",
        "spark",
      ]),
      select("indent", "缩进", ["2", "4"]),
    ],
  },
  {
    id: "convert",
    group: "格式与数据",
    name: "结构化格式互转",
    description:
      "通过解析后的数据转换。跨格式的注释、键顺序、类型约定可能变化，请核对结果。XML需要单个根元素。",
    sample: '{"app":{"name":"OpsPier","enabled":true}}',
    fields: [
      select("from", "输入格式", formats),
      select("to", "输出格式", formats, "yaml"),
    ],
  },
  {
    id: "csv",
    group: "格式与数据",
    name: "CSV ↔ JSON",
    description:
      "支持引号、逗号和多行字段。CSV导出会为公式前缀加单引号，避免表格软件执行公式。",
    sample: 'name,note\nOpsPier,"local, private"',
    fields: [select("action", "转换方向", ["toJson", "toCsv"])],
  },
  {
    id: "env",
    group: "格式与数据",
    name: "环境配置转换",
    description:
      ".env / Properties / JSON / YAML 扁平键值转换，不执行变量插值。拒绝无法无损表达的嵌套和转义。",
    sample: 'APP=OpsPier\nMODE="local"',
    fields: [
      select("from", "输入格式", ["env", "properties", "json", "yaml"]),
      select("to", "输出格式", ["json", "yaml", "env", "properties"]),
    ],
  },
  {
    id: "form",
    group: "格式与数据",
    name: "表单数据转换",
    description:
      "JSON对象或[key,value]数组、URL编码表单、FormData代码。重复字段保留为数组，生成代码不会执行。",
    sample: '{"name":"OpsPier","message":"hello world"}',
    fields: [
      select("from", "输入", ["json", "urlencoded"]),
      select("to", "输出", ["urlencoded", "json", "formdata"]),
    ],
  },
  {
    id: "flatten",
    group: "格式与数据",
    name: "JSON 扁平化 / 还原",
    description:
      "使用标准 JSON Pointer 路径，并以空容器记录数组和对象，保留空对象、数组和特殊键；还原仅接受该格式。",
    sample: '{"items":[{"a/b":1}],"empty":[]}',
    fields: [select("action", "操作", ["flatten", "unflatten"])],
  },
  {
    id: "jsonpath",
    group: "格式与数据",
    name: "JSONPath 查询",
    description:
      "jsonpath-plus 标准库查询，支持数组、通配、递归下降和过滤比较。禁函数调用及任意脚本；在限时Worker中运行。",
    sample: '{"items":[{"id":1},{"id":3}]}',
    secondary: "JSONPath表达式",
    secondarySample: "$.items[?(@.id > 1)]",
  },
  {
    id: "schema",
    group: "格式与数据",
    name: "JSON Schema 校验",
    description:
      "无eval标准引擎，支持 Draft-07 / 2019-09 / 2020-12、格式与同文档引用；不下载外部引用，动态引用关键字会明确拒绝。正则校验也在限时Worker中运行。",
    sample: '{"name":"OpsPier"}',
    secondary: "JSON Schema",
    secondarySample:
      '{"type":"object","required":["name"],"properties":{"name":{"type":"string","minLength":1}},"additionalProperties":false}',
  },
  {
    id: "codec",
    group: "编码与文件",
    name: "编码 / 解码",
    description:
      "UTF8 Base64、URL、Unicode、HTML Entity；转换发生在本机。Base64解码需要标准填充。",
    sample: "你好 OpsPier 😀",
    fields: [
      select("format", "编码", ["base64", "url", "unicode", "html"]),
      select("action", "方向", ["encode", "decode"]),
    ],
  },
  {
    id: "file",
    group: "编码与文件",
    name: "文件 / 图片 Base64",
    description:
      "本地文件转Data URL，Base64还原下载。图片只预览PNG/JPEG/WebP，不执行HTML或SVG。文件上限8MiB。",
    special: true,
  },
  {
    id: "compress",
    group: "编码与文件",
    name: "图片压缩",
    description:
      "本机Canvas调整尺寸、质量与输出格式，生成下载文件。不会上传图片。",
    special: true,
  },
  {
    id: "qr",
    group: "编码与文件",
    name: "二维码",
    description:
      "文本、URL或极小图片Data URL生成二维码并下载PNG。不访问二维码内容中的URL。",
    special: true,
  },
  {
    id: "time",
    group: "时间与生成",
    name: "时间戳 / 时区 / 日期计算",
    description:
      "秒/毫秒时间戳、ISO日期、IANA时区、日期加减、时间差。日期未指定偏移时按选定时区解释。",
    sample: "2026-01-01T00:00:00Z",
    secondary: "结束日期（diff时填写）",
    secondarySample: "2026-01-02T01:30:00Z",
    fields: [
      select("action", "操作", ["inspect", "add", "diff"]),
      text("timezone", "时区", "Asia/Shanghai"),
      text("days", "加减天数", "0"),
      text("hours", "加减小时", "0"),
      text("minutes", "加减分钟", "0"),
    ],
  },
  {
    id: "cron",
    group: "时间与生成",
    name: "Cron 执行时间",
    description:
      "cron-parser 标准解析器。显示指定IANA时区的后续执行时间，不创建系统定时任务。",
    sample: "0 9 * * 1-5",
    secondary: "计算起点（ISO，空为当前）",
    secondarySample: "",
    fields: [
      text("timezone", "时区", "Asia/Shanghai"),
      text("count", "数量", "5"),
    ],
  },
  {
    id: "uuid",
    group: "时间与生成",
    name: "UUID v4",
    description: "crypto.randomUUID 生成，可批量复制；不使用Math.random。",
    input: "无需输入",
    fields: [text("count", "数量", "10")],
  },
  {
    id: "random",
    group: "时间与生成",
    name: "随机字符串 / 密码 / ULID",
    description:
      "使用 crypto.getRandomValues 和拒绝采样。密码模式不强制各字符类一定出现，按选定字符集等概率生成；ULID含当前毫秒时间。",
    input: "无需输入",
    fields: [
      select("kind", "类型", ["string", "password", "ulid"]),
      text("length", "长度", "32"),
      text("count", "数量", "5"),
      text(
        "alphabet",
        "字符集",
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*_-+=",
      ),
    ],
  },
  {
    id: "regex",
    group: "开发与安全",
    name: "正则测试",
    description:
      "JS RegExp 匹配、分组、命名组与位置，最多500项；在可终止Worker内运行，避免回溯卡住界面。",
    sample: "OpsPier 0.1.10",
    secondary: "正则表达式（不带两侧 /）",
    secondarySample: "(?<version>\\d+\\.\\d+\\.\\d+)",
    fields: [text("flags", "标志", "g")],
  },
  {
    id: "jwt",
    group: "开发与安全",
    name: "JWT 解析 / 生成 / 验签",
    description:
      "解析不代表可信。生成和验签仅支持HS256；验签结果不能代替完整认证策略。密钥不保存到磁盘。",
    sample: '{"sub":"local","iat":0}',
    secondary: "HS256密钥（生成/验签填写）",
    fields: [
      select("action", "操作", ["sign", "parse", "verify"]),
      text("header", "生成用Header JSON", '{"alg":"HS256","typ":"JWT"}'),
    ],
  },
  {
    id: "hash",
    group: "开发与安全",
    name: "Hash / HMAC",
    description:
      "MD5 / SHA1 / SHA256 / SHA512 / HMAC-SHA256，本机计算。MD5和SHA1仅用于兼容性摘要。",
    sample: "OpsPier",
    secondary: "HMAC密钥（仅HMAC模式）",
    fields: [
      select("algorithm", "算法", [
        "sha256",
        "sha512",
        "sha1",
        "md5",
        "hmac-sha256",
      ]),
    ],
  },
  {
    id: "pem",
    group: "开发与安全",
    name: "PEM 证书指纹",
    description:
      "计算PEM证书字节数、SHA1/SHA256指纹；不校验证书签名、有效期或信任链。",
    sample: "-----BEGIN CERTIFICATE-----\nAQIDBA==\n-----END CERTIFICATE-----",
  },
  {
    id: "curl",
    group: "开发与安全",
    name: "cURL 转代码",
    description:
      "仅解析单条curl文本，输出Fetch/Axios/结构化数据。拒绝shell表达式、@文件读取及未支持的选项，不执行命令。",
    sample:
      "curl 'https://example.test/api' -X POST -H 'Content-Type: application/json' --data-raw '{\"hello\":\"world\"}'",
    fields: [select("action", "输出", ["fetch", "axios", "parse"])],
  },
  {
    id: "text",
    group: "文本与展示",
    name: "文本统计 / 命名 / 清洗 / 提取",
    description:
      "字符/字节/词/行统计、camel/Pascal/snake/kebab、去空格/空行/重复/排序、手机号/邮箱/URL/IPv4提取。",
    sample:
      "helloOpsPier\n  local tools \n\nhelloOpsPier\nhttps://example.test",
    fields: [
      select("action", "操作", ["stats", "case", "clean", "extract"]),
      select("trim", "去首尾空格", ["true", "false"]),
      select("empty", "去空行", ["true", "false"]),
      select("dedupe", "去重", ["true", "false"]),
      select("sort", "排序", ["false", "true"]),
    ],
  },
  {
    id: "diff",
    group: "文本与展示",
    name: "文本 / JSON Diff",
    description:
      "对比两段文本或结构化JSON，+为新增、-为删除。输入每段最多32KiB，差异计算限时。",
    sample: '{"version":"0.1.9","enabled":true}',
    secondary: "对照内容",
    secondarySample: '{"version":"0.1.10","enabled":true}',
    fields: [select("action", "类型", ["json", "text"])],
  },
  {
    id: "markdown",
    group: "文本与展示",
    name: "Markdown 预览 / 微信富文本",
    description:
      "本地GFM预览与富文本复制，可粘贴微信公众号编辑器。禁原始HTML，图片转文字、链接转不可点击文字，不加载远程资源。",
    sample:
      "# OpsPier\n\n**本地开发工具**\n\n| 工具 | 状态 |\n| --- | --- |\n| Markdown | 可用 |\n\n- 不上传内容\n- 不加载远程图片",
    special: true,
  },
  {
    id: "base",
    group: "网络与颜色",
    name: "整数进制转换",
    description:
      "2–36进制输入，输出二/八/十/十六进制；使用BigInt避免精度丢失。",
    sample: "9007199254740993",
    fields: [text("base", "输入进制", "10")],
  },
  {
    id: "cidr",
    group: "网络与颜色",
    name: "IPv4 / CIDR",
    description:
      "掩码、通配掩码、网络/广播/首末可用地址、地址数；正确处理/31与/32。",
    sample: "192.168.1.10/24",
  },
  {
    id: "url",
    group: "网络与颜色",
    name: "URL 解析 / Query 编辑",
    description:
      "拆分URL和查询参数，保留重复键。Query编辑使用[key,value]数组，不访问输入地址。",
    sample: "https://example.test/api?x=1&x=2#result",
    secondary: "新的Query参数数组（query操作）",
    secondarySample: '[["x","3"],["x","4"]]',
    fields: [select("action", "操作", ["parse", "query"])],
  },
  {
    id: "headers",
    group: "网络与颜色",
    name: "HTTP Header 解析",
    description:
      "每行Header: value，保留重复Header和value中的冒号；不发送请求。",
    sample: "Content-Type: application/json\nX-Trace: a:b\nX-Trace: c",
  },
  {
    id: "cookie",
    group: "网络与颜色",
    name: "Cookie 解析",
    description:
      "分号分隔的Cookie键值转数组，不读取浏览器Cookie、不做自动URL解码。",
    sample: "theme=dark; locale=zh-CN; value=a=b",
  },
  {
    id: "ua",
    group: "网络与颜色",
    name: "User-Agent 解析",
    description:
      "使用UAParser本地识别浏览器、系统、引擎、设备和CPU，不访问外部识别服务。",
    sample:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  },
  {
    id: "color",
    group: "网络与颜色",
    name: "颜色 HEX / RGB / HSL",
    description: "支持#RGB、#RRGGBB、rgb(r,g,b)、hsl(h,s%,l%)；不含透明度。",
    sample: "#1677ff",
  },
  {
    id: "adapters",
    group: "服务适配",
    name: "AI / OpenAPI 说明",
    description:
      "展示原项目依赖与待适配边界，不调用旧系统，不读取其密钥，不显示模拟成功。",
    special: true,
  },
];
export function initialOptions(tool: Tool): Record<string, string> {
  return Object.fromEntries(
    (tool.fields || []).map((f) => [f.key, f.default || ""]),
  );
}
