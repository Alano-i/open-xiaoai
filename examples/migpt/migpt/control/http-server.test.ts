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
