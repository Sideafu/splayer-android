import { isElectron } from "@/utils/env";
import { EMBEDDED_API_ORIGIN } from "@/utils/embeddedApi";
import { defaultAMLLDbServer, songLevelData } from "@/utils/meta";
import { SongUnlockServer } from "@/core/player/SongManager";
import { useSettingStore } from "@/stores";
import request from "@/utils/request";

// 获取歌曲详情
export const songDetail = (ids: number | number[]) => {
  return request({
    url: "/song/detail",
    method: "post",
    params: { timestamp: Date.now() },
    data: { ids: Array.isArray(ids) ? ids.join(",") : ids.toString() },
  });
};

/**
 * 歌曲音质详情
 * @param id 歌曲 id
 */
export const songQuality = (id: number) => {
  return request({
    url: "/song/music/detail",
    params: { id },
  });
};

// 获取歌曲 URL
export const songUrl = (
  id: number,
  level:
    | "standard"
    | "higher"
    | "exhigh"
    | "lossless"
    | "hires"
    | "jyeffect"
    | "sky"
    | "dolby"
    | "jymaster" = "exhigh",
) => {
  // 杜比全景声使用旧版接口，并传入特殊参数
  if (level === "dolby") {
    return request({
      url: "/song/url",
      params: {
        id,
        br: 999000,
        immerseType: "c51",
        timestamp: Date.now(),
      },
    });
  }

  return request({
    url: "/song/url/v1",
    params: {
      id,
      level,
      timestamp: Date.now(),
    },
  });
};

/** 解锁地址复用时长 */
const UNLOCK_REUSE_TTL = 30_000;
/** 本地代理地址 */
const UNLOCK_PROXY_ORIGIN = EMBEDDED_API_ORIGIN;

type UnlockUrlResult = { code: number; url?: string };

const unlockRequestCache = new Map<
  number,
  { promise: Promise<UnlockUrlResult>; expireAt: number }
>();

/** 从返回值里取地址 */
const readUnlockUrl = (value: unknown): string | undefined => {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    const url = (value as { url?: unknown }).url;
    if (typeof url === "string" && url) return url;
  }
  return undefined;
};

/** 音频以 anonymous 模式加载，统一走本地代理规避 CORS */
const wrapUnlockUrl = (url: string) => {
  // 服务端用 searchParams 自动解码，这里必须编码，否则 & 会截断参数
  return `${UNLOCK_PROXY_ORIGIN}/music/proxy?url=${encodeURIComponent(url)}`;
};

// 获取解锁歌曲 URL
export const unlockSongUrl = (
  id: number,
  keyword: string,
  server: SongUnlockServer,
  songName?: string,
  artist?: string,
) => {
  if (isElectron) {
    const params = server === SongUnlockServer.NETEASE ? { id } : { keyword, songName, artist };
    return request({
      baseURL: "/api/unblock",
      url: `/${server}`,
      params: { ...params, noCookie: true },
    });
  }

  // 同曲 30 秒内复用同一请求，避免重复匹配
  const now = Date.now();
  const cachedRequest = unlockRequestCache.get(id);
  if (cachedRequest && cachedRequest.expireAt > now) return cachedRequest.promise;

  const promise = request({
    baseURL: "/api/netease",
    url: "/song/url/match",
    params: { id, noCookie: true },
    // 解灰会并发打多个三方源，禁止重试放大请求量
    "axios-retry": { retries: 0 },
  })
    .then((res) => {
      const rawUrl = readUnlockUrl(res?.proxyUrl) || readUnlockUrl(res?.data);
      return rawUrl ? { code: 200, url: wrapUnlockUrl(rawUrl) } : { code: 503, url: undefined };
    })
    // match 报错时也要进入回退
    .catch((error) => {
      console.warn("解灰 match 失败", error);
      return { code: 503, url: undefined } as UnlockUrlResult;
    })
    // 内置源不稳定时回退官方接口解灰
    .then(async (result: UnlockUrlResult) => {
      if (result.url) return result;
      try {
        const fallback = await request({
          baseURL: "/api/netease",
          url: "/song/url/v1",
          params: { id, level: "exhigh", unblock: "true", noCookie: true },
          "axios-retry": { retries: 0 },
        });
        const item = Array.isArray(fallback?.data) ? fallback.data[0] : fallback?.data;
        const rawUrl = readUnlockUrl(item);
        if (rawUrl) return { code: 200, url: wrapUnlockUrl(rawUrl) };
      } catch (error) {
        console.warn("解灰回退失败", error);
      }
      return result;
    });

  const entry = { promise, expireAt: now + UNLOCK_REUSE_TTL };
  unlockRequestCache.set(id, entry);
  // 失败结果不缓存，避免 30 秒内无法重试
  void promise
    .then((result) => {
      if (result.code !== 200 && unlockRequestCache.get(id) === entry) {
        unlockRequestCache.delete(id);
      }
    })
    .catch(() => {});
  window.setTimeout(() => {
    if (unlockRequestCache.get(id) === entry) unlockRequestCache.delete(id);
  }, UNLOCK_REUSE_TTL);

  return promise;
};

// 获取歌曲歌词
export const songLyric = (id: number) => {
  return request({
    url: "/lyric/new",
    params: {
      id,
    },
  });
};

/**
 * 获取歌曲 TTML 歌词
 * @param id 音乐 id
 * @returns TTML 格式歌词
 */
export const songLyricTTML = async (id: number) => {
  if (isElectron) {
    return request({ url: "/lyric/ttml", params: { id, noCookie: true } });
  } else {
    const settingStore = useSettingStore();
    const server = settingStore.amllDbServer || defaultAMLLDbServer;
    const url = server.replace("%s", String(id));
    try {
      const response = await fetch(url);
      if (response === null || response.status !== 200) {
        return null;
      }
      const data = await response.text();
      return data;
    } catch {
      return null;
    }
  }
};

/**
 * 获取歌曲下载链接
 * @param id 音乐 id
 * @param level 播放音质等级, 分为 standard => 标准,higher => 较高, exhigh=>极高, lossless=>无损, hires=>Hi-Res, jyeffect => 高清环绕声, sky => 沉浸环绕声, `dolby` => `杜比全景声`, jymaster => 超清母带
 * @returns
 */
export const songDownloadUrl = (id: number, level: keyof typeof songLevelData = "h") => {
  // 获取对应音质
  const levelName = songLevelData[level].level;
  return request({
    url: "/song/download/url/v1",
    params: { id, level: levelName, timestamp: Date.now() },
  });
};

// 喜欢歌曲
export const likeSong = (id: number, like: boolean = true) => {
  return request({
    url: "/like",
    params: { id, like, timestamp: Date.now() },
  });
};

/**
 * 本地歌曲文件匹配
 * @param {string} title - 文件的标题信息，是文件属性里的标题属性，并非文件名
 * @param {string} album - 文件的专辑信息
 * @param {string} artist - 文件的艺术家信息
 * @param {number} duration - 文件的时长，单位为秒
 * @param {string} md5 - 文件的 md5
 */

export const matchSong = (
  title: string,
  artist: string,
  album: string,
  duration: number,
  md5: string,
) => {
  return request({
    url: "/search/match",
    params: { title, artist, album, duration, md5 },
  });
};

/**
 * 歌曲动态封面
 * @param {number} id - 歌曲 id
 */
export const songDynamicCover = (id: number) => {
  return request({
    url: "/song/dynamic/cover",
    params: { id },
  });
};

/**
 * 副歌时间
 * @param {number} id - 歌曲 id
 */
export const songChorus = (id: number) => {
  return request({
    url: "/song/chorus",
    params: { id },
  });
};

/**
 * 歌曲百科 - 简要信息
 * @param {number} id - 歌曲 id
 */
export const songWikiSummary = (id: number) => {
  return request({
    url: "/song/wiki/summary",
    params: { id },
  });
};

/**
 * 乐谱列表
 * @description 通过歌曲 id 获取该歌曲下的乐谱列表
 */
export const songSheetList = (id: number) => {
  return request({
    url: "/sheet/list",
    params: { id },
  });
};

/**
 * 乐谱内容预览
 * @description 通过乐谱 id 获取乐谱的完整内容
 */
export const songSheetPreview = (id: number) => {
  return request({
    url: "/sheet/preview",
    params: { id },
  });
};

/**
 * 回忆坐标信息
 * @description 获取当前歌曲的回忆坐标信息（同手机 APP 百科页的回忆坐标功能）
 * @param id 歌曲 ID
 */
export const songFirstListenInfo = (id: number) => {
  return request({
    url: "/music/first/listen/info",
    params: { id },
  });
};
