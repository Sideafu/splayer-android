import http, { IncomingMessage, ServerResponse } from "http";
import https from "https";
import { createRequire } from "module";
import path from "path";

const DEFAULT_PORT = Number(process.env["SP_API_PORT"] || process.env["VITE_SERVER_PORT"] || 1145);
const DEFAULT_HOST = process.env["SP_API_HOST"] || "127.0.0.1";
const DEFAULT_AMLL_DB_SERVER =
  process.env["SP_AMLL_DB_SERVER"] || "https://amlldb.bikonoo.com/ncm-lyrics/%s.ttml";
const ALLOWED_ORIGINS = ["https://localhost", "capacitor://localhost"];
const ALLOWED_HEADERS =
  "Content-Type, Authorization, X-Requested-With, Accept, Origin, X-SPlayer-Cookie, Range";
const EMBEDDED_API_READY_EVENT = "embedded-api-ready";

type ApiFunction = (params: Record<string, unknown>) => Promise<{ body?: unknown } | unknown>;

const EMBEDDED_API_VENDOR_ROOT = path.join(__dirname, "vendor", "netease-api");
const EMBEDDED_API_MAIN_ENTRY = path.join(EMBEDDED_API_VENDOR_ROOT, "main.js");
const nodeRequire = createRequire(EMBEDDED_API_MAIN_ENTRY);
let generateNeteaseApiConfig: (() => Promise<void>) | null = null;
let neteaseApiConfigPromise: Promise<void> | null = null;

const notifyEmbeddedApiReady = () => {
  try {
    // cordova-bridge 是 nodejs-mobile 注入的模块，需要通过全局 require 加载
    const globalRequire =
      typeof globalThis.require === "function"
        ? globalThis.require
        : typeof process.mainModule?.require === "function"
          ? process.mainModule.require // nodejs-mobile 回退（Node.js 已弃用此属性）
          : null;
    if (!globalRequire) {
      console.warn("[embedded-api] 无法获取全局 require，跳过就绪通知");
      return;
    }
    const cordova = globalRequire("cordova-bridge") as {
      channel?: { send?: (payload: unknown) => void };
    };
    cordova.channel?.send?.(EMBEDDED_API_READY_EVENT);
  } catch {
    // cordova-bridge 不可用时静默忽略，前端会通过轮询兜底
  }
};

const toPathCase = (value: string) => {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "/")
    .replace(/-/g, "/")
    .toLowerCase();
};

const setCorsHeaders = (request: IncomingMessage, response: ServerResponse) => {
  const origin = request.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
};

const getHeaderValue = (value: string | string[] | undefined) => {
  return Array.isArray(value) ? value[0] : value;
};

/** 代理响应头超时 */
const PROXY_TIMEOUT_MS = 30_000;
/** 代理拉流空闲超时，过小会中断慢速长音频 */
const PROXY_STREAM_TIMEOUT_MS = 120_000;
/** 代理透传的响应头 */
const PROXY_PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges"];

const setProxyCorsHeaders = (response: ServerResponse) => {
  // 音频标签以 anonymous 方式请求，固定放开来源
  response.removeHeader("Access-Control-Allow-Credentials");
  response.removeHeader("Vary");
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", ALLOWED_HEADERS);
  response.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
};

/** 判断环回、私网、链路本地地址 */
const isBlockedHost = (hostname: string) => {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host.includes(":")) {
    return host === "::1" || host === "::" || /^(fe80|fc|fd)/.test(host);
  }
  if (/^(0\.|127\.|10\.|169\.254\.|192\.168\.)/.test(host)) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(host);
};

const sendProxyError = (response: ServerResponse, statusCode: number, message: string) => {
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify({ error: message }));
};

/** 三方 CDN 需要的来源头映射 */
const REFERER_RULES: Array<[string, string]> = [
  ["kuwo.cn", "https://www.kuwo.cn/"],
  ["kugou.com", "https://www.kugou.com/"],
  ["qq.com", "https://y.qq.com/"],
  ["music.163.com", "https://music.163.com/"],
];

/** 按目标域名取 Referer，未命中返 null */
const getRefererForHost = (hostname: string): string | null => {
  const host = hostname.toLowerCase();
  for (const [suffix, referer] of REFERER_RULES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) return referer;
  }
  return null;
};

/** 透传第三方音源，供音频播放与下载使用 */
const handleMusicProxy = (
  request: IncomingMessage,
  response: ServerResponse,
  query: Record<string, unknown>,
  redirectsLeft = 3,
) => {
  setProxyCorsHeaders(response);

  const rawUrl = String(query.url || "");
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    console.error("[music-proxy] 地址无效", rawUrl);
    sendProxyError(response, 400, "无效的代理地址");
    return;
  }

  if (targetUrl.protocol !== "http:" && targetUrl.protocol !== "https:") {
    console.error("[music-proxy] 协议不允许", targetUrl.protocol);
    sendProxyError(response, 400, "不支持的协议");
    return;
  }

  if (isBlockedHost(targetUrl.hostname)) {
    console.error("[music-proxy] 目标地址被拒绝", targetUrl.hostname);
    sendProxyError(response, 403, "目标地址不允许");
    return;
  }

  const headers: Record<string, string> = {
    "user-agent": getHeaderValue(request.headers["user-agent"]) || "SPlayer-Android",
  };
  // 酷我/酷狗 CDN 常校验来源，缺 Referer 会 403
  const referer = getRefererForHost(targetUrl.hostname);
  if (referer) headers["referer"] = referer;
  // 透传分段请求头，音频拖动依赖
  const range = getHeaderValue(request.headers["range"]);
  if (range) headers["range"] = range;

  const client = targetUrl.protocol === "https:" ? https : http;
  const upstream = client.request(targetUrl, { method: "GET", headers }, (upstreamResponse) => {
    const status = upstreamResponse.statusCode || 502;
    const location = getHeaderValue(upstreamResponse.headers["location"]);
    // 跟随重定向，避免播放器拿到无 CORS 头的真实节点
    if (status >= 300 && status < 400 && location) {
      upstreamResponse.resume();
      if (redirectsLeft <= 0) {
        // 跳转耗尽必须报错，透传 3xx 会让原生播放器直接失败
        console.error("[music-proxy] 重定向次数过多", rawUrl);
        sendProxyError(response, 502, "重定向次数过多");
        return;
      }
      try {
        const nextUrl = new URL(location, targetUrl).toString();
        handleMusicProxy(request, response, { url: nextUrl }, redirectsLeft - 1);
      } catch (error) {
        console.error("[music-proxy] 重定向地址无效", location, error);
        sendProxyError(response, 502, "重定向地址无效");
      }
      return;
    }
    response.statusCode = status;
    // 已拿到响应头，放宽空闲超时避免长音频被中断
    upstream.setTimeout(PROXY_STREAM_TIMEOUT_MS);
    PROXY_PASS_HEADERS.forEach((key) => {
      const value = getHeaderValue(upstreamResponse.headers[key]);
      if (value) response.setHeader(key, value);
    });
    // 仅上游确实支持分段时才宣称支持，否则播放器 seek 会拿到长度不符的响应
    if (!response.hasHeader("accept-ranges") && status === 206) {
      response.setHeader("Accept-Ranges", "bytes");
    }
    upstreamResponse.pipe(response);
    upstreamResponse.on("error", (error) => {
      console.error("[music-proxy] 上游响应异常", rawUrl, error);
      response.destroy();
    });
  });

  upstream.setTimeout(PROXY_TIMEOUT_MS, () => {
    console.error("[music-proxy] 上游响应超时", rawUrl);
    upstream.destroy();
    if (!response.headersSent) sendProxyError(response, 502, "上游响应超时");
    // body 已被截断，不能 end 掉声明了完整长度的响应
    else response.destroy();
  });

  upstream.on("error", (error) => {
    console.error("[music-proxy] 请求失败", rawUrl, error);
    if (!response.headersSent) sendProxyError(response, 502, "上游请求失败");
    else response.destroy();
  });

  upstream.end();
};

const getApiErrorStatus = (status?: number) => {
  return typeof status === "number" && status >= 400 && status < 600 ? status : 500;
};

const ensureNeteaseApiConfig = async () => {
  if (!neteaseApiConfigPromise) {
    generateNeteaseApiConfig ||= nodeRequire(
      path.join(EMBEDDED_API_VENDOR_ROOT, "generateConfig.js"),
    ) as () => Promise<void>;
    neteaseApiConfigPromise = Promise.resolve(generateNeteaseApiConfig()).catch(
      (error: unknown) => {
        neteaseApiConfigPromise = null;
        throw error;
      },
    );
  }

  await neteaseApiConfigPromise;
};

const createRouterMap = (neteaseApi: Record<string, unknown>) => {
  const routerMap = new Map<string, ApiFunction>();
  Object.keys(neteaseApi).forEach((key) => {
    const value = neteaseApi[key];
    if (typeof value !== "function") return;
    [key, toPathCase(key)].forEach((routePath) => {
      if (!routerMap.has(routePath)) routerMap.set(routePath, value as ApiFunction);
    });
  });
  return routerMap;
};

const sendJson = (
  request: IncomingMessage,
  response: ServerResponse,
  statusCode: number,
  payload: unknown,
) => {
  setCorsHeaders(request, response);
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.end(JSON.stringify(payload));
};

const sendText = (
  request: IncomingMessage,
  response: ServerResponse,
  statusCode: number,
  payload: string,
) => {
  setCorsHeaders(request, response);
  response.statusCode = statusCode;
  response.setHeader("Content-Type", "text/plain; charset=utf-8");
  response.end(payload);
};

const readRequestBody = async (request: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
};

const parseBody = (rawBody: string, contentType: string | undefined) => {
  if (!rawBody) return {};

  const normalizedContentType = (contentType || "").toLowerCase();

  if (normalizedContentType.includes("application/json")) {
    try {
      return JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  if (normalizedContentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(rawBody).entries());
  }

  try {
    return JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return Object.fromEntries(new URLSearchParams(rawBody).entries());
  }
};

const mergeCookieInput = (
  query: Record<string, unknown>,
  body: Record<string, unknown>,
  origin: string | undefined,
  cookieHeader: string | undefined,
  splayerCookieHeader: string | undefined,
) => {
  const { cookie: _queryCookie, ...safeQuery } = query;
  const { cookie: _bodyCookie, ...safeBody } = body;
  const customCookie = origin && ALLOWED_ORIGINS.includes(origin) ? splayerCookieHeader : undefined;
  const cookie = customCookie || cookieHeader;

  return {
    ...safeQuery,
    ...safeBody,
    ...(cookie ? { cookie } : {}),
  };
};

let routerMap: Map<string, ApiFunction> | null = null;

const loadNeteaseApi = (requestPath: string): ApiFunction | null => {
  if (!routerMap) {
    routerMap = createRouterMap(nodeRequire(EMBEDDED_API_MAIN_ENTRY) as Record<string, unknown>);
  }
  return routerMap.get(requestPath) || null;
};

const fetchText = (url: string) =>
  new Promise<string | null>((resolve, reject) => {
    const client = url.startsWith("https://") ? https : http;
    const request = client.get(url, (response) => {
      if ((response.statusCode || 500) !== 200) {
        response.resume();
        resolve(null);
        return;
      }

      const chunks: Buffer[] = [];
      response.on("data", (chunk) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      response.on("end", () => {
        resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });

    request.on("error", reject);
  });

const handleNeteaseRoute = async (
  pathname: string,
  query: Record<string, unknown>,
  body: Record<string, unknown>,
  request: IncomingMessage,
  response: ServerResponse,
) => {
  if (pathname === "/api/netease") {
    sendJson(request, response, 200, {
      name: "@neteasecloudmusicapienhanced/api",
      description: "NeteaseCloudMusicApi Enhanced",
      url: "https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced",
    });
    return;
  }

  if (pathname === "/api/netease/lyric/ttml") {
    const id = String(query.id || "");
    if (!id) {
      sendJson(request, response, 400, { error: "id is required" });
      return;
    }

    try {
      const text = await fetchText(DEFAULT_AMLL_DB_SERVER.replace("%s", id));
      if (text === null) {
        sendJson(request, response, 200, null);
        return;
      }
      sendText(request, response, 200, text);
    } catch (error) {
      console.error("[embedded-api] Fetch TTML lyric failed", error);
      sendJson(request, response, 200, null);
    }
    return;
  }

  const requestPath = pathname.replace(/^\/api\/netease\//, "");
  const neteaseApi = loadNeteaseApi(requestPath);
  if (!neteaseApi) {
    sendJson(request, response, 404, { error: "API not found" });
    return;
  }

  try {
    await ensureNeteaseApiConfig();
    const result = await neteaseApi(
      mergeCookieInput(
        query,
        body,
        request.headers.origin,
        request.headers.cookie,
        getHeaderValue(request.headers["x-splayer-cookie"]),
      ),
    );
    const payload =
      typeof result === "object" && result && "body" in result
        ? (result as { body?: unknown }).body
        : result;
    sendJson(request, response, 200, payload);
  } catch (error: unknown) {
    console.error("[embedded-api] Netease API request failed", requestPath, error);

    if (typeof error === "object" && error) {
      const apiError = error as { status?: number; body?: unknown; message?: string };
      sendJson(
        request,
        response,
        getApiErrorStatus(apiError.status),
        apiError.body || { error: apiError.message || "Internal Server Error" },
      );
      return;
    }

    sendJson(request, response, 500, { error: String(error) });
  }
};

export const startEmbeddedApiServer = async () => {
  const server = http.createServer(async (request, response) => {
    setCorsHeaders(request, response);

    if (!request.url) {
      sendJson(request, response, 400, { error: "Missing request URL" });
      return;
    }

    const url = new URL(request.url, `http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      // 代理路径固定放开来源，否则音频分段预检会被拦
      if (pathname === "/music/proxy") setProxyCorsHeaders(response);
      response.statusCode = 204;
      response.end();
      return;
    }

    const query = Object.fromEntries(url.searchParams.entries());
    const rawBody = request.method === "POST" ? await readRequestBody(request) : "";
    const body = parseBody(rawBody, request.headers["content-type"]);

    if (pathname === "/api") {
      sendJson(request, response, 200, {
        name: "SPlayer API",
        description: "Embedded local API service for SPlayer Android",
        list: [
          {
            name: "NeteaseCloudMusicApi",
            url: "/api/netease",
          },
        ],
      });
      return;
    }

    if (pathname === "/api/netease" || pathname.startsWith("/api/netease/")) {
      await handleNeteaseRoute(pathname, query, body, request, response);
      return;
    }

    if (pathname === "/music/proxy") {
      handleMusicProxy(request, response, query);
      return;
    }

    sendJson(request, response, 404, { error: "API not found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(DEFAULT_PORT, DEFAULT_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });

  console.log(`[embedded-api] listening on http://${DEFAULT_HOST}:${DEFAULT_PORT}/api`);
  notifyEmbeddedApiReady();
  return server;
};

void startEmbeddedApiServer().catch((error) => {
  console.error("[embedded-api] startEmbeddedApiServer failed", error);
});
