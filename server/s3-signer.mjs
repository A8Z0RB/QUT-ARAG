/**
 * Zero-dependency AWS Signature V4 S3 Presigner, WebDAV Helpers,
 * External Link Validator & AES-256-GCM Secret Vault for QUT-ARAG.
 *
 * Supports Bitiful S4, Aliyun OSS, Tencent COS, Cloudflare R2, MinIO,
 * generic S3, and Jianguoyun / generic WebDAV.
 */

import crypto from "node:crypto";
import net from "node:net";

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function encodeRfc3986(str) {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function encodeS3Path(key) {
  return String(key || "")
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

export function isBlockedHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || !h.includes(".")) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split(".").map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipVer === 6) {
    if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  }
  return false;
}

export function validateS3Config(input) {
  const provider = String(input?.provider || "s3").trim().slice(0, 32);
  const rawEndpoint = String(input?.endpoint || "").trim().replace(/\/+$/, "");
  const bucket = String(input?.bucket || "").trim();
  const region = String(input?.region || "auto").trim() || "auto";
  const accessKeyId = String(input?.accessKeyId || "").trim();
  const secretAccessKey = String(input?.secretAccessKey || "").trim();
  const publicBaseUrl = String(input?.publicBaseUrl || "").trim().replace(/\/+$/, "");
  const pathStyle = input?.pathStyle !== false;

  if (!rawEndpoint || !bucket || !accessKeyId) {
    return { error: "请填写完整的存储服务地址（Endpoint）、存储桶名（Bucket）和 Access Key" };
  }
  let parsed;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return { error: "Endpoint 地址格式无效，需以 https:// 开头" };
  }
  if (parsed.protocol !== "https:") {
    return { error: "为保障密钥与文件安全，Endpoint 必须使用 https:// 协议" };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { error: "不允许使用本机或内网地址作为存储 Endpoint" };
  }
  if (!/^[a-zA-Z0-9._-]{2,64}$/.test(bucket)) {
    return { error: "存储桶名称（Bucket）格式不正确" };
  }
  if (publicBaseUrl) {
    try {
      const pu = new URL(publicBaseUrl);
      if (pu.protocol !== "https:" || isBlockedHost(pu.hostname)) {
        return { error: "自定义下载域名必须是公网 https:// 地址" };
      }
    } catch {
      return { error: "自定义下载域名格式无效" };
    }
  }
  return {
    provider,
    endpoint: parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")),
    bucket,
    region: region.slice(0, 40),
    accessKeyId: accessKeyId.slice(0, 128),
    secretAccessKey: secretAccessKey.slice(0, 256),
    publicBaseUrl,
    pathStyle,
  };
}

export function encryptSecret(plainText, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", keyBuf, iv);
  const enc = Buffer.concat([cipher.update(String(plainText), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${enc.toString("base64url")}`;
}

export function decryptSecret(blob, keyBuf) {
  const parts = String(blob || "").split(".");
  if (parts.length !== 3) throw new Error("Invalid encrypted secret");
  const iv = Buffer.from(parts[0], "base64url");
  const tag = Buffer.from(parts[1], "base64url");
  const enc = Buffer.from(parts[2], "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

export function presignS3Url({
  method = "GET",
  endpoint,
  bucket,
  region = "auto",
  accessKeyId,
  secretAccessKey,
  objectKey,
  expiresSec = 300,
  pathStyle = true,
  responseDisposition = "",
}) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const ep = new URL(endpoint);
  const basePath = ep.pathname === "/" ? "" : ep.pathname.replace(/\/+$/, "");
  const cleanKey = String(objectKey || "").replace(/^\/+/, "");

  let host = ep.host;
  let canonicalUri;
  if (pathStyle) {
    canonicalUri = `${basePath}/${encodeRfc3986(bucket)}/${encodeS3Path(cleanKey)}`;
  } else {
    host = `${bucket}.${ep.host}`;
    canonicalUri = `${basePath}/${encodeS3Path(cleanKey)}`;
  }

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const params = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(Math.max(30, Math.min(3600, expiresSec)))],
    ["X-Amz-SignedHeaders", "host"],
  ];
  if (method === "GET" && responseDisposition) {
    params.push(["response-content-disposition", responseDisposition]);
  }
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalQuery = params.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join("&");
  const canonicalHeaders = `host:${host}\n`;
  const canonicalRequest = [
    method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, "s3");
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");

  return `${ep.protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function validateWebDavConfig(input) {
  const provider = String(input?.provider || "jianguoyun").trim().slice(0, 32);
  const defaultEp = provider === "jianguoyun" ? "https://dav.jianguoyun.com/dav" : "";
  const rawEndpoint = String(input?.endpoint || defaultEp).trim().replace(/\/+$/, "");
  const username = String(input?.username || "").trim();
  const password = String(input?.password || "").trim();
  const rawBasePath = String(input?.basePath || "QUT-ARAG").trim();

  if (!rawEndpoint || !username) {
    return { error: "请填写完整的 WebDAV 地址与账号（邮箱/用户名）" };
  }
  let parsed;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return { error: "WebDAV 地址格式无效，需以 https:// 开头" };
  }
  if (parsed.protocol !== "https:") {
    return { error: "为保障账号密码安全，WebDAV 地址必须使用 https:// 协议" };
  }
  if (isBlockedHost(parsed.hostname)) {
    return { error: "不允许使用本机或内网地址作为 WebDAV 地址" };
  }
  const safeSegments = rawBasePath
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => s.replace(/[\\:*?"<>|\x00-\x1f]/g, "_").slice(0, 48));
  const basePath = safeSegments.join("/") || "QUT-ARAG";

  return {
    mode: "webdav",
    provider,
    endpoint: parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")),
    username: username.slice(0, 128),
    password: password.slice(0, 256),
    basePath,
  };
}

export function buildWebDavAuthHeader(username, password) {
  return "Basic " + Buffer.from(`${username}:${password}`, "utf8").toString("base64");
}

export function buildWebDavTarget({ endpoint, basePath = "QUT-ARAG", objectKey }) {
  const ep = String(endpoint || "").replace(/\/+$/, "");
  const segments = [
    ...String(basePath || "QUT-ARAG").split("/").filter(Boolean),
    ...String(objectKey || "").replace(/^\/+/, "").split("/").filter(Boolean),
  ];
  const mkcolUrls = [];
  let acc = ep;
  for (let i = 0; i < segments.length - 1; i++) {
    acc += "/" + encodeRfc3986(segments[i]);
    mkcolUrls.push(acc + "/");
  }
  const fileUrl = acc + "/" + encodeRfc3986(segments[segments.length - 1] || "file");
  return { fileUrl, mkcolUrls };
}

export function detectLinkProvider(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes("feishu.cn") || host.includes("larksuite.com") || host.includes("larkoffice.com")) return "飞书文档";
    if (host.includes("docs.qq.com") || host.includes("weiyun.com")) return "腾讯文档";
    if (host.includes("quark.cn")) return "夸克网盘";
    if (host.includes("pan.baidu.com") || host.includes("yun.baidu.com")) return "百度网盘";
    if (host.includes("alipan.com") || host.includes("aliyundrive.com")) return "阿里云盘";
    if (host.includes("jianguoyun.com")) return "坚果云";
    if (host.includes("123pan.com") || host.includes("123684.com") || host.includes("123865.com")) return "123云盘";
    if (host.includes("kdocs.cn") || host.includes("wps.cn")) return "WPS文档";
    if (host.includes("yuque.com")) return "语雀";
    if (host.includes("notion.so") || host.includes("notion.site")) return "Notion";
    if (host.includes("github.com") || host.includes("gitee.com")) return "代码仓库";
    if (host.includes("edu.cn")) return "校园网盘";
    return host.replace(/^www\./, "").slice(0, 24) || "外链资料";
  } catch {
    return "外链资料";
  }
}

export function validateExternalLink(input) {
  const url = String(input?.url || "").trim();
  if (!url) return { error: "请填写外链网址（以 https:// 或 http:// 开头）" };
  if (url.length > 1000) return { error: "外链网址长度不能超过 1000 字符" };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { error: "外链网址格式无效，请粘贴完整链接（包含 https://）" };
  }
  if (!["https:", "http:"].includes(parsed.protocol)) {
    return { error: "仅支持 https:// 或 http:// 开头的安全链接" };
  }
  const provider = String(input?.provider || "").trim().slice(0, 24) || detectLinkProvider(parsed.href);
  const extractCode = String(input?.extractCode || "").trim().slice(0, 32);
  return { url: parsed.href, provider, extractCode };
}
