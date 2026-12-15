/** MiGPT 播客意图执行器，负责季集询问、续播、播放器控制和进度同步。 */
import { sleep } from "@mi-gpt/utils";
import { chineseNumber, parsePodcastCommand, type PodcastIntent } from "./command-parser.js";
import { PodcastApiClient } from "./api-client.js";
import { PLAYBACK_SPEEDS, isSupportedSpeed, type SpeedStreamManager } from "./speed-stream.js";
import type { Episode } from "./types.js";

export interface PodcastSpeaker {
  abortXiaoAI(): Promise<boolean>;
  play(options: { text?: string; url?: string; audioId?: string; durationMs?: number | null; blocking?: boolean }): Promise<boolean>;
  setPlaying(playing?: boolean): Promise<boolean>;
  interruptOutput?(): Promise<boolean>;
  stop(): Promise<boolean>;
  getPlaying(sync?: boolean): Promise<"playing" | "paused" | "idle">;
  getPlaybackContext(): Promise<Record<string, unknown>>;
  seek(positionMs: number): Promise<boolean>;
  /** 管理页调节音量用；播客控制流程本身不依赖。 */
  setVolume?(volume: number): Promise<boolean>;
  suppressMicEcho?: (milliseconds?: number, text?: string) => void;
}

export interface ConversationSink {
  append(entry: Record<string, unknown>): void;
}

export interface PodcastHandleResult {
  handled: boolean;
  text?: string;
  /** 是否需要由 MiGPT 主消息队列播报 text；HTTP 控制调用也可忽略。 */
  speak?: boolean;
  /** 指令未能执行（找不到节目、播放失败等）。管理页据此显示警告而不是成功提示。 */
  failed?: boolean;
}

/**
 * 当前正在播放的倍速流。音箱上报的位置是流内时间，
 * 原始位置 = baseMs + 流内位置 × speed；原速直连播放时为 undefined。
 */
interface ActiveStream {
  episodeId: string;
  audioId: string;
  speed: number;
  baseMs: number;
}

export interface PodcastControllerOptions {
  /** 倍速转码服务；未提供时只能原速播放。 */
  streams?: SpeedStreamManager;
}

interface LocalState {
  current?: Episode;
  pendingQuery?: string;
  pendingPodcastId?: string;
  pendingSeason?: number;
  pendingEpisode?: number;
  timerUntil?: number;
}

const state: LocalState = {};
let timer: ReturnType<typeof setTimeout> | undefined;

/** 开始播放（含跳转、切换倍速）后，播放器装载新音频期间仍会上报旧音频，完播检测在此时间内继续等待。 */
const PLAYBACK_LOAD_WINDOW_MS = 10_000;
/** 倍速播放时目标位置距结尾不足这么多毫秒就直接按播完处理：ffmpeg 从结尾转码几乎没有内容，播放器会拿不到音频。 */
const STREAM_END_MARGIN_MS = 2_000;

/** 断点距结尾不足这么多毫秒时视为已播完，续播改为从头开始（从结尾续播听不到内容，倍速流还会转码出空音频）。 */
const END_RESUME_MARGIN_MS = 5_000;
/** 状态接口冷启动无记录时查询 PodSuite 的最小间隔（毫秒）。 */
const RESTORE_COOLDOWN_MS = 30_000;
/** 音箱非播放态下状态接口同步 PodSuite 进度的冷却间隔（毫秒）。 */
const SYNC_COOLDOWN_MS = 5_000;
/** 双向同步单次请求 PodSuite 的超时保护（毫秒）。 */
const SYNC_TIMEOUT_MS = 2_000;
/** 同集无时间戳或判定是否需重启拉流的位置变化阈值（毫秒）。 */
const SYNC_POSITION_DIFF_MS = 2_000;
/** 播放中语音唤醒压低音箱后的保护窗（毫秒），避免紧随其后的语音指令误判为非播放态而触发远端覆写。 */
const WAKE_PAUSE_WINDOW_MS = 15_000;

/** 提取 ISO 字符串中秒及可选小数秒部分，用于同毫秒下的微秒/纳秒级精确比较。 */
const ISO_FRACTION_RE = /(?:T|\s)\d{2}:\d{2}:\d{2}(?:\.(\d+))?/;

/** 判断时间戳字符串是否为可解析的有效时间（空字符串或非法格式返回 false）。 */
function hasValidUpdatedAt(value?: string): boolean {
  const text = (value || "").trim();
  return Boolean(text && Number.isFinite(Date.parse(text)));
}

/**
 * 比较两个 ISO 时间戳字符串的新旧（> 0 表示 remote 更新，< 0 表示 local 更新，0 表示相同）。
 * 与前端 comparePlaybackTimestamp 规则保持一致：
 * - 非法或空字符串视为无效（两侧均无效返回 0，仅一侧有效则有效侧更大）；
 * - 毫秒不等时直接按毫秒比较；
 * - 毫秒相等时提取 ISO 小数秒并右补零对齐长度比较，正确区分整秒与微秒、同刻不同时区/精度后缀。
 */
export function compareUpdatedAt(remote?: string, local?: string): number {
  const remoteText = (remote || "").trim();
  const localText = (local || "").trim();
  const remoteMs = remoteText ? Date.parse(remoteText) : Number.NaN;
  const localMs = localText ? Date.parse(localText) : Number.NaN;
  const remoteValid = Number.isFinite(remoteMs);
  const localValid = Number.isFinite(localMs);
  if (!remoteValid && !localValid) return 0;
  if (!remoteValid) return -1;
  if (!localValid) return 1;
  if (remoteMs !== localMs) return remoteMs > localMs ? 1 : -1;

  const remoteMatch = ISO_FRACTION_RE.exec(remoteText);
  const localMatch = ISO_FRACTION_RE.exec(localText);
  if (remoteMatch && localMatch) {
    const remoteFrac = remoteMatch[1] || "";
    const localFrac = localMatch[1] || "";
    const maxLen = Math.max(remoteFrac.length, localFrac.length);
    const paddedRemote = remoteFrac.padEnd(maxLen, "0");
    const paddedLocal = localFrac.padEnd(maxLen, "0");
    if (paddedRemote === paddedLocal) return 0;
    return paddedRemote > paddedLocal ? 1 : -1;
  }
  if (remoteText === localText) return 0;
  return remoteText > localText ? 1 : -1;
}

/** 为远程同步请求加超时保护，正常完成时及时清理定时器且不阻挡进程退出。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timerId = setTimeout(() => resolve(undefined), timeoutMs);
    timerId.unref?.();
  });
  return Promise.race([
    promise.catch(() => undefined),
    timeout,
  ]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
}

/** 续播的起始位置：已完成或断点已在结尾附近时从头播放。 */
function resumePosition(episode: Episode) {
  const progress = episode.progress;
  if (!progress || progress.status === "completed") return 0;
  const position = Number(progress.position_ms || 0);
  const duration = Number(episode.duration_ms || progress.duration_ms || 0);
  return duration > 0 && position >= duration - END_RESUME_MARGIN_MS ? 0 : position;
}

function contextNumber(context: Record<string, unknown>, names: string[]): number | undefined {
  for (const name of names) {
    const value = context[name];
    if (typeof value === "number" && Number.isFinite(value)) return normalizePosition(value);
    if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)) {
      const numeric = Number(value);
      return normalizePosition(numeric);
    }
  }
  return undefined;
}

function normalizePosition(value: number) {
  return process.env.MIGPT_POSITION_UNIT === "s" ? Math.round(value * 1000) : Math.round(value);
}

export class PodcastController {
  private readonly api: PodcastApiClient;
  private completionTimer?: ReturnType<typeof setTimeout>;
  private completionGeneration = 0;
  private speechTail: Promise<void> = Promise.resolve();
  private speechGeneration = 0;
  readonly streams?: SpeedStreamManager;
  /** 用户选择的倍速，对之后开始的每一次播放生效。 */
  private desiredSpeed = 1;
  private activeStream?: ActiveStream;
  /**
   * 暂停期间切换了倍速或拖动了进度：转码流无法原地变速或跳转，
   * 继续播放时需要从 PodSuite 保存的断点重新拉流。
   */
  private restartOnResume = false;
  /** 最近一次下发播放的时间，用于判断播放器是否仍在装载新音频。 */
  private playStartedAt = 0;
  /** 本地状态版本号：每次播放、切集、暂停、停止、跳转、完播或重置流时自增，用于丢弃并发滞后的远端同步响应。 */
  private stateVersion = 0;
  /** 最近一次冷启动恢复查询 PodSuite 的时间戳（毫秒）。 */
  private restoreCheckedAt = 0;
  /** 最近一次双向进度同步查询 PodSuite 的时间戳（毫秒）。 */
  private syncCheckedAt = 0;
  /** 在途的上一集暂停断点保存任务：新集起播上报前先短暂等待，避免旧集 paused 晚到覆写新集 playing。 */
  private pendingPrevSave?: Promise<unknown>;
  /** 播放中触发语音唤醒（pauseForWake(true)）后的保护截止时间戳，防止紧随的语音指令误走非播放态同步。 */
  private wakePausedUntil = 0;
  /** 原速续播等待 preparePlayback 完成 seek 期间的保护标记，防止 5 秒定时器把尚未跳转的 0 位置覆写回 PodSuite。 */
  private seekingInitialPosition = false;
  /** 同集远端小步同步期间记住的初始音箱断点锚点，防止多次 < 2 秒微调累积漂移却不置位 restartOnResume。 */
  private syncedAnchorPosMs?: number;
  /** 正在执行起播/恢复流程（TTS 提示音、创建倍速流、下发播放或恢复播放）的并发计数，期间禁止远端同步覆写本地新选节目。 */
  private startingPlaybackCount = 0;
  /** 起播成功后尚未落盘的新集 playing 上报版本号：与当前 stateVersion 一致时屏蔽远端同步，避免趁上报在途把 PodSuite 旧集拉回覆写。 */
  private pendingStartReportVersion?: number;

  constructor(
    api: PodcastApiClient,
    private readonly speaker: PodcastSpeaker,
    private readonly conversations?: ConversationSink,
    options: PodcastControllerOptions = {},
  ) {
    this.api = api;
    this.streams = options.streams;
    // 播放中每 5 秒上报一次位置，保持与 PodSuite 网页端实时同步，异常断电也能在最近位置续播。
    const progressTimer = setInterval(() => {
      const timerVersion = this.stateVersion;
      if (this.seekingInitialPosition || this.startingPlaybackCount > 0) return;
      void this.speaker.getPlaying(true).then((status) => {
        if (
          status === "playing"
          && !this.seekingInitialPosition
          && this.startingPlaybackCount === 0
          && timerVersion === this.stateVersion
        ) {
          void this.saveCurrentProgress("playing", undefined, {
            expectedVersion: timerVersion,
            abortIfStale: true,
          }).then((progress) => {
            if (progress?.duration_ms && timerVersion === this.stateVersion) {
              this.scheduleCompletion(progress.position_ms, progress.duration_ms);
            }
          });
        }
      }).catch(() => undefined);
    }, 5_000);
    progressTimer.unref();
  }

  get current() { return state.current; }

  /**
   * 从 PodSuite 双向同步当前节目与最新进度（供状态轮询与操作前强制同步共用）：
   * - 本地正在起播/恢复播放（含提示音播报、倍速流准备、下发播放）或新集起播 playing 上报尚在途时，
   *   直接保留本地新选节目，防止状态轮询趁音箱尚未切入 playing 把 PodSuite 中的旧集拉回覆写；
   * - 本地无当前节目时（冷启动/重启后），无论音箱是否正在播放均允许按 30 秒退避恢复未完成记录；
   *   仅当音箱非播放态时才置 restartOnResume，播放中重启保持 false 以读取音箱真实进度；
   * - 本地已有当前节目且音箱正在播放时，绝不用远端覆写正在发声的本地状态；
   * - 本地已有当前节目且音箱未播放时，非强制模式使用 5 秒冷却，按时间戳严格防倒退，
   *   并在跨集/跨书或同集断点显著变化时标记 restartOnResume，确保下次继续播放无缝接续。
   */
  async syncCurrentFromPodsuite(force = false, speakerStatus?: "playing" | "paused" | "idle") {
    if (typeof this.api.getCurrentProgress !== "function") return state.current;
    if (this.startingPlaybackCount > 0 || this.pendingStartReportVersion === this.stateVersion) {
      return state.current;
    }

    if (!state.current) {
      if (!force && Date.now() - this.restoreCheckedAt < RESTORE_COOLDOWN_MS) return undefined;
      this.restoreCheckedAt = Date.now();
      const version = this.stateVersion;
      const remote = await withTimeout(this.api.getCurrentProgress(), SYNC_TIMEOUT_MS);
      if (version !== this.stateVersion || !remote) return state.current;
      if (!force && remote.status === "completed") return undefined;
      if (typeof this.api.getEpisode !== "function") return state.current;
      const episode = await withTimeout(this.api.getEpisode(remote.episode_id), SYNC_TIMEOUT_MS);
      if (version !== this.stateVersion || !episode) return state.current;
      state.current = { ...episode, progress: remote };
      this.activeStream = undefined;
      // 播放中重启 MiGPT 必须保持 restartOnResume = false，确保状态回显与定时上报沿用音箱真实进度；
      // 仅在暂停/空闲或未知态冷启动恢复时标记 restartOnResume，避免续播误放残留旧音频。
      this.restartOnResume = speakerStatus !== "playing";
      this.syncedAnchorPosMs = undefined;
      this.syncCheckedAt = Date.now();
      this.stateVersion += 1;
      return state.current;
    }

    if (speakerStatus === "playing") return state.current;
    if (!force && speakerStatus === "paused" && this.wakePausedUntil > Date.now()) return state.current;

    if (!force && Date.now() - this.syncCheckedAt < SYNC_COOLDOWN_MS) return state.current;
    this.syncCheckedAt = Date.now();
    const version = this.stateVersion;
    const remote = await withTimeout(this.api.getCurrentProgress(), SYNC_TIMEOUT_MS);
    if (version !== this.stateVersion || !state.current || !remote) return state.current;

    const localProgress = state.current.progress;
    const remoteHasValidTs = hasValidUpdatedAt(remote.updated_at);
    const localHasValidTs = hasValidUpdatedAt(localProgress?.updated_at);
    let shouldApply = false;
    if (remoteHasValidTs && localHasValidTs) {
      // 双方均带有效时间戳：仅远端严格更新时才应用，彻底防止旧数据回退。
      shouldApply = compareUpdatedAt(remote.updated_at, localProgress?.updated_at) > 0;
    } else if (remoteHasValidTs && !localHasValidTs) {
      // 仅远端带有效时间戳（本地旧数据未记录时间戳）：允许应用。
      shouldApply = true;
    } else if (!remoteHasValidTs && !localHasValidTs) {
      // 双方均无有效时间戳：仅在换集、状态变化或位置差 >= 2 秒时应用。
      const posDiff = Math.abs(Number(remote.position_ms || 0) - Number(localProgress?.position_ms || 0));
      shouldApply = remote.episode_id !== state.current.episode_id
        || remote.status !== localProgress?.status
        || posDiff >= SYNC_POSITION_DIFF_MS;
    } else {
      // 仅本地有有效时间戳而远端缺失/非法：保守不覆写。
      shouldApply = false;
    }
    if (!shouldApply) return state.current;

    if (remote.episode_id !== state.current.episode_id) {
      if (typeof this.api.getEpisode !== "function") return state.current;
      const episode = await withTimeout(this.api.getEpisode(remote.episode_id), SYNC_TIMEOUT_MS);
      if (version !== this.stateVersion || !episode) return state.current;
      this.cancelCompletion();
      state.current = { ...episode, progress: remote };
      this.activeStream = undefined;
      this.restartOnResume = true;
      this.syncedAnchorPosMs = undefined;
      this.stateVersion += 1;
      return state.current;
    }

    const prevPos = Number(localProgress?.position_ms || 0);
    const prevStatus = localProgress?.status;
    const anchorPos = this.syncedAnchorPosMs ?? prevPos;
    const remotePos = Number(remote.position_ms || 0);
    state.current.progress = remote;
    if (Math.abs(remotePos - anchorPos) >= SYNC_POSITION_DIFF_MS || remote.status !== prevStatus) {
      this.restartOnResume = true;
      this.syncedAnchorPosMs = undefined;
    } else if (!this.restartOnResume && remotePos !== anchorPos) {
      this.syncedAnchorPosMs = anchorPos;
    }
    this.stateVersion += 1;
    return state.current;
  }

  /**
   * 播控指令执行前的同步守卫：播放中或刚刚在播放态被语音唤醒临时压低时，
   * 仅保证本地有 current 而不触发远端强同步，避免串书或将刚保存的唤醒 paused 读回误置 restartOnResume。
   */
  private async syncIfNotPlaying(speakerStatus: "playing" | "paused" | "idle") {
    const wakePaused = this.wakePausedUntil > Date.now();
    this.wakePausedUntil = 0;
    if (speakerStatus === "playing" || (speakerStatus === "paused" && wakePaused)) {
      await this.ensureCurrent();
      return;
    }
    await this.syncCurrentFromPodsuite(true, speakerStatus);
  }

  /**
   * 状态接口使用的当前节目：未显式传入音箱播放态时低成本读取缓存播放态，
   * 再交由 syncCurrentFromPodsuite 在冷却与并发保护下完成冷启动恢复或跨端进度同步。
   */
  async currentForStatus(speakerStatus?: "playing" | "paused" | "idle") {
    const resolvedStatus = speakerStatus ?? await this.speaker.getPlaying(false).catch(() => "idle" as const);
    return this.syncCurrentFromPodsuite(false, resolvedStatus);
  }
  get timerUntil() { return state.timerUntil; }

  get speed() { return this.desiredSpeed; }

  /** 音箱里当前这段音频的实际倍速：原速直连（含倍速不可用时的回退、MiGPT 重启前加载的音频）为 1。 */
  private get playingSpeed() { return this.activeStream?.speed ?? 1; }

  /**
   * 启动时恢复 config.json 中保存的倍速，不影响正在进行的播放。
   * 旧版本的档位（如 1.25、1.33、1.75）已不在列表中，换成最接近的档位。
   */
  restoreSpeed(speed: unknown) {
    if (typeof speed !== "number" || !Number.isFinite(speed)) return;
    this.desiredSpeed = PLAYBACK_SPEEDS.reduce((best, item) => (
      Math.abs(item - speed) < Math.abs(best - speed) ? item : best
    ), PLAYBACK_SPEEDS[0] as number);
  }

  /**
   * 切换倍速。播放中立即从当前位置按新倍速重新拉流；暂停时只记录，
   * 继续播放时再生效（见 resume）；空闲时对下一次播放生效。
   * 设置值与音箱里实际倍速不一致时（如 MiGPT 重启后），重选同一档位也会重新拉流。
   */
  async setSpeed(speed: number): Promise<PodcastHandleResult & { speed: number }> {
    if (!isSupportedSpeed(speed)) return { ...this.fail("不支持该倍速。", false), speed: this.desiredSpeed };
    if (speed === this.desiredSpeed && speed === this.playingSpeed) return { handled: true, speed };
    this.desiredSpeed = speed;
    const current = state.current;
    if (!current) return { handled: true, speed };
    const status = await this.speaker.getPlaying(true);
    if (status !== "playing") return { handled: true, speed };
    const progress = await this.saveCurrentProgress("playing");
    const position = progress?.position_ms ?? Number(current.progress?.position_ms || 0);
    const result = await this.playFrom(current, position);
    return { ...result, speed };
  }

  /**
   * 状态接口返回的播放器上下文：倍速播放时把流内位置、时长换算成原始音频时间，
   * 管理页无需关心是否经过转码；已同步远端断点或新流未装载时直接以 PodSuite 断点与节目时长为准。
   */
  playbackForStatus(context: Record<string, unknown>) {
    const current = state.current;
    const useSavedSnapshot = this.restartOnResume || this.seekingInitialPosition;
    if (!current || (!this.activeStream && !useSavedSnapshot && !this.isForeignAudio(context))) return context;
    // 播放器里是别的音频（或新流尚未装载 / 已同步远端新集或新断点 / 原速续播 seek 生效前）时显示 PodSuite 保存的断点与时长。
    const position = useSavedSnapshot
      ? Number(current.progress?.position_ms || 0)
      : this.positionFrom(context) ?? Number(current.progress?.position_ms || 0);
    const duration = useSavedSnapshot
      ? (current.duration_ms && current.duration_ms > 0 ? current.duration_ms : (current.progress?.duration_ms ?? null))
      : (this.durationFrom(context, current) ?? null);
    return { ...context, position_ms: position, duration_ms: duration };
  }

  updateApi(config: { baseUrl: string; token?: string }) {
    this.api.updateConfig(config);
  }

  /** 管理页联想与待播清单直接读取 PodSuite，MiGPT 只负责转发和鉴权。 */
  suggestPodcasts(query: string, options?: { browse?: boolean; limit?: number }) {
    return this.api.suggestPodcasts(query, options);
  }

  upcomingEpisodes(episodeId: string, limit?: number) {
    return this.api.getUpcoming(episodeId, limit);
  }

  playedEpisodes(episodeId: string, limit?: number) {
    return this.api.getPlayed(episodeId, limit);
  }

  /** 管理页或调用方按播客 ID 解析单集，转发到 PodSuite 同源解析接口。 */
  resolvePodcastEpisode(podcastId: string, season?: number, episode?: number) {
    return this.api.resolvePodcastEpisode(podcastId, season, episode);
  }

  async history(limit = 100) {
    const entries = (await this.api.getHistory()).slice(0, limit);
    return Promise.all(entries.map(async (entry) => {
      const episode = await this.api.getEpisode(entry.episode_id).catch(() => undefined);
      return { ...entry, episode };
    }));
  }

  /**
   * 仅当内存尚无当前节目时，尝试从 PodSuite 恢复最近一条未完成记录。
   * 返回 true 表示本次调用独占完成恢复且未遭遇并发打断；不设置 restartOnResume，
   * 保留播放中重启后直接读取音箱真实上下文的行为。
   */
  private async restoreCurrentFromPodsuite(): Promise<boolean> {
    if (state.current || typeof this.api.getCurrentProgress !== "function") return false;
    const version = this.stateVersion;
    const progress = await this.api.getCurrentProgress().catch(() => null);
    if (version !== this.stateVersion || !progress || progress.status === "completed") return false;
    if (typeof this.api.getEpisode !== "function") return false;
    const episode = await this.api.getEpisode(progress.episode_id).catch(() => undefined);
    if (version !== this.stateVersion || !episode) return false;
    state.current = { ...episode, progress };
    this.activeStream = undefined;
    this.syncCheckedAt = Date.now();
    this.stateVersion += 1;
    return true;
  }

  /**
   * 服务重启后从 PodSuite 的最近一条未完成记录恢复当前节目。
   * 当前节目只保存在内存中，进度则由 PodSuite 持久化，因此不能只依赖 state.current。
   */
  private async ensureCurrent() {
    if (state.current) return state.current;
    await this.restoreCurrentFromPodsuite();
    return state.current;
  }

  async handle(input: string): Promise<PodcastHandleResult> {
    try {
      const intent = parsePodcastCommand(input);
      if (!intent && state.pendingQuery) return await this.handlePending(input);
      // “播放音乐/听音乐”是原生小爱音乐服务指令，不应拿“音乐”作为
      // 播客标题去 PodSuite 模糊查询；否则可能误命中名为“音乐”的播客，
      // 结果变成播放播客而不是转发给原生小爱。
      if (/^(?:播放|播|听|收听)\s*(?:音乐|歌曲|歌)\s*$/.test(input.trim())) {
        return { handled: false };
      }
      // 对“播放剑来”这类未明确说出“播客”的表达，先向 PodSuite 查询。
      // 查不到节目时返回 handled=false，继续交给原生小爱处理音乐等服务，
      // 避免必须说“播放播客”才能点播，同时不会劫持普通音乐命令。
      if (!intent) {
        const genericPlay = input.match(/^(?:播放|播|听|收听)\s*(.+)$/);
        if (genericPlay?.[1]) {
          const result = await this.api.resolveEpisode(genericPlay[1].trim()).catch(() => []);
          if (result && !Array.isArray(result)) {
            // 命中播客后优先按 podcast_id 解析最近续播集或下一集，避免只从第 1 集硬播或高季号起订查不到。
            const target = result.podcast_id && typeof this.api.resolvePodcastEpisode === "function"
              ? (await this.api.resolvePodcastEpisode(result.podcast_id).catch(() => undefined)) ?? result
              : result;
            return this.startEpisode(target);
          }
        }
      }
      if (!intent) return { handled: false };
      // 只屏蔽与刚处理的命令完全相同的回声，不影响用户紧接着回答季集或询问天气。
      this.speaker.suppressMicEcho?.(20000, input);
      this.conversations?.append({ type: "intent", input, intent, at: new Date().toISOString() });
      switch (intent.type) {
        case "play": return await this.play(intent);
        case "pause": return await this.pause();
        case "resume": return await this.resume();
        case "stop": return await this.stop();
        case "next": return await this.adjacent(1);
        case "previous": return await this.adjacent(-1);
        case "restart": return await this.restart();
        case "status": return await this.status();
        case "timer": return await this.setTimer(intent.minutes);
        case "cancelTimer": return await this.cancelTimer();
      }
    } catch (error) {
      console.error("❌ 播客指令处理失败", error);
      return this.fail("播客服务暂时不可用，请稍后再试。");
    }
  }

  /** 取消尚未播出的播客提示，避免唤醒/新指令后又把旧提示播出来。 */
  cancelSpeech() {
    this.speechGeneration += 1;
  }

  private async handlePending(input: string) {
    const numberPattern = "\\d{1,5}|[零一二两三四五六七八九十百千万亿]+";
    const seasonMatch = input.match(new RegExp(`第\\s*(${numberPattern})\\s*季`));
    const episodeMatch = input.match(new RegExp(`第\\s*(${numberPattern})\\s*[集回章]`)) || input.match(/(\d{1,5})\s*集/);
    if (!episodeMatch) {
      // 等待季集时，非季集指令（如“天气”“现在几点”）不能被播客状态吞掉，
      // 交回上层路由给原生小爱处理。
      if (!seasonMatch) {
        state.pendingQuery = undefined;
        state.pendingPodcastId = undefined;
        state.pendingSeason = undefined;
        state.pendingEpisode = undefined;
        return { handled: false };
      }
      if (state.pendingEpisode !== undefined) {
        const season = chineseNumber(seasonMatch[1]);
        const episode = state.pendingEpisode;
        const query = state.pendingQuery;
        const podcastId = state.pendingPodcastId;
        state.pendingQuery = undefined;
        state.pendingPodcastId = undefined;
        state.pendingSeason = undefined;
        state.pendingEpisode = undefined;
        if (podcastId && typeof this.api.resolvePodcastEpisode === "function") {
          const resolved = await this.api.resolvePodcastEpisode(podcastId, season, episode);
          if (!resolved) return this.fail("没有找到这个播客，请检查播客名称或季集。");
          return this.startEpisode(resolved);
        }
        return this.play({ type: "play", query, season, episode });
      }
      return { handled: true, text: "请告诉我第几集，例如第3季第4集。" };
    }
    const season = seasonMatch ? chineseNumber(seasonMatch[1]) : state.pendingSeason;
    const episode = episodeMatch ? chineseNumber(episodeMatch[1]) : state.pendingEpisode;
    const query = state.pendingQuery;
    const podcastId = state.pendingPodcastId;
    state.pendingQuery = undefined;
    state.pendingPodcastId = undefined;
    state.pendingSeason = undefined;
    state.pendingEpisode = undefined;
    if (podcastId && typeof this.api.resolvePodcastEpisode === "function") {
      const resolved = await this.api.resolvePodcastEpisode(podcastId, season, episode);
      if (!resolved) return this.fail("没有找到这个播客，请检查播客名称或季集。");
      return this.startEpisode(resolved);
    }
    return this.play({ type: "play", query, season, episode });
  }

  private async play(intent: Extract<PodcastIntent, { type: "play" }>) {
    let episode: Episode | undefined;
    if (intent.query) {
      // 未指定季时保留全局集号查询；只有匹配到多个同号节目才追问季数。
      const requestedSeason = intent.season;
      let matches: Episode[];
      if (intent.episode !== undefined && requestedSeason === undefined && typeof this.api.resolveEpisodes === "function") {
        matches = await this.api.resolveEpisodes(intent.query, undefined, intent.episode);
      } else {
        const result = await this.api.resolveEpisode(intent.query, requestedSeason, intent.episode);
        matches = result && !Array.isArray(result) ? [result] : [];
      }
      // 未指定季数时，只在“同一播客版本内”存在多季同集号才追问季数；
      // 多本不同播客（如同名多版本）撞了集号时，直接采用排在首位的最佳/最近收听版本。
      if (matches.length === 1) {
        episode = matches[0];
      } else if (matches.length > 1 && intent.episode !== undefined && requestedSeason === undefined) {
        const primaryPodcastId = matches[0]?.podcast_id;
        const samePodcastMatches = primaryPodcastId
          ? matches.filter((item) => item.podcast_id === primaryPodcastId)
          : matches;
        if (samePodcastMatches.length === 1) {
          episode = samePodcastMatches[0];
        } else {
          state.pendingQuery = intent.query;
          state.pendingPodcastId = primaryPodcastId;
          state.pendingEpisode = intent.episode;
          return this.reply(`找到多个第${intent.episode}集，请告诉我第几季。`);
        }
      }
      const resolvedId = episode?.episode_id;
      if (!intent.season && !intent.episode) {
        const query = intent.query!;
        const reusedCurrent = Boolean(state.current && state.current.podcast_title.includes(query) && state.current.progress?.status !== "completed");
        if (reusedCurrent && state.current) {
          const current = state.current;
          // 命中内存同名书时优先按 podcast_id 拉取该书最新续播集（1.2 秒超时回退内存），接续网页最新进度。
          const latest = current.podcast_id && typeof this.api.resolvePodcastEpisode === "function"
            ? await withTimeout(this.api.resolvePodcastEpisode(current.podcast_id), 1_200)
            : undefined;
          episode = latest ?? current;
        }
        // 仅说节目名时优先寻找该节目最近未完成的记录，而不是误播第一集。
        const history = episode ? [] : await this.api.getHistory().catch(() => []);
        // 详情接口在远程 PodSuite 上可能需要数秒，不能逐条串行查询（几十条
        // 历史记录会把一次“播放播客”拖到几十秒）。只检查少量最近记录，且
        // 有严格超时；找不到时直接询问季集，保证语音先响应。
        // 只检查最近一条记录，避免一次语音请求并发触发大量 RSS 解析任务。
        const lookup = Promise.all(history.slice(0, 1).map(async (entry) => {
          if (entry.status === "completed") return undefined;
          try { return await this.api.getEpisode(entry.episode_id); }
          catch (_) { return undefined; }
        }));
        // 详情接口可能因 RSS 解析而变慢；语音交互不能等待它。超时后先询问
        // 季集，后续用户可直接指定集数，避免“播放播客”卡住几十秒。
        const candidates = await Promise.race([
          lookup,
          new Promise<(Episode | undefined)[]>((resolve) => setTimeout(() => resolve([]), 1200)),
        ]);
        const historicalEpisode = candidates.find((candidate) => candidate && (
          candidate.podcast_title === query || candidate.podcast_title.includes(query)
        ));
        if (historicalEpisode) episode = historicalEpisode;
        if (!episode || (!reusedCurrent && !historicalEpisode && episode.episode_id === resolvedId)) {
          state.pendingQuery = intent.query;
          state.pendingPodcastId = undefined;
          state.pendingEpisode = undefined;
          return this.reply("你想听第几集？");
        }
      }
    } else {
      const speakerStatus = await this.speaker.getPlaying(true);
      await this.syncIfNotPlaying(speakerStatus);
      const current = state.current;
      if (current && (intent.season !== undefined || intent.episode !== undefined)) {
        if (current.podcast_id && typeof this.api.resolvePodcastEpisode === "function") {
          // 未写播客名时锁定当前 podcast_id 解析，且不强行将缺省季数改为 1，避免高季号选集或同名书串书。
          episode = await this.api.resolvePodcastEpisode(current.podcast_id, intent.season, intent.episode);
        } else {
          // 兼容未实现 resolvePodcastEpisode 的旧单测 Mock。
          const requestedSeason = intent.season ?? (intent.episode !== undefined ? 1 : current.season);
          const result = await this.api.resolveEpisode(current.podcast_title, requestedSeason, intent.episode);
          if (result && !Array.isArray(result)) episode = result;
        }
      } else if (current?.progress?.status === "completed") {
        // 仅说“播放播客”且同步到的当前集已播完时，优先衔接下一集，无下一集再回退当前集。
        episode = (await this.resolveNeighbor(current, 1)) ?? current;
      } else {
        episode = current;
      }
    }
    if (!episode && intent.query) {
      const result = await this.api.resolveEpisode(intent.query, intent.season ?? 1, intent.episode);
      if (result && !Array.isArray(result)) episode = result;
    }
    if (!episode) return this.fail("没有找到这个播客，请检查播客名称或季集。");
    return this.startEpisode(episode, intent.fromStart);
  }

  /**
   * 管理页“待播/已播清单”按单集 ID 精确点播。按名称点播会把“斗罗大陆”同时匹配到
   * 斗罗大陆 2/3/4，因此网页已知具体节目时不能再走名称解析。
   * 传入 fromStart=true 时强制从头开始播放（用于点击已播列表重听）。
   */
  async playEpisode(episodeId: string, fromStart = false): Promise<PodcastHandleResult> {
    try {
      const episode = await this.api.getEpisode(episodeId).catch(() => undefined);
      if (!episode) return this.fail("没有找到这一集，可能已从 PodSuite 移除。");
      state.pendingQuery = undefined;
      state.pendingPodcastId = undefined;
      state.pendingSeason = undefined;
      state.pendingEpisode = undefined;
      return await this.startEpisode(episode, fromStart);
    } catch (error) {
      console.error("❌ 按节目 ID 播放失败", error);
      return this.fail("播放失败，请稍后重试。");
    }
  }

  /** 记录在途的异步暂停断点保存任务，便于新集起播上报短暂等待其落盘而不阻塞音箱发声。 */
  private trackPendingSave(task: Promise<unknown>) {
    const settled = task.catch(() => undefined);
    const combined = this.pendingPrevSave
      ? Promise.all([this.pendingPrevSave, settled]).then(() => undefined)
      : settled;
    this.pendingPrevSave = combined;
    void combined.finally(() => {
      if (this.pendingPrevSave === combined) this.pendingPrevSave = undefined;
    });
  }

  private async startEpisode(episode: Episode, fromStart = false, announce = true) {
    this.startingPlaybackCount += 1;
    try {
      // 切换节目之前立即保存旧节目的位置，避免用户连续说“下一集”或直接点播
      // 时还没等到 5 秒进度上报就丢失断点。
      // 已标记完成的节目（自然播完后自动下一集）不能再保存：播放器此时停在结尾，
      // 会把“已完成”覆盖成结尾处的“暂停”，之后按上一集就会从结尾续播而播不出声音。
      // restartOnResume 为真时旧节目断点已来自 PodSuite 同步或暂停跳转，音箱里并非该集有效上下文，无需重复写回。
      if (
        !this.restartOnResume
        && state.current
        && state.current.episode_id !== episode.episode_id
        && state.current.progress?.status !== "completed"
      ) {
        // 进度上报不应阻塞下一集的播放；网络异常时也不能让语音指令卡住。
        this.trackPendingSave(this.saveCurrentProgress("paused"));
      }
      this.stateVersion += 1;
      const startEpisodeVersion = this.stateVersion;
      this.wakePausedUntil = 0;
      this.seekingInitialPosition = false;
      this.syncedAnchorPosMs = undefined;
      this.cancelCompletion();
      state.current = episode;
      const position = fromStart ? 0 : resumePosition(episode);
      if (announce) {
        await this.enqueueSpeak(`好的，${position > 0 ? "继续播放" : "正在播放"}《${episode.podcast_title}》第${episode.season}季第${episode.episode}集。`);
        if (startEpisodeVersion !== this.stateVersion || state.current?.episode_id !== episode.episode_id) {
          return { handled: true };
        }
      }
      return await this.playFrom(episode, position);
    } finally {
      this.startingPlaybackCount = Math.max(0, this.startingPlaybackCount - 1);
    }
  }

  /**
   * 起播成功后立即向 PodSuite 上报 playing 进度，不等 5 秒定时器。
   * 若存在切集触发的在途旧集暂停保存，先短暂等待其落盘（最多 1.5 秒）再发新集上报，
   * 杜绝旧集 paused 晚到覆写新集 playing；且直接使用已知起点与时长，绝不读取旧音箱上下文。
   */
  private async reportStartedPlayback(
    episode: Episode,
    positionMs: number,
    durationMs?: number,
    version = this.stateVersion,
  ) {
    if (typeof this.api.saveProgress !== "function") return;
    if (version !== this.stateVersion || state.current?.episode_id !== episode.episode_id) return;
    this.pendingStartReportVersion = version;
    try {
      const pending = this.pendingPrevSave;
      if (pending) {
        await withTimeout(pending, 1_500);
        if (version !== this.stateVersion || state.current?.episode_id !== episode.episode_id) return;
      }
      const progress = await this.api.saveProgress(episode.episode_id, {
        position_ms: Math.max(0, Math.round(positionMs)),
        duration_ms: durationMs ?? episode.duration_ms ?? undefined,
        status: "playing",
        device_id: process.env.MIGPT_DEVICE_ID || "",
      }).catch(() => undefined);
      if (
        progress
        && version === this.stateVersion
        && state.current?.episode_id === episode.episode_id
        && (
          !hasValidUpdatedAt(state.current.progress?.updated_at)
          || !progress.updated_at?.trim()
          || compareUpdatedAt(progress.updated_at, state.current.progress?.updated_at) >= 0
        )
      ) {
        state.current.progress = progress;
      }
    } finally {
      if (this.pendingStartReportVersion === version) {
        this.pendingStartReportVersion = undefined;
      }
    }
  }

  /**
   * 从原始音频的 position 处开始播放 episode。倍速不为 1 时播放 ffmpeg 转码流
   * （流本身就从 position 开始，不需要 seek）；倍速流不可用时回退到原速，
   * 播放照常进行，只在结果中提示原因。
   */
  private async playFrom(episode: Episode, position: number): Promise<PodcastHandleResult> {
    this.startingPlaybackCount += 1;
    try {
      this.stateVersion += 1;
      const startVersion = this.stateVersion;
      this.wakePausedUntil = 0;
      this.seekingInitialPosition = false;
      this.syncedAnchorPosMs = undefined;
      this.cancelCompletion();
      this.playStartedAt = Date.now();
      const speed = this.desiredSpeed;
      let fallbackReason: string | undefined;
      const sameEpisodeStream = this.activeStream?.episodeId === episode.episode_id ? this.activeStream : undefined;
      const sourceDuration = this.durationFrom({}, episode, sameEpisodeStream);
      if (speed !== 1 && this.streams && sourceDuration && position >= sourceDuration - STREAM_END_MARGIN_MS) {
        // 拖到结尾（或在最后两秒切换倍速）：按播完处理并进入下一集。
        await this.finishEpisode(episode, await this.speaker.getPlaying(true));
        return { handled: true };
      }
      if (speed !== 1 && this.streams) {
        const stream = await this.streams.create(episode.audio_url, position, speed).catch((error: unknown) => {
          fallbackReason = error instanceof Error ? error.message : String(error);
          console.warn("⚠️ 倍速流创建失败，改为原速播放", fallbackReason);
          return undefined;
        });
        if (startVersion !== this.stateVersion) return { handled: true };
        if (stream) {
          // 先登记新流再下发播放：期间到达的旧流位置因 audio_id 不同会被忽略。
          this.activeStream = { episodeId: episode.episode_id, audioId: stream.audioId, speed, baseMs: position };
          const total = episode.duration_ms ?? undefined;
          const played = await this.speaker.play({
            url: stream.url,
            audioId: stream.audioId,
            durationMs: total ? Math.max(0, (total - position) / speed) : null,
          });
          if (!played) {
            if (startVersion === this.stateVersion) {
              this.activeStream = undefined;
              this.restartOnResume = true;
            }
            return this.fail("音频播放失败，请检查音箱和播客地址。");
          }
          if (startVersion !== this.stateVersion) return { handled: true };
          this.restartOnResume = false;
          void this.reportStartedPlayback(episode, position, total, startVersion);
          if (total) this.scheduleCompletion(position, total);
          return { handled: true };
        }
      } else if (speed !== 1) {
        fallbackReason = "MiGPT 未启用倍速转码";
      }
      if (startVersion !== this.stateVersion) return { handled: true };
      this.activeStream = undefined;
      const directDuration = episode.duration_ms ?? episode.progress?.duration_ms ?? undefined;
      const played = await this.speaker.play({
        url: episode.audio_url,
        audioId: episode.episode_id,
        durationMs: episode.duration_ms,
      });
      if (!played) {
        if (startVersion === this.stateVersion) {
          this.restartOnResume = true;
        }
        return this.fail("音频播放失败，请检查音箱和播客地址。");
      }
      if (startVersion !== this.stateVersion) return { handled: true };
      this.restartOnResume = false;
      if (position > 0) {
        // 原速续播下 speaker.play 从 0 秒起播，需等 preparePlayback 完成 seek 后再放开 5 秒定时上报，避免把断点写回 0。
        this.seekingInitialPosition = true;
      }
      void this.reportStartedPlayback(episode, position, directDuration, startVersion);
      // player_play_music 返回时媒体可能还未装载；等待目标 audio_id 出现后再 seek。
      // 新节目从头播放无需等待播放器上下文；只有续播时才需要轮询并 seek。
      let context: Record<string, unknown> | undefined;
      try {
        context = position > 0 ? await this.preparePlayback(episode.episode_id, position) : undefined;
      } finally {
        if (startVersion === this.stateVersion) {
          this.seekingInitialPosition = false;
        }
      }
      if (startVersion !== this.stateVersion) return { handled: true };
      const reportedDuration = contextNumber(context || {}, ["duration_ms", "duration", "audio_length", "length"]);
      const duration = reportedDuration && reportedDuration > 0 ? reportedDuration : episode.duration_ms ?? undefined;
      if (duration) this.scheduleCompletion(position, duration);
      return fallbackReason
        ? { handled: true, failed: true, text: `${fallbackReason}，已按原速播放。` }
        : { handled: true };
    } finally {
      this.startingPlaybackCount = Math.max(0, this.startingPlaybackCount - 1);
    }
  }

  /**
   * 播放器里是不是别的音频：原生小爱的音乐、其他 URL，或新节目/新倍速流尚未装载时残留的上一段音频。
   * 这时上下文里的位置和时长都与当前播客无关，不能用来保存断点或判断完播，
   * 否则会把别的音频的进度写进当前播客。固件未上报 audio_id 时无法判断，按当前播客处理。
   */
  private isForeignAudio(
    context: Record<string, unknown>,
    episode = state.current,
    stream = this.activeStream,
  ) {
    const audioId = String(context.audio_id || context.audioId || "");
    const expected = stream?.audioId ?? episode?.episode_id;
    return Boolean(audioId && expected && audioId !== expected);
  }

  /**
   * 播放器上下文中的原始音频位置；播放器里是别的音频时返回 undefined。
   * episode/stream 默认取当前状态；异步保存进度时须传入调用时的值，避免切集后错判。
   */
  private positionFrom(context: Record<string, unknown>, episode = state.current, stream = this.activeStream) {
    if (this.isForeignAudio(context, episode, stream)) return undefined;
    const raw = contextNumber(context, ["position_ms", "position", "audio_pos", "pos"]);
    if (!stream || raw === undefined) return raw;
    return Math.round(stream.baseMs + raw * stream.speed);
  }

  /** 原始音频总时长。倍速流的时长是转码后的流长度，不能直接使用，改用节目元数据或 ffmpeg 解析值。 */
  private durationFrom(context: Record<string, unknown>, episode: Episode, stream = this.activeStream) {
    if (stream) {
      const streamDuration = stream.episodeId === episode.episode_id ? this.streams?.sourceDuration(stream.audioId) : undefined;
      return episode.duration_ms ?? streamDuration ?? undefined;
    }
    if (this.isForeignAudio(context, episode, stream)) return episode.duration_ms ?? undefined;
    const reported = contextNumber(context, ["duration_ms", "duration", "audio_length", "length"]);
    return reported && reported > 0 ? reported : episode.duration_ms ?? undefined;
  }

  /**
   * 网页拖动进度条后的跳转。直接调用 speaker.seek 不会更新完播检测，
   * 拖到结尾附近时会错过自动下一集；这里跳转后保存断点并按新位置重新计时。
   */
  async seek(positionMs: number) {
    const target = Math.max(0, Math.round(positionMs));
    const current = state.current;
    if (current && (this.activeStream || this.restartOnResume)) return this.seekStream(current, target);
    const success = await this.speaker.seek(target).catch(() => false);
    if (!success || !current) return { success };
    this.stateVersion += 1;
    this.syncedAnchorPosMs = undefined;
    const status = await this.speaker.getPlaying(true);
    const progress = await this.saveCurrentProgress(status === "playing" ? "playing" : "paused");
    const duration = progress?.duration_ms ?? current.duration_ms;
    if (status === "playing" && duration) this.scheduleCompletion(target, duration);
    else this.cancelCompletion();
    return { success };
  }

  /** 倍速流无法按字节跳转：播放中从目标位置重新拉流，暂停时记录断点、继续播放时生效。 */
  private async seekStream(current: Episode, target: number) {
    const status = await this.speaker.getPlaying(true);
    if (status === "playing") {
      const result = await this.playFrom(current, target);
      return { success: result.handled && !result.failed };
    }
    this.stateVersion += 1;
    const version = this.stateVersion;
    this.cancelCompletion();
    const progress = await this.api.saveProgress(current.episode_id, {
      position_ms: target,
      duration_ms: this.durationFrom({}, current),
      status: "paused",
      device_id: process.env.MIGPT_DEVICE_ID || "",
    }).catch(() => undefined);
    if (!progress) return { success: false };
    if (
      version === this.stateVersion
      && state.current?.episode_id === current.episode_id
      && (
        !hasValidUpdatedAt(state.current.progress?.updated_at)
        || !progress.updated_at?.trim()
        || compareUpdatedAt(progress.updated_at, state.current.progress?.updated_at) >= 0
      )
    ) {
      state.current.progress = progress;
      this.restartOnResume = true;
      this.syncedAnchorPosMs = undefined;
    }
    return { success: true };
  }

  private async preparePlayback(episodeId: string, positionMs: number) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await sleep(250);
      const context = await this.speaker.getPlaybackContext().catch(() => ({} as Record<string, unknown>));
      const audioId = String(context.audio_id || context.audioId || "");
      const loaded = audioId === episodeId || (!audioId && ["position", "position_ms", "duration"].some((key) => context[key] !== undefined));
      if (!loaded) continue;
      if (positionMs <= 0 || await this.speaker.seek(positionMs).catch(() => false)) return context;
    }
    return undefined;
  }

  private async pause() {
    const hadCurrent = Boolean(state.current);
    const shouldSkipSave = this.restartOnResume || state.current?.progress?.status === "completed";
    const wasPlaying = (await this.speaker.getPlaying(false).catch(() => "idle")) === "playing";
    this.wakePausedUntil = 0;
    this.seekingInitialPosition = false;
    this.syncedAnchorPosMs = undefined;
    this.stateVersion += 1;
    this.cancelCompletion();
    // 并发获取音箱上下文并立即静音，避免网页接管或手动暂停时音箱继续多响半秒。
    const contextPromise = this.speaker.getPlaybackContext().catch(() => ({} as Record<string, unknown>));
    const pausePromise = this.speaker.setPlaying(false);
    await Promise.all([contextPromise, pausePromise]);
    // 仅当本机确实播放过该未完播集（而非同步来的网页新集/新断点或冷启动未播态）时才写回 paused。
    if (!shouldSkipSave && (hadCurrent || wasPlaying)) {
      await this.ensureCurrent();
      if (!this.restartOnResume && state.current?.progress?.status !== "completed") {
        await this.saveCurrentProgress("paused", await contextPromise);
      }
    }
    return this.reply("已暂停。", false);
  }

  /**
   * 唤醒词触发时先暂停本地播放，仅当唤醒前确实正在播放时才在后台保存断点并开启短暂唤醒保护窗。
   * 暂停/空闲态唤醒（如用户已在网页端切换了新集后唤醒小爱说“继续播放”）绝不写回旧集或已完播集，
   * 防止以较新时间戳把网页端最新进度覆写回旧集。
   */
  async pauseForWake(wasPlaying?: boolean) {
    const playingBeforeWake = wasPlaying !== undefined
      ? wasPlaying
      : (await this.speaker.getPlaying(false).catch(() => "idle")) === "playing";
    this.wakePausedUntil = playingBeforeWake ? Date.now() + WAKE_PAUSE_WINDOW_MS : 0;
    this.seekingInitialPosition = false;
    this.stateVersion += 1;
    const wakeVersion = this.stateVersion;
    this.cancelCompletion();
    // 先暂停本地播放器，再做任何网络请求；ensureCurrent 或保存进度较慢时
    // 也不能让背景音继续覆盖用户正在说的指令。
    const paused = await this.speaker.setPlaying(false);
    // 仅唤醒前真在播放时才在后台保存断点，且带版本过期拦截：一旦用户紧接着说出新指令，立即中止不污染 PodSuite。
    if (playingBeforeWake) {
      const wakeSave = (async () => {
        if (wakeVersion !== this.stateVersion) return;
        let expectedVersion = wakeVersion;
        if (!state.current) {
          const restored = await this.restoreCurrentFromPodsuite();
          if (!restored) return;
          expectedVersion = this.stateVersion;
        }
        if (
          expectedVersion !== this.stateVersion
          || this.restartOnResume
          || state.current?.progress?.status === "completed"
        ) {
          return;
        }
        await this.saveCurrentProgress("paused", undefined, {
          expectedVersion,
          abortIfStale: true,
        });
      })().catch((error) => console.warn("⚠️ 唤醒暂停进度保存失败", error));
      this.trackPendingSave(wakeSave);
    }
    return paused;
  }

  private async resume() {
    const status = await this.speaker.getPlaying(true);
    await this.syncIfNotPlaying(status);
    if (!state.current) return this.fail("当前没有可继续播放的播客。");
    if (state.current.progress?.status === "completed") {
      // 网页端已把当前集播完时，继续播放自动顺延到下一集，无下一集再提示。
      const next = await this.resolveNeighbor(state.current, 1);
      if (next) return this.startEpisode(next, false);
      return this.fail("当前没有可继续播放的播客。");
    }
    if (status === "idle") {
      // 音箱空闲时按 episode_id 拉取最新断点直接续播，避免按书名搜索串到同名播客或丢失断点。
      const latest = await this.api.getEpisode(state.current.episode_id).catch(() => undefined);
      const currentProgress = state.current.progress;
      const latestProgress = latest?.progress;
      // 仅当本地进度带有效时间戳且远端缺失有效时间戳或未更新时保留本地；双方均无有效时间戳时兼容旧接口优先采用 latestProgress。
      const keepCurrent = Boolean(
        currentProgress
        && (
          !latestProgress
          || (
            hasValidUpdatedAt(currentProgress.updated_at)
            && (
              !hasValidUpdatedAt(latestProgress.updated_at)
              || compareUpdatedAt(latestProgress.updated_at, currentProgress.updated_at) <= 0
            )
          )
        ),
      );
      const mergedProgress = keepCurrent ? currentProgress : latestProgress;
      const target = latest
        ? { ...latest, progress: mergedProgress }
        : state.current;
      return this.startEpisode(target, false);
    }
    if (this.restartOnResume || this.playingSpeed !== this.desiredSpeed) {
      // 暂停期间改了倍速/进度或从 PodSuite 同步了网页端最新集/新断点（或 MiGPT 重启后音箱里仍是原速音频），
      // 旧音频不能直接继续，从保存的断点按当前倍速重新拉流；接近结尾时自动归零防播空流。
      const result = await this.playFrom(state.current, resumePosition(state.current));
      return result.failed ? result : this.reply("继续播放。", false);
    }
    this.startingPlaybackCount += 1;
    try {
      this.stateVersion += 1;
      const resumeVersion = this.stateVersion;
      this.syncedAnchorPosMs = undefined;
      const resumed = await this.speaker.setPlaying(true);
      if (!resumed) return this.fail("继续播放失败，请检查音箱状态。");
      if (resumeVersion !== this.stateVersion) return this.reply("继续播放。", false);
      // 若存在在途唤醒暂停保存，先短暂等待其落盘再发 playing，防止旧 paused 晚到覆写刚恢复的 playing。
      const pending = this.pendingPrevSave;
      if (pending) {
        await withTimeout(pending, 1_500);
        if (resumeVersion !== this.stateVersion) return this.reply("继续播放。", false);
      }
      const progress = await this.saveCurrentProgress("playing", undefined, {
        expectedVersion: resumeVersion,
        abortIfStale: true,
      });
      if (progress?.duration_ms && resumeVersion === this.stateVersion) {
        this.scheduleCompletion(progress.position_ms, progress.duration_ms);
      }
      return this.reply("继续播放。", false);
    } finally {
      this.startingPlaybackCount = Math.max(0, this.startingPlaybackCount - 1);
    }
  }

  private async stop() {
    const hadCurrent = Boolean(state.current);
    const shouldSkipSave = this.restartOnResume || state.current?.progress?.status === "completed";
    const wasPlaying = (await this.speaker.getPlaying(false).catch(() => "idle")) === "playing";
    this.wakePausedUntil = 0;
    this.seekingInitialPosition = false;
    this.syncedAnchorPosMs = undefined;
    this.stateVersion += 1;
    // 停止命令必须先让音箱静音，不能把网络保存进度放在前面导致旧音频
    // 继续播放数秒。上下文和停止请求并发发出，尽量保留停止前的断点。
    const contextPromise = this.speaker.getPlaybackContext().catch(() => ({} as Record<string, unknown>));
    const stopPromise = this.speaker.stop();
    await Promise.all([contextPromise, stopPromise]);
    // 仅当本机确实播放过该未完播集时才写回 stopped，防止同步来的网页新集或已完播集被误覆写。
    if (!shouldSkipSave && (hadCurrent || wasPlaying)) {
      await this.ensureCurrent();
      if (!this.restartOnResume && state.current?.progress?.status !== "completed") {
        await this.saveCurrentProgress("stopped", await contextPromise);
      }
    }
    this.cancelCompletion();
    this.clearStream();
    return this.reply("已停止播放。", false);
  }

  private async restart() {
    const status = await this.speaker.getPlaying(true);
    await this.syncIfNotPlaying(status);
    if (!state.current) return this.fail("当前没有正在播放的播客。");
    return this.startEpisode(state.current, true);
  }

  /**
   * 统一解析同一播客版本内的相邻单集（供手动切集与自动连播共用）：
   * 1. 优先按 current.next_episode_id / previous_episode_id 精确拉取；
   * 2. 若为空（例如连载刚更新 RSS），查询 PodSuite 同源相邻接口；已是边界时返回 null，绝不按书名跨书回退；
   * 3. 仅当旧单测 Mock 未实现 getAdjacent 且 neighborId 为空时，才兼容回退按书名查询。
   */
  private async resolveNeighbor(current: Episode, direction: 1 | -1): Promise<Episode | undefined> {
    const neighborId = direction > 0 ? current.next_episode_id : current.previous_episode_id;
    let neighbor: Episode | undefined;
    if (neighborId) {
      neighbor = await this.api.getEpisode(neighborId).catch(() => undefined);
    }
    if (!neighbor && typeof this.api.getAdjacent === "function") {
      neighbor = (await this.api.getAdjacent(current.episode_id, direction > 0 ? "next" : "previous").catch(() => null)) ?? undefined;
    } else if (!neighbor && !neighborId) {
      const searched = await this.api
        .resolveEpisode(current.podcast_title, current.season, current.episode + direction)
        .catch(() => []);
      neighbor = !Array.isArray(searched) ? searched : undefined;
    }
    if (!neighbor || neighbor.episode_id === current.episode_id) return undefined;
    return neighbor;
  }

  private async adjacent(direction: 1 | -1) {
    const status = await this.speaker.getPlaying(true);
    await this.syncIfNotPlaying(status);
    if (!state.current) return this.fail("当前没有正在播放的播客。");
    const episode = await this.resolveNeighbor(state.current, direction);
    if (!episode) return this.fail(direction > 0 ? "已经是最后一集了。" : "已经是第一集了。");
    return this.startEpisode(episode, false, false);
  }

  private async status() {
    const player = await this.speaker.getPlaying(true);
    await this.syncIfNotPlaying(player);
    const title = state.current ? `《${state.current.podcast_title}》第${state.current.season}季第${state.current.episode}集` : "没有播客";
    return this.reply(`${title}，当前${player === "playing" ? "正在播放" : player === "paused" ? "已暂停" : "未播放"}。`);
  }

  private async setTimer(minutes: number) {
    if (minutes <= 0) return this.fail("定时时间必须大于零。");
    if (timer) clearTimeout(timer);
    state.timerUntil = Date.now() + minutes * 60_000;
    timer = setTimeout(async () => {
      const shouldSkipSave = this.restartOnResume || state.current?.progress?.status === "completed";
      this.wakePausedUntil = 0;
      this.seekingInitialPosition = false;
      this.syncedAnchorPosMs = undefined;
      this.stateVersion += 1;
      if (!shouldSkipSave) {
        await this.saveCurrentProgress("timer_stopped");
      }
      this.cancelCompletion();
      this.clearStream();
      await this.speaker.stop();
      state.timerUntil = undefined;
      timer = undefined;
    }, minutes * 60_000);
    return this.reply(`好的，${minutes}分钟后停止播放。`);
  }

  private async cancelTimer() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    state.timerUntil = undefined;
    return this.reply("已取消定时停止。", true);
  }

  private async saveCurrentProgress(
    status: string,
    context?: Record<string, unknown>,
    options?: { expectedVersion?: number; abortIfStale?: boolean },
  ) {
    // 同步记下调用时的节目、倍速流与状态版本号：切集或并发暂停/跳转时本方法不等待就继续，
    // 读到播放器上下文或保存接口慢返回时，避免用过期响应覆写最新内存进度。
    const current = state.current;
    const stream = this.activeStream;
    const restartOnResume = this.restartOnResume;
    const version = options?.expectedVersion ?? this.stateVersion;
    const abortIfStale = Boolean(options?.abortIfStale);
    if (!current || typeof this.api.saveProgress !== "function") return undefined;
    if (abortIfStale && (version !== this.stateVersion || state.current?.episode_id !== current.episode_id)) {
      return undefined;
    }
    const playbackContext = context || await this.speaker.getPlaybackContext().catch(() => ({}));
    // 后台定时上报或唤醒暂停在读取音箱上下文期间若已发生新操作，直接中止绝不向 PodSuite 发出过期写请求。
    if (abortIfStale && (version !== this.stateVersion || state.current?.episode_id !== current.episode_id)) {
      return undefined;
    }
    // 播放器里是别的音频时不上报，保留 PodSuite 中已有的断点。
    if (this.isForeignAudio(playbackContext, current, stream)) return undefined;
    // 暂停期间拖动过进度或已同步远端断点时，播放器里仍是旧位置/旧时长，以已保存的节目与断点为准。
    const position = (restartOnResume ? undefined : this.positionFrom(playbackContext, current, stream))
      ?? Number(current.progress?.position_ms || 0);
    const duration = restartOnResume
      ? (current.duration_ms && current.duration_ms > 0 ? current.duration_ms : (current.progress?.duration_ms ?? undefined))
      : this.durationFrom(playbackContext, current, stream);
    const progress = await this.api.saveProgress(current.episode_id, {
      position_ms: position,
      duration_ms: duration,
      status,
      device_id: process.env.MIGPT_DEVICE_ID || "",
    }).catch(() => undefined);
    const isStale = version !== this.stateVersion || state.current?.episode_id !== current.episode_id;
    if (abortIfStale && isStale) {
      // 过期响应直接返回 undefined，避免 5 秒定时器误用过期 progress 复活已被取消的完播检测。
      return undefined;
    }
    if (
      progress
      && !isStale
      && (
        !hasValidUpdatedAt(state.current?.progress?.updated_at)
        || !progress.updated_at?.trim()
        || compareUpdatedAt(progress.updated_at, state.current?.progress?.updated_at) >= 0
      )
    ) {
      state.current!.progress = progress;
    }
    return progress;
  }

  /** 播放器已停止：断点已保存到 PodSuite，之后的状态和续播都以保存的断点为准。 */
  private clearStream() {
    this.stateVersion += 1;
    this.activeStream = undefined;
    this.restartOnResume = false;
    this.seekingInitialPosition = false;
    this.syncedAnchorPosMs = undefined;
  }

  private cancelCompletion() {
    this.completionGeneration += 1;
    if (this.completionTimer) clearTimeout(this.completionTimer);
    this.completionTimer = undefined;
  }

  private scheduleCompletion(positionMs: number, durationMs: number) {
    this.cancelCompletion();
    if (durationMs <= 0 || positionMs >= durationMs) return;
    const generation = this.completionGeneration;
    // 倍速播放时剩余的真实时间按倍速缩短。
    const delay = Math.max(250, (durationMs - positionMs) / (this.activeStream?.speed ?? 1) - 2_000);
    this.completionTimer = setTimeout(() => void this.checkCompletion(generation, positionMs), delay);
    this.completionTimer.unref();
  }

  private async checkCompletion(generation: number, previousPosition: number) {
    if (generation !== this.completionGeneration || !state.current) return;
    const status = await this.speaker.getPlaying(true);
    const context = await this.speaker.getPlaybackContext().catch(() => ({} as Record<string, unknown>));
    if (this.isForeignAudio(context)) {
      // 刚开始播放或跳转后，播放器还在装载新音频（倍速流尤其明显），上报的仍是旧音频：
      // 继续等待，否则拖到结尾附近时完播检测会就此中断，播完也不会进入下一集。
      // 超过装载时间仍是别的音频，说明播客已被替换（如用户让原生小爱放音乐），不再判定完播。
      if (Date.now() - this.playStartedAt < PLAYBACK_LOAD_WINDOW_MS && generation === this.completionGeneration) {
        this.completionTimer = setTimeout(() => void this.checkCompletion(generation, previousPosition), 200);
        this.completionTimer.unref();
      }
      return;
    }
    const position = this.positionFrom(context);
    const duration = this.durationFrom(context, state.current);
    const naturallyFinished = Boolean(duration && previousPosition > duration * 0.8 && (
      status === "idle" || position === undefined || position >= duration - 150 || position + 1_000 < previousPosition
    ));
    if (naturallyFinished) {
      await this.finishEpisode(state.current, status);
      return;
    }
    if (status !== "playing") return;
    if (generation !== this.completionGeneration) return;
    this.completionTimer = setTimeout(
      () => void this.checkCompletion(generation, position ?? previousPosition),
      100,
    );
    this.completionTimer.unref();
  }

  /** 标记本集完成，并自动进入下一集；没有下一集时停止播放。 */
  private async finishEpisode(episode: Episode, status: "playing" | "paused" | "idle") {
    this.stateVersion += 1;
    this.cancelCompletion();
    const progress = await this.api.complete(episode.episode_id, process.env.MIGPT_DEVICE_ID || "").catch(() => undefined);
    if (progress && state.current?.episode_id === episode.episode_id) state.current.progress = progress;
    // 无缝衔接下一集，直到 PodSuite 找不到后续节目为止。定时停止只在到点时由
    // setTimer 的定时器停止播放，不影响到点前的连播（此前设置定时后播完一集就停）。
    // pause/stop 会提前 cancelCompletion，因此不会误触发。
    const advanced = await this.advanceAfterCompletion(state.current || episode);
    if (advanced) return;
    if (status !== "idle") await this.speaker.stop();
  }

  /** 自然播放结束后的静默自动续播，不播报“下一集”提示音，避免集与集之间断音。 */
  private async advanceAfterCompletion(current: Episode) {
    const next = await this.resolveNeighbor(current, 1);
    if (!next) return false;
    console.log("▶️ 当前节目已播完，自动播放下一集", {
      podcast: current.podcast_title,
      from: `${current.season}-${current.episode}`,
      to: `${next.season}-${next.episode}`,
    });
    const played = await this.startEpisode(next, false, false);
    return played.handled && state.current?.episode_id === next.episode_id;
  }

  /** 实际执行一条播客提示音；调用方必须通过 enqueueSpeak 串行化。 */
  private async speakNow(text: string) {
    this.conversations?.append({ type: "assistant", text, source: "podcast", at: new Date().toISOString() });
    await this.speaker.abortXiaoAI().catch(() => false);
    await this.speaker.play({ text, blocking: true });
  }

  private enqueueSpeak(text: string) {
    const generation = this.speechGeneration;
    const job = this.speechTail.then(async () => {
      if (generation !== this.speechGeneration) return;
      await this.speakNow(text);
    });
    this.speechTail = job.catch(() => undefined);
    return job;
  }

  /** 指令未执行时的回复：照常播报给音箱，同时标记 failed 供管理页区分提示样式。 */
  private fail(text: string, speak = true): PodcastHandleResult {
    return { ...this.reply(text, speak), failed: true };
  }

  private reply(text: string, speak = true) {
    // 不在这里启动后台 TTS。handle() 可能由多个 ASR/HTTP 请求调用，后台
    // 播放会绕过 MiGPT 的消息队列，导致提示音与播客或 AI 同时播放。由上层
    // 将需要播报的文本作为普通 response 串行播放。
    this.conversations?.append({ type: "assistant", text, source: "podcast", at: new Date().toISOString() });
    if (speak) void this.enqueueSpeak(text);
    return { handled: true, text, speak };
  }
}
