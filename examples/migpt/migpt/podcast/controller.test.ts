/** 播客控制器在 OH2P 音乐上下文下的断点续播回归测试。 */
import assert from "node:assert/strict";
import test from "node:test";
import { PodcastApiClient } from "./api-client.js";
import { PodcastController, type PodcastSpeaker } from "./controller.js";
import type { Episode, Progress } from "./types.js";

test("只说集数保留全局查询，并在播放器空闲时重新加载断点", async () => {
  const episode: Episode = {
    episode_id: "episode-4",
    podcast_id: "podcast-1",
    podcast_title: "示例播客",
    title: "第4集",
    season: 1,
    episode: 4,
    audio_url: "https://example.com/episode-4.mp3",
    duration_ms: 120_000,
    progress: {
      episode_id: "episode-4",
      position_ms: 60_000,
      duration_ms: 120_000,
      status: "paused",
    },
  };
  const resolved: Array<[string, number | undefined, number | undefined]> = [];
  const saved: Progress[] = [];
  const api = {
    async resolveEpisode(query: string, season?: number, number?: number) {
      resolved.push([query, season, number]);
      return episode;
    },
    async getHistory() { return []; },
    async getCurrentProgress() { return episode.progress; },
    async getEpisode() { return episode; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result = { episode_id: episodeId, ...progress };
      saved.push(result);
      episode.progress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const playCalls: Array<Record<string, unknown>> = [];
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      playCalls.push(options);
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { position: 65_000, duration: 120_000 }; },
    async seek(positionMs) { seeks.push(positionMs); return true; },
  };
  const controller = new PodcastController(api, speaker);

  await controller.handle("播放播客示例播客第4集");
  assert.deepEqual(resolved[0], ["示例播客", undefined, 4]);
  assert.deepEqual(playCalls.at(-1), {
    url: episode.audio_url,
    audioId: episode.episode_id,
    durationMs: episode.duration_ms,
  });
  assert.match(String(playCalls[0]?.text), /继续播放.*第1季第4集/);
  assert.deepEqual(seeks, [60_000]);

  await controller.handle("暂停播客");
  assert.equal(saved.at(-1)?.position_ms, 65_000);
  assert.equal(saved.at(-1)?.status, "paused");

  status = "idle";
  await controller.handle("继续播放");
  assert.equal(playCalls.filter((call) => call.url).length, 2);
  assert.deepEqual(seeks, [60_000, 65_000]);
});

test("切换到下一集前立即保存上一集的位置", async () => {
  const first: Episode = {
    episode_id: "episode-a",
    podcast_id: "podcast-switch",
    podcast_title: "切换测试",
    title: "第1集",
    season: 1,
    episode: 1,
    audio_url: "https://example.com/a.mp3",
    duration_ms: 120_000,
    next_episode_id: "episode-b",
  };
  const second: Episode = {
    ...first,
    episode_id: "episode-b",
    title: "第2集",
    episode: 2,
    audio_url: "https://example.com/b.mp3",
    previous_episode_id: "episode-a",
    next_episode_id: undefined,
  };
  const saved: Progress[] = [];
  const api = {
    async resolveEpisode(_query: string, _season?: number, episode?: number) {
      return episode === 2 ? second : first;
    },
    async getHistory() { return []; },
    async getEpisode(id: string) { return id === second.episode_id ? second : first; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result = { episode_id: episodeId, ...progress };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) { if (options.url) status = "playing"; return true; },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { position: 42_000, duration: 120_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.handle("播放播客切换测试第1集");
  await controller.handle("播放下一集");

  assert.equal(saved.some((entry) => entry.episode_id === first.episode_id && entry.status === "paused"), true);
  assert.equal(controller.current?.episode_id, second.episode_id);
});

test("省略播客名时沿用当前节目并切换到指定集", async () => {
  const first: Episode = {
    episode_id: "context-1",
    podcast_id: "context-podcast",
    podcast_title: "上下文播客",
    title: "第1集",
    season: 1,
    episode: 1,
    audio_url: "https://example.com/context-1.mp3",
  };
  const second: Episode = {
    ...first,
    episode_id: "context-2",
    title: "第2集",
    episode: 2,
    audio_url: "https://example.com/context-2.mp3",
  };
  const resolved: Array<[string, number | undefined, number | undefined]> = [];
  const api = {
    async resolveEpisode(query: string, season?: number, episode?: number) {
      resolved.push([query, season, episode]);
      return episode === 2 ? second : first;
    },
    async getHistory() { return []; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;
  let loadedAudioId = "";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) { if (options.audioId) loadedAudioId = options.audioId; return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { audio_id: loadedAudioId, position: 0 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.handle("播放播客上下文播客第1季第1集");
  await controller.handle("播放第2集");

  assert.deepEqual(resolved.at(-1), ["上下文播客", 1, 2]);
  assert.equal(controller.current?.episode_id, second.episode_id);
});

test("PodSuite 暂时不可用时返回可理解的语音提示", async () => {
  const api = {
    async resolveEpisode() { throw new Error("connection refused"); },
  } as unknown as PodcastApiClient;
  const spoken: string[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) { if (options.text) spoken.push(options.text); return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "idle"; },
    async getPlaybackContext() { return {}; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  const originalError = console.error;
  console.error = () => {};
  let result;
  try {
    result = await controller.handle("播放播客离线测试第1季第1集");
  } finally {
    console.error = originalError;
  }

  assert.equal(result.handled, true);
  assert.match(result.text || "", /暂时不可用/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(spoken.at(-1) || "", /暂时不可用/);
});

test("唯一的全局集号直接播放，重号时追问季数", async () => {
  const makeEpisode = (season: number): Episode => ({
    episode_id: `duplicate-${season}`,
    podcast_id: "duplicate-podcast",
    podcast_title: "重号节目",
    title: `第${season}季第503集`,
    season,
    episode: 503,
    audio_url: `https://example.com/${season}.mp3`,
  });
  const matches = [makeEpisode(1), makeEpisode(5)];
  const resolved: Array<[number | undefined, number | undefined]> = [];
  const api = {
    async resolveEpisodes(_query: string, season?: number, episode?: number) {
      resolved.push([season, episode]);
      return season ? matches.filter((item) => item.season === season) : matches;
    },
    async resolveEpisode(_query: string, season?: number, episode?: number) {
      resolved.push([season, episode]);
      return season ? matches.find((item) => item.season === season) || [] : matches[0];
    },
    async saveProgress() { return undefined; },
  } as unknown as PodcastApiClient;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return {}; },
    async seek() { return true; },
  };
  const controller = new PodcastController(api, speaker);
  const first = await controller.handle("播放播客重号节目第503集");
  assert.match(first.text || "", /多个第503集/);
  const second = await controller.handle("第5季");
  assert.equal(second.handled, true);
  assert.equal(controller.current?.season, 5);
  assert.deepEqual(resolved.slice(-2), [[undefined, 503], [5, 503]]);
});

test("网页拖动进度条跳转后保存断点", async () => {
  const episode: Episode = {
    episode_id: "episode-1",
    podcast_id: "podcast-1",
    podcast_title: "示例播客",
    title: "第1集",
    season: 1,
    episode: 1,
    audio_url: "https://example.com/episode-1.mp3",
    duration_ms: 120_000,
    progress: null,
  };
  const saved: Progress[] = [];
  const api = {
    async resolveEpisode() { return episode; },
    async getCurrentProgress() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result = { episode_id: episodeId, ...progress };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;
  let position = 0;
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { position, duration: 120_000 }; },
    async seek(positionMs) { seeks.push(positionMs); position = positionMs; return true; },
  };
  const controller = new PodcastController(api, speaker);

  await controller.handle("播放播客示例播客第1集");
  assert.deepEqual(await controller.seek(90_400.6), { success: true });
  assert.equal(seeks.at(-1), 90_401);
  assert.equal(saved.at(-1)?.position_ms, 90_401);
  assert.equal(saved.at(-1)?.status, "playing");

  assert.deepEqual(await controller.seek(-10), { success: true });
  assert.equal(seeks.at(-1), 0);
});

test("待播清单按节目 ID 精确播放", async () => {
  const episode: Episode = {
    episode_id: "episode-9",
    podcast_id: "podcast-2",
    podcast_title: "斗罗大陆2",
    title: "第9集",
    season: 1,
    episode: 9,
    audio_url: "https://example.com/episode-9.mp3",
    duration_ms: 60_000,
    progress: null,
  };
  const requested: string[] = [];
  const api = {
    async getEpisode(id: string) {
      requested.push(id);
      if (id !== episode.episode_id) throw new Error("not found");
      return episode;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) { return { episode_id: episodeId, ...progress }; },
  } as unknown as PodcastApiClient;
  const playCalls: Array<Record<string, unknown>> = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) { playCalls.push(options); return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return {}; },
    async seek() { return true; },
  };
  const controller = new PodcastController(api, speaker);

  assert.equal((await controller.playEpisode("episode-9")).handled, true);
  assert.equal(controller.current?.episode_id, "episode-9");
  assert.equal(playCalls.at(-1)?.url, episode.audio_url);

  const missing = await controller.playEpisode("missing");
  assert.match(String(missing.text), /没有找到这一集/);
  assert.equal(missing.failed, true);
  assert.deepEqual(requested, ["episode-9", "missing"]);
});


test("同名播客自然播完自动连播时按同源 next_episode_id 续播，不串到另一本同名书", async () => {
  const bookA977: Episode = {
    episode_id: "lingjing-a-977",
    podcast_id: "podcast-lingjing-a",
    podcast_title: "灵境行者",
    title: "第977集（主播A）",
    season: 9,
    episode: 977,
    audio_url: "https://example.com/a-977.mp3",
    duration_ms: 1_000,
  };
  const bookB976: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集（主播B）",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
    duration_ms: 1_000,
    next_episode_id: "lingjing-b-977",
  };
  const bookB977: Episode = {
    episode_id: "lingjing-b-977",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第977集（主播B）",
    season: 9,
    episode: 977,
    audio_url: "https://example.com/b-977.mp3",
    duration_ms: 1_000,
    previous_episode_id: "lingjing-b-976",
  };

  let resolveEpisodeCalls = 0;
  const api = {
    async resolveEpisode() {
      resolveEpisodeCalls += 1;
      // 按书名搜索总是误命中排在第一位的主播A版本
      return bookA977;
    },
    async getEpisode(id: string) {
      if (id === bookB976.episode_id) return bookB976;
      if (id === bookB977.episode_id) return bookB977;
      throw new Error(`unexpected episode ${id}`);
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
    async complete(episodeId: string) {
      return { episode_id: episodeId, position_ms: 1_000, duration_ms: 1_000, status: "completed" } satisfies Progress;
    },
  } as unknown as PodcastApiClient;

  let startedAt = 0;
  let currentAudioId = "";
  let status: "playing" | "paused" | "idle" = "idle";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        startedAt = Date.now();
        currentAudioId = String(options.audioId || "");
        status = "playing";
      }
      return true;
    },
    async setPlaying() { return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      return { audio_id: currentAudioId, position: Math.min(Date.now() - startedAt, 1_000), duration: 1_000 };
    },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(bookB976.episode_id);
  await new Promise((resolve) => setTimeout(resolve, 1_150));

  assert.equal(controller.current?.episode_id, bookB977.episode_id);
  assert.equal(controller.current?.podcast_id, "podcast-lingjing-b");
  assert.equal(resolveEpisodeCalls, 0);
});

test("当前版本已是最后一集时自然播完停止播放，即使另一本同名书有下一集也不跨书续播", async () => {
  const bookA977: Episode = {
    episode_id: "lingjing-a-977",
    podcast_id: "podcast-lingjing-a",
    podcast_title: "灵境行者",
    title: "第977集（主播A）",
    season: 9,
    episode: 977,
    audio_url: "https://example.com/a-977.mp3",
    duration_ms: 1_000,
  };
  const bookB976: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集（主播B）",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
    duration_ms: 1_000,
    next_episode_id: null,
  };

  let resolveEpisodeCalls = 0;
  let completed = false;
  let stopped = false;
  const adjacentCalls: Array<[string, string]> = [];
  const api = {
    async resolveEpisode() {
      resolveEpisodeCalls += 1;
      return bookA977;
    },
    async getEpisode(id: string) {
      if (id === bookB976.episode_id) return bookB976;
      throw new Error(`unexpected episode ${id}`);
    },
    async getAdjacent(id: string, direction: "next" | "previous") {
      adjacentCalls.push([id, direction]);
      return null;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
    async complete(episodeId: string) {
      completed = true;
      return { episode_id: episodeId, position_ms: 1_000, duration_ms: 1_000, status: "completed" } satisfies Progress;
    },
  } as unknown as PodcastApiClient;

  let startedAt = 0;
  let status: "playing" | "paused" | "idle" = "idle";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        startedAt = Date.now();
        status = "playing";
      }
      return true;
    },
    async setPlaying() { return true; },
    async stop() { stopped = true; status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      return { audio_id: bookB976.episode_id, position: Math.min(Date.now() - startedAt, 1_000), duration: 1_000 };
    },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(bookB976.episode_id);
  await new Promise((resolve) => setTimeout(resolve, 1_150));

  assert.equal(completed, true);
  assert.equal(stopped, true);
  assert.equal(controller.current?.episode_id, bookB976.episode_id);
  assert.deepEqual(adjacentCalls, [[bookB976.episode_id, "next"]]);
  assert.equal(resolveEpisodeCalls, 0);
});

test("手动上一集/下一集在同名多版本与跨季边界始终留在当前版本", async () => {
  const s9Last: Episode = {
    episode_id: "lingjing-b-s9-last",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第9季末集",
    season: 9,
    episode: 999,
    audio_url: "https://example.com/b-999.mp3",
    duration_ms: 60_000,
    next_episode_id: "lingjing-b-s10-first",
  };
  const s10First: Episode = {
    episode_id: "lingjing-b-s10-first",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第10季首集",
    season: 10,
    episode: 1000,
    audio_url: "https://example.com/b-1000.mp3",
    duration_ms: 60_000,
    previous_episode_id: "lingjing-b-s9-last",
    next_episode_id: null,
  };

  let resolveEpisodeCalls = 0;
  const api = {
    async resolveEpisode() {
      resolveEpisodeCalls += 1;
      throw new Error("should not search by title");
    },
    async getEpisode(id: string) {
      if (id === s9Last.episode_id) return s9Last;
      if (id === s10First.episode_id) return s10First;
      throw new Error(`unexpected ${id}`);
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { position: 10_000, duration: 60_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(s9Last.episode_id);
  await controller.handle("播放下一集");
  assert.equal(controller.current?.episode_id, s10First.episode_id);
  assert.equal(controller.current?.season, 10);

  const atEnd = await controller.handle("播放下一集");
  assert.equal(atEnd.failed, true);
  assert.match(atEnd.text || "", /已经是最后一集/);

  await controller.handle("播放上一集");
  assert.equal(controller.current?.episode_id, s9Last.episode_id);
  assert.equal(controller.current?.season, 9);
  assert.equal(resolveEpisodeCalls, 0);
});

test("音箱空闲续播与从头播放均按当前 episode_id 留在当前版本并保留断点", async () => {
  const bookB: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集（主播B）",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
    duration_ms: 120_000,
    progress: {
      episode_id: "lingjing-b-976",
      position_ms: 48_000,
      duration_ms: 120_000,
      status: "paused",
    },
  };

  let resolveEpisodeCalls = 0;
  const api = {
    async resolveEpisode() {
      resolveEpisodeCalls += 1;
      throw new Error("should not search by title");
    },
    async getEpisode(id: string) {
      if (id === bookB.episode_id) return { ...bookB };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result = { episode_id: episodeId, ...progress };
      bookB.progress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const playUrls: string[] = [];
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playUrls.push(options.url);
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: bookB.episode_id, position: 48_000, duration: 120_000 }; },
    async seek(positionMs) { seeks.push(positionMs); return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(bookB.episode_id);
  status = "idle";

  await controller.handle("继续播放");
  assert.equal(controller.current?.episode_id, bookB.episode_id);
  assert.equal(seeks.at(-1), 48_000);

  await controller.handle("从头播放播客");
  assert.equal(controller.current?.episode_id, bookB.episode_id);
  assert.equal(playUrls.length, 3);
  assert.equal(playUrls.every((url) => url === bookB.audio_url), true);
  assert.equal(resolveEpisodeCalls, 0);
});

test("播放第二版同名书时省略书名选集通过 resolvePodcastEpisode 留在当前版本", async () => {
  const bookB976: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集（主播B）",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
  };
  const bookB975: Episode = {
    episode_id: "lingjing-b-975",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第975集（主播B）",
    season: 9,
    episode: 975,
    audio_url: "https://example.com/b-975.mp3",
  };

  const resolvedByPodcast: Array<[string, number | undefined, number | undefined]> = [];
  let resolveEpisodeCalls = 0;
  const api = {
    async resolveEpisode() {
      resolveEpisodeCalls += 1;
      throw new Error("should not search by title");
    },
    async getEpisode(id: string) {
      if (id === bookB976.episode_id) return bookB976;
      throw new Error(`unexpected ${id}`);
    },
    async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
      resolvedByPodcast.push([podcastId, season, episode]);
      return bookB975;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { audio_id: bookB976.episode_id, position: 0 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(bookB976.episode_id);
  await controller.handle("播放第975集");

  assert.deepEqual(resolvedByPodcast, [["podcast-lingjing-b", undefined, 975]]);
  assert.equal(controller.current?.episode_id, bookB975.episode_id);
  assert.equal(resolveEpisodeCalls, 0);
});

test("跨书同名重号直接播放排首位版本；同书多季重号仍追问季数并锁定 podcast_id", async () => {
  const bookB977: Episode = {
    episode_id: "lingjing-b-977",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第977集（主播B）",
    season: 9,
    episode: 977,
    audio_url: "https://example.com/b-977.mp3",
  };
  const bookA977: Episode = {
    episode_id: "lingjing-a-977",
    podcast_id: "podcast-lingjing-a",
    podcast_title: "灵境行者",
    title: "第977集（主播A）",
    season: 9,
    episode: 977,
    audio_url: "https://example.com/a-977.mp3",
  };
  const sameBookS1: Episode = {
    episode_id: "multi-s1-503",
    podcast_id: "podcast-multi-season",
    podcast_title: "多季播客",
    title: "第1季第503集",
    season: 1,
    episode: 503,
    audio_url: "https://example.com/multi-s1-503.mp3",
  };
  const sameBookS5: Episode = {
    episode_id: "multi-s5-503",
    podcast_id: "podcast-multi-season",
    podcast_title: "多季播客",
    title: "第5季第503集",
    season: 5,
    episode: 503,
    audio_url: "https://example.com/multi-s5-503.mp3",
  };

  const resolvedByPodcast: Array<[string, number | undefined, number | undefined]> = [];
  const api = {
    async resolveEpisodes(query: string) {
      if (query === "灵境行者") return [bookB977, bookA977];
      if (query === "多季播客") return [sameBookS1, sameBookS5];
      return [];
    },
    async resolveEpisode() {
      throw new Error("should not fallback to title search");
    },
    async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
      resolvedByPodcast.push([podcastId, season, episode]);
      if (podcastId === "podcast-multi-season" && season === 5 && episode === 503) return sameBookS5;
      return undefined;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return {}; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);

  // 两本不同 podcast_id 的同名书都有第 977 集：直接播放排第一的版本，不追问季数
  const crossBook = await controller.handle("播放播客灵境行者第977集");
  assert.equal(crossBook.handled, true);
  assert.equal(controller.current?.episode_id, bookB977.episode_id);

  // 同一 podcast_id 内多季都有第 503 集：追问季数，并在回答后锁定该 podcast_id 解析
  const askSeason = await controller.handle("播放播客多季播客第503集");
  assert.match(askSeason.text || "", /多个第503集/);
  const answered = await controller.handle("第5季");
  assert.equal(answered.handled, true);
  assert.equal(controller.current?.episode_id, sameBookS5.episode_id);
  assert.deepEqual(resolvedByPodcast, [["podcast-multi-season", 5, 503]]);
});


test("resolvePodcastEpisode 区分 404 未找到与网络/5xx 故障，控制器给出对应提示", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  let mode: "404" | "404-fallback" | "500" = "404";
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    if (mode === "404") {
      return new Response(JSON.stringify({ message: "未找到该集" }), { status: 404 });
    }
    if (mode === "404-fallback") {
      if (url.includes("episode=503")) {
        return new Response(JSON.stringify({
          data: {
            episode_id: "ep-503",
            podcast_id: "pod-1",
            podcast_title: "测试书",
            title: "第503集",
            season: 5,
            episode: 503,
            audio_url: "https://example.com/503.mp3",
          },
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: "not found" }), { status: 404 });
    }
    return new Response(JSON.stringify({ message: "internal error" }), { status: 500 });
  }) as typeof fetch;

  try {
    const client = new PodcastApiClient({ baseUrl: "http://podsuite.local" });
    // 404（含全局集号回退均 404）返回 undefined
    assert.equal(await client.resolvePodcastEpisode("pod-1", 5, 3), undefined);
    assert.equal(requestedUrls.some((u) => u.includes("episode=503")), true);

    // 404 后全局集号回退命中时，保留季内集号
    mode = "404-fallback";
    const fallbackHit = await client.resolvePodcastEpisode("pod-1", 5, 3);
    assert.equal(fallbackHit?.episode_id, "ep-503");
    assert.equal(fallbackHit?.episode, 3);

    // 500 故障继续抛出异常（不吞成 undefined）
    mode = "500";
    await assert.rejects(
      () => client.resolvePodcastEpisode("pod-1", 5, 3),
      (err: unknown) => (err as { status?: number })?.status === 500,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 验证控制器：省略书名选集遇到 undefined 提示“没有找到”，遇到网络/5xx 提示“暂时不可用”
  const currentEpisode: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
  };
  let resolveBehavior: "not-found" | "network-error" = "not-found";
  const api = {
    async getEpisode() { return currentEpisode; },
    async resolvePodcastEpisode() {
      if (resolveBehavior === "network-error") throw new Error("PodSuite 502");
      return undefined;
    },
    async resolveEpisodes() {
      return [
        { ...currentEpisode, episode_id: "m-s1", podcast_id: "pod-multi", season: 1, episode: 503 },
        { ...currentEpisode, episode_id: "m-s5", podcast_id: "pod-multi", season: 5, episode: 503 },
      ];
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { audio_id: currentEpisode.episode_id, position: 0 }; },
    async seek() { return true; },
  };
  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(currentEpisode.episode_id);

  const notFound = await controller.handle("播放第9999集");
  assert.match(notFound.text || "", /没有找到这个播客/);

  const originalError = console.error;
  console.error = () => {};
  try {
    resolveBehavior = "network-error";
    const outage = await controller.handle("播放第9999集");
    assert.match(outage.text || "", /暂时不可用/);

    // handlePending 锁定 podcast_id 后遇到网络故障同样提示“暂时不可用”
    await controller.handle("播放播客多季播客第503集");
    const pendingOutage = await controller.handle("第5季");
    assert.match(pendingOutage.text || "", /暂时不可用/);
  } finally {
    console.error = originalError;
  }
});

test("无“播客”字样的泛化点播不强传第1季，命中后按 podcast_id 续播当前进度", async () => {
  const highSeasonFirst: Episode = {
    episode_id: "lingjing-b-901",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第901集",
    season: 9,
    episode: 901,
    audio_url: "https://example.com/b-901.mp3",
  };
  const resumedEpisode: Episode = {
    episode_id: "lingjing-b-976",
    podcast_id: "podcast-lingjing-b",
    podcast_title: "灵境行者",
    title: "第976集",
    season: 9,
    episode: 976,
    audio_url: "https://example.com/b-976.mp3",
    duration_ms: 120_000,
    progress: {
      episode_id: "lingjing-b-976",
      position_ms: 30_000,
      duration_ms: 120_000,
      status: "paused",
    },
  };

  const resolveEpisodeCalls: Array<[string, number | undefined, number | undefined]> = [];
  const resolvePodcastCalls: Array<[string, number | undefined, number | undefined]> = [];
  const api = {
    async resolveEpisode(query: string, season?: number, episode?: number) {
      resolveEpisodeCalls.push([query, season, episode]);
      if (query === "灵境行者" && season === undefined) return highSeasonFirst;
      return [];
    },
    async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
      resolvePodcastCalls.push([podcastId, season, episode]);
      return resumedEpisode;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "playing"; },
    async getPlaybackContext() { return { audio_id: resumedEpisode.episode_id, position: 30_000, duration: 120_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  const hit = await controller.handle("播放灵境行者");
  assert.equal(hit.handled, true);
  assert.deepEqual(resolveEpisodeCalls[0], ["灵境行者", undefined, undefined]);
  assert.deepEqual(resolvePodcastCalls, [["podcast-lingjing-b", undefined, undefined]]);
  assert.equal(controller.current?.episode_id, resumedEpisode.episode_id);
  assert.equal(seeks.at(-1), 30_000);

  // 未命中播客时交给原生小爱
  const miss = await controller.handle("播放周杰伦的稻香");
  assert.equal(miss.handled, false);
});
