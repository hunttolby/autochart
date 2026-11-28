// Desktop-only: a song from a YouTube link. The main process downloads it
// with yt-dlp (electron/youtubeImport.cjs) and hands back the files as
// library-asset capabilities, which are saved as a new project here.

import { t } from "../i18n/index.js";
import { buildSourceReplacementRecord } from "../pages/generate/sourceReplacement.js";
import { electronYouTube, hasElectronYouTube } from "./runtimeBridge.js";
import { saveSongRecord } from "./songLibrary.js";

export const canImportFromYouTube = () => hasElectronYouTube();

export class YouTubeImportError extends Error {
  constructor(code, detail = "") {
    super(youtubeErrorMessage(code, detail));
    this.code = code;
  }
}

export function youtubeErrorMessage(code, detail = "") {
  switch (code) {
    case "url-empty": return t("Paste a YouTube link first.");
    case "url-not-youtube": return t("That isn't a YouTube link. Paste a link to a video on youtube.com or youtu.be.");
    case "url-playlist": return t("That's a playlist link. Paste a link to one video.");
    case "url-invalid": return t("That link doesn't point to a YouTube video. Copy it from the video's Share button and try again.");
    case "age-restricted": return t("This video is age-restricted, and YouTube won't let it be downloaded without signing in. Try another upload of the song.");
    case "bot-check": return t("YouTube wants this connection to sign in before it allows downloads. Wait a few minutes and try again, or try another network.");
    case "private": return t("This video is private.");
    case "members-only": return t("This video is only for the channel's members.");
    case "region-blocked": return t("This video isn't available in your country.");
    case "live": return t("Live streams and premieres can't be imported. Try again once it has finished.");
    case "removed": return t("This video has been removed from YouTube.");
    case "unavailable": return t("This video is unavailable. Check the link, or try another upload of the song.");
    case "network": return t("Couldn't reach YouTube. Check your connection and try again.");
    case "forbidden": return t("YouTube refused the download. Try again in a few minutes.");
    case "too-long": return t("This video is over an hour long. Pick a single song.");
    case "tool-download": return t("Couldn't download the YouTube downloader (yt-dlp). Check your connection and try again.");
    case "tool-missing": return t("The YouTube downloader (yt-dlp) couldn't start. Try again; if it keeps failing, antivirus software may be blocking it.");
    case "convert": return t("The download couldn't be converted.");
    case "no-audio": return t("This video has no audio to chart.");
    case "no-video": return t("This video's picture couldn't be downloaded. Try Audio + cover art instead.");
    case "expired": return t("This lookup expired. Find the video again.");
    case "busy": return t("This video is already downloading.");
    case "cancelled": return t("Download stopped.");
    default: return detail
      ? t("The download failed: {reason}", { reason: detail.replace(/^ERROR:\s*/, "") })
      : t("The download failed.");
  }
}

function bridge() {
  const youtube = electronYouTube();
  if (!youtube) throw new Error(t("YouTube import needs the desktop app."));
  return youtube;
}

// { jobId, video: { title, channel, durationSec, hasVideo, url }, details: { title, artist, album, year } }
export async function lookUpYouTubeVideo(url) {
  const result = await bridge().lookup(url);
  if (!result?.ok) throw new YouTubeImportError(result?.code || "failed", result?.detail);
  return result;
}

// mode: "audio" (audio and cover art) or "video" (also the background video).
export async function downloadYouTubeVideo(jobId, { mode, backgroundImage }) {
  const result = await bridge().download({ jobId, mode, backgroundImage });
  if (!result?.ok) throw new YouTubeImportError(result?.code || "failed", result?.detail);
  return result;
}

export const cancelYouTubeDownload = (jobId) => bridge().cancel(jobId);
export const discardYouTubeJob = (jobId) => bridge().discard(jobId).catch(() => {});
export const subscribeYouTubeProgress = (callback) => electronYouTube()?.onProgress?.(callback) || (() => {});

const granted = (file) => file
  ? { libraryAssetToken: file.token, name: file.name, type: file.mime, size: file.size }
  : null;

// Saves the downloaded files as a new project with the details as entered.
export async function saveYouTubeSong({ files, details }) {
  const audio = granted(files.audio);
  const video = granted(files.video);
  const image = granted(files.backgroundImage);
  const record = buildSourceReplacementRecord({
    file: audio,
    mediaInfo: { meta: details, albumBlob: granted(files.albumArt) },
    background: video ? { type: "video", blob: video } : image ? { type: "image", blob: image } : null,
  });
  return saveSongRecord(record);
}
