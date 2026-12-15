/** 小爱音箱与 PodSuite 网页端双向实时进度同步回归测试，覆盖起播立即上报、状态同步、防倒退与操作前强制同步。 */
import assert from "node:assert/strict";
import test from "node:test";
import type { PodcastApiClient } from "./api-client.js";
import { compareUpdatedAt, PodcastController, type PodcastSpeaker } from "./controller.js";
import type { SpeedStreamManager } from "./speed-stream.js";
import type { Episode, Progress } from "./types.js";

function makeEpisode(overrides: Partial<Episode> & { episode_id: string }): Episode {
  return {
    podcast_id: "pod-lingjing",
    podcast_title: "灵境行者",
    title: "第1066集",
    season: 10,
    episode: 1066,
    audio_url: `https://example.com/${overrides.episode_id}.mp3`,
    duration_ms: 300_000,
    ...overrides,
  };
}

function flushMicrotasks() {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

/** 通过带唯一 query 的 ESM URL 导入全新 controller 模块实例，确保冷启动测试拥有干净的模块级 state。 */
async function importFreshController(tag: string) {
  const url = new URL(`./controller.js?fresh=${encodeURIComponent(tag)}`, import.meta.url).href;
  return (await import(url)) as typeof import("./controller.js");
}

test("compareUpdatedAt 规范化比较毫秒、同毫秒次秒微秒、跨时区后缀及非法字符串降级", () => {
  assert.equal(compareUpdatedAt("2026-12-15T05:00:01.000Z", "2026-12-15T05:00:00.999Z"), 1);
  assert.equal(compareUpdatedAt("2026-12-15T05:00:00.999Z", "2026-12-15T05:00:01.000Z"), -1);
  // 跨时区表示同一毫秒之后的时间
  assert.equal(compareUpdatedAt("2026-12-15T13:00:02.000+08:00", "2026-12-15T05:00:01.000Z"), 1);
  // 整秒无小数 vs 同毫秒微秒（不能按原始字符串字典序让 'Z' > '.'）
  assert.equal(compareUpdatedAt("2026-12-15T05:00:00Z", "2026-12-15T05:00:00.000123Z"), -1);
  assert.equal(compareUpdatedAt("2026-12-15T05:00:00.000123Z", "2026-12-15T05:00:00Z"), 1);
  // 同刻不同小数位数与时区后缀应相等
  assert.equal(compareUpdatedAt("2026-12-15T05:00:00.123Z", "2026-12-15T05:00:00.123000+00:00"), 0);
  assert.equal(compareUpdatedAt("2026-12-15T13:00:00.123456+08:00", "2026-12-15T05:00:00.123456Z"), 0);
  // 跨时区同毫秒微秒级连续写入
  assert.equal(compareUpdatedAt("2026-12-15T13:00:00.123456+08:00", "2026-12-15T05:00:00.123450Z"), 1);
  assert.equal(compareUpdatedAt("2026-12-15T13:00:00.123450+08:00", "2026-12-15T05:00:00.123456Z"), -1);
  // 同毫秒微秒级连续写入（Python isoformat 6 位小数）
  assert.equal(
    compareUpdatedAt("2026-12-15T05:00:00.123456+00:00", "2026-12-15T05:00:00.123450+00:00"),
    1,
  );
  assert.equal(
    compareUpdatedAt("2026-12-15T05:00:00.123450+00:00", "2026-12-15T05:00:00.123456+00:00"),
    -1,
  );
  assert.equal(
    compareUpdatedAt("2026-12-15T05:00:00.123456+00:00", "2026-12-15T05:00:00.123456+00:00"),
    0,
  );
  // 非法或空字符串降级：有效侧更大，两侧均无效返回 0
  assert.equal(compareUpdatedAt("invalid", "2026-12-15T05:00:00Z"), -1);
  assert.equal(compareUpdatedAt("2026-12-15T05:00:00Z", "invalid"), 1);
  assert.equal(compareUpdatedAt("invalid-a", "invalid-b"), 0);
  assert.equal(compareUpdatedAt("", undefined), 0);
});

test("冷启动恢复 state.current 遇音箱 paused 态时标记 restartOnResume，状态回显最新断点且 resume 走 playFrom 重定位", async () => {
  // 本测试必须在任何写入模块级 state.current 的用例之前执行，以确保冷启动内存为空。
  const coldEpisode = makeEpisode({
    episode_id: "ep-cold-1069",
    title: "第1069集",
    episode: 1069,
    duration_ms: 300_000,
  });
  const remoteProgress: Progress = {
    episode_id: "ep-cold-1069",
    position_ms: 120_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:00:00.000000+00:00",
  };
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === coldEpisode.episode_id) return { ...coldEpisode };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress, updated_at: "2026-12-15T05:01:00.000000+00:00" };
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "paused";
  let setPlayingTrueCalls = 0;
  const playCalls: Array<{ url?: string; audioId?: string }> = [];
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playCalls.push({ url: options.url, audioId: options.audioId });
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      // 模拟重启前音箱里残留同集旧位置（10 秒，与 PodSuite 最新 120 秒不一致）。
      return { audio_id: coldEpisode.episode_id, position: 10_000, duration: 300_000 };
    },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  assert.equal(controller.current, undefined, "冷启动时内存应为空");

  const restored = await controller.currentForStatus("paused");
  assert.equal(restored?.episode_id, coldEpisode.episode_id);
  assert.equal(restored?.progress?.position_ms, 120_000);

  // 即便音箱上报同集旧位置（非 foreignAudio），playbackForStatus 也必须回显 PodSuite 恢复的最新断点。
  const playback = controller.playbackForStatus({ audio_id: coldEpisode.episode_id, position: 10_000, duration: 300_000 });
  assert.equal(playback.position_ms, 120_000);
  assert.equal(playback.duration_ms, 300_000);

  // 1 倍速 paused 态点击继续播放，必须走 playFrom 重新加载并定位到 120 秒，绝不能直接 setPlaying(true) 续播 10 秒旧音频。
  const resumed = await controller.handle("继续播放");
  assert.equal(resumed.handled, true);
  assert.equal(setPlayingTrueCalls, 0);
  assert.equal(playCalls.at(-1)?.audioId, coldEpisode.episode_id);
  assert.equal(seeks.at(-1), 120_000);
});

test("playFrom 启动新集/新书（原速与倍速）后立即向 PodSuite 上报 playing 进度且不读旧音箱位置", async () => {
  const ep1 = makeEpisode({
    episode_id: "ep-1066",
    title: "第1066集",
    episode: 1066,
    duration_ms: 180_000,
    progress: {
      episode_id: "ep-1066",
      position_ms: 30_000,
      duration_ms: 180_000,
      status: "paused",
      updated_at: "2026-12-15T05:00:00.000000+00:00",
    },
  });
  const book2 = makeEpisode({
    episode_id: "book2-ep-1",
    podcast_id: "pod-jianlai",
    podcast_title: "剑来",
    title: "第1集",
    season: 1,
    episode: 1,
    duration_ms: 240_000,
    progress: null,
  });

  const saved: Progress[] = [];
  let contextCallsAfterPlay = 0;
  let playTriggered = false;
  let shouldPlaySucceed = true;
  let saveSeq = 0;
  const api = {
    async getEpisode(id: string) {
      if (id === ep1.episode_id) return { ...ep1 };
      if (id === book2.episode_id) return { ...book2 };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      saveSeq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T05:00:0${saveSeq}.000000+00:00`,
      };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  const streams = {
    async create(_url: string, _startMs: number, _speed: number) {
      return { audioId: "speed-1", url: "http://migpt/stream/speed-1.mp3" };
    },
    sourceDuration() { return undefined; },
  } as unknown as SpeedStreamManager;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playTriggered = true;
        return shouldPlaySucceed;
      }
      return true;
    },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "idle"; },
    async getPlaybackContext() {
      if (playTriggered) contextCallsAfterPlay += 1;
      // 模拟音箱尚未装载新音频，上下文残留上一首音乐的脏位置与脏时长。
      return { audio_id: "stale-old-audio", position: 99_999, duration: 888_888 };
    },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker, undefined, { streams });

  // 1. 原速从头起播新书：立刻上报 0ms playing，完全不依赖旧音箱上下文。
  await controller.playEpisode(book2.episode_id);
  await flushMicrotasks();
  const book2Reports = saved.filter((item) => item.episode_id === book2.episode_id);
  assert.equal(contextCallsAfterPlay, 0);
  assert.equal(book2Reports.length, 1);
  assert.equal(book2Reports[0]?.position_ms, 0);
  assert.equal(book2Reports[0]?.duration_ms, 240_000);
  assert.equal(book2Reports[0]?.status, "playing");
  assert.equal(controller.current?.progress?.status, "playing");

  // 2. 倍速从断点起播另一集：立刻上报已知断点 30_000ms 与真实时长 180_000ms（绝非旧音频 99_999ms）。
  await controller.setSpeed(1.5);
  await controller.playEpisode(ep1.episode_id);
  await flushMicrotasks();
  const playingReport = saved.filter((item) => item.episode_id === ep1.episode_id && item.status === "playing").at(-1);
  assert.ok(playingReport, "倍速起播后必须立即上报 playing 进度");
  assert.equal(playingReport.position_ms, 30_000);
  assert.equal(playingReport.duration_ms, 180_000);
  assert.equal(controller.current?.progress?.position_ms, 30_000);
  assert.equal(controller.current?.progress?.status, "playing");

  // 3. 音箱 play 返回 false 失败时，绝不上报 playing。
  const savedBeforeFail = saved.length;
  shouldPlaySucceed = false;
  const failed = await controller.playEpisode(book2.episode_id);
  await flushMicrotasks();
  assert.equal(failed.failed, true);
  assert.equal(
    saved.slice(savedBeforeFail).some((item) => item.episode_id === book2.episode_id && item.status === "playing"),
    false,
  );
});

test("非播放态 5 秒冷却后 currentForStatus 自动同步网页端新集与新书，并修正 playbackForStatus 回显", async (t) => {
  const ep1066 = makeEpisode({
    episode_id: "ep-1066",
    title: "第1066集",
    episode: 1066,
    duration_ms: 200_000,
    progress: {
      episode_id: "ep-1066",
      position_ms: 15_000,
      duration_ms: 200_000,
      status: "paused",
      updated_at: "2026-12-15T05:00:00.000000+00:00",
    },
  });
  const ep1069 = makeEpisode({
    episode_id: "ep-1069",
    title: "第1069集",
    episode: 1069,
    duration_ms: 300_000,
  });
  const otherBook = makeEpisode({
    episode_id: "jianlai-10",
    podcast_id: "pod-jianlai",
    podcast_title: "剑来",
    title: "第10集",
    season: 1,
    episode: 10,
    duration_ms: null,
  });

  let remoteProgress: Progress | null = ep1066.progress ?? null;
  let currentProgressCalls = 0;
  const api = {
    async getCurrentProgress() {
      currentProgressCalls += 1;
      return remoteProgress;
    },
    async getEpisode(id: string) {
      if (id === ep1066.episode_id) return { ...ep1066 };
      if (id === ep1069.episode_id) return { ...ep1069 };
      if (id === otherBook.episode_id) return { ...otherBook };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T05:00:05.000000+00:00",
      };
    },
  } as unknown as PodcastApiClient;

  let speakerStatus: "playing" | "paused" | "idle" = "idle";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) speakerStatus = "playing";
      return true;
    },
    async setPlaying(playing = true) { speakerStatus = playing ? "playing" : "paused"; return true; },
    async stop() { speakerStatus = "idle"; return true; },
    async getPlaying() { return speakerStatus; },
    async getPlaybackContext() { return { audio_id: ep1066.episode_id, position: 15_000, duration: 200_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  t.mock.timers.enable({ apis: ["Date"], now: 2_000_000 });

  // 小爱先播 1066 集并暂停
  await controller.playEpisode(ep1066.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(controller.current?.episode_id, "ep-1066");

  // 网页端听到第 1069 集 95 秒
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 95_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:01:00.000000+00:00",
  };

  // 首次同步成功拿到 1069 集
  const synced1069 = await controller.currentForStatus("paused");
  assert.equal(currentProgressCalls, 1);
  assert.equal(synced1069?.episode_id, "ep-1069");
  assert.equal(synced1069?.progress?.position_ms, 95_000);

  // 音箱旧固件上下文仍残留 1066 集的旧位置与旧时长（无 audio_id），playbackForStatus 必须显示 1069 集的断点与时长。
  const playback1069 = controller.playbackForStatus({ position: 15_000, duration: 200_000 });
  assert.equal(playback1069.position_ms, 95_000);
  assert.equal(playback1069.duration_ms, 300_000);

  // 5 秒冷却期内再次轮询不会重复查询 PodSuite
  remoteProgress = {
    episode_id: "jianlai-10",
    position_ms: 42_000,
    duration_ms: 420_000,
    status: "playing",
    updated_at: "2026-12-15T05:02:00.000000+00:00",
  };
  t.mock.timers.setTime(2_000_000 + 4_999);
  const stillCached = await controller.currentForStatus("paused");
  assert.equal(currentProgressCalls, 1);
  assert.equal(stillCached?.episode_id, "ep-1069");

  // 超过 5 秒冷却后同步到另一本书《剑来》，且当 episode.duration_ms 为 null 时回退 progress.duration_ms
  t.mock.timers.setTime(2_000_000 + 5_001);
  const syncedOtherBook = await controller.currentForStatus("idle");
  assert.equal(currentProgressCalls, 2);
  assert.equal(syncedOtherBook?.episode_id, "jianlai-10");
  assert.equal(syncedOtherBook?.podcast_title, "剑来");
  const playbackOtherBook = controller.playbackForStatus({ position: 15_000, duration: 200_000 });
  assert.equal(playbackOtherBook.position_ms, 42_000);
  assert.equal(playbackOtherBook.duration_ms, 420_000);
});

test("音箱正在播放时 currentForStatus 不被远端覆写", async (t) => {
  const ep1066 = makeEpisode({ episode_id: "ep-1066", episode: 1066 });
  const ep1069 = makeEpisode({ episode_id: "ep-1069", episode: 1069 });
  let currentProgressCalls = 0;
  const api = {
    async getCurrentProgress() {
      currentProgressCalls += 1;
      return {
        episode_id: "ep-1069",
        position_ms: 120_000,
        duration_ms: 300_000,
        status: "paused",
        updated_at: "2026-12-15T09:00:00.000000+00:00",
      } satisfies Progress;
    },
    async getEpisode(id: string) { return id === "ep-1069" ? { ...ep1069 } : { ...ep1066 }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress, updated_at: "2026-12-15T05:00:00.000000+00:00" };
    },
  } as unknown as PodcastApiClient;

  const getPlayingSyncArgs: Array<boolean | undefined> = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying(sync?: boolean) {
      getPlayingSyncArgs.push(sync);
      return "playing";
    },
    async getPlaybackContext() { return { audio_id: "ep-1066", position: 10_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  t.mock.timers.enable({ apis: ["Date"], now: 3_000_000 });
  await controller.playEpisode(ep1066.episode_id, true);
  t.mock.timers.setTime(3_000_000 + 10_000);

  // 显式传 playing：不查 PodSuite、不覆写
  assert.equal((await controller.currentForStatus("playing"))?.episode_id, "ep-1066");
  assert.equal(currentProgressCalls, 0);

  // 未传 speakerStatus：低成本查询 getPlaying(false)，同样不覆写
  assert.equal((await controller.currentForStatus())?.episode_id, "ep-1066");
  assert.equal(currentProgressCalls, 0);
  assert.deepEqual(getPlayingSyncArgs, [false]);
});

test("严格防倒退：远端 updated_at 更旧/缺失时不覆写本地最新进度，且丢弃并发滞后同步响应", async () => {
  const ep1066 = makeEpisode({ episode_id: "ep-1066", episode: 1066 });
  const ep1069 = makeEpisode({ episode_id: "ep-1069", episode: 1069 });
  const ep1070 = makeEpisode({ episode_id: "ep-1070", episode: 1070 });

  let remoteProgress: Progress | null = null;
  let resolveSlowFetch: ((value: Progress | null) => void) | undefined;
  let slowMode = false;
  const api = {
    async getCurrentProgress() {
      if (slowMode) {
        return new Promise<Progress | null>((resolve) => {
          resolveSlowFetch = resolve;
        });
      }
      return remoteProgress;
    },
    async getEpisode(id: string) {
      if (id === "ep-1069") return { ...ep1069 };
      if (id === "ep-1070") return { ...ep1070 };
      return { ...ep1066 };
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T06:00:00.000000+00:00",
      };
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play() { return true; },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "paused"; },
    async getPlaybackContext() { return { audio_id: "ep-1069", position: 60_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep1069.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(controller.current?.progress?.position_ms, 60_000);
  assert.equal(controller.current?.progress?.updated_at, "2026-12-15T06:00:00.000000+00:00");

  // 1. 远端时间戳更旧（回退到 1066 集）→ 绝不覆写
  remoteProgress = {
    episode_id: "ep-1066",
    position_ms: 10_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:59:59.999999+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(controller.current?.progress?.position_ms, 60_000);

  // 2. 远端时间戳相等 → 不覆写
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 12_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T06:00:00.000000+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.progress?.position_ms, 60_000);

  // 3. 本地有时间戳但远端缺失 updated_at → 保守不覆写
  remoteProgress = {
    episode_id: "ep-1066",
    position_ms: 5_000,
    duration_ms: 300_000,
    status: "paused",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(controller.current?.progress?.position_ms, 60_000);

  // 4. 并发竞态保护：远端同步请求在途时，本地切到 1070 集，旧同步返回更晚时间戳也因版本号变化被丢弃
  slowMode = true;
  const inflightSync = controller.syncCurrentFromPodsuite(true, "paused");
  await controller.playEpisode(ep1070.episode_id, true);
  assert.equal(controller.current?.episode_id, "ep-1070");
  resolveSlowFetch?.({
    episode_id: "ep-1066",
    position_ms: 50_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T09:00:00.000000+00:00",
  });
  await inflightSync;
  assert.equal(controller.current?.episode_id, "ep-1070");
});

test("网页端切集或换书后，小爱 idle/paused 态 resume、adjacent 与 restart 均无缝接续最新单集与断点", async () => {
  const ep1066 = makeEpisode({
    episode_id: "ep-1066",
    title: "第1066集",
    episode: 1066,
    next_episode_id: "ep-1067",
  });
  const ep1067 = makeEpisode({
    episode_id: "ep-1067",
    title: "第1067集",
    episode: 1067,
    previous_episode_id: "ep-1066",
  });
  const ep1069 = makeEpisode({
    episode_id: "ep-1069",
    title: "第1069集",
    episode: 1069,
    duration_ms: 300_000,
    next_episode_id: "ep-1070",
  });
  const ep1070 = makeEpisode({
    episode_id: "ep-1070",
    title: "第1070集",
    episode: 1070,
    duration_ms: 300_000,
    previous_episode_id: "ep-1069",
  });
  const book2Ep8 = makeEpisode({
    episode_id: "jianlai-8",
    podcast_id: "pod-jianlai",
    podcast_title: "剑来",
    title: "第8集",
    season: 1,
    episode: 8,
    duration_ms: 240_000,
  });

  const episodes = new Map<string, Episode>([
    [ep1066.episode_id, ep1066],
    [ep1067.episode_id, ep1067],
    [ep1069.episode_id, ep1069],
    [ep1070.episode_id, ep1070],
    [book2Ep8.episode_id, book2Ep8],
  ]);

  let remoteProgress: Progress | null = null;
  const saved: Progress[] = [];
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      const found = episodes.get(id);
      if (!found) throw new Error(`missing ${id}`);
      return { ...found };
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T05:00:10.000000+00:00",
      };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let loadedAudioId = "";
  const playCalls: Array<{ url?: string; audioId?: string }> = [];
  const seeks: number[] = [];
  let setPlayingTrueCalls = 0;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playCalls.push({ url: options.url, audioId: options.audioId });
        loadedAudioId = String(options.audioId || "");
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: loadedAudioId, position: 12_000, duration: 300_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);

  // 先在小爱上播放 1066 集，然后进入空闲态
  await controller.playEpisode(ep1066.episode_id, true);
  status = "idle";

  // 场景 A（idle 态 resume）：网页端播到 1069 集 88_000ms，小爱「继续播放」应直接续播 1069 集 88_000ms
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 88_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:05:00.000000+00:00",
  };
  const resumeIdle = await controller.handle("继续播放");
  assert.equal(resumeIdle.handled, true);
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(playCalls.at(-1)?.audioId, "ep-1069");
  assert.equal(seeks.at(-1), 88_000);

  // 场景 B（paused 态 resume 跨书）：小爱暂停在 1069 集，网页端换到《剑来》第 8 集 54_000ms
  await controller.handle("暂停播客");
  assert.equal(status, "paused");
  remoteProgress = {
    episode_id: "jianlai-8",
    position_ms: 54_000,
    duration_ms: 240_000,
    status: "paused",
    updated_at: "2026-12-15T05:10:00.000000+00:00",
  };
  const setPlayingBefore = setPlayingTrueCalls;
  const resumePaused = await controller.handle("继续播放");
  assert.equal(resumePaused.handled, true);
  assert.equal(controller.current?.episode_id, "jianlai-8");
  assert.equal(playCalls.at(-1)?.audioId, "jianlai-8");
  assert.equal(seeks.at(-1), 54_000);
  assert.equal(setPlayingTrueCalls, setPlayingBefore, "跨书后必须重新起播新书，而非直接 setPlaying(true) 续播旧书");

  // 场景 C（paused 态同集断点接近结尾）：自动归零防播空流
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: "jianlai-8",
    position_ms: 238_500,
    duration_ms: 240_000,
    status: "paused",
    updated_at: "2026-12-15T05:12:00.000000+00:00",
  };
  const seeksBeforeNearEnd = seeks.length;
  await controller.handle("继续播放");
  assert.equal(playCalls.at(-1)?.audioId, "jianlai-8");
  assert.equal(seeks.length, seeksBeforeNearEnd, "断点距结尾不足 5 秒时应从头播放而不 seek 到结尾");

  // 场景 D（paused 态 adjacent(1)）：小爱暂停在旧集，网页端已到 1069 集，喊「下一集」应播 1070 集且不覆写 1069 集为 paused
  await controller.handle("暂停播客");
  const savedBeforeAdjacent = saved.length;
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 110_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:15:00.000000+00:00",
  };
  const nextResult = await controller.handle("播放下一集");
  await flushMicrotasks();
  assert.equal(nextResult.handled, true);
  assert.equal(controller.current?.episode_id, "ep-1070");
  assert.equal(playCalls.at(-1)?.audioId, "ep-1070");
  assert.equal(
    saved.slice(savedBeforeAdjacent).some((item) => item.episode_id === "ep-1069" && item.status === "paused"),
    false,
    "刚从 PodSuite 同步的 1069 集切下一集时不应回写旧上下文覆盖",
  );

  // 场景 E（paused 态 restart）：网页端又切回 1069 集，小爱喊「从头播放播客」应重播 1069 集 0ms
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 150_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:20:00.000000+00:00",
  };
  const seeksBeforeRestart = seeks.length;
  const restartResult = await controller.handle("从头播放播客");
  assert.equal(restartResult.handled, true);
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(playCalls.at(-1)?.audioId, "ep-1069");
  assert.equal(seeks.length, seeksBeforeRestart);
});

test("网页端把某集播完（completed）后：有下一集时小爱 resume 自动衔接下一集，无下一集时返回原提示", async () => {
  const ep1069 = makeEpisode({
    episode_id: "ep-1069",
    title: "第1069集",
    episode: 1069,
    next_episode_id: "ep-1070",
  });
  const ep1070 = makeEpisode({
    episode_id: "ep-1070",
    title: "第1070集",
    episode: 1070,
    previous_episode_id: "ep-1069",
    next_episode_id: null,
  });

  let remoteProgress: Progress | null = null;
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === "ep-1069") return { ...ep1069 };
      if (id === "ep-1070") return { ...ep1070 };
      throw new Error(`missing ${id}`);
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress, updated_at: "2026-12-15T05:00:00.000000+00:00" };
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const playedIds: string[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playedIds.push(String(options.audioId || ""));
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: "ep-1069", position: 30_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode("ep-1069", true);
  await controller.handle("暂停播客");

  // 1. 网页端将 1069 集播完，存在下一集 1070 → resume 自动衔接播放 1070 集
  remoteProgress = {
    episode_id: "ep-1069",
    position_ms: 300_000,
    duration_ms: 300_000,
    status: "completed",
    updated_at: "2026-12-15T05:10:00.000000+00:00",
  };
  const advanced = await controller.handle("继续播放");
  assert.equal(advanced.handled, true);
  assert.equal(advanced.failed, undefined);
  assert.equal(controller.current?.episode_id, "ep-1070");
  assert.equal(playedIds.at(-1), "ep-1070");

  // 2. 网页端将最后一集 1070 集播完，无下一集 → resume 返回原失败提示
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: "ep-1070",
    position_ms: 300_000,
    duration_ms: 300_000,
    status: "completed",
    updated_at: "2026-12-15T05:20:00.000000+00:00",
  };
  const noNext = await controller.handle("继续播放");
  assert.equal(noNext.handled, true);
  assert.equal(noNext.failed, true);
  assert.equal(noNext.text, "当前没有可继续播放的播客。");
});

test("语音点播仅说播客名命中内存同名书时，优先拉取该书最新续播集，失败时回退内存旧集", async () => {
  const ep1066 = makeEpisode({
    episode_id: "ep-1066",
    podcast_id: "pod-lingjing",
    podcast_title: "灵境行者",
    title: "第1066集",
    episode: 1066,
    progress: {
      episode_id: "ep-1066",
      position_ms: 20_000,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-15T05:00:00.000000+00:00",
    },
  });
  const ep1069 = makeEpisode({
    episode_id: "ep-1069",
    podcast_id: "pod-lingjing",
    podcast_title: "灵境行者",
    title: "第1069集",
    episode: 1069,
    progress: {
      episode_id: "ep-1069",
      position_ms: 75_000,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-15T05:10:00.000000+00:00",
    },
  });

  let resolveMode: "latest" | "fail" = "latest";
  const resolvedPodcastIds: string[] = [];
  const api = {
    async resolveEpisode() { return { ...ep1066 }; },
    async getEpisode(id: string) { return id === "ep-1069" ? { ...ep1069 } : { ...ep1066 }; },
    async getHistory() { return []; },
    async resolvePodcastEpisode(podcastId: string) {
      resolvedPodcastIds.push(podcastId);
      if (resolveMode === "fail") throw new Error("PodSuite timeout");
      return { ...ep1069 };
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  const seeks: number[] = [];
  let loadedAudioId = "";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) loadedAudioId = String(options.audioId || "");
      return true;
    },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "paused"; },
    async getPlaybackContext() { return { audio_id: loadedAudioId, position: 20_000, duration: 300_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep1066.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(controller.current?.episode_id, "ep-1066");

  // 1. 语音点播「播放播客灵境行者」→ 查询 resolvePodcastEpisode 拿到网页最新 1069 集并续播 75_000ms
  const latestRes = await controller.handle("播放播客灵境行者");
  assert.equal(latestRes.handled, true);
  assert.deepEqual(resolvedPodcastIds, ["pod-lingjing"]);
  assert.equal(controller.current?.episode_id, "ep-1069");
  assert.equal(seeks.at(-1), 75_000);

  // 2. resolvePodcastEpisode 异常时优雅回退内存当前集（不报错也不误追问集数）
  await controller.playEpisode(ep1066.episode_id, true);
  await controller.handle("暂停播客");
  resolveMode = "fail";
  const fallbackRes = await controller.handle("播放播客灵境行者");
  assert.equal(fallbackRes.handled, true);
  assert.equal(fallbackRes.failed, undefined);
  assert.equal(controller.current?.episode_id, "ep-1066");
});

test("无时间戳与同集进度更新分支：微小差异忽略，位置推进 >= 2 秒触发 paused 续播重新定位", async () => {
  const ep = makeEpisode({
    episode_id: "ep-same",
    title: "第100集",
    episode: 100,
    duration_ms: 300_000,
    progress: {
      episode_id: "ep-same",
      position_ms: 20_000,
      duration_ms: 300_000,
      status: "paused",
    },
  });

  let remoteProgress: Progress | null = null;
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode() { return { ...ep }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const seeks: number[] = [];
  let setPlayingTrueCalls = 0;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: "ep-same", position: 20_000, duration: 300_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep.episode_id);
  await controller.handle("暂停播客");
  assert.equal(controller.current?.progress?.position_ms, 20_000);
  assert.equal(controller.current?.progress?.updated_at, undefined);

  // 1. 双方均无 updated_at 且同集同状态位置差 < 2 秒 → 忽略不覆写
  remoteProgress = {
    episode_id: "ep-same",
    position_ms: 21_500,
    duration_ms: 300_000,
    status: "paused",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.progress?.position_ms, 20_000);

  // 2. 双方均无 updated_at 但位置推进 >= 2 秒 → 应用更新并置 restartOnResume
  remoteProgress = {
    episode_id: "ep-same",
    position_ms: 145_000,
    duration_ms: 300_000,
    status: "paused",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.progress?.position_ms, 145_000);
  assert.equal(controller.playbackForStatus({ position: 20_000, duration: 300_000 }).position_ms, 145_000);

  // 3. 仅远端带 updated_at（本地无时间戳）→ 允许应用，并在 paused 态 resume 时重新起播并定位到最新断点
  remoteProgress = {
    episode_id: "ep-same",
    position_ms: 160_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T05:30:00.000000+00:00",
  };
  const setPlayingBefore = setPlayingTrueCalls;
  await controller.handle("继续播放");
  assert.equal(setPlayingTrueCalls, setPlayingBefore, "同集断点显著变化后应重新拉流定位而非直接 setPlaying(true)");
  assert.equal(seeks.at(-1), 160_000);
});

test("延迟返回的旧 saveCurrentProgress('playing') 不会覆写期间已被 pause/seek/远端同步或更新上报改写的进度", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  const ep = makeEpisode({
    episode_id: "ep-race",
    title: "第200集",
    episode: 200,
    duration_ms: 300_000,
  });

  let status: "playing" | "paused" | "idle" = "idle";
  let position = 0;
  let remoteProgress: Progress | null = null;
  let holdNextPlayingSave = false;
  const heldResolvers: Array<(value: Progress) => void> = [];
  let nextUpdatedAt = "2026-12-15T06:00:00.000000+00:00";

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode() { return { ...ep }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      if (holdNextPlayingSave && progress.status === "playing") {
        holdNextPlayingSave = false;
        return new Promise<Progress>((resolve) => {
          heldResolvers.push(resolve);
        });
      }
      return {
        episode_id: episodeId,
        ...progress,
        updated_at: nextUpdatedAt,
      };
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: ep.episode_id, position, duration: 300_000 }; },
    async seek(ms) { position = ms; return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep.episode_id, true);
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.status, "playing");

  // 场景 A：5 秒定时上报在途期间用户执行 pause，随后旧 playing 慢响应返回 → 不得覆写最新 paused 断点。
  position = 50_000;
  holdNextPlayingSave = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  const releasePauseRace = heldResolvers.shift();
  assert.ok(releasePauseRace, "5 秒定时器应已触发 saveCurrentProgress('playing')");

  position = 80_000;
  nextUpdatedAt = "2026-12-15T06:00:10.000000+00:00";
  await controller.handle("暂停播客");
  assert.equal(controller.current?.progress?.status, "paused");
  assert.equal(controller.current?.progress?.position_ms, 80_000);

  releasePauseRace({
    episode_id: ep.episode_id,
    position_ms: 50_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T06:00:05.000000+00:00",
  });
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.status, "paused");
  assert.equal(controller.current?.progress?.position_ms, 80_000);

  // 场景 B：恢复播放后再次触发 5 秒定时上报，期间执行 seek，旧 playing 慢响应不得覆写新跳转位置。
  nextUpdatedAt = "2026-12-15T06:00:12.000000+00:00";
  await controller.handle("继续播放");
  position = 85_000;
  holdNextPlayingSave = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  const releaseSeekRace = heldResolvers.shift();
  assert.ok(releaseSeekRace);

  nextUpdatedAt = "2026-12-15T06:00:20.000000+00:00";
  await controller.seek(150_000);
  assert.equal(controller.current?.progress?.position_ms, 150_000);

  releaseSeekRace({
    episode_id: ep.episode_id,
    position_ms: 85_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T06:00:15.000000+00:00",
  });
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.position_ms, 150_000);

  // 场景 C：5 秒定时上报在途期间发生远端同步，旧 playing 慢响应不得覆写同步后的断点。
  position = 155_000;
  holdNextPlayingSave = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  const releaseSyncRace = heldResolvers.shift();
  assert.ok(releaseSyncRace);

  status = "paused";
  remoteProgress = {
    episode_id: ep.episode_id,
    position_ms: 210_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T06:00:30.000000+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.progress?.position_ms, 210_000);
  assert.equal(controller.current?.progress?.status, "paused");

  releaseSyncRace({
    episode_id: ep.episode_id,
    position_ms: 155_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T06:00:25.000000+00:00",
  });
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.position_ms, 210_000);
  assert.equal(controller.current?.progress?.status, "paused");

  // 场景 D：同版本两次定时上报乱序返回时，较旧 updated_at 不得覆写较新 updated_at。
  nextUpdatedAt = "2026-12-15T06:00:32.000000+00:00";
  await controller.playEpisode(ep.episode_id, true);
  await flushMicrotasks();
  position = 215_000;
  holdNextPlayingSave = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  const releaseOlderSameVersion = heldResolvers.shift();
  assert.ok(releaseOlderSameVersion);

  position = 220_000;
  nextUpdatedAt = "2026-12-15T06:00:40.000000+00:00";
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.position_ms, 220_000);

  releaseOlderSameVersion({
    episode_id: ep.episode_id,
    position_ms: 215_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T06:00:35.000000+00:00",
  });
  await flushMicrotasks();
  assert.equal(controller.current?.progress?.position_ms, 220_000);
  assert.equal(controller.current?.progress?.updated_at, "2026-12-15T06:00:40.000000+00:00");
});

test("网页端切到 B 书后，音箱非播放态说「现在播放什么」「播放第51集」「播放播客」均能同步跟上 B 书", async () => {
  const bookAEp10 = makeEpisode({
    episode_id: "book-a-10",
    podcast_id: "pod-book-a",
    podcast_title: "A书",
    title: "第10集",
    season: 1,
    episode: 10,
  });
  const bookBEp50 = makeEpisode({
    episode_id: "book-b-50",
    podcast_id: "pod-book-b",
    podcast_title: "B书",
    title: "第50集",
    season: 1,
    episode: 50,
    next_episode_id: "book-b-51",
  });
  const bookBEp51 = makeEpisode({
    episode_id: "book-b-51",
    podcast_id: "pod-book-b",
    podcast_title: "B书",
    title: "第51集",
    season: 1,
    episode: 51,
    previous_episode_id: "book-b-50",
  });

  let remoteProgress: Progress | null = null;
  const resolvedByPodcast: Array<[string, number | undefined, number | undefined]> = [];
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === bookAEp10.episode_id) return { ...bookAEp10 };
      if (id === bookBEp50.episode_id) return { ...bookBEp50 };
      if (id === bookBEp51.episode_id) return { ...bookBEp51 };
      throw new Error(`unexpected ${id}`);
    },
    async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
      resolvedByPodcast.push([podcastId, season, episode]);
      if (podcastId === "pod-book-b" && episode === 51) return { ...bookBEp51 };
      return undefined;
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress, updated_at: "2026-12-15T07:00:00.000000+00:00" };
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: bookAEp10.episode_id, position: 10_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);

  // 1. 先在小爱播 A 书并暂停，网页端切到 B 书第 50 集，问「现在播放什么」应同步回答 B 书第 50 集。
  await controller.playEpisode(bookAEp10.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(controller.current?.podcast_title, "A书");

  remoteProgress = {
    episode_id: "book-b-50",
    position_ms: 45_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T07:05:00.000000+00:00",
  };
  const statusRes = await controller.handle("现在播放什么");
  assert.equal(statusRes.handled, true);
  assert.match(statusRes.text || "", /《B书》第1季第50集.*已暂停/);
  assert.equal(controller.current?.episode_id, "book-b-50");

  // 2. 小爱切回 A 书并暂停，网页端又切到 B 书第 50 集，省略书名说「播放第51集」应锁定 B 书解析并播放第 51 集。
  await controller.playEpisode(bookAEp10.episode_id, true);
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: "book-b-50",
    position_ms: 60_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T07:10:00.000000+00:00",
  };
  const playEp51 = await controller.handle("播放第51集");
  assert.equal(playEp51.handled, true);
  assert.equal(playEp51.failed, undefined);
  assert.deepEqual(resolvedByPodcast.at(-1), ["pod-book-b", undefined, 51]);
  assert.equal(controller.current?.episode_id, "book-b-51");
  assert.equal(controller.current?.podcast_title, "B书");

  // 3. 小爱切回 A 书并暂停，网页端将 B 书第 50 集播完（completed），说「播放播客」应同步 B 书并自动衔接第 51 集。
  await controller.playEpisode(bookAEp10.episode_id, true);
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: "book-b-50",
    position_ms: 300_000,
    duration_ms: 300_000,
    status: "completed",
    updated_at: "2026-12-15T07:15:00.000000+00:00",
  };
  const playBare = await controller.handle("播放播客");
  assert.equal(playBare.handled, true);
  assert.equal(playBare.failed, undefined);
  assert.equal(controller.current?.episode_id, "book-b-51");
});

test("音箱 playing 态下冷启动重启 MiGPT：currentForStatus('playing') 与 ensureCurrent 正常恢复且保留音箱真实播放进度", async () => {
  const playingEp = makeEpisode({
    episode_id: "ep-cold-playing",
    title: "第1088集",
    episode: 1088,
    duration_ms: 300_000,
  });
  const remoteProgress: Progress = {
    episode_id: playingEp.episode_id,
    position_ms: 15_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T08:00:00.000000+00:00",
  };

  // 场景 A：经由 currentForStatus("playing") 冷启动恢复
  {
    const { PodcastController: FreshController } = await importFreshController("cold-playing-status");
    const saved: Progress[] = [];
    const api = {
      async getCurrentProgress() { return remoteProgress; },
      async getEpisode(id: string) {
        if (id === playingEp.episode_id) return { ...playingEp };
        throw new Error(`unexpected ${id}`);
      },
      async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
        const result: Progress = {
          episode_id: episodeId,
          ...progress,
          updated_at: "2026-12-15T08:02:00.000000+00:00",
        };
        saved.push(result);
        return result;
      },
    } as unknown as PodcastApiClient;

    let status: "playing" | "paused" | "idle" = "playing";
    const speaker: PodcastSpeaker = {
      async abortXiaoAI() { return true; },
      async play() { return true; },
      async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
      async stop() { status = "idle"; return true; },
      async getPlaying() { return status; },
      async getPlaybackContext() {
        // 音箱重启期间持续播到了 95 秒，远超 PodSuite 里重启前的 15 秒旧断点。
        return { audio_id: playingEp.episode_id, position: 95_000, duration: 300_000 };
      },
      async seek() { return true; },
    };

    const controller = new FreshController(api, speaker);
    assert.equal(controller.current, undefined);

    const restored = await controller.currentForStatus("playing");
    assert.equal(restored?.episode_id, playingEp.episode_id);
    // 播放中冷启动不得置 restartOnResume：playbackForStatus 应直接返回音箱上下文（保留 95 秒真实进度）。
    const playback = controller.playbackForStatus({ audio_id: playingEp.episode_id, position: 95_000, duration: 300_000 });
    assert.equal(playback.position, 95_000);
    assert.equal(playback.position_ms, undefined);

    // 紧接着暂停应保存音箱真实进度 95 秒，而不是 PodSuite 旧断点 15 秒。
    await controller.handle("暂停播客");
    assert.equal(saved.at(-1)?.position_ms, 95_000);
    assert.equal(saved.at(-1)?.status, "paused");
  }

  // 场景 B：未经过 status 轮询，播放中重启后直接喊「停止播客」（经 ensureCurrent 恢复）同样保留音箱真实进度
  {
    const { PodcastController: FreshController } = await importFreshController("cold-playing-ensure");
    const saved: Progress[] = [];
    const api = {
      async getCurrentProgress() { return remoteProgress; },
      async getEpisode(id: string) {
        if (id === playingEp.episode_id) return { ...playingEp };
        throw new Error(`unexpected ${id}`);
      },
      async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
        const result: Progress = {
          episode_id: episodeId,
          ...progress,
          updated_at: "2026-12-15T08:03:00.000000+00:00",
        };
        saved.push(result);
        return result;
      },
    } as unknown as PodcastApiClient;

    let status: "playing" | "paused" | "idle" = "playing";
    const speaker: PodcastSpeaker = {
      async abortXiaoAI() { return true; },
      async play() { return true; },
      async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
      async stop() { status = "idle"; return true; },
      async getPlaying() { return status; },
      async getPlaybackContext() {
        return { audio_id: playingEp.episode_id, position: 132_000, duration: 300_000 };
      },
      async seek() { return true; },
    };

    const controller = new FreshController(api, speaker);
    assert.equal(controller.current, undefined);
    await controller.handle("停止播客");
    assert.equal(saved.at(-1)?.episode_id, playingEp.episode_id);
    assert.equal(saved.at(-1)?.position_ms, 132_000);
    assert.equal(saved.at(-1)?.status, "stopped");
  }
});

test("pauseForWake 暂停态唤醒绝不写回旧集或已完播集，播放中唤醒正常保存且遇新指令立即中止", async () => {
  const epOld = makeEpisode({
    episode_id: "ep-wake-old",
    title: "第1066集",
    episode: 1066,
    duration_ms: 300_000,
    next_episode_id: "ep-wake-next",
  });
  const epWebNew = makeEpisode({
    episode_id: "ep-wake-web-new",
    title: "第1069集",
    episode: 1069,
    duration_ms: 300_000,
  });
  const epNext = makeEpisode({
    episode_id: "ep-wake-next",
    title: "第1067集",
    episode: 1067,
    duration_ms: 300_000,
  });

  let remoteProgress: Progress | null = null;
  const saved: Progress[] = [];
  let saveSeq = 0;
  let holdContext = false;
  let releaseContext: ((ctx: Record<string, unknown>) => void) | undefined;

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === epOld.episode_id) return { ...epOld };
      if (id === epWebNew.episode_id) return { ...epWebNew };
      if (id === epNext.episode_id) return { ...epNext };
      throw new Error(`unexpected ${id}`);
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      saveSeq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T09:00:${String(saveSeq).padStart(2, "0")}.000000+00:00`,
      };
      saved.push(result);
      // 模拟真实 PodSuite：最新一次 saveProgress 会更新 /playback/current。
      remoteProgress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let loadedAudioId = "";
  let speakerPosition = 40_000;
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        loadedAudioId = String(options.audioId || "");
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      if (holdContext) {
        holdContext = false;
        return new Promise<Record<string, unknown>>((resolve) => {
          releaseContext = resolve;
        });
      }
      return { audio_id: loadedAudioId, position: speakerPosition, duration: 300_000 };
    },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);

  // 1. 小爱播旧集后暂停；网页端切到 1069 集 110 秒。
  await controller.playEpisode(epOld.episode_id, true);
  await controller.handle("暂停播客");
  await flushMicrotasks();
  remoteProgress = {
    episode_id: epWebNew.episode_id,
    position_ms: 110_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T09:10:00.000000+00:00",
  };

  // 显式传 pauseForWake(false) 与默认探测 pauseForWake()（此时 speaker 处于 paused）均不得写回旧集。
  const savedBeforeWake = saved.length;
  assert.equal(await controller.pauseForWake(false), true);
  await flushMicrotasks();
  assert.equal(saved.length, savedBeforeWake, "pauseForWake(false) 不得向 PodSuite 回写旧集");

  assert.equal(await controller.pauseForWake(), true);
  await flushMicrotasks();
  assert.equal(saved.length, savedBeforeWake, "未传参且探测为非 playing 时同样不得回写旧集");

  // 紧接着喊「继续播放」，PodSuite 里的网页新集完好无损，小爱无缝接续 1069 集 110 秒！
  await controller.handle("继续播放");
  assert.equal(controller.current?.episode_id, epWebNew.episode_id);
  assert.equal(seeks.at(-1), 110_000);

  // 2. 正在播放中调用 pauseForWake(true) 应正常后台保存当前真实进度。
  speakerPosition = 145_000;
  const savedBeforePlayingWake = saved.length;
  assert.equal(await controller.pauseForWake(true), true);
  await flushMicrotasks();
  await flushMicrotasks();
  const wakeSaved = saved.slice(savedBeforePlayingWake);
  assert.equal(wakeSaved.length, 1);
  assert.equal(wakeSaved[0]?.episode_id, epWebNew.episode_id);
  assert.equal(wakeSaved[0]?.position_ms, 145_000);
  assert.equal(wakeSaved[0]?.status, "paused");

  // 3. 当前集已标记 completed 时，即使传 pauseForWake(true) 也绝不把已完播集覆写回 paused。
  controller.current!.progress = {
    episode_id: epWebNew.episode_id,
    position_ms: 300_000,
    duration_ms: 300_000,
    status: "completed",
    updated_at: "2026-12-15T09:20:00.000000+00:00",
  };
  const savedBeforeCompletedWake = saved.length;
  await controller.pauseForWake(true);
  await flushMicrotasks();
  assert.equal(saved.length, savedBeforeCompletedWake, "已完播集不得被 pauseForWake 覆写为 paused");

  // 4. 播放中唤醒后，后台读取上下文在途期间用户紧接着说出「停止播客」→ 旧唤醒保存被版本号拦截绝不发出。
  await controller.playEpisode(epOld.episode_id, true);
  await flushMicrotasks();
  holdContext = true;
  await controller.pauseForWake(true);
  await flushMicrotasks();
  assert.ok(releaseContext, "唤醒后台保存应正在等待 getPlaybackContext");
  await controller.handle("停止播客");
  const savedAfterStop = saved.length;
  releaseContext?.({ audio_id: epOld.episode_id, position: 77_000, duration: 300_000 });
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(
    saved.slice(savedAfterStop).some((item) => item.status === "paused" && item.position_ms === 77_000),
    false,
    "新指令改变 stateVersion 后，旧的唤醒暂停保存必须中止且绝不发往 PodSuite",
  );
});

test("切集时旧音箱上下文读取延迟 30ms：不阻塞新集发声，且旧集 paused 严格早于新集 playing 落盘", async () => {
  const ep1 = makeEpisode({
    episode_id: "ep-order-1",
    title: "第1集",
    episode: 1,
    duration_ms: 300_000,
    next_episode_id: "ep-order-2",
  });
  const ep2 = makeEpisode({
    episode_id: "ep-order-2",
    title: "第2集",
    episode: 2,
    duration_ms: 300_000,
    previous_episode_id: "ep-order-1",
  });

  const saved: Progress[] = [];
  const podsuiteCurrent: { value: Progress | null } = { value: null };
  let contextDelayMs = 0;

  const api = {
    async getEpisode(id: string) {
      return id === ep2.episode_id ? { ...ep2 } : { ...ep1 };
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = { episode_id: episodeId, ...progress };
      saved.push(result);
      podsuiteCurrent.value = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let currentContext: Record<string, unknown> = {};
  let oldSavedWhenNewPlayCalled = false;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        if (options.audioId === ep2.episode_id) {
          oldSavedWhenNewPlayCalled = saved.some((item) => item.episode_id === ep1.episode_id && item.status === "paused");
        }
        status = "playing";
        currentContext = { audio_id: options.audioId, position: 0, duration: 300_000 };
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      const snapshot = currentContext;
      if (contextDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, contextDelayMs));
      }
      return snapshot;
    },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep1.episode_id, true);
  await flushMicrotasks();

  // 模拟播放到 88 秒，且音箱 getPlaybackContext RPC 延迟 30ms。
  currentContext = { audio_id: ep1.episode_id, position: 88_000, duration: 300_000 };
  contextDelayMs = 30;
  await controller.handle("播放下一集");
  assert.equal(oldSavedWhenNewPlayCalled, false, "切集发声不应被旧音箱上下文 30ms RPC 阻塞");

  // 等待在途旧集保存与新集起播上报全部落盘。
  await new Promise((resolve) => setTimeout(resolve, 90));
  const oldPausedIdx = saved.findIndex((item) => item.episode_id === ep1.episode_id && item.status === "paused");
  const newPlayingIdx = saved.findIndex((item) => item.episode_id === ep2.episode_id && item.status === "playing");
  assert.ok(oldPausedIdx >= 0, "旧集 paused 应正常落盘");
  assert.ok(newPlayingIdx >= 0, "新集 playing 应正常落盘");
  assert.equal(saved[oldPausedIdx]?.position_ms, 88_000);
  assert.ok(oldPausedIdx < newPlayingIdx, "旧集 paused 必须严格早于新集 playing 落盘");
  assert.equal(podsuiteCurrent.value?.episode_id, ep2.episode_id, "PodSuite 最终当前集必须是新集而非旧集");
  assert.equal(podsuiteCurrent.value?.status, "playing");
});

test("后台 5 秒定时上报在上下文读取或接口在途期间遭遇 pause/stop 时，绝不发过期 playing 且绝不复活完播检测", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  const ep1 = makeEpisode({
    episode_id: "ep-timer-stale-1",
    title: "第1集",
    episode: 1,
    duration_ms: 300_000,
    next_episode_id: "ep-timer-stale-2",
  });
  const ep2 = makeEpisode({
    episode_id: "ep-timer-stale-2",
    title: "第2集",
    episode: 2,
    duration_ms: 300_000,
  });

  const saved: Progress[] = [];
  const completed: string[] = [];
  let holdContext = false;
  let releaseContext: ((ctx: Record<string, unknown>) => void) | undefined;
  let holdSave = false;
  let releaseSave: ((progress: Progress) => void) | undefined;

  const api = {
    async getEpisode(id: string) { return id === ep2.episode_id ? { ...ep2 } : { ...ep1 }; },
    async getAdjacent() { return null; },
    async complete(episodeId: string) {
      completed.push(episodeId);
      return { episode_id: episodeId, position_ms: 300_000, duration_ms: 300_000, status: "completed" } satisfies Progress;
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T10:00:00.000000+00:00",
      };
      saved.push(result);
      if (holdSave && progress.status === "playing") {
        holdSave = false;
        return new Promise<Progress>((resolve) => {
          releaseSave = resolve;
        });
      }
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let position = 299_500;
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      if (holdContext) {
        holdContext = false;
        return new Promise<Record<string, unknown>>((resolve) => {
          releaseContext = resolve;
        });
      }
      return { audio_id: ep1.episode_id, position, duration: 300_000 };
    },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep1.episode_id, true);
  await flushMicrotasks();

  // 场景 A：5 秒定时器进入 getPlaybackContext() 挂起期间，用户执行 pause → 放行后绝不再向 PodSuite 发 playing。
  holdContext = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  assert.ok(releaseContext, "5 秒定时器应正在等待 getPlaybackContext");
  await controller.handle("暂停播客");
  const savedCountAfterPause = saved.length;
  releaseContext?.({ audio_id: ep1.episode_id, position: 299_500, duration: 300_000 });
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(saved.length, savedCountAfterPause, "在 getPlaybackContext 期间版本已变化，不得再发过期 playing 请求");

  // 场景 B：5 秒定时器已发出 saveProgress('playing')（进度 > 80%）并在途期间用户执行 stop() 进入 idle，
  // 随后旧 saveProgress 慢返回 → 绝不复活 scheduleCompletion，不会误判自然播完并自动切到第 2 集。
  await controller.playEpisode(ep1.episode_id, true);
  await flushMicrotasks();
  position = 299_500;
  holdSave = true;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseSave, "5 秒定时器应正在等待慢返回的 saveProgress");

  await controller.handle("停止播客");
  assert.equal(status, "idle");
  releaseSave?.({
    episode_id: ep1.episode_id,
    position_ms: 299_500,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T10:00:05.000000+00:00",
  });
  // 等待超过 scheduleCompletion 最小 250ms 延迟，确认完播检测未被复活。
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(completed, [], "已停止的节目绝不能被过期 playing 响应复活完播检测");
  assert.equal(controller.current?.episode_id, ep1.episode_id);
});

test("同步远端新集后 speaker.play() 失败时保留 restartOnResume，再次 resume 仍走 playFrom 而非 setPlaying(true)", async () => {
  const ep1 = makeEpisode({
    episode_id: "ep-fail-1",
    title: "第1集",
    episode: 1,
    duration_ms: 200_000,
  });
  const ep2 = makeEpisode({
    episode_id: "ep-fail-2",
    title: "第2集",
    episode: 2,
    duration_ms: 320_000,
  });

  let remoteProgress: Progress | null = null;
  const saved: Progress[] = [];
  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) { return id === ep2.episode_id ? { ...ep2 } : { ...ep1 }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T11:00:00.000000+00:00",
      };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let shouldPlaySucceed = true;
  let setPlayingTrueCalls = 0;
  const playCalls: Array<{ url?: string; audioId?: string }> = [];
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playCalls.push({ url: options.url, audioId: options.audioId });
        if (!shouldPlaySucceed) return false;
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: ep2.episode_id, position: 10_000, duration: 200_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep1.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(status, "paused");

  // 网页端切到 ep2 的 70 秒断点
  remoteProgress = {
    episode_id: ep2.episode_id,
    position_ms: 70_000,
    duration_ms: 320_000,
    status: "paused",
    updated_at: "2026-12-15T11:05:00.000000+00:00",
  };

  // 第一次继续播放时音箱 play() 失败：必须保留 restartOnResume 且不上报 playing
  const savedBeforeFail = saved.length;
  shouldPlaySucceed = false;
  const firstTry = await controller.handle("继续播放");
  await flushMicrotasks();
  assert.equal(firstTry.failed, true);
  assert.equal(
    saved.slice(savedBeforeFail).some((item) => item.episode_id === ep2.episode_id && item.status === "playing"),
    false,
  );
  // 状态回显仍应显示 ep2 的 70 秒与 320 秒时长，而非音箱残留的 10 秒旧音频。
  const playback = controller.playbackForStatus({ audio_id: ep1.episode_id, position: 10_000, duration: 200_000 });
  assert.equal(playback.position_ms, 70_000);
  assert.equal(playback.duration_ms, 320_000);

  // 音箱恢复后再次继续播放：仍走 playFrom 加载 ep2 并 seek(70_000)，绝不能直接 setPlaying(true) 放出旧音频！
  shouldPlaySucceed = true;
  const setPlayingBeforeRetry = setPlayingTrueCalls;
  const retry = await controller.handle("继续播放");
  assert.equal(retry.handled, true);
  assert.equal(retry.failed, undefined);
  assert.equal(setPlayingTrueCalls, setPlayingBeforeRetry);
  assert.equal(playCalls.at(-1)?.audioId, ep2.episode_id);
  assert.equal(seeks.at(-1), 70_000);

  // 额外验证倍速流分支：speaker.play() 失败清理临时 activeStream 且保留 restartOnResume；
  // 以及 speaker.play() 在途遭遇 stop() 使版本变化后，即使返回 true 也绝不上报过期 playing。
  let holdPlay = false;
  let releasePlay: ((ok: boolean) => void) | undefined;
  let streamCreated = 0;
  const streams = {
    async create() {
      streamCreated += 1;
      return { audioId: `speed-fail-${streamCreated}`, url: `http://migpt/stream/fail-${streamCreated}.mp3` };
    },
    sourceDuration() { return undefined; },
  } as unknown as SpeedStreamManager;
  const speedSpeaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        if (holdPlay) {
          holdPlay = false;
          return new Promise<boolean>((resolve) => { releasePlay = resolve; });
        }
        if (!shouldPlaySucceed) return false;
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: ep2.episode_id, position: 10_000, duration: 320_000 }; },
    async seek() { return true; },
  };
  const speedController = new PodcastController(api, speedSpeaker, undefined, { streams });
  status = "paused";
  await speedController.setSpeed(1.5);
  shouldPlaySucceed = false;
  const speedFail = await speedController.handle("继续播放");
  assert.equal(speedFail.failed, true);
  // 临时 activeStream 已清理、restartOnResume 已保留，playbackForStatus 显示 ep2 断点 70 秒而非倍速换算值。
  assert.equal(
    speedController.playbackForStatus({ audio_id: "speed-fail-1", position: 10_000, duration: 100_000 }).position_ms,
    70_000,
  );

  // speaker.play() 在途期间用户执行 stop() 改变 stateVersion，返回 true 后绝不再发过期 playing 上报。
  shouldPlaySucceed = true;
  holdPlay = true;
  const inflightResume = speedController.handle("继续播放");
  await flushMicrotasks();
  assert.ok(releasePlay, "speaker.play() 应正在等待返回");
  await speedController.handle("停止播客");
  const savedAfterStop = saved.length;
  releasePlay?.(true);
  await inflightResume;
  await flushMicrotasks();
  assert.equal(
    saved.slice(savedAfterStop).some((item) => item.status === "playing"),
    false,
    "speaker.play() 期间状态版本变化时，返回后绝不再发过期 playing 上报",
  );
});

test("resume 空闲态合并 getEpisode 进度：双方均无 updated_at 时采用最新断点，本地带有效时间戳时防旧数据回退", async () => {
  const ep = makeEpisode({
    episode_id: "ep-legacy-idle",
    title: "第88集",
    episode: 88,
    duration_ms: 300_000,
    progress: {
      episode_id: "ep-legacy-idle",
      position_ms: 20_000,
      duration_ms: 300_000,
      status: "paused",
    },
  });

  let episodeProgressFromApi: Progress | null = {
    episode_id: "ep-legacy-idle",
    position_ms: 135_000,
    duration_ms: 300_000,
    status: "paused",
  };
  const api = {
    async getCurrentProgress() { return null; },
    async getEpisode() { return { ...ep, progress: episodeProgressFromApi }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      return { episode_id: episodeId, ...progress };
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  const seeks: number[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: ep.episode_id, position: 20_000, duration: 300_000 }; },
    async seek(ms) { seeks.push(ms); return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(ep.episode_id, true);
  await flushMicrotasks();

  // 1. 双方均无 updated_at：空闲 resume 应兼容旧版接口采用 getEpisode 返回的 135 秒最新断点。
  controller.current!.progress = {
    episode_id: ep.episode_id,
    position_ms: 20_000,
    duration_ms: 300_000,
    status: "paused",
  };
  status = "idle";
  await controller.handle("继续播放");
  assert.equal(seeks.at(-1), 135_000);

  // 2. 本地带有效 updated_at 而 getEpisode 返回缺失 updated_at 或更旧时间戳 → 保留本地最新断点。
  controller.current!.progress = {
    episode_id: ep.episode_id,
    position_ms: 180_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T12:00:00.000000+00:00",
  };
  episodeProgressFromApi = {
    episode_id: ep.episode_id,
    position_ms: 40_000,
    duration_ms: 300_000,
    status: "paused",
  };
  status = "idle";
  await controller.handle("继续播放");
  assert.equal(seeks.at(-1), 180_000);
});

test("播放中唤醒后紧随的语音指令受保护窗保护：不误串远端书、不误重拉流，且直接恢复等待在途唤醒保存", async () => {
  const bookAEp1 = makeEpisode({
    episode_id: "wake-a-1",
    podcast_id: "pod-a",
    podcast_title: "A书",
    title: "第1集",
    season: 1,
    episode: 1,
    duration_ms: 300_000,
    next_episode_id: "wake-a-2",
  });
  const bookAEp2 = makeEpisode({
    episode_id: "wake-a-2",
    podcast_id: "pod-a",
    podcast_title: "A书",
    title: "第2集",
    season: 1,
    episode: 2,
    duration_ms: 300_000,
    previous_episode_id: "wake-a-1",
  });
  const bookBEp9 = makeEpisode({
    episode_id: "wake-b-9",
    podcast_id: "pod-b",
    podcast_title: "B书",
    title: "第9集",
    season: 1,
    episode: 9,
    duration_ms: 300_000,
  });

  let remoteProgress: Progress | null = null;
  let holdFirstPausedSave = false;
  let releaseFirstPausedSave: (() => void) | undefined;
  const saved: Progress[] = [];
  let seq = 0;

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === bookAEp1.episode_id) return { ...bookAEp1 };
      if (id === bookAEp2.episode_id) return { ...bookAEp2 };
      if (id === bookBEp9.episode_id) return { ...bookBEp9 };
      throw new Error(`unexpected ${id}`);
    },
    async getAdjacent() { return null; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      if (holdFirstPausedSave && progress.status === "paused") {
        holdFirstPausedSave = false;
        await new Promise<void>((resolve) => {
          releaseFirstPausedSave = resolve;
        });
      }
      seq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T13:00:${String(seq).padStart(2, "0")}.000000+00:00`,
      };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  let status: "playing" | "paused" | "idle" = "idle";
  let setPlayingTrueCalls = 0;
  const playCalls: string[] = [];
  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        playCalls.push(String(options.audioId || ""));
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: bookAEp1.episode_id, position: 66_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(bookAEp1.episode_id, true);
  await flushMicrotasks();

  // 1. 播放中唤醒，且此时远端已有 B 书新记录；紧接着喊「下一集」仍应切到 A 书第 2 集而非被 B 书覆写。
  remoteProgress = {
    episode_id: bookBEp9.episode_id,
    position_ms: 99_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T13:10:00.000000+00:00",
  };
  await controller.pauseForWake(true);
  assert.equal(status, "paused");
  await controller.handle("播放下一集");
  assert.equal(controller.current?.episode_id, bookAEp2.episode_id);
  assert.equal(playCalls.at(-1), bookAEp2.episode_id);

  // 2. 播放中唤醒触发在途 wakeSave(paused)，紧接着喊「继续播放」应直接 setPlaying(true) 不重拉流，
  //    且等待 wakeSave 落盘后再上报 playing，确保 paused 严格早于 playing。
  await controller.playEpisode(bookAEp1.episode_id, true);
  await flushMicrotasks();
  const playCallsBeforeResume = playCalls.length;
  const setPlayingBefore = setPlayingTrueCalls;
  const savedBeforeWakeResume = saved.length;
  holdFirstPausedSave = true;
  await controller.pauseForWake(true);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseFirstPausedSave, "wakeSave 的 paused 请求应已在途");

  const resumePromise = controller.handle("继续播放");
  await flushMicrotasks();
  // 释放慢速 wakeSave，随后 resume 的 playing 才落盘。
  releaseFirstPausedSave?.();
  await resumePromise;

  assert.equal(playCalls.length, playCallsBeforeResume, "播放中唤醒后直接继续播放不应被迫重拉流");
  assert.equal(setPlayingTrueCalls, setPlayingBefore + 1);
  const delta = saved.slice(savedBeforeWakeResume);
  const pausedIdx = delta.findIndex((item) => item.episode_id === bookAEp1.episode_id && item.status === "paused");
  const playingIdx = delta.findIndex((item) => item.episode_id === bookAEp1.episode_id && item.status === "playing");
  assert.ok(pausedIdx >= 0 && playingIdx > pausedIdx, "wakeSave 的 paused 必须严格早于 resume 的 playing 落盘");
});

test("startEpisode 播报提示音期间遭遇停止/切集时绝不误起播或上报 playing", async () => {
  const ep1 = makeEpisode({ episode_id: "tts-ep-1", title: "第1集", episode: 1 });
  const ep2 = makeEpisode({ episode_id: "tts-ep-2", title: "第2集", episode: 2 });
  const saved: Progress[] = [];
  const playedAudioIds: string[] = [];
  let releaseSpeak: (() => void) | undefined;

  const api = {
    async getEpisode(id: string) { return id === ep2.episode_id ? { ...ep2 } : { ...ep1 }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = { episode_id: episodeId, ...progress };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.text) {
        await new Promise<void>((resolve) => {
          releaseSpeak = resolve;
        });
        return true;
      }
      if (options.url) {
        playedAudioIds.push(String(options.audioId || ""));
      }
      return true;
    },
    async setPlaying() { return true; },
    async stop() { return true; },
    async getPlaying() { return "idle"; },
    async getPlaybackContext() { return {}; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  const pendingStart = controller.playEpisode(ep1.episode_id, true);
  await flushMicrotasks();
  assert.ok(releaseSpeak, "应正在播报提示音");

  // 提示音期间用户发出停止指令
  await controller.handle("停止播客");
  releaseSpeak?.();
  await pendingStart;
  await flushMicrotasks();

  assert.equal(playedAudioIds.includes(ep1.episode_id), false, "已被停止取消的 startEpisode 绝不可起播音频");
  assert.equal(
    saved.some((item) => item.episode_id === ep1.episode_id && item.status === "playing"),
    false,
    "已被取消的 startEpisode 绝不可上报 playing",
  );
});

test("原速续播完成 seek 前不被 5 秒定时器覆写归零，且不继承上一集倍速流时长；同集多次小步推进累积触发 restartOnResume", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });

  const epSpeed = makeEpisode({
    episode_id: "ep-prev-speed",
    title: "第1集",
    episode: 1,
    duration_ms: null,
  });
  const epDirect = makeEpisode({
    episode_id: "ep-direct-resume",
    title: "第2集",
    episode: 2,
    duration_ms: null,
    progress: {
      episode_id: "ep-direct-resume",
      position_ms: 90_000,
      duration_ms: 360_000,
      status: "paused",
      updated_at: "2026-12-15T14:00:00.000000+00:00",
    },
  });

  let saved: Progress[] = [];
  let remoteProgress: Progress | null = null;
  let holdPrepareContext = false;
  let releaseContext: ((ctx: Record<string, unknown>) => void) | undefined;
  let contextArrivedResolve: (() => void) | undefined;
  let speakerPos = 0;
  let status: "playing" | "paused" | "idle" = "idle";
  let setPlayingTrueCalls = 0;

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) { return id === epDirect.episode_id ? { ...epDirect } : { ...epSpeed }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = { episode_id: episodeId, ...progress, updated_at: "2026-12-15T14:00:05.000000+00:00" };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  const streams = {
    async create() { return { audioId: "speed-prev-audio", url: "http://migpt/stream/prev.mp3" }; },
    sourceDuration(audioId: string) { return audioId === "speed-prev-audio" ? 999_000 : undefined; },
  } as unknown as SpeedStreamManager;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        status = "playing";
        speakerPos = 0;
      }
      return true;
    },
    async setPlaying(playing = true) {
      if (playing) setPlayingTrueCalls += 1;
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      if (holdPrepareContext) {
        holdPrepareContext = false;
        contextArrivedResolve?.();
        return new Promise<Record<string, unknown>>((resolve) => {
          releaseContext = resolve;
        });
      }
      return { audio_id: epDirect.episode_id, position: speakerPos, duration: 360_000 };
    },
    async seek(ms) { speakerPos = ms; return true; },
  };

  const controller = new PodcastController(api, speaker, undefined, { streams });

  // 1. 先 1.5 倍速播放 epSpeed（时长来自旧倍速流 999_000ms），再切回 1 倍速播放 epDirect（duration_ms 为 null，progress.duration_ms 为 360_000ms）。
  await controller.setSpeed(1.5);
  await controller.playEpisode(epSpeed.episode_id, true);
  await flushMicrotasks();

  await controller.setSpeed(1);
  // 等待切集进入 epDirect 的 preparePlayback，再拦截一次 getPlaybackContext 并触发 5 秒定时器。
  const contextArrived = new Promise<void>((resolve) => {
    contextArrivedResolve = resolve;
  });
  const playPromise = controller.playEpisode(epDirect.episode_id, false);
  // 切集同步发起旧集 saveCurrentProgress 后再打开 preparePlayback 拦截（preparePlayback 先 sleep(250)）。
  await flushMicrotasks();
  await flushMicrotasks();
  holdPrepareContext = true;
  await contextArrived;

  const startReport = saved.filter((item) => item.episode_id === epDirect.episode_id && item.status === "playing").at(-1);
  assert.ok(startReport);
  assert.equal(startReport.position_ms, 90_000);
  assert.equal(startReport.duration_ms, 360_000, "原速起播绝不能继承上一集倍速流的 999_000ms 时长");

  const savedBeforeTick = saved.length;
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  assert.equal(saved.length, savedBeforeTick, "preparePlayback 尚未完成 seek 时，5 秒定时器不得把 0 位置覆写回 PodSuite");

  releaseContext?.({ audio_id: epDirect.episode_id, position: 0, duration: 360_000 });
  await playPromise;

  // 2. 暂停后连续两次各推进 1_200ms（单次 < 2_000ms，累计 2_400ms >= 2_000ms）→ 必须触发 restartOnResume。
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: epDirect.episode_id,
    position_ms: 91_200,
    duration_ms: 360_000,
    status: "paused",
    updated_at: "2026-12-15T14:01:00.000000+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  remoteProgress = {
    episode_id: epDirect.episode_id,
    position_ms: 92_400,
    duration_ms: 360_000,
    status: "paused",
    updated_at: "2026-12-15T14:02:00.000000+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");

  const setPlayingBefore = setPlayingTrueCalls;
  await controller.handle("继续播放");
  assert.equal(setPlayingTrueCalls, setPlayingBefore, "多次小步同步累计漂移 >= 2 秒后必须重拉流定位，不能直接 setPlaying(true)");
});

test("音箱同步到网页新集或已完播集后，调用 pause/stop 绝不把未播过的新集或已完播集覆写为 paused/stopped", async () => {
  const epOld = makeEpisode({ episode_id: "guard-old", title: "第1集", episode: 1, duration_ms: 300_000 });
  const epWeb = makeEpisode({ episode_id: "guard-web", title: "第2集", episode: 2, duration_ms: 300_000 });
  let remoteProgress: Progress | null = null;
  const saved: Progress[] = [];

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) { return id === epWeb.episode_id ? { ...epWeb } : { ...epOld }; },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T15:00:00.000000+00:00",
      };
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
    async getPlaybackContext() { return { audio_id: epOld.episode_id, position: 30_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  const controller = new PodcastController(api, speaker);
  await controller.playEpisode(epOld.episode_id, true);
  await controller.handle("暂停播客");

  // 网页端切到 epWeb 并正在播放，小爱非播放态同步到 epWeb（restartOnResume = true）。
  remoteProgress = {
    episode_id: epWeb.episode_id,
    position_ms: 120_000,
    duration_ms: 300_000,
    status: "playing",
    updated_at: "2026-12-15T15:05:00.000000+00:00",
  };
  await controller.syncCurrentFromPodsuite(true, "paused");
  assert.equal(controller.current?.episode_id, epWeb.episode_id);

  const savedBefore = saved.length;
  await controller.handle("暂停播客");
  await controller.handle("停止播客");
  assert.equal(saved.length, savedBefore, "音箱从未播过同步来的 epWeb，pause/stop 绝不可向 PodSuite 写回 paused/stopped");

  // 已完播集同样绝不可被 pause/stop 覆写
  controller.current!.progress = {
    episode_id: epWeb.episode_id,
    position_ms: 300_000,
    duration_ms: 300_000,
    status: "completed",
    updated_at: "2026-12-15T15:10:00.000000+00:00",
  };
  await controller.handle("暂停播客");
  await controller.handle("停止播客");
  assert.equal(saved.length, savedBefore, "已完播集绝不可被 pause/stop 覆写");
});

test("startEpisode 播报提示音期间收到非播放态状态轮询时，不被 PodSuite 最新旧集覆写且正常起播目标历史集", async (t) => {
  const epOld = makeEpisode({
    episode_id: "race-zhong-an-6",
    podcast_id: "pod-zhongan",
    podcast_title: "重案六组",
    title: "006 开始收网",
    season: 1,
    episode: 6,
    duration_ms: 775_000,
    progress: {
      episode_id: "race-zhong-an-6",
      position_ms: 33_000,
      duration_ms: 775_000,
      status: "paused",
      updated_at: "2026-12-15T15:00:00.000000+00:00",
    },
  });
  const epHistory = makeEpisode({
    episode_id: "race-lingjing-1111",
    podcast_id: "pod-lingjing",
    podcast_title: "灵境行者",
    title: "1111 开门（1）",
    season: 11,
    episode: 1111,
    duration_ms: 540_000,
    progress: {
      episode_id: "race-lingjing-1111",
      position_ms: 65_000,
      duration_ms: 540_000,
      status: "paused",
      updated_at: "2026-12-14T08:00:00.000000+00:00",
    },
  });

  let remoteProgress: Progress | null = epOld.progress ?? null;
  let getCurrentCalls = 0;
  let holdNextSpeak = false;
  let releaseSpeak: (() => void) | undefined;
  const spoken: string[] = [];
  const playedAudioIds: string[] = [];
  const saved: Progress[] = [];
  const seeks: number[] = [];
  let status: "playing" | "paused" | "idle" = "idle";
  let saveSeq = 0;

  const api = {
    async getCurrentProgress() {
      getCurrentCalls += 1;
      return remoteProgress;
    },
    async getEpisode(id: string) {
      if (id === epOld.episode_id) return { ...epOld };
      if (id === epHistory.episode_id) return { ...epHistory };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      saveSeq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T15:05:${String(saveSeq).padStart(2, "0")}.000000+00:00`,
      };
      saved.push(result);
      remoteProgress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.text) {
        spoken.push(options.text);
        if (holdNextSpeak) {
          holdNextSpeak = false;
          await new Promise<void>((resolve) => {
            releaseSpeak = resolve;
          });
        }
        return true;
      }
      if (options.url) {
        playedAudioIds.push(String(options.audioId || ""));
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() {
      const currentAudio = playedAudioIds.at(-1) ?? epOld.episode_id;
      return { audio_id: currentAudio, position: 33_000, duration: 540_000 };
    },
    async seek(ms) { seeks.push(ms); return true; },
  };

  t.mock.timers.enable({ apis: ["Date"], now: 5_000_000 });
  const controller = new PodcastController(api, speaker);

  // 1. 先在小爱播放并暂停《重案六组》第 6 集
  await controller.playEpisode(epOld.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(status, "paused");
  assert.equal(controller.current?.episode_id, epOld.episode_id);

  // 2. 超过 5 秒冷却后，点播历史更早的《灵境行者》第 11 季第 1111 集，并阻塞在 TTS 播报中
  t.mock.timers.setTime(5_000_000 + 10_000);
  holdNextSpeak = true;
  const playPromise = controller.playEpisode(epHistory.episode_id, false);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseSpeak, "应已进入 TTS 播报提示音阶段");
  assert.match(spoken.at(-1) || "", /继续播放《灵境行者》第11季第1111集/);
  // 旧集《重案六组》已被异步保存为 PodSuite 最新时间戳记录
  assert.equal(remoteProgress?.episode_id, epOld.episode_id);

  // 3. TTS 播报期间音箱仍为 paused，网页端 5 秒轮询调用 currentForStatus("paused")
  const getCurrentBefore = getCurrentCalls;
  const polled = await controller.currentForStatus("paused");
  assert.equal(getCurrentCalls, getCurrentBefore, "起播 TTS 期间不得发起远端同步覆盖本地新选节目");
  assert.equal(polled?.episode_id, epHistory.episode_id);
  assert.equal(controller.current?.episode_id, epHistory.episode_id);

  // 4. 释放 TTS 后必须顺利执行 playFrom 起播目标集并上报 playing
  releaseSpeak?.();
  const result = await playPromise;
  await flushMicrotasks();

  assert.equal(result.handled, true);
  assert.notEqual(result.failed, true);
  assert.equal(playedAudioIds.at(-1), epHistory.episode_id, "TTS 播完后必须真正起播《灵境行者》第1111集");
  assert.equal(seeks.at(-1), 65_000);
  assert.equal(controller.current?.episode_id, epHistory.episode_id);
  assert.equal(
    saved.some((item) => item.episode_id === epHistory.episode_id && item.status === "playing"),
    true,
    "新集起播后必须向 PodSuite 上报 playing",
  );
});

test("倍速流创建、下发播放与 playing 上报在途期间均不被轮询覆写；主动暂停后立即可恢复跨端同步", async (t) => {
  const epOld = makeEpisode({
    episode_id: "stage-old",
    podcast_id: "pod-old",
    podcast_title: "旧书",
    title: "第1集",
    season: 1,
    episode: 1,
    duration_ms: 300_000,
    progress: {
      episode_id: "stage-old",
      position_ms: 20_000,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-15T16:00:00.000000+00:00",
    },
  });
  const epTarget = makeEpisode({
    episode_id: "stage-target",
    podcast_id: "pod-target",
    podcast_title: "目标书",
    title: "第2集",
    season: 1,
    episode: 2,
    duration_ms: 360_000,
    progress: {
      episode_id: "stage-target",
      position_ms: 45_000,
      duration_ms: 360_000,
      status: "paused",
      updated_at: "2026-12-14T10:00:00.000000+00:00",
    },
  });
  const epWebLatest = makeEpisode({
    episode_id: "stage-web-latest",
    podcast_id: "pod-web",
    podcast_title: "网页新书",
    title: "第9集",
    season: 1,
    episode: 9,
    duration_ms: 400_000,
  });

  let remoteProgress: Progress | null = epOld.progress ?? null;
  let holdStreamCreate = false;
  let releaseStreamCreate: (() => void) | undefined;
  let holdAudioPlay = false;
  let releaseAudioPlay: (() => void) | undefined;
  let holdTargetPlayingSave = false;
  let releaseTargetPlayingSave: (() => void) | undefined;
  const playedAudioIds: string[] = [];
  let status: "playing" | "paused" | "idle" = "idle";
  let seq = 0;

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === epOld.episode_id) return { ...epOld };
      if (id === epTarget.episode_id) return { ...epTarget };
      if (id === epWebLatest.episode_id) return { ...epWebLatest };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      if (holdTargetPlayingSave && episodeId === epTarget.episode_id && progress.status === "playing") {
        holdTargetPlayingSave = false;
        await new Promise<void>((resolve) => {
          releaseTargetPlayingSave = resolve;
        });
      }
      seq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T16:10:${String(seq).padStart(2, "0")}.000000+00:00`,
      };
      remoteProgress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  let streamSeq = 0;
  const streams = {
    async create() {
      streamSeq += 1;
      const id = `speed-stage-${streamSeq}`;
      if (holdStreamCreate) {
        holdStreamCreate = false;
        await new Promise<void>((resolve) => {
          releaseStreamCreate = resolve;
        });
      }
      return { audioId: id, url: `http://migpt/stream/${id}.mp3` };
    },
    sourceDuration() { return undefined; },
  } as unknown as SpeedStreamManager;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) {
        if (holdAudioPlay) {
          holdAudioPlay = false;
          await new Promise<void>((resolve) => {
            releaseAudioPlay = resolve;
          });
        }
        playedAudioIds.push(String(options.audioId || ""));
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: epOld.episode_id, position: 20_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  t.mock.timers.enable({ apis: ["Date"], now: 6_000_000 });
  const controller = new PodcastController(api, speaker, undefined, { streams });

  await controller.setSpeed(1.3);
  await controller.playEpisode(epOld.episode_id, true);
  await controller.handle("暂停播客");
  assert.equal(status, "paused");

  // 超过 5 秒冷却，依次阻塞 streams.create、speaker.play 和 reportStartedPlayback
  t.mock.timers.setTime(6_000_000 + 10_000);
  holdStreamCreate = true;
  holdAudioPlay = true;
  holdTargetPlayingSave = true;

  const playPromise = controller.playEpisode(epTarget.episode_id, false);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseStreamCreate, "应停留在倍速流创建阶段");

  // 窗口 1：streams.create 期间轮询不得覆写
  assert.equal((await controller.currentForStatus("paused"))?.episode_id, epTarget.episode_id);
  releaseStreamCreate?.();
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseAudioPlay, "应停留在下发 speaker.play 阶段");

  // 窗口 2：speaker.play 下发期间轮询不得覆写
  assert.equal((await controller.currentForStatus("paused"))?.episode_id, epTarget.episode_id);
  releaseAudioPlay?.();
  await playPromise;
  await flushMicrotasks();
  assert.ok(releaseTargetPlayingSave, "playFrom 已返回但新集 playing 上报仍在途");

  // 窗口 3：playing 上报尚未落盘、音箱若暂报 paused 时轮询仍不得把旧集拉回覆写
  assert.equal((await controller.currentForStatus("paused"))?.episode_id, epTarget.episode_id);
  assert.equal(playedAudioIds.length >= 2, true);

  // 若用户在 playing 上报在途时主动暂停（推进 stateVersion），pendingStartReportVersion 立即失效，
  // 随后网页端切到新书后轮询可立刻正常同步。
  await controller.handle("暂停播客");
  remoteProgress = {
    episode_id: epWebLatest.episode_id,
    position_ms: 88_000,
    duration_ms: 400_000,
    status: "playing",
    updated_at: "2026-12-15T16:20:00.000000+00:00",
  };
  t.mock.timers.setTime(6_000_000 + 20_000);
  const syncedAfterPause = await controller.currentForStatus("paused");
  assert.equal(syncedAfterPause?.episode_id, epWebLatest.episode_id, "主动暂停后不应被旧在途上报阻塞跨端同步");

  // 释放旧的在途上报，确认不会污染已同步的网页新书
  releaseTargetPlayingSave?.();
  await flushMicrotasks();
  assert.equal(controller.current?.episode_id, epWebLatest.episode_id);
});

test("起播 TTS 期间并发点播新集 C 时：旧集 B 被版本守卫中止且不提前解除对 C 的轮询保护", async (t) => {
  const epA = makeEpisode({
    episode_id: "reenter-a",
    title: "第1集",
    episode: 1,
    progress: {
      episode_id: "reenter-a",
      position_ms: 10_000,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-15T17:00:00.000000+00:00",
    },
  });
  const epB = makeEpisode({
    episode_id: "reenter-b",
    title: "第2集",
    episode: 2,
    progress: {
      episode_id: "reenter-b",
      position_ms: 0,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-14T10:00:00.000000+00:00",
    },
  });
  const epC = makeEpisode({
    episode_id: "reenter-c",
    title: "第3集",
    episode: 3,
    progress: {
      episode_id: "reenter-c",
      position_ms: 0,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-14T11:00:00.000000+00:00",
    },
  });

  let remoteProgress: Progress | null = epA.progress ?? null;
  const speakReleases: Array<() => void> = [];
  let holdSpeaks = false;
  const playedAudioIds: string[] = [];
  let status: "playing" | "paused" | "idle" = "idle";
  let seq = 0;

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === epA.episode_id) return { ...epA };
      if (id === epB.episode_id) return { ...epB };
      if (id === epC.episode_id) return { ...epC };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      seq += 1;
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: `2026-12-15T17:05:${String(seq).padStart(2, "0")}.000000+00:00`,
      };
      remoteProgress = result;
      return result;
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.text) {
        if (holdSpeaks) {
          await new Promise<void>((resolve) => {
            speakReleases.push(resolve);
          });
        }
        return true;
      }
      if (options.url) {
        playedAudioIds.push(String(options.audioId || ""));
        status = "playing";
      }
      return true;
    },
    async setPlaying(playing = true) { status = playing ? "playing" : "paused"; return true; },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: epA.episode_id, position: 10_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  t.mock.timers.enable({ apis: ["Date"], now: 7_000_000 });
  const controller = new PodcastController(api, speaker);

  await controller.playEpisode(epA.episode_id, true);
  await controller.handle("暂停播客");
  t.mock.timers.setTime(7_000_000 + 10_000);

  // 开启 TTS 阻塞：先点 B，再在 B 播报期间紧接着点 C
  holdSpeaks = true;
  const playB = controller.playEpisode(epB.episode_id, true);
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(speakReleases.length, 1, "B 应正在播报提示音");

  const playC = controller.playEpisode(epC.episode_id, true);
  await flushMicrotasks();
  await flushMicrotasks();

  // 释放 B 的 TTS：B 因 stateVersion 过期中止并退出 finally，此时 C 进入 TTS 且仍必须受保护
  speakReleases[0]?.();
  await playB;
  await flushMicrotasks();
  await flushMicrotasks();
  assert.equal(speakReleases.length, 2, "C 应正在播报提示音");

  // 此时轮询到达，PodSuite 仍是最新时间戳的旧集 A：绝不能覆写 C
  const polledDuringC = await controller.currentForStatus("paused");
  assert.equal(polledDuringC?.episode_id, epC.episode_id);

  // 释放 C 的 TTS：只起播了 C，从未起播 B
  speakReleases[1]?.();
  await playC;
  await flushMicrotasks();

  assert.equal(playedAudioIds.includes(epB.episode_id), false, "已被覆盖的旧集 B 不应起播");
  assert.equal(playedAudioIds.at(-1), epC.episode_id, "最终必须成功起播新集 C");
  assert.equal(controller.current?.episode_id, epC.episode_id);
});

test("resume 直接恢复播放（setPlaying(true)）期间收到状态轮询时，不被远端覆写且正常完成 playing 上报", async (t) => {
  const epCurrent = makeEpisode({
    episode_id: "resume-guard-current",
    title: "第1集",
    episode: 1,
    duration_ms: 300_000,
    progress: {
      episode_id: "resume-guard-current",
      position_ms: 50_000,
      duration_ms: 300_000,
      status: "paused",
      updated_at: "2026-12-15T18:00:00.000000+00:00",
    },
  });
  const epRemote = makeEpisode({
    episode_id: "resume-guard-remote",
    podcast_id: "pod-other",
    podcast_title: "另一本书",
    title: "第8集",
    season: 1,
    episode: 8,
    duration_ms: 300_000,
  });

  let remoteProgress: Progress | null = epCurrent.progress ?? null;
  let holdSetPlayingTrue = false;
  let releaseSetPlayingTrue: (() => void) | undefined;
  const saved: Progress[] = [];
  let status: "playing" | "paused" | "idle" = "idle";

  const api = {
    async getCurrentProgress() { return remoteProgress; },
    async getEpisode(id: string) {
      if (id === epCurrent.episode_id) return { ...epCurrent };
      if (id === epRemote.episode_id) return { ...epRemote };
      throw new Error(`unexpected ${id}`);
    },
    async saveProgress(episodeId: string, progress: Omit<Progress, "episode_id">) {
      const result: Progress = {
        episode_id: episodeId,
        ...progress,
        updated_at: "2026-12-15T18:00:05.000000+00:00",
      };
      saved.push(result);
      return result;
    },
  } as unknown as PodcastApiClient;

  const speaker: PodcastSpeaker = {
    async abortXiaoAI() { return true; },
    async play(options) {
      if (options.url) status = "playing";
      return true;
    },
    async setPlaying(playing = true) {
      if (playing && holdSetPlayingTrue) {
        holdSetPlayingTrue = false;
        await new Promise<void>((resolve) => {
          releaseSetPlayingTrue = resolve;
        });
      }
      status = playing ? "playing" : "paused";
      return true;
    },
    async stop() { status = "idle"; return true; },
    async getPlaying() { return status; },
    async getPlaybackContext() { return { audio_id: epCurrent.episode_id, position: 50_000, duration: 300_000 }; },
    async seek() { return true; },
  };

  t.mock.timers.enable({ apis: ["Date"], now: 8_000_000 });
  const controller = new PodcastController(api, speaker);

  await controller.playEpisode(epCurrent.episode_id, true);
  await controller.handle("暂停播客");
  await flushMicrotasks();

  // 先确保 resume 入口同步时不换书，待进入 speaker.setPlaying(true) 后远端出现新记录并遇到状态轮询
  t.mock.timers.setTime(8_000_000 + 10_000);
  holdSetPlayingTrue = true;
  const resumePromise = controller.handle("继续播放");
  await flushMicrotasks();
  await flushMicrotasks();
  assert.ok(releaseSetPlayingTrue, "应停留在 speaker.setPlaying(true) 阶段");

  remoteProgress = {
    episode_id: epRemote.episode_id,
    position_ms: 99_000,
    duration_ms: 300_000,
    status: "paused",
    updated_at: "2026-12-15T18:10:00.000000+00:00",
  };
  t.mock.timers.setTime(8_000_000 + 20_000);
  const polledDuringResume = await controller.currentForStatus("paused");
  assert.equal(polledDuringResume?.episode_id, epCurrent.episode_id, "直接恢复播放期间不得被轮询覆写");

  const savedBeforeRelease = saved.length;
  releaseSetPlayingTrue?.();
  await resumePromise;

  assert.equal(controller.current?.episode_id, epCurrent.episode_id);
  assert.equal(
    saved.slice(savedBeforeRelease).some((item) => item.episode_id === epCurrent.episode_id && item.status === "playing"),
    true,
    "恢复播放完成后必须正常上报 playing",
  );
});
