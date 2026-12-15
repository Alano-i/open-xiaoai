/** PodSuite 播客 API 客户端，所有网络访问集中在此处便于替换和测试。 */
import type { Episode, Podcast, Progress } from "./types.js";

export interface PodcastApiConfig {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
}

export class PodcastApiClient {
  constructor(private config: PodcastApiConfig) {}

  updateConfig(config: PodcastApiConfig) { this.config = config; }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    if (!this.config.baseUrl.trim()) {
      throw new Error("未配置 PodSuite 地址，请先在 MiGPT 管理页面保存配置");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 10000);
    try {
      const headers = new Headers(init?.headers);
      headers.set("Accept", "application/json");
      if (this.config.token) headers.set("Authorization", `Bearer ${this.config.token}`);
      const response = await fetch(`${this.config.baseUrl.replace(/\/$/, "")}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      const payload = (await response.json()) as { data?: T; message?: string };
      if (!response.ok || payload.data === undefined) {
        const error = new Error(payload.message || `PodSuite 请求失败（${response.status}）`) as Error & { status?: number };
        error.status = response.status;
        throw error;
      }
      return payload.data;
    } finally {
      clearTimeout(timer);
    }
  }

  searchPodcasts(query: string) {
    return this.request<Podcast[]>(`/api/integrations/migpt/v1/podcasts?q=${encodeURIComponent(query)}`);
  }

  async resolveEpisodes(query: string, season?: number, episode?: number): Promise<Episode[]> {
    const params = new URLSearchParams({ q: query });
    params.set("all", "true");
    if (season) params.set("season", String(season));
    if (episode) params.set("episode", String(episode));
    let result = await this.request<Episode | Episode[]>(`/api/integrations/migpt/v1/episodes/search?${params}`);
    // 兼容尚未升级的 PodSuite（旧接口只返回单个对象）。
    let matches = Array.isArray(result) ? result : [result];
    if (!matches.length && season && episode && episode < 100) {
      // 部分 RSS 将每季编号写成全局编号（第 5 季第 3 集记录为 503），
      // 而语音习惯使用季内编号。精确查询无结果时自动尝试全局编号。
      // 该 RSS 第一季有 200 集，第二季起采用 201/301/501… 的全局编号。
      const fallbackEpisode = season === 1 ? episode : season * 100 + episode;
      if (fallbackEpisode !== episode) {
        const fallback = new URLSearchParams({ q: query, season: String(season), episode: String(fallbackEpisode), all: "true" });
        result = await this.request<Episode | Episode[]>(`/api/integrations/migpt/v1/episodes/search?${fallback}`);
        matches = Array.isArray(result) ? result : [result];
        if (matches.length) matches = matches.map((item) => ({ ...item, episode }));
      }
    }
    return matches;
  }

  async resolveEpisode(query: string, season?: number, episode?: number) {
    const params = new URLSearchParams({ q: query });
    if (season) params.set("season", String(season));
    if (episode) params.set("episode", String(episode));
    let result = await this.request<Episode | []>(`/api/integrations/migpt/v1/episodes/search?${params}`);
    if (Array.isArray(result) && !result.length && season && episode && episode < 100) {
      const fallbackEpisode = season === 1 ? episode : season * 100 + episode;
      if (fallbackEpisode !== episode) {
        const fallback = new URLSearchParams({ q: query, season: String(season), episode: String(fallbackEpisode) });
        result = await this.request<Episode | []>(`/api/integrations/migpt/v1/episodes/search?${fallback}`);
        if (!Array.isArray(result)) return { ...result, episode };
      }
    }
    return result;
  }

  /** 管理页“点播节目”书架浏览与联想：名称、拼音首字母、全拼、作者/主播。 */
  suggestPodcasts(query: string, options?: { browse?: boolean; limit?: number }) {
    const params = new URLSearchParams({ q: query });
    if (options?.browse) params.set("browse", "true");
    if (options?.limit) params.set("limit", String(options.limit));
    return this.request<Array<Record<string, unknown>>>(`/api/integrations/migpt/v1/podcasts/suggest?${params}`);
  }

  /** 管理页“待播清单”：当前节目之后的若干集。 */
  getUpcoming(episodeId: string, limit = 50) {
    return this.request<Array<Record<string, unknown>>>(`/api/integrations/migpt/v1/episodes/${encodeURIComponent(episodeId)}/upcoming?limit=${limit}`);
  }

  /** 管理页“已播清单”：跨播客的真实已播记录（按最近收听倒序，排除当前单集）。 */
  getPlayed(episodeId: string, limit = 50) {
    return this.request<Array<Record<string, unknown>>>(`/api/integrations/migpt/v1/episodes/${encodeURIComponent(episodeId)}/played?limit=${limit}`);
  }

  getEpisode(episodeId: string) {
    return this.request<Episode>(`/api/integrations/migpt/v1/episodes/${encodeURIComponent(episodeId)}`);
  }

  /** 获取同一播客源内的上一集或下一集；已到边界时返回 null，绝不跨书匹配。 */
  getAdjacent(episodeId: string, direction: "next" | "previous"): Promise<Episode | null> {
    return this.request<Episode | null>(`/api/integrations/migpt/v1/playback/${encodeURIComponent(episodeId)}/${direction}`);
  }

  /** 在指定 podcast_id 版本内解析单集（同源内解析，避免同名播客串书）；404 返回 undefined，网络/5xx 故障照常抛出。 */
  async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number): Promise<Episode | undefined> {
    const query = (targetEpisode?: number) => {
      const params = new URLSearchParams({ podcast_id: podcastId });
      if (season) params.set("season", String(season));
      if (targetEpisode) params.set("episode", String(targetEpisode));
      return this.request<Episode>(`/api/integrations/migpt/v1/episodes/resolve?${params}`);
    };
    try {
      return await query(episode);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status !== 404) throw error;
      if (season && episode && episode < 100) {
        // 与 resolveEpisode 保持一致：兼容 RSS 用全局编号（如第 5 季第 3 集记为 503）的情况。
        const fallbackEpisode = season === 1 ? episode : season * 100 + episode;
        if (fallbackEpisode !== episode) {
          try {
            const fallback = await query(fallbackEpisode);
            return { ...fallback, episode };
          } catch (fallbackError) {
            if ((fallbackError as { status?: number })?.status === 404) return undefined;
            throw fallbackError;
          }
        }
      }
      return undefined;
    }
  }

  getCurrentProgress() {
    return this.request<Progress | null>("/api/integrations/migpt/v1/playback/current");
  }

  getHistory() {
    return this.request<Progress[]>("/api/integrations/migpt/v1/playback/history");
  }

  saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
    return this.request<Progress>(`/api/integrations/migpt/v1/playback/${encodeURIComponent(episodeId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(progress),
    });
  }

  complete(episodeId: string, deviceId = "") {
    return this.request<Progress>(`/api/integrations/migpt/v1/playback/${encodeURIComponent(episodeId)}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ position_ms: 0, device_id: deviceId }),
    });
  }
}
