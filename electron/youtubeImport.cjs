"use strict";

// YouTube import: yt-dlp fetches the streams as they are (no yt-dlp
// post-processing, so its FFmpeg requirements don't apply) and the bundled
// FFmpeg turns them into project media:
//   audio      Opus streams are remuxed losslessly to song.opus; anything else
//              is encoded to Ogg Vorbis song.ogg. Export writes song.ogg.
//   cover      the video's thumbnail as album.jpg (also usable as background).
//   video      the video-only stream, kept as downloaded (video.webm/.mp4);
//              export converts it to Clone Hero's VP8 video.webm with
//              video_start_time = 0, since both streams start at zero.

const crypto = require("crypto");
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { parseYouTubeUrl, suggestSongDetails } = require("./youtubeMetadata.cjs");
const { mimeFromMediaFileName } = require("./mediaAssetPolicy.cjs");
const { renameWithRetry } = require("./ytDlpTool.cjs");

const JOB_ID = /^[0-9a-f-]{36}$/;
const STALE_JOB_MS = 24 * 60 * 60 * 1000;
const MAX_DURATION_SEC = 60 * 60;
const AUDIO_FORMAT = "ba[acodec^=opus]/ba/b[ext=mp4]/b[ext=webm]/b";
// Export scales background video down to 854 wide, so 720p is plenty.
const VIDEO_FORMAT = [
  "bv[height<=720][vcodec^=vp9]", "bv[height<=720][vcodec^=avc1]", "bv[height<=720][ext=webm]", "bv[height<=720][ext=mp4]",
  "bv[ext=webm]", "bv[ext=mp4]", "b[height<=720][ext=mp4]", "b[height<=720][ext=webm]", "b[ext=mp4]", "b[ext=webm]",
].join("/");
const VIDEO_EXTS = new Set([".mp4", ".m4v", ".mov", ".webm", ".mkv"]);

// Known failures, matched against yt-dlp's stderr. The renderer turns each
// code into a translated message.
const ERROR_PATTERNS = [
  ["age-restricted", /confirm your age|age[- ]restricted|inappropriate for some users/i],
  ["bot-check", /confirm you(?:'|’)re not a bot/i],
  ["private", /private video|video is private/i],
  ["members-only", /members[- ]only|join this channel/i],
  ["region-blocked", /not (?:made this video )?available in your country|geo[- ]?restrict/i],
  ["live", /live event will begin|premieres? in|is_upcoming|this live stream/i],
  ["removed", /has been removed|account associated with this video has been terminated|no longer available|copyright claim/i],
  ["unavailable", /video unavailable|this video is (?:not available|unavailable)|unable to extract|is not a valid url|incomplete youtube id/i],
  ["network", /unable to download (?:webpage|api page)|getaddrinfo|name or service not known|timed out|connection (?:refused|reset)|network is unreachable|urlopen error|temporary failure in name resolution/i],
  ["forbidden", /HTTP Error 403/i],
];

function classifyError(stderr) {
  const text = String(stderr || "");
  for (const [code, pattern] of ERROR_PATTERNS) if (pattern.test(text)) return code;
  return "failed";
}

function lastErrorLine(stderr) {
  const lines = String(stderr || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const error = [...lines].reverse().find((line) => line.startsWith("ERROR:"));
  return (error || lines[lines.length - 1] || "").slice(0, 500);
}

class ImportError extends Error {
  constructor(code, detail = "") {
    super(detail || code);
    this.code = code;
    this.detail = detail;
  }
}

// yt-dlp needs a JavaScript runtime for YouTube's player challenges. A
// release build carries a standalone Node; otherwise Electron runs as Node.
function javascriptRuntime() {
  const explicit = String(process.env.AUTOCHART_NODE_BIN || "").trim();
  if (explicit && fsSync.existsSync(explicit)) return { path: explicit, env: {} };
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, "node-runtime", process.platform === "win32" ? "node.exe" : "node");
    if (fsSync.existsSync(bundled)) return { path: bundled, env: {} };
  }
  return { path: process.execPath, env: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {} };
}

// Stops a child and everything it started, resolving once it has exited:
// Windows can't delete a job's files while a process still has them open.
function killTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (process.platform === "win32") {
    // The standalone yt-dlp.exe is a launcher with a child process of its
    // own, which child.kill() would leave running.
    const taskkill = path.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "taskkill.exe");
    spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", shell: false })
      .on("error", () => child.kill());
  } else {
    child.kill("SIGTERM");
  }
  return exited;
}

const RM_OPTIONS = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };

function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function run(binary, args, { env = {}, onStdoutLine, onStderrLine, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      shell: false,
    });
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    const lines = (onLine) => {
      let buffer = "";
      return (chunk) => {
        buffer += chunk.toString("utf8");
        const parts = buffer.split(/\r?\n|\r/);
        buffer = parts.pop();
        for (const line of parts) onLine?.(line);
      };
    };
    const outLines = lines(onStdoutLine);
    const errLines = lines(onStderrLine);
    child.stdout.on("data", (chunk) => {
      if (!onStdoutLine) stdout += chunk.toString("utf8");
      else outLines(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 64_000) stderr = stderr.slice(-64_000);
      errLines(chunk);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function runFfmpeg(ffmpeg, args, onSpawn) {
  let result;
  try {
    result = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", ...args], { onSpawn });
  } catch (error) {
    throw new ImportError("convert", error.code === "ENOENT" ? "FFmpeg is missing." : error.message);
  }
  if (result.code !== 0) throw new ImportError("convert", result.stderr.trim().slice(-500));
}

async function fileInfo(filePath) {
  const stat = await fs.stat(filePath);
  const name = path.basename(filePath);
  return { path: filePath, name, mime: mimeFromMediaFileName(name), size: stat.size };
}

class YouTubeImporter {
  // tool: a YtDlpTool. ffmpegPath(): the FFmpeg to convert with.
  // workRoot(): the folder job folders go in (the app's cache).
  // allowAnyUrl lets tests point yt-dlp at sites other than YouTube.
  constructor({ tool, ffmpegPath, workRoot, allowAnyUrl = false }) {
    this.tool = tool;
    this.ffmpegPath = ffmpegPath;
    this.workRoot = workRoot;
    this.allowAnyUrl = allowAnyUrl;
    this.jobs = new Map();
  }

  async #root() {
    const root = path.join(await this.workRoot(), "youtube-import");
    await fs.mkdir(root, { recursive: true });
    return root;
  }

  async #pruneStaleJobs(root) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isDirectory() || !JOB_ID.test(entry.name) || this.jobs.has(entry.name)) return;
      const dir = path.join(root, entry.name);
      const stat = await fs.stat(dir).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > STALE_JOB_MS) await fs.rm(dir, RM_OPTIONS).catch(() => {});
    }));
  }

  #commonArgs(cacheDir) {
    const js = javascriptRuntime();
    return {
      env: js.env,
      args: [
        "--ignore-config",
        "--no-playlist",
        "--no-mtime",
        "--fixup", "never",
        "--encoding", "utf-8",
        "--socket-timeout", "30",
        "--retries", "3",
        "--fragment-retries", "3",
        "--cache-dir", cacheDir,
        "--js-runtimes", `node:${js.path}`,
      ],
    };
  }

  async #ytDlp(args, { job, refresh = "stale", onProgress, onStdoutLine, onStderrLine } = {}) {
    const run1 = async (mode) => {
      const tool = await this.tool.ensure({ refresh: mode, onProgress });
      if (job?.cancelled) throw new ImportError("cancelled");
      const common = this.#commonArgs(path.join(this.tool.toolsDir || path.dirname(tool.path), "cache"));
      return run(tool.path, [...(tool.args || []), ...common.args, ...args], {
        env: common.env,
        onStdoutLine,
        onStderrLine,
        onSpawn: (child) => { if (job) job.child = child; },
      }).catch((error) => {
        throw new ImportError("tool-missing", error.message);
      });
    };
    let result = await run1(refresh);
    if (job?.cancelled) throw new ImportError("cancelled");
    if (result.code !== 0 && ["failed", "forbidden", "unavailable"].includes(classifyError(result.stderr))) {
      // An outdated yt-dlp is the usual cause of these; try again with the newest one.
      const retried = await run1("retry");
      if (job?.cancelled) throw new ImportError("cancelled");
      result = retried;
    }
    if (result.code !== 0) throw new ImportError(classifyError(result.stderr), lastErrorLine(result.stderr));
    return result;
  }

  // Reads the video's details. Returns { ok, jobId, video, details } or
  // { ok: false, code, detail }.
  async lookup(input, { onProgress } = {}) {
    let url;
    if (this.allowAnyUrl && /^https?:\/\//i.test(String(input || "").trim())) {
      const parsed = parseYouTubeUrl(input);
      url = parsed.url || String(input).trim();
    } else {
      const parsed = parseYouTubeUrl(input);
      if (parsed.error) return { ok: false, code: `url-${parsed.error}` };
      url = parsed.url;
    }
    const jobId = crypto.randomUUID();
    const root = await this.#root();
    await this.#pruneStaleJobs(root);
    const dir = path.join(root, jobId);
    await fs.mkdir(dir, { recursive: true });
    const job = { id: jobId, dir, url, cancelled: false, child: null, info: null };
    this.jobs.set(jobId, job);
    try {
      onProgress?.({ stage: "lookup" });
      const result = await this.#ytDlp(["-J", "--skip-download", url], { job, onProgress });
      let info;
      try {
        info = JSON.parse(result.stdout);
      } catch {
        throw new ImportError("failed", "yt-dlp returned no video details.");
      }
      if (info._type === "playlist") throw new ImportError("url-playlist");
      if (info.is_live || info.live_status === "is_live" || info.live_status === "is_upcoming") throw new ImportError("live");
      const durationSec = Number(info.duration) || 0;
      if (durationSec > MAX_DURATION_SEC) throw new ImportError("too-long", String(Math.round(durationSec)));
      await fs.writeFile(path.join(dir, "info.json"), result.stdout);
      job.info = info;
      return {
        ok: true,
        jobId,
        video: {
          id: info.id || "",
          url: info.webpage_url || url,
          title: info.title || "",
          channel: info.channel || info.uploader || "",
          durationSec,
          thumbnailUrl: info.thumbnail || "",
          hasVideo: (info.formats || []).some((f) => f.vcodec && f.vcodec !== "none") || Boolean(info.vcodec && info.vcodec !== "none"),
        },
        details: suggestSongDetails(info),
      };
    } catch (error) {
      await this.discard(jobId);
      return { ok: false, code: error.code || "failed", detail: error.detail || error.message || "" };
    }
  }

  // Downloads and converts. mode is "audio" (audio and cover art) or "video"
  // (also the background video). Returns { ok, audio, albumArt, video } with
  // { path, name, mime, size } files in the job folder.
  async download(jobId, { mode = "audio", onProgress } = {}) {
    const job = this.jobs.get(String(jobId || ""));
    if (!job?.info) return { ok: false, code: "expired" };
    if (job.busy) return { ok: false, code: "busy" };
    job.busy = true;
    job.cancelled = false;
    try {
      const wantVideo = mode === "video";
      const formats = wantVideo ? `${VIDEO_FORMAT},${AUDIO_FORMAT}` : AUDIO_FORMAT;
      const downloaded = [];
      const progress = new Map();
      const report = () => {
        let done = 0;
        let total = 0;
        for (const p of progress.values()) {
          done += p.done;
          total += p.total || p.done;
        }
        onProgress?.({ stage: "download", downloadedBytes: done, totalBytes: total, percent: total ? Math.min(100, Math.round((done / total) * 100)) : 0 });
      };
      const onLine = (line) => {
        const parts = line.split("\t");
        if (parts[0] === "AC_PROGRESS") {
          const done = Number(parts[2]) || 0;
          const total = Number(parts[3]) || Number(parts[4]) || 0;
          progress.set(parts[1], { done, total });
          report();
        } else if (parts[0] === "AC_FILE" && parts.length >= 5) {
          downloaded.push({ formatId: parts[1], vcodec: parts[2], acodec: parts[3], path: parts.slice(4).join("\t") });
        }
      };
      onProgress?.({ stage: "download", percent: 0 });
      await this.#ytDlp([
        "--load-info-json", path.join(job.dir, "info.json"),
        "-f", formats,
        "-P", job.dir,
        "-o", "stream-%(format_id)s.%(ext)s",
        "-o", "thumbnail:cover.%(ext)s",
        "--write-thumbnail",
        "--max-filesize", "4G",
        "--newline",
        "--progress",
        "--progress-template", "download:AC_PROGRESS\t%(info.format_id)s\t%(progress.downloaded_bytes)s\t%(progress.total_bytes)s\t%(progress.total_bytes_estimate)s",
        "--print", "after_move:AC_FILE\t%(format_id)s\t%(vcodec)s\t%(acodec)s\t%(filepath)s",
      ], { job, onProgress, onStdoutLine: onLine, onStderrLine: onLine });

      // path.relative compares case-insensitively on Windows.
      const inside = (p) => p && isInside(job.dir, p) && fsSync.existsSync(p);
      const files = downloaded.filter((f) => inside(f.path));
      const hasAudio = (f) => f.acodec && f.acodec !== "none";
      const hasVideo = (f) => f.vcodec && f.vcodec !== "none";
      const audioSource = files.find((f) => hasAudio(f) && !hasVideo(f)) || files.find(hasAudio);
      if (!audioSource) throw new ImportError("no-audio");
      const isVideoFile = (f) => hasVideo(f) && VIDEO_EXTS.has(path.extname(f.path).toLowerCase());
      const videoSource = wantVideo ? (files.find((f) => isVideoFile(f) && !hasAudio(f)) || files.find(isVideoFile)) : null;
      if (wantVideo && !videoSource) throw new ImportError("no-video");

      onProgress?.({ stage: "convert" });
      const ffmpeg = this.ffmpegPath();
      const setChild = (child) => { job.child = child; };
      const opus = /^opus/i.test(audioSource.acodec);
      const audioPath = path.join(job.dir, opus ? "song.opus" : "song.ogg");
      await runFfmpeg(ffmpeg, [
        "-y", "-i", audioSource.path, "-map", "0:a:0", "-vn",
        ...(opus ? ["-c:a", "copy", "-f", "ogg"] : ["-c:a", "libvorbis", "-q:a", "6"]),
        audioPath,
      ], setChild);
      if (job.cancelled) throw new ImportError("cancelled");

      let albumArt = null;
      const cover = (await fs.readdir(job.dir)).find((name) => /^cover\.(webp|jpe?g|png|gif)$/i.test(name));
      if (cover) {
        const coverPath = path.join(job.dir, cover);
        if (/\.jpe?g$/i.test(cover)) {
          albumArt = path.join(job.dir, "album.jpg");
          await renameWithRetry(coverPath, albumArt);
        } else {
          const jpg = path.join(job.dir, "album.jpg");
          try {
            await runFfmpeg(ffmpeg, ["-y", "-i", coverPath, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj420p", "-update", "1", jpg], setChild);
            albumArt = jpg;
          } catch {
            // An image FFmpeg here can't read is still a usable cover as it is.
            albumArt = coverPath;
          }
        }
      }

      let video = null;
      if (videoSource) {
        const ext = path.extname(videoSource.path).toLowerCase();
        video = path.join(job.dir, `video${ext}`);
        await renameWithRetry(videoSource.path, video);
      }
      if (videoSource?.path !== audioSource.path) await fs.rm(audioSource.path, RM_OPTIONS).catch(() => {});

      return {
        ok: true,
        audio: await fileInfo(audioPath),
        albumArt: albumArt ? await fileInfo(albumArt) : null,
        video: video ? await fileInfo(video) : null,
      };
    } catch (error) {
      if (job.cancelled) return { ok: false, code: "cancelled" };
      return { ok: false, code: error.code || "failed", detail: error.detail || error.message || "" };
    } finally {
      job.busy = false;
      job.child = null;
    }
  }

  async cancel(jobId) {
    const job = this.jobs.get(String(jobId || ""));
    if (!job) return false;
    job.cancelled = true;
    await killTree(job.child);
    return true;
  }

  async discard(jobId) {
    const id = String(jobId || "");
    const job = this.jobs.get(id);
    if (job) {
      job.cancelled = true;
      await killTree(job.child);
      this.jobs.delete(id);
    }
    if (!JOB_ID.test(id)) return;
    const root = await this.#root().catch(() => "");
    if (root) await fs.rm(path.join(root, id), RM_OPTIONS).catch(() => {});
  }
}

// IPC for the preload's window.autochart.youtube. Progress goes to the
// sender; downloaded files come back as single-use library-asset
// capabilities, like files picked from disk.
function registerYouTubeIpc(ipcMain, { importer, fileCapabilities }) {
  const sendProgress = (event, jobId) => (progress) => {
    if (!event.sender.isDestroyed()) event.sender.send("youtube:progress", { jobId, ...progress });
  };
  ipcMain.handle("youtube:lookup", async (event, input = {}) => {
    return importer.lookup(String(input.url || ""), { onProgress: sendProgress(event, "") });
  });
  ipcMain.handle("youtube:download", async (event, input = {}) => {
    const jobId = String(input.jobId || "");
    const mode = input.mode === "video" ? "video" : "audio";
    const result = await importer.download(jobId, { mode, onProgress: sendProgress(event, jobId) });
    if (!result.ok) return result;
    const grant = async (file, role) => {
      if (!file) return null;
      const { token } = await fileCapabilities.register(event.sender, file.path, { ...file, purpose: `library:${role}` });
      return { token, name: file.name, mime: file.mime, size: file.size };
    };
    return {
      ok: true,
      audio: await grant(result.audio, "audio"),
      albumArt: await grant(result.albumArt, "albumArt"),
      backgroundImage: input.backgroundImage && result.albumArt ? await grant(result.albumArt, "background-image") : null,
      video: await grant(result.video, "background-video"),
    };
  });
  ipcMain.handle("youtube:cancel", async (_event, jobId) => importer.cancel(jobId));
  ipcMain.handle("youtube:discard", async (_event, jobId) => importer.discard(jobId));
}

module.exports = { YouTubeImporter, registerYouTubeIpc, classifyError, __test: { lastErrorLine, javascriptRuntime } };
