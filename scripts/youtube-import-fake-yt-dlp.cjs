// A stand-in yt-dlp for the YouTube import harnesses: answers -J with a
// YouTube-like info dict, "downloads" by copying the fixtures named in
// FAKE_YT_DLP_FIXTURES, and fails the way yt-dlp does for known video ids.
// Every call's arguments are appended to FAKE_YT_DLP_LOG.
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const fixtures = JSON.parse(process.env.FAKE_YT_DLP_FIXTURES);
const value = (flag) => args[args.indexOf(flag) + 1];
const fail = (message) => { process.stderr.write("ERROR: [youtube] " + message + "\n"); process.exit(1); };
fs.appendFileSync(process.env.FAKE_YT_DLP_LOG, JSON.stringify(args) + "\n");
if (!args.includes("--ignore-config") || !args.includes("--no-playlist") || !value("--js-runtimes")?.startsWith("node:")) fail("missing common arguments");
if (args.includes("-J")) {
  const id = new URL(args[args.length - 1]).searchParams.get("v");
  if (id === "AgeRestrict") fail(id + ": Sign in to confirm your age. This video may be inappropriate for some users.");
  if (id === "RemovedVide") fail(id + ": Video unavailable. This video has been removed by the uploader");
  if (id === "SlowDownld0") { process.stdout.write(JSON.stringify({ id, title: "Slow", duration: 1, formats: [{ format_id: "251", vcodec: "none", acodec: "opus" }] })); process.exit(0); }
  const live = id === "LiveStream0";
  process.stdout.write(JSON.stringify({
    id, title: "Rick Astley - Never Gonna Give You Up (Official Music Video)", channel: "Rick Astley", duration: 1,
    webpage_url: "https://www.youtube.com/watch?v=" + id, thumbnail: "https://i.ytimg.com/vi_webp/" + id + "/maxresdefault.webp",
    live_status: live ? "is_live" : "not_live", is_live: live,
    formats: [{ format_id: "251", ext: "webm", vcodec: "none", acodec: "opus" }, { format_id: "247", ext: "webm", vcodec: "vp9", acodec: "none", height: 720 }],
  }));
  process.exit(0);
}
const info = JSON.parse(fs.readFileSync(value("--load-info-json"), "utf8"));
const dir = value("-P");
if (info.id === "SlowDownld0") {
  fs.writeFileSync(path.join(dir, "stream-251.webm.part"), "partial");
  process.stdout.write("AC_PROGRESS\t251\t1\t100\tNA\n");
  setInterval(() => {}, 1000);
  return;
}
const wanted = value("-f").includes(",") ? ["247", "251"] : ["251"];
const source = { "251": fixtures.audio, "247": fixtures.video };
const codecs = { "251": ["none", "opus"], "247": ["vp9", "none"] };
if (args.includes("--write-thumbnail")) fs.copyFileSync(fixtures.thumbnail, path.join(dir, "cover.webp"));
for (const id of wanted) {
  const target = path.join(dir, "stream-" + id + ".webm");
  const size = fs.statSync(source[id]).size;
  process.stdout.write("AC_PROGRESS\t" + id + "\t" + Math.floor(size / 2) + "\t" + size + "\tNA\n");
  fs.copyFileSync(source[id], target);
  process.stdout.write("AC_PROGRESS\t" + id + "\t" + size + "\t" + size + "\tNA\n");
  process.stdout.write("AC_FILE\t" + id + "\t" + codecs[id][0] + "\t" + codecs[id][1] + "\t" + target + "\n");
}
if (info.id !== "Rick4stley0") process.exit(1);
