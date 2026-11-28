# YouTube import

An empty project's stage has **Paste a YouTube link** (desktop app only). The
dialog looks the video up, prefills the title and artist (YouTube Music
track/artist fields, else an "Artist - Title" video title with "(Official
Video)" and similar removed, else the channel name), and offers:

- **Audio + cover art**: the audio, plus the thumbnail as `album.jpg`; optionally
  the thumbnail as the background image too.
- **Video**: the same, plus the video-only stream (720p at most, VP9 preferred)
  as the project's background video.

The result is a normal project: details stay editable, and export writes
Clone Hero's `song.ogg`, `album.jpg`, `background.jpg` or `video.webm` (VP8,
`video_start_time = 0`, since the audio and video streams both start at zero).

## How it works

- `electron/ytDlpTool.cjs` downloads yt-dlp's official standalone build
  (`yt-dlp.exe` on Windows x64, `yt-dlp_x86.exe`, `yt-dlp_arm64.exe`,
  `yt-dlp_macos`, `yt-dlp_linux[_aarch64]`) from the latest GitHub release on
  first use, checks its SHA-256 against that release's `SHA2-256SUMS`, and keeps
  it as `<userData>/tools/yt-dlp/yt-dlp-<release>.exe`. It checks for a new
  release weekly, or after a failure that an outdated yt-dlp usually causes
  (then retries once). A failed check keeps the installed copy.
  `AUTOCHART_YTDLP_PATH` overrides it with an executable (not a `.cmd`).
- `electron/youtubeImport.cjs` runs yt-dlp with no post-processing
  (`--fixup never`, no merging), so yt-dlp itself never needs FFmpeg. The
  bundled FFmpeg then remuxes Opus audio to `song.opus` (lossless) or encodes
  other audio to Vorbis `song.ogg`, and turns a WebP thumbnail into `album.jpg`.
  YouTube's player challenges need a JavaScript runtime: the bundled
  `resources/node-runtime/node(.exe)`, else Electron itself as Node.
- Downloads go to `<cache>/youtube-import/<job>/`, are handed to the renderer as
  single-use library-asset capabilities (as picked files are), copied into the
  project, and deleted. Leftover job folders are removed after a day.
- yt-dlp failures map to codes the renderer translates (age-restricted, bot
  check, private, members-only, region-blocked, live, removed, unavailable,
  network, and so on).

## Windows

Everything is spawned without a shell, with argument arrays, so paths with
spaces or non-ASCII characters pass through unquoted. Stopping a download ends
the whole process tree with `%SystemRoot%\System32\taskkill.exe /T /F` (the
standalone `yt-dlp.exe` is a launcher with a child process) and waits for it to
exit before its folder is deleted. Renames and deletes retry while antivirus
holds a new file. Python runs in UTF-8 mode (`PYTHONUTF8=1`).

## Tests

- `npm run test:youtube-import`: link parsing, details, error codes, release
  checksums, and a whole import through a stand-in yt-dlp
  (`scripts/youtube-import-fake-yt-dlp.cjs`) with YouTube-shaped fixtures,
  converted by the bundled FFmpeg, saved through the renderer's save path, and
  exported to a Clone Hero folder. Needs the bundled FFmpeg (`npm run
  ffmpeg:prepare`, or `AUTOCHART_FFMPEG_PATH` pointing at an installed
  Autochart's `resources\ffmpeg\ffmpeg.exe`); codec checks run when `ffprobe` is
  on PATH. `-- --live <youtube-url> [audio|video]` imports a real video with the
  real yt-dlp.
- `npm run test:youtube-import-ui`: the dialog in the real React UI.
