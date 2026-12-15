/** MiGPT 管理 HTTP 服务路由回归测试，重点校验 /api/migpt/v1/episodes/resolve 参数透传与错误码。 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ControlServer, type MigptRuntimeConfig } from "./http-server.js";
import type { PodcastController, PodcastSpeaker } from "../podcast/controller.js";
import type { ConversationStore, JsonStore } from "../persistence.js";

test("GET /api/migpt/v1/episodes/resolve 保留 podcast_id 尾随空格并区分 400/404/502", async () => {
  const received: Array<[string, number | undefined, number | undefined]> = [];
  let mode: "ok" | "not-found" | "error" = "ok";
  const controller = {
    async resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
      received.push([podcastId, season, episode]);
      if (mode === "not-found") return undefined;
      if (mode === "error") throw new Error("PodSuite timeout");
      return {
        episode_id: "ep-975",
        podcast_id: podcastId,
        podcast_title: "灵境行者",
        title: "第975集",
        season: season ?? 9,
        episode: episode ?? 975,
        audio_url: "https://example.com/975.mp3",
      };
    },
  } as unknown as PodcastController;

  const config: MigptRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    apiToken: "",
    podsuiteUrl: "http://podsuite.local",
    podsuiteToken: "",
    openai: { baseURL: "", apiKey: "", model: "" },
    prompt: { system: "" },
    devices: [],
  };
  const control = new ControlServer(
    config,
    {} as JsonStore<MigptRuntimeConfig>,
    controller,
    {} as PodcastSpeaker,
    { list: () => [] } as unknown as ConversationStore,
    ".",
  );
  const rawServer = (control as unknown as { server: Server }).server;
  await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = rawServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. podcast_id 含尾随空格时必须原样透传，不能被 .trim() 改变
    const rawPodcastId = "灵境行者\u001f卖报小郎君\u001f主播B ";
    const okRes = await fetch(`${baseUrl}/api/migpt/v1/episodes/resolve?podcast_id=${encodeURIComponent(rawPodcastId)}&season=9&episode=975`);
    assert.equal(okRes.status, 200);
    const okData = (await okRes.json()) as { podcast_id: string; episode_id: string };
    assert.equal(okData.podcast_id, rawPodcastId);
    assert.deepEqual(received[0], [rawPodcastId, 9, 975]);

    // 2. 仅空白字符或缺失 podcast_id 返回 400
    const badRes = await fetch(`${baseUrl}/api/migpt/v1/episodes/resolve?podcast_id=%20%20`);
    assert.equal(badRes.status, 400);

    // 3. resolvePodcastEpisode 返回 undefined 时返回 404
    mode = "not-found";
    const notFoundRes = await fetch(`${baseUrl}/api/migpt/v1/episodes/resolve?podcast_id=${encodeURIComponent(rawPodcastId)}&episode=9999`);
    assert.equal(notFoundRes.status, 404);

    // 4. PodSuite 故障抛出异常时返回 502
    mode = "error";
    const errRes = await fetch(`${baseUrl}/api/migpt/v1/episodes/resolve?podcast_id=${encodeURIComponent(rawPodcastId)}`);
    assert.equal(errRes.status, 502);
  } finally {
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
  }
});

test("GET /api/migpt/v1/episodes/:id/played 与 POST /api/migpt/v1/player/play 透传 limit 与 from_start", async () => {
  const playedCalls: Array<[string, number | undefined]> = [];
  const playCalls: Array<[string, boolean]> = [];
  const controller = {
    async playedEpisodes(episodeId: string, limit?: number) {
      playedCalls.push([episodeId, limit]);
      return [{ episode_id: "ep-974", title: "第974集", season: 9, episode: 974 }];
    },
    async playEpisode(episodeId: string, fromStart = false) {
      playCalls.push([episodeId, fromStart]);
      return { handled: true };
    },
  } as unknown as PodcastController;

  const config: MigptRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    apiToken: "",
    podsuiteUrl: "http://podsuite.local",
    podsuiteToken: "",
    openai: { baseURL: "", apiKey: "", model: "" },
    prompt: { system: "" },
    devices: [],
  };
  const control = new ControlServer(
    config,
    {} as JsonStore<MigptRuntimeConfig>,
    controller,
    {} as PodcastSpeaker,
    { list: () => [] } as unknown as ConversationStore,
    ".",
  );
  const rawServer = (control as unknown as { server: Server }).server;
  await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = rawServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const playedRes = await fetch(`${baseUrl}/api/migpt/v1/episodes/ep-975/played?limit=50`);
    assert.equal(playedRes.status, 200);
    const playedData = (await playedRes.json()) as Array<{ episode_id: string }>;
    assert.equal(playedData[0]?.episode_id, "ep-974");
    assert.deepEqual(playedCalls, [["ep-975", 50]]);

    const playRestartRes = await fetch(`${baseUrl}/api/migpt/v1/player/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ episode_id: "ep-974", from_start: true }),
    });
    assert.equal(playRestartRes.status, 200);

    const playDefaultRes = await fetch(`${baseUrl}/api/migpt/v1/player/play`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ episode_id: "ep-976" }),
    });
    assert.equal(playDefaultRes.status, 200);

    assert.deepEqual(playCalls, [
      ["ep-974", true],
      ["ep-976", false],
    ]);
  } finally {
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
  }
});

test("GET /api/migpt/v1/status 仅查询一次音箱播放态并透传给 currentForStatus", async () => {
  const getPlayingCalls: Array<boolean | undefined> = [];
  const currentStatusArgs: Array<string | undefined> = [];
  const episode = {
    episode_id: "ep-1069",
    podcast_id: "pod-1",
    podcast_title: "灵境行者",
    title: "第1069集",
    season: 10,
    episode: 1069,
    audio_url: "https://example.com/1069.mp3",
    duration_ms: 300_000,
    progress: { episode_id: "ep-1069", position_ms: 95_000, duration_ms: 300_000, status: "paused" },
  };
  const controller = {
    speed: 1,
    timerUntil: undefined,
    async currentForStatus(speakerStatus?: "playing" | "paused" | "idle") {
      currentStatusArgs.push(speakerStatus);
      return episode;
    },
    playbackForStatus(context: Record<string, unknown>) {
      return { ...context, position_ms: 95_000, duration_ms: 300_000 };
    },
  } as unknown as PodcastController;
  const speaker = {
    async getPlaying(sync?: boolean) {
      getPlayingCalls.push(sync);
      return "paused" as const;
    },
    async getPlaybackContext() {
      return { position: 10_000, duration: 999_000 };
    },
  } as unknown as PodcastSpeaker;

  const config: MigptRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    apiToken: "",
    podsuiteUrl: "http://podsuite.local",
    podsuiteToken: "",
    openai: { baseURL: "", apiKey: "", model: "" },
    prompt: { system: "" },
    devices: [],
  };
  const control = new ControlServer(
    config,
    {} as JsonStore<MigptRuntimeConfig>,
    controller,
    speaker,
    { list: () => [] } as unknown as ConversationStore,
    ".",
  );
  const rawServer = (control as unknown as { server: Server }).server;
  await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = rawServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const res = await fetch(`${baseUrl}/api/migpt/v1/status`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      status: string;
      current: { episode_id: string };
      playback: { position_ms: number; duration_ms: number };
    };
    assert.equal(data.status, "paused");
    assert.equal(data.current.episode_id, "ep-1069");
    assert.equal(data.playback.position_ms, 95_000);
    assert.equal(data.playback.duration_ms, 300_000);
    assert.deepEqual(getPlayingCalls, [true]);
    assert.deepEqual(currentStatusArgs, ["paused"]);
  } finally {
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
  }
});

test("GET /api/migpt/v1/podcasts/suggest 透传 browse 与 limit 并在合法区间内夹紧", async () => {
  const calls: Array<[string, { browse?: boolean; limit?: number } | undefined]> = [];
  const controller = {
    async suggestPodcasts(query: string, options?: { browse?: boolean; limit?: number }) {
      calls.push([query, options]);
      return [{ id: "pod-1", title: "灵境行者", cover_url: "https://example.com/a.jpg" }];
    },
  } as unknown as PodcastController;

  const config: MigptRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    apiToken: "",
    podsuiteUrl: "http://podsuite.local",
    podsuiteToken: "",
    openai: { baseURL: "", apiKey: "", model: "" },
    prompt: { system: "" },
    devices: [],
  };
  const control = new ControlServer(
    config,
    {} as JsonStore<MigptRuntimeConfig>,
    controller,
    {} as PodcastSpeaker,
    { list: () => [] } as unknown as ConversationStore,
    ".",
  );
  const rawServer = (control as unknown as { server: Server }).server;
  await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = rawServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const browseRes = await fetch(`${baseUrl}/api/migpt/v1/podcasts/suggest?q=&browse=true&limit=60`);
    assert.equal(browseRes.status, 200);
    const clampedRes = await fetch(`${baseUrl}/api/migpt/v1/podcasts/suggest?q=ljxz&limit=999`);
    assert.equal(clampedRes.status, 200);
    const plainRes = await fetch(`${baseUrl}/api/migpt/v1/podcasts/suggest?q=jianlai`);
    assert.equal(plainRes.status, 200);
    assert.deepEqual(calls, [
      ["", { browse: true, limit: 60 }],
      ["ljxz", { limit: 100 }],
      ["jianlai", undefined],
    ]);
  } finally {
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
  }
});
