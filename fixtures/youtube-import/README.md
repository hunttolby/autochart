# YouTube import fixtures

`audio-opus.webm` is a synthetic one-second 440 Hz sine, shaped like the
audio-only Opus/WebM stream YouTube serves (format 251). Generated with a
system FFmpeg:

    ffmpeg -f lavfi -i "sine=f=440:d=1" -ac 2 -c:a libopus -b:a 24k -map_metadata -1 -fflags +bitexact audio-opus.webm

`scripts/test-youtube-import.cjs` hands it, with `../clone-hero-export/image.webp`
(thumbnail) and `../clone-hero-export/source-vp9.webm` (video-only stream), to the
importer through a stand-in yt-dlp, then converts them with the bundled FFmpeg.
