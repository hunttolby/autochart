// Run with: npm run test:youtube-import
//   or:     node scripts/test-youtube-import.cjs --live <url> [audio|video]
//
// YouTube import (electron/youtubeImport.cjs): link parsing, song details from
// video metadata, yt-dlp error codes, then a whole import with a stand-in
// yt-dlp serving YouTube-shaped streams (Opus/WebM audio, VP9 video, WebP
// thumbnail). The files go through the bundled FFmpeg, are saved by the
// renderer's own save path (src/services/youtubeImport.js) into a real
// library, and are exported as a Clone Hero folder.
//
// --live downloads the real yt-dlp (checked against its release checksums)
// and imports <url> for real. Without --any-host only YouTube links are taken.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { YouTubeImporter, classifyError } = require("../electron/youtubeImport.cjs");
const { YtDlpTool, releaseAssetName, __test: toolTest } = require("../electron/ytDlpTool.cjs");
const { parseYouTubeUrl, suggestSongDetails } = require("../electron/youtubeMetadata.cjs");
const { FileCapabilityRegistry } = require("../electron/fileCapabilities.cjs");
const { resolveLibrarySavePayload } = require("../electron/libraryPayload.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const library = require("../electron/libraryStore.cjs");
const chartWriter = require("../shared/chartWriter.js");

const ROOT = path.resolve(__dirname, "..");
const FIXTURES = {
  audio: path.join(ROOT, "fixtures/youtube-import/audio-opus.webm"),
  video: path.join(ROOT, "fixtures/clone-hero-export/source-vp9.webm"),
  thumbnail: path.join(ROOT, "fixtures/clone-hero-export/image.webp"),
};

function testUrls() {
  const id = "dQw4w9WgXcQ";
  const watch = `https://www.youtube.com/watch?v=${id}`;
  for (const input of [
    watch,
    `youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://m.youtube.com/watch?v=${id}&t=42s`,
    `https://music.youtube.com/watch?v=${id}&list=RDAMVM${id}`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    `https://www.youtube.com/watch?list=PL123&v=${id}&index=3`,
    id,
  ]) {
    assert.deepEqual(parseYouTubeUrl(input), { id, url: watch }, input);
  }
  assert.equal(parseYouTubeUrl("").error, "empty");
  assert.equal(parseYouTubeUrl("   ").error, "empty");
  assert.equal(parseYouTubeUrl("https://vimeo.com/123").error, "not-youtube");
  assert.equal(parseYouTubeUrl("https://evil.example/youtube.com/watch?v=dQw4w9WgXcQ").error, "not-youtube");
  assert.equal(parseYouTubeUrl("https://www.youtube.com/playlist?list=PL123").error, "playlist");
  assert.equal(parseYouTubeUrl("https://www.youtube.com/watch?v=short").error, "invalid");
  assert.equal(parseYouTubeUrl("https://www.youtube.com/@channel").error, "invalid");
  assert.equal(parseYouTubeUrl("javascript:alert(1)").error, "invalid");
  assert.equal(parseYouTubeUrl("file:///etc/passwd").error, "invalid");
}

function testDetails() {
  assert.deepEqual(
    suggestSongDetails({ title: "Harder Better Faster Stronger", track: "Harder, Better, Faster, Stronger", artists: ["Daft Punk"], album: "Discovery", release_year: 2001, channel: "Daft Punk - Topic" }),
    { title: "Harder, Better, Faster, Stronger", artist: "Daft Punk", album: "Discovery", year: "2001" }
  );
  assert.deepEqual(
    suggestSongDetails({ title: "Rick Astley - Never Gonna Give You Up (Official Music Video)", channel: "Rick Astley" }),
    { title: "Never Gonna Give You Up", artist: "Rick Astley", album: "", year: "" }
  );
  assert.deepEqual(
    suggestSongDetails({ title: "Muse – Uprising [Official Video] (HD)", channel: "Muse" }),
    { title: "Uprising", artist: "Muse", album: "", year: "" }
  );
  assert.deepEqual(
    suggestSongDetails({ title: "Queen – Bohemian Rhapsody (Official Video Remastered)", channel: "Queen Official" }),
    { title: "Bohemian Rhapsody", artist: "Queen", album: "", year: "" }
  );
  assert.deepEqual(
    suggestSongDetails({ title: "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)", channel: "Rick Astley" }),
    { title: "Never Gonna Give You Up", artist: "Rick Astley", album: "", year: "" }
  );
  assert.equal(suggestSongDetails({ title: "Song (Remastered 2011)", channel: "Band" }).title, "Song");
  assert.equal(suggestSongDetails({ title: "Song [2009 Remaster]", channel: "Band" }).title, "Song");
  assert.deepEqual(
    suggestSongDetails({ title: "Through the Fire and Flames (Lyrics)", channel: "DragonForceVEVO" }),
    { title: "Through the Fire and Flames", artist: "DragonForce", album: "", year: "" }
  );
  assert.deepEqual(
    suggestSongDetails({ title: "Song Name", channel: "Some Band - Topic", release_date: "19990314" }),
    { title: "Song Name", artist: "Some Band", album: "", year: "1999" }
  );
  assert.equal(suggestSongDetails({}).title, "Untitled");
}

function testErrors() {
  const cases = {
    "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users.": "age-restricted",
    "ERROR: [youtube] abc: Sign in to confirm you’re not a bot. This helps protect our community.": "bot-check",
    "ERROR: [youtube] abc: Private video. Sign in if you've been granted access to this video": "private",
    "ERROR: [youtube] abc: Video unavailable. This video has been removed by the uploader": "removed",
    "ERROR: [youtube] abc: Video unavailable": "unavailable",
    "ERROR: [youtube] abc: This video is unavailable": "unavailable",
    "ERROR: [youtube] abc: The uploader has not made this video available in your country": "region-blocked",
    "ERROR: [youtube] abc: Join this channel to get access to members-only content like this video": "members-only",
    "ERROR: [youtube] abc: This live event will begin in 3 hours.": "live",
    "ERROR: [youtube] abc: Unable to download webpage: <urlopen error [Errno -3] Temporary failure in name resolution>": "network",
    "ERROR: unable to download video data: HTTP Error 403: Forbidden": "forbidden",
    "ERROR: something new": "failed",
  };
  for (const [stderr, code] of Object.entries(cases)) assert.equal(classifyError(stderr), code, stderr);
}

function testToolHelpers() {
  const sums = "aa".repeat(32) + "  yt-dlp.exe\n" + "bb".repeat(32) + "  yt-dlp_linux\n" + "cc".repeat(32) + "  yt-dlp_macos\n";
  assert.equal(toolTest.checksumFor(sums, "yt-dlp.exe"), "aa".repeat(32));
  assert.equal(toolTest.checksumFor(sums, "yt-dlp"), "");
  assert.equal(
    toolTest.releaseTagFromChain([
      "https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS",
      "https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/SHA2-256SUMS",
    ]),
    "2026.11.23"
  );
  assert.equal(releaseAssetName("win32", "x64"), "yt-dlp.exe");
  assert.equal(releaseAssetName("win32", "arm64"), "yt-dlp_arm64.exe");
  assert.equal(releaseAssetName("darwin", "arm64"), "yt-dlp_macos");
  assert.equal(releaseAssetName("linux", "x64"), "yt-dlp_linux");
}


// Codecs as "codec,type", or null where no ffprobe is on PATH (it isn't
// bundled; the codec checks are skipped there, the rest still run).
const HAS_FFPROBE = spawnSync("ffprobe", ["-version"], { stdio: "ignore", shell: false }).status === 0;
function probe(file) {
  if (!HAS_FFPROBE) return null;
  const result = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type", "-of", "csv=p=0", file], { encoding: "utf8", shell: false });
  return result.status === 0 ? result.stdout.trim().split(/\r?\n/).sort().join(" ") : "unreadable";
}
const assertCodecs = (file, expected) => {
  const found = probe(file);
  if (found !== null) assert.equal(found, expected, file);
};

// The renderer's save path, with a bridge to the real library store.
async function saveThroughRenderer({ registry, sender, context, files, details }) {
  globalThis.window = {
    autochart: {
      platform: process.platform,
      files: { registerLibraryAsset: async () => null },
      library: {
        isAvailable: () => true,
        getSong: (id) => library.getSong(context, id),
        saveSong: async (payload) => library.saveSong(context, await resolveLibrarySavePayload(registry, sender, structuredClone(payload))),
      },
    },
  };
  const { saveYouTubeSong } = await import(pathToFileURL(path.join(ROOT, "src/services/youtubeImport.js")).href);
  return saveYouTubeSong({ files, details });
}

async function grantFiles(registry, sender, result, { backgroundImage }) {
  const grant = async (file, role) => {
    if (!file) return null;
    const { token } = await registry.register(sender, file.path, { ...file, purpose: `library:${role}` });
    return { token, name: file.name, mime: file.mime, size: file.size };
  };
  return {
    audio: await grant(result.audio, "audio"),
    albumArt: await grant(result.albumArt, "albumArt"),
    backgroundImage: backgroundImage && result.albumArt ? await grant(result.albumArt, "background-image") : null,
    video: await grant(result.video, "background-video"),
  };
}

async function exportWithChart(context, saved, dest) {
  const record = await library.getSong(context, saved.id);
  const chartText = chartWriter.writeChartText([[0, 0, 0], [192, 1, 0], [384, 2, 0]], {
    title: record.meta.title, difficulty: "expert", resolution: 192, syncLines: ["0 = B 120000"],
  }).text;
  await library.saveSong(context, {
    record: {
      ...record,
      status: "charted",
      settings: { ...record.settings, activeVersionId: "take_1" },
      chart: { text: chartText },
      versions: [{ id: "take_1", name: "Take 1", source: "generated", status: "charted", settings: { difficulty: "expert" }, chart: { text: chartText } }],
    },
    assets: {},
  });
  await library.exportSongToFolder(context, saved.id, dest, { versionId: "take_1" });
  const ini = await fs.readFile(path.join(dest, "song.ini"), "utf8");
  return { files: (await fs.readdir(dest)).sort(), ini };
}

async function offlineImport(temp) {
  const ffmpeg = resolveFfmpegPath();
  assert.notEqual(ffmpeg, "ffmpeg", "This checks the bundled FFmpeg: run `npm run ffmpeg:prepare`, or set AUTOCHART_FFMPEG_PATH to an installed Autochart's resources\\ffmpeg\\ffmpeg.exe");
  const fake = path.join(__dirname, "youtube-import-fake-yt-dlp.cjs");
  const log = path.join(temp, "fake-yt-dlp.log");
  process.env.FAKE_YT_DLP_FIXTURES = JSON.stringify(FIXTURES);
  process.env.FAKE_YT_DLP_LOG = log;
  const tool = {
    toolsDir: path.join(temp, "tools"),
    ensure: async () => ({ path: process.execPath, args: [fake], version: "fake" }),
  };
  const context = { userDataPath: temp, projectsFolder: path.join(temp, "projects"), cacheFolder: path.join(temp, "cache") };
  const importer = new YouTubeImporter({ tool, ffmpegPath: () => ffmpeg, workRoot: async () => path.join(temp, "cache") });

  assert.deepEqual(await importer.lookup("https://vimeo.com/1"), { ok: false, code: "url-not-youtube" });
  assert.deepEqual(await importer.lookup("https://www.youtube.com/playlist?list=PL1"), { ok: false, code: "url-playlist" });
  assert.equal((await importer.lookup("https://youtu.be/AgeRestrict")).code, "age-restricted");
  assert.equal((await importer.lookup("https://youtu.be/RemovedVide")).code, "removed");
  assert.equal((await importer.lookup("https://youtu.be/LiveStream0")).code, "live");
  assert.deepEqual(await fs.readdir(path.join(temp, "cache", "youtube-import")), [], "failed lookups leave no job folders");
  assert.equal((await importer.download("00000000-0000-0000-0000-000000000000")).code, "expired");

  // Stop mid-download: the process tree is ended and the job folder removed
  // (on Windows only once nothing holds its files open).
  const slow = await importer.lookup("https://youtu.be/SlowDownld0");
  assert.equal(slow.ok, true, JSON.stringify(slow));
  let started;
  const startedPromise = new Promise((resolve) => { started = resolve; });
  const pending = importer.download(slow.jobId, { onProgress: (p) => p.percent && started() });
  await startedPromise;
  assert.equal(await importer.cancel(slow.jobId), true);
  assert.equal((await pending).code, "cancelled");
  await importer.discard(slow.jobId);
  assert.deepEqual(await fs.readdir(path.join(temp, "cache", "youtube-import")), [], "a stopped download leaves nothing behind");

  const progress = [];
  const results = {};
  for (const mode of ["audio", "video"]) {
    const found = await importer.lookup("https://www.youtube.com/watch?v=Rick4stley0&list=PL1&t=10s");
    assert.equal(found.ok, true, JSON.stringify(found));
    assert.equal(found.video.url, "https://www.youtube.com/watch?v=Rick4stley0");
    assert.equal(found.video.hasVideo, true);
    assert.deepEqual(found.details, { title: "Never Gonna Give You Up", artist: "Rick Astley", album: "", year: "" });
    const result = await importer.download(found.jobId, { mode, onProgress: (p) => progress.push(p) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.audio.name, "song.opus", "Opus is remuxed, not re-encoded");
    assertCodecs(result.audio.path, "opus,audio");
    assert.equal(result.albumArt.name, "album.jpg");
    assertCodecs(result.albumArt.path, "mjpeg,video");
    if (mode === "video") {
      assert.equal(result.video.name, "video.webm");
      assertCodecs(result.video.path, "vp9,video");
    } else {
      assert.equal(result.video, null);
    }
    results[mode] = { jobId: found.jobId, result };
  }
  assert(progress.some((p) => p.stage === "download" && p.percent === 100), "download progress reaches 100%");
  assert(progress.some((p) => p.stage === "convert"), "conversion is reported");
  const calls = (await fs.readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const downloads = calls.filter((args) => args.includes("--load-info-json"));
  assert.equal(downloads.length, 3, "each download (the stopped one too) reuses its lookup's info");
  assert(downloads.every((args) => args[args.indexOf("--fixup") + 1] === "never"), "yt-dlp never post-processes");

  const registry = new FileCapabilityRegistry();
  const sender = { once() {} };
  const details = { title: "Never Gonna Give You Up", artist: "Rick Astley", album: "Whenever You Need Somebody", year: "1987" };

  // Audio + cover art, with the thumbnail as the background image too.
  const audioFiles = await grantFiles(registry, sender, results.audio.result, { backgroundImage: true });
  const audioSaved = await saveThroughRenderer({ registry, sender, context, files: audioFiles, details });
  assert.equal(audioSaved.meta.title, details.title);
  assert.equal(audioSaved.meta.artist, details.artist);
  assert.equal(audioSaved.assets.background.type, "image");
  await importer.discard(results.audio.jobId);
  const audioExport = await exportWithChart(context, audioSaved, path.join(temp, "export-audio"));
  assert(audioExport.files.includes("song.ogg") && audioExport.files.includes("album.jpg") && audioExport.files.includes("background.jpg"), audioExport.files.join(", "));
  assert(!audioExport.files.some((name) => name.startsWith("video.")));
  assert.match(audioExport.ini, /^name = Never Gonna Give You Up$/m);
  assert.match(audioExport.ini, /^artist = Rick Astley$/m);
  assert.match(audioExport.ini, /^background = background\.jpg$/m);

  // Video: the background video, audio sync left at zero.
  const videoFiles = await grantFiles(registry, sender, results.video.result, { backgroundImage: false });
  const videoSaved = await saveThroughRenderer({ registry, sender, context, files: videoFiles, details });
  assert.equal(videoSaved.assets.background.type, "video");
  await importer.discard(results.video.jobId);
  const videoDir = path.join(temp, "export-video");
  const videoExport = await exportWithChart(context, videoSaved, videoDir);
  assert(videoExport.files.includes("song.ogg") && videoExport.files.includes("album.jpg") && videoExport.files.includes("video.webm"), videoExport.files.join(", "));
  assert.match(videoExport.ini, /^video_start_time = 0$/m);
  assert.doesNotMatch(videoExport.ini, /^delay = (?!0$)/m);
  assertCodecs(path.join(videoDir, "song.ogg"), "vorbis,audio");
  assertCodecs(path.join(videoDir, "video.webm"), "vp8,video");
  assert.deepEqual(await fs.readdir(path.join(temp, "cache", "youtube-import")), [], "imports clean up after themselves");
  console.log("  offline import: audio + cover art and video both save and export to Clone Hero");
}

async function liveImport(temp, url, mode, anyHost) {
  const tool = new YtDlpTool({ toolsDir: path.join(temp, "tools") });
  const importer = new YouTubeImporter({
    tool, ffmpegPath: resolveFfmpegPath, workRoot: async () => path.join(temp, "cache"), allowAnyUrl: anyHost,
  });
  const found = await importer.lookup(url, { onProgress: (p) => p.stage === "tool" && p.totalBytes && process.stdout.write(`\r  yt-dlp ${Math.round((p.downloadedBytes / p.totalBytes) * 100)}%`) });
  process.stdout.write("\n");
  assert.equal(found.ok, true, JSON.stringify(found));
  console.log("  found:", found.video.title, "|", found.video.channel, "|", found.video.durationSec, "s ->", JSON.stringify(found.details));
  const result = await importer.download(found.jobId, { mode });
  assert.equal(result.ok, true, JSON.stringify(result));
  for (const file of [result.audio, result.albumArt, result.video].filter(Boolean)) {
    console.log(`  ${file.name}: ${(file.size / 1024).toFixed(0)} KB ${probe(file.path) || ""}`);
  }
  const registry = new FileCapabilityRegistry();
  const sender = { once() {} };
  const context = { userDataPath: temp, projectsFolder: path.join(temp, "projects"), cacheFolder: path.join(temp, "cache") };
  const saved = await saveThroughRenderer({ registry, sender, context, files: await grantFiles(registry, sender, result, { backgroundImage: false }), details: found.details });
  await importer.discard(found.jobId);
  const dest = path.join(temp, "export");
  const exported = await exportWithChart(context, saved, dest);
  console.log("  exported:", exported.files.join(", "));
  console.log(exported.ini.split("\n").filter((line) => /^(name|artist|video_start_time|background) =/.test(line)).map((l) => `    ${l}`).join("\n"));
}

async function main() {
  const args = process.argv.slice(2);
  testUrls();
  testDetails();
  testErrors();
  testToolHelpers();
  console.log("  links, song details, error codes and yt-dlp release checks");
  // Spaces and non-ASCII, as in "C:\\Users\\José Silva\\AppData\\...".
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autochart youtube import José "));
  try {
    const live = args.indexOf("--live");
    if (live !== -1) {
      const url = args[live + 1];
      const mode = args[live + 2] === "video" ? "video" : "audio";
      await liveImport(temp, url, mode, args.includes("--any-host"));
    } else {
      await offlineImport(temp);
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
  console.log("YouTube import checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
