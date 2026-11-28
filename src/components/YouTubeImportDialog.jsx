import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { I } from "../icons.jsx";
import { t } from "../i18n/index.js";
import {
  cancelYouTubeDownload, discardYouTubeJob, downloadYouTubeVideo, lookUpYouTubeVideo, saveYouTubeSong,
  subscribeYouTubeProgress,
} from "../services/youtubeImport.js";

const FOCUSABLE = "button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex='-1'])";

function formatDuration(sec) {
  const total = Math.round(Number(sec) || 0);
  if (!total) return "";
  const m = Math.floor(total / 60);
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function progressText(progress, phase) {
  if (phase === "saving") return t("Saving the project…");
  if (progress?.stage === "tool") {
    return progress.totalBytes
      ? t("Getting the YouTube downloader (yt-dlp)… {done} of {total} MB", { done: formatMB(progress.downloadedBytes || 0), total: formatMB(progress.totalBytes) })
      : t("Getting the YouTube downloader (yt-dlp)…");
  }
  if (phase === "looking") return t("Looking up the video…");
  if (progress?.stage === "convert") return t("Converting…");
  if (phase === "downloading") {
    return progress?.percent ? t("Downloading… {percent}%", { percent: progress.percent }) : t("Downloading…");
  }
  return "";
}

// Paste a YouTube link, check the song's details, and import it as a new
// project: the audio and cover art, or the music video too. onImported gets
// the saved project.
export default function YouTubeImportDialog({ open, onClose, onImported }) {
  const dialogRef = useRef(null);
  const urlRef = useRef(null);
  const jobRef = useRef("");
  const [url, setUrl] = useState("");
  const [phase, setPhase] = useState("idle"); // idle | looking | ready | downloading | saving
  const [error, setError] = useState("");
  const [found, setFound] = useState(null);
  const [details, setDetails] = useState({ title: "", artist: "" });
  const [mode, setMode] = useState("audio");
  const [backgroundImage, setBackgroundImage] = useState(false);
  const [progress, setProgress] = useState(null);
  const working = phase === "looking" || phase === "downloading" || phase === "saving";

  const forgetJob = () => {
    if (jobRef.current) void discardYouTubeJob(jobRef.current);
    jobRef.current = "";
  };

  const reset = () => {
    forgetJob();
    setUrl("");
    setPhase("idle");
    setError("");
    setFound(null);
    setMode("audio");
    setBackgroundImage(false);
    setProgress(null);
  };

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      urlRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => subscribeYouTubeProgress((event) => {
    if (!event || (event.jobId && event.jobId !== jobRef.current)) return;
    setProgress(event);
  }), []);

  useEffect(() => () => forgetJob(), []);

  const close = () => {
    if (jobRef.current && phase === "downloading") void cancelYouTubeDownload(jobRef.current);
    reset();
    onClose?.();
  };

  const lookUp = async (event) => {
    event?.preventDefault();
    if (working) return;
    forgetJob();
    setError("");
    setFound(null);
    setProgress(null);
    setPhase("looking");
    try {
      const result = await lookUpYouTubeVideo(url);
      jobRef.current = result.jobId;
      setFound(result.video);
      setDetails({ title: result.details?.title || result.video.title || "", artist: result.details?.artist || "", album: result.details?.album || "", year: result.details?.year || "" });
      if (!result.video.hasVideo) setMode("audio");
      setPhase("ready");
    } catch (err) {
      setError(err.message || String(err));
      setPhase("idle");
    } finally {
      setProgress(null);
    }
  };

  const importSong = async () => {
    if (!jobRef.current || working) return;
    setError("");
    setProgress(null);
    setPhase("downloading");
    const jobId = jobRef.current;
    try {
      const files = await downloadYouTubeVideo(jobId, { mode, backgroundImage: mode === "audio" && backgroundImage });
      setPhase("saving");
      const saved = await saveYouTubeSong({
        files,
        details: {
          ...details,
          title: details.title.trim() || found?.title || t("Untitled song"),
          artist: details.artist.trim(),
        },
      });
      reset();
      await onImported?.(saved);
      onClose?.();
    } catch (err) {
      if (jobRef.current !== jobId) return;
      setError(err.code === "cancelled" ? "" : err.message || String(err));
      setPhase(err.code === "expired" ? "idle" : "ready");
      if (err.code === "expired") {
        jobRef.current = "";
        setFound(null);
      }
    } finally {
      setProgress(null);
    }
  };

  const onKeyDown = (event) => {
    event.stopPropagation();
    if (event.key !== "Tab") return;
    const items = [...dialogRef.current.querySelectorAll(FOCUSABLE)];
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const status = progressText(progress, phase);
  const setField = (key) => (event) => setDetails((current) => ({ ...current, [key]: event.target.value }));

  return (
    <dialog
      ref={dialogRef}
      className="lib-prompt yt-import"
      aria-labelledby="yt-import-title"
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      {open && (
        <div className="lib-prompt-panel">
          <div className="lib-prompt-icon" aria-hidden="true"><I.play /></div>
          <h2 id="yt-import-title" className="lib-prompt-title">{t("Import from YouTube")}</h2>
          <form className="yt-import-url" onSubmit={lookUp}>
            <div className="field">
              <label htmlFor="yt-import-url">{t("YouTube link")}</label>
              <input
                id="yt-import-url"
                ref={urlRef}
                value={url}
                placeholder="https://www.youtube.com/watch?v=…"
                onChange={(event) => setUrl(event.target.value)}
                disabled={working}
                spellCheck={false}
                autoComplete="off"
              />
            </div>
            <button type="submit" className="settings-secondary" disabled={working || !url.trim()}>
              <I.search /> {phase === "looking" ? t("Finding…") : t("Find")}
            </button>
          </form>

          {found && (
            <>
              <p className="yt-import-video" title={found.title}>
                <span className="yt-import-video-title">{found.title}</span>
                <span className="yt-import-video-meta">
                  {[found.channel, formatDuration(found.durationSec)].filter(Boolean).join(" · ")}
                </span>
              </p>
              <div className="yt-import-fields">
                <div className="field">
                  <label htmlFor="yt-import-title-field">{t("Title")}</label>
                  <input id="yt-import-title-field" value={details.title} onChange={setField("title")} disabled={working} placeholder={t("Title")} />
                </div>
                <div className="field">
                  <label htmlFor="yt-import-artist-field">{t("Artist")}</label>
                  <input id="yt-import-artist-field" value={details.artist} onChange={setField("artist")} disabled={working} placeholder={t("Artist")} />
                </div>
              </div>
              <fieldset className="yt-import-modes" disabled={working}>
                <legend>{t("Download")}</legend>
                <label className={"yt-import-mode" + (mode === "audio" ? " is-on" : "")}>
                  <input type="radio" name="yt-import-mode" value="audio" checked={mode === "audio"} onChange={() => setMode("audio")} />
                  <span>
                    <strong>{t("Audio + cover art")}</strong>
                    <small>{t("The song, with the video's thumbnail as its album art.")}</small>
                  </span>
                </label>
                {mode === "audio" && (
                  <label className="yt-import-check">
                    <input type="checkbox" checked={backgroundImage} onChange={(event) => setBackgroundImage(event.target.checked)} />
                    {t("Also use the thumbnail as the background image")}
                  </label>
                )}
                <label className={"yt-import-mode" + (mode === "video" ? " is-on" : "") + (found.hasVideo ? "" : " is-disabled")}>
                  <input type="radio" name="yt-import-mode" value="video" checked={mode === "video"} onChange={() => setMode("video")} disabled={!found.hasVideo} />
                  <span>
                    <strong>{t("Video")}</strong>
                    <small>{t("The song and cover art, plus the video as the background video in Clone Hero.")}</small>
                  </span>
                </label>
              </fieldset>
            </>
          )}

          {status && <p className="yt-import-status" role="status"><span className="yt-import-spinner" aria-hidden="true" /> {status}</p>}
          {error && <p className="lib-prompt-error" role="alert">{error}</p>}

          <div className="lib-prompt-actions">
            <button type="button" className="btn-quiet" onClick={close}>
              {phase === "downloading" ? t("Stop") : t("Cancel")}
            </button>
            {found && (
              <button type="button" className="btn-primary" onClick={importSong} disabled={working}>
                <I.download /> {t("Import")}
              </button>
            )}
          </div>
        </div>
      )}
    </dialog>
  );
}
