"use strict";

// yt-dlp is not bundled: YouTube changes often enough that a copy shipped
// with the app would stop working between releases. The first YouTube import
// downloads the official standalone build from yt-dlp's GitHub release, checks
// it against that release's SHA2-256SUMS, and keeps it in the app's data
// folder. It is refreshed when it is a week old, or sooner after a failure.

const crypto = require("crypto");
const fs = require("fs/promises");
const fsSync = require("fs");
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");

const RELEASES_URL = "https://github.com/yt-dlp/yt-dlp/releases";
const STATE_FILE = "yt-dlp.json";
const REFRESH_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_REFRESH_AFTER_MS = 60 * 60 * 1000;
const MAX_BINARY_BYTES = 200 * 1024 * 1024;
const MAX_SUMS_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;

function releaseAssetName(platform = process.platform, arch = process.arch) {
  if (platform === "win32") return arch === "arm64" ? "yt-dlp_arm64.exe" : arch === "ia32" ? "yt-dlp_x86.exe" : "yt-dlp.exe";
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "linux") return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
  return "";
}

// Each release gets its own file, so a refresh never overwrites an .exe that
// Windows has open (a running import, or antivirus scanning the new file).
function executableName(tag, platform = process.platform) {
  const safeTag = String(tag || "").replace(/[^\w.-]/g, "_") || "current";
  return platform === "win32" ? `yt-dlp-${safeTag}.exe` : `yt-dlp-${safeTag}`;
}

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

// On Windows a just-written file can be briefly locked by antivirus or the
// search indexer; a rename then fails with EPERM/EBUSY until it lets go.
async function renameWithRetry(from, to, attempts = 10) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (attempt >= attempts || !RETRYABLE_FS_CODES.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

// GET with redirects. Resolves { response, url } where url is the final URL.
function httpGet(url, { redirects = 0, chain = [] } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      reject(new Error(`Refusing a non-HTTPS download: ${url}`));
      return;
    }
    const req = https.get(parsed, { headers: { "User-Agent": "Autochart" } });
    const connectTimer = setTimeout(() => req.destroy(new Error(`Connection timeout: ${url}`)), CONNECT_TIMEOUT_MS);
    req.on("response", (res) => {
      clearTimeout(connectTimer);
      const next = [...chain, url];
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) {
          reject(new Error(`Too many redirects: ${url}`));
          return;
        }
        httpGet(new URL(res.headers.location, parsed).toString(), { redirects: redirects + 1, chain: next }).then(resolve, reject);
        return;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}: ${url}`));
        return;
      }
      res.setTimeout(IDLE_TIMEOUT_MS, () => res.destroy(new Error(`Download stalled: ${url}`)));
      resolve({ response: res, url, chain: next });
    });
    req.on("error", (error) => {
      clearTimeout(connectTimer);
      reject(error);
    });
  });
}

async function readSmall(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxBytes) {
      response.destroy();
      throw new Error("Response is larger than expected.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function releaseTagFromChain(chain) {
  for (const url of chain) {
    const match = /\/releases\/download\/([^/]+)\//.exec(url);
    if (match) return decodeURIComponent(match[1]);
  }
  return "";
}

function checksumFor(sums, assetName) {
  for (const line of String(sums).split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === assetName) return match[1].toLowerCase();
  }
  return "";
}

// The tag and expected hash of the newest release's build for this machine.
async function latestRelease(assetName, { releasesUrl = RELEASES_URL } = {}) {
  const { response, chain } = await httpGet(`${releasesUrl}/latest/download/SHA2-256SUMS`);
  const sums = await readSmall(response, MAX_SUMS_BYTES);
  const tag = releaseTagFromChain(chain);
  if (!tag) throw new Error("Could not tell which yt-dlp release is the latest.");
  const sha256 = checksumFor(sums, assetName);
  if (!sha256) throw new Error(`yt-dlp's release ${tag} has no ${assetName}.`);
  return { tag, sha256, url: `${releasesUrl}/download/${encodeURIComponent(tag)}/${assetName}` };
}

async function downloadVerified(url, targetPath, sha256, onProgress) {
  const tmpPath = `${targetPath}.${crypto.randomUUID()}.download`;
  const { response } = await httpGet(url);
  const total = Number(response.headers["content-length"]) || 0;
  if (total > MAX_BINARY_BYTES) {
    response.destroy();
    throw new Error("The yt-dlp download is larger than expected.");
  }
  const hash = crypto.createHash("sha256");
  let size = 0;
  let lastReport = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = fsSync.createWriteStream(tmpPath, { flags: "wx", mode: 0o755 });
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BINARY_BYTES) {
          response.destroy(new Error("The yt-dlp download is larger than expected."));
          return;
        }
        hash.update(chunk);
        const now = Date.now();
        if (onProgress && now - lastReport > 200) {
          lastReport = now;
          onProgress({ downloadedBytes: size, totalBytes: total });
        }
      });
      response.on("error", reject);
      out.on("error", reject);
      out.on("finish", resolve);
      response.pipe(out);
    });
    if (total && size !== total) throw new Error("The yt-dlp download was cut short.");
    if (hash.digest("hex") !== sha256) throw new Error("The yt-dlp download didn't match its published checksum.");
    if (process.platform !== "win32") await fs.chmod(tmpPath, 0o755);
    await renameWithRetry(tmpPath, targetPath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
  return size;
}

async function readState(toolsDir) {
  try {
    return JSON.parse(await fs.readFile(path.join(toolsDir, STATE_FILE), "utf8"));
  } catch {
    return null;
  }
}

async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fsSync.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function runVersion(binary) {
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(binary, ["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true, shell: false });
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.on("error", () => { clearTimeout(timer); resolve(""); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? out.trim() : ""); });
  });
}

class YtDlpTool {
  constructor({ toolsDir, releasesUrl = RELEASES_URL, now = () => Date.now() }) {
    this.toolsDir = toolsDir;
    this.releasesUrl = releasesUrl;
    this.now = now;
    this.pending = null;
  }

  // Resolves the yt-dlp to run, downloading or refreshing it when needed.
  // `refresh: "stale"` (the default) checks for a new release once a week;
  // "retry" checks if the last check is over an hour old (after a failure).
  // AUTOCHART_YTDLP_PATH must name an executable (.exe on Windows): it is run
  // without a shell, and Node refuses to run .cmd/.bat files that way.
  async ensure({ refresh = "stale", onProgress } = {}) {
    const override = String(process.env.AUTOCHART_YTDLP_PATH || "").trim();
    if (override) return { path: override, version: "", source: "override" };
    if (this.pending) return this.pending;
    this.pending = this.#ensure({ refresh, onProgress }).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  async #ensure({ refresh, onProgress }) {
    const assetName = releaseAssetName();
    if (!assetName) throw new Error("YouTube import isn't available on this platform.");
    await fs.mkdir(this.toolsDir, { recursive: true });
    const state = await readState(this.toolsDir);
    const installedPath = state?.file ? path.join(this.toolsDir, path.basename(state.file)) : "";
    const installed = state && state.asset === assetName && installedPath && fsSync.existsSync(installedPath) ? state : null;
    const keep = () => ({ path: installedPath, version: installed.version, source: "installed" });
    const age = installed ? this.now() - Number(installed.checkedAt || 0) : Infinity;
    const due = !installed
      || (refresh === "stale" && age > REFRESH_AFTER_MS)
      || (refresh === "retry" && age > RETRY_REFRESH_AFTER_MS);
    if (!due) return keep();

    let release;
    try {
      release = await latestRelease(assetName, { releasesUrl: this.releasesUrl });
    } catch (error) {
      if (installed) return keep();
      throw Object.assign(new Error(`Couldn't download yt-dlp: ${error.message}`), { code: "tool-download" });
    }
    if (installed && installed.tag === release.tag && installed.sha256 === release.sha256
      && await hashFile(installedPath).catch(() => "") === release.sha256) {
      await this.#writeState({ ...installed, checkedAt: this.now() });
      return keep();
    }
    const file = executableName(release.tag);
    const binary = path.join(this.toolsDir, file);
    try {
      onProgress?.({ stage: "tool", downloadedBytes: 0, totalBytes: 0 });
      if (await hashFile(binary).catch(() => "") !== release.sha256) {
        await downloadVerified(release.url, binary, release.sha256, (p) => onProgress?.({ stage: "tool", ...p }));
      }
    } catch (error) {
      if (installed) return keep();
      throw Object.assign(new Error(`Couldn't download yt-dlp: ${error.message}`), { code: "tool-download" });
    }
    const version = (await runVersion(binary)) || release.tag;
    await this.#writeState({ asset: assetName, file, version, tag: release.tag, sha256: release.sha256, checkedAt: this.now() });
    await this.#removeOldBinaries(file);
    return { path: binary, version, source: "downloaded" };
  }

  // Best effort: a copy Windows still has open is left for the next refresh.
  async #removeOldBinaries(current) {
    const entries = await fs.readdir(this.toolsDir).catch(() => []);
    await Promise.all(entries
      .filter((name) => name !== current && /^yt-dlp(?:-[\w.-]+)?(?:\.exe)?$/.test(name))
      .map((name) => fs.rm(path.join(this.toolsDir, name), { force: true }).catch(() => {})));
  }

  async #writeState(state) {
    const file = path.join(this.toolsDir, STATE_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(state, null, 2));
    await renameWithRetry(tmp, file);
  }
}

module.exports = {
  YtDlpTool,
  releaseAssetName,
  renameWithRetry,
  __test: { checksumFor, releaseTagFromChain, latestRelease, downloadVerified, executableName, renameWithRetry },
};
