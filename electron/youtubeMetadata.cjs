"use strict";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

// A pasted link to one YouTube video, as { id, url } with the canonical watch
// URL (playlist and timestamp parameters dropped), or { error } naming why
// it isn't one: "empty", "not-youtube", "playlist" or "invalid".
function parseYouTubeUrl(input) {
  let text = String(input || "").trim();
  if (!text) return { error: "empty" };
  if (VIDEO_ID.test(text)) return { id: text, url: `https://www.youtube.com/watch?v=${text}` };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return { error: "invalid" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { error: "invalid" };
  const host = parsed.hostname.toLowerCase();
  let id = "";
  if (host === "youtu.be") {
    id = parsed.pathname.split("/")[1] || "";
  } else if (YOUTUBE_HOSTS.has(host)) {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts[0] === "watch") id = parsed.searchParams.get("v") || "";
    else if (["shorts", "live", "embed", "v", "e"].includes(parts[0])) id = parts[1] || "";
    if (!id && (parts[0] === "playlist" || parsed.searchParams.get("list"))) return { error: "playlist" };
  } else {
    return { error: "not-youtube" };
  }
  if (!VIDEO_ID.test(id)) return { error: "invalid" };
  return { id, url: `https://www.youtube.com/watch?v=${id}` };
}

// Video-title decorations that aren't part of the song's name.
const TITLE_NOISE = new RegExp(
  String.raw`\s*[\(\[\{]\s*(?:official\s*)?(?:hd\s*|hq\s*|4k\s*)?(?:music\s*video|video\s*clip|video|audio|lyrics?(?:\s*video)?|visuali[sz]er|official|hd|hq|4k|explicit|clean|color\s*coded\s*lyrics|remaster(?:ed)?(?:\s*\d{4})?|\d{4}\s*remaster(?:ed)?)(?:\s*(?:hd|hq|4k|remaster(?:ed)?))*\s*[\)\]\}]`,
  "gi"
);

function cleanTitle(title) {
  return String(title || "")
    .replace(TITLE_NOISE, "")
    .replace(/\s*[|｜]\s*official.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanChannel(name) {
  return String(name || "")
    .replace(/\s+-\s+Topic$/i, "")
    .replace(/VEVO$/i, "")
    .replace(/\s*\(official\)$/i, "")
    .replace(/\s+official$/i, "")
    .trim();
}

function firstOf(value) {
  if (Array.isArray(value)) return String(value[0] || "").trim();
  return String(value || "").trim();
}

// Song details for song.ini from a yt-dlp info dict. YouTube Music uploads
// carry artist/track/album; otherwise an "Artist - Title" video title is
// split, and the channel stands in for the artist.
function suggestSongDetails(info = {}) {
  const track = String(info.track || "").trim();
  const artist = firstOf(info.artists) || firstOf(info.artist) || firstOf(info.creators) || firstOf(info.creator);
  const album = String(info.album || "").trim();
  const year = String(info.release_year || "").trim()
    || (/^\d{4}/.test(String(info.release_date || "")) ? String(info.release_date).slice(0, 4) : "");
  if (track && artist) {
    return { title: track, artist: artist.split(/\s*,\s*/)[0], album, year };
  }
  const title = cleanTitle(info.title || info.fulltitle || "");
  const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(title);
  if (split) {
    return { title: cleanTitle(split[2].replace(/^["“](.*)["”]$/, "$1")), artist: split[1].trim(), album, year };
  }
  return {
    title: title || "Untitled",
    artist: artist || cleanChannel(info.channel || info.uploader || ""),
    album,
    year,
  };
}

module.exports = { parseYouTubeUrl, suggestSongDetails, cleanTitle };
