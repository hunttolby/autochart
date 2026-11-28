// Run with: npx electron scripts/test-youtube-import-electron.cjs
// Real React UI, preload IPC, YouTube importer, file capabilities and library
// store, with a stand-in yt-dlp (scripts/youtube-import-fake-yt-dlp.cjs). From
// an empty project: Paste a YouTube link, a refused link shows its message,
// a good one prefills the song details, the edited details and the Video
// choice are saved, and the new project opens with its audio, cover and
// background video. AUTOCHART_TEST_SHOW=1 shows the window, paced for a recording.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain } = require("electron");
const esbuild = require("esbuild");
const viteWorkers = require("./esbuild-vite-workers.cjs");
const library = require("../electron/libraryStore.cjs");
const { FileCapabilityRegistry } = require("../electron/fileCapabilities.cjs");
const { resolveLibrarySavePayload } = require("../electron/libraryPayload.cjs");
const { resolveFfmpegPath } = require("../electron/ffmpegPath.cjs");
const { prepareVideoPreview } = require("../electron/videoPreview.cjs");
const { YouTubeImporter, registerYouTubeIpc } = require("../electron/youtubeImport.cjs");
const ROOT = path.resolve(__dirname, "..");
const SHOW = process.env.AUTOCHART_TEST_SHOW === "1";
// Saves a screenshot of each step into this folder when set.
const SHOTS = process.env.AUTOCHART_TEST_SCREENSHOTS || "";

async function main() {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autochart youtube ui "));
  const context = { userDataPath: temp, projectsFolder: path.join(temp, "projects"), cacheFolder: path.join(temp, "cache") };
  const settings = { setupComplete: true, cloneHeroLibraryFolder: "" };
  const fileCapabilities = new FileCapabilityRegistry();
  const errors = [];
  let win;
  try {
    process.env.FAKE_YT_DLP_FIXTURES = JSON.stringify({
      audio: path.join(ROOT, "fixtures/youtube-import/audio-opus.webm"),
      video: path.join(ROOT, "fixtures/clone-hero-export/source-vp9.webm"),
      thumbnail: path.join(ROOT, "fixtures/clone-hero-export/image.webp"),
    });
    process.env.FAKE_YT_DLP_LOG = path.join(temp, "fake-yt-dlp.log");
    const importer = new YouTubeImporter({
      tool: {
        toolsDir: path.join(temp, "tools"),
        // Electron runs the stand-in as Node (the importer sets ELECTRON_RUN_AS_NODE).
        ensure: async () => ({ path: process.execPath, args: [path.join(__dirname, "youtube-import-fake-yt-dlp.cjs")] }),
      },
      ffmpegPath: resolveFfmpegPath,
      workRoot: async () => context.cacheFolder,
    });
    registerYouTubeIpc(ipcMain, { importer, fileCapabilities });

    ipcMain.handle("settings:get", () => ({ ...settings }));
    ipcMain.handle("settings:update", (_event, patch) => Object.assign(settings, patch));
    ipcMain.handle("library:listSongs", () => library.listSongs(context));
    ipcMain.handle("library:getSong", (_event, id) => library.getSong(context, id));
    ipcMain.handle("library:saveSong", async (event, payload) =>
      library.saveSong(context, await resolveLibrarySavePayload(fileCapabilities, event.sender, payload)));
    ipcMain.handle("library:patchSong", async (event, payload) =>
      library.patchSong(context, await resolveLibrarySavePayload(fileCapabilities, event.sender, payload)));
    ipcMain.handle("library:getAssetSource", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName);
      return { kind: "project-asset", projectId: songId, fileName: source.name, ...source };
    });
    ipcMain.handle("library:getAssetUrl", async (_event, { songId, fileName }) => {
      const source = await library.getMediaAssetSource(context, songId, fileName);
      return pathToFileURL(source.path).href;
    });
    ipcMain.handle("library:prepareVideoPreview", async (_event, input = {}) => {
      const source = await library.getMediaAssetSource(context, input.projectId, input.fileName, "background-video");
      await fs.mkdir(context.cacheFolder, { recursive: true });
      return prepareVideoPreview(source, context.cacheFolder);
    });
    ipcMain.handle("engine:getManifest", () => ({ available: true, generators: [{ id: "autochart.fretformer.v1-onnx", label: "Fretformer", setup: { ready: true } }] }));
    ipcMain.handle("window:isFullscreen", () => false);
    ipcMain.handle("engine:keepAwake", () => false);
    ipcMain.handle("updates:get", () => null);

    await esbuild.build({
      plugins: [viteWorkers],
      absWorkingDir: ROOT,
      stdin: { contents: 'import React from "react"; import {createRoot} from "react-dom/client"; import App from "./src/App.jsx"; createRoot(document.getElementById("root")).render(<React.StrictMode><App /></React.StrictMode>);', resolveDir: ROOT, loader: "jsx" },
      bundle: true, outfile: path.join(temp, "app.js"), format: "iife", platform: "browser", jsx: "automatic",
      alias: { "@autochart/chart-writer": path.join(ROOT, "shared/chartWriter.js") },
      define: { "process.env.NODE_ENV": '"development"', "import.meta.env.DEV": "true" }, logLevel: "silent",
    });
    await fs.copyFile(path.join(ROOT, "src/styles.css"), path.join(temp, "app.css"));
    await fs.writeFile(path.join(temp, "index.html"), '<link rel="stylesheet" href="app.css"><div id="root"></div><script src="app.js"></script>');
    win = new BrowserWindow({ show: SHOW, width: 1280, height: 820, webPreferences: { preload: path.join(ROOT, "electron/preload.cjs"), contextIsolation: true } });
    win.webContents.on("console-message", ({ level, message }) => {
      if (level === "error") errors.push(message);
    });
    await win.loadFile(path.join(temp, "index.html"));
    win.webContents.focus();

    const evaluate = (code) => win.webContents.executeJavaScript(code, true);
    const pause = (ms) => (SHOW ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
    const waitFor = async (predicate, label, timeout = 20000) => {
      const deadline = Date.now() + timeout;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}\n${await evaluate("document.body.innerText")}\n${errors.join("\n")}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    // A visible pointer glides to each control before it is pressed.
    await evaluate(`(() => {
      const dot = document.createElement("div");
      dot.id = "test-cursor";
      dot.style.cssText = "position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(255,80,80,.85);box-shadow:0 0 0 3px rgba(255,255,255,.9);pointer-events:none;z-index:2147483647;transition:transform .45s ease";
      document.documentElement.appendChild(dot);
      return true;
    })()`);
    const pointAt = async (selectorExpr) => {
      await evaluate(`(() => {
        const el = ${selectorExpr};
        const r = el.getBoundingClientRect();
        const dot = document.getElementById("test-cursor");
        dot.remove();
        (document.querySelector("dialog[open]") || document.documentElement).appendChild(dot);
        dot.style.transform = "translate(" + (r.left + r.width / 2) + "px," + (r.top + r.height / 2) + "px)";
        return true;
      })()`);
      await pause(550);
    };
    const button = (text) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;
    const click = async (text) => {
      await waitFor(() => evaluate(`Boolean(${button(text)})`), `button ${text}`);
      await pointAt(button(text));
      await evaluate(`(() => { ${button(text)}.click(); return true; })()`);
    };
    const typeInto = async (selector, text) => {
      await pointAt(`document.querySelector(${JSON.stringify(selector)})`);
      await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.focus(); el.select(); return true; })()`);
      if (SHOW) {
        for (const char of text) {
          win.webContents.insertText(char);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } else {
        win.webContents.insertText(text);
      }
      await pause(300);
    };
    const value = (selector) => evaluate(`document.querySelector(${JSON.stringify(selector)})?.value`);
    const shot = async (name) => {
      if (!SHOTS) return;
      await new Promise((resolve) => setTimeout(resolve, 400));
      await fs.mkdir(SHOTS, { recursive: true });
      await fs.writeFile(path.join(SHOTS, `${name}.png`), (await win.webContents.capturePage()).toPNG());
    };
    const dialogOpen = () => evaluate('Boolean(document.querySelector("dialog.yt-import[open]"))');

    await click("New project");
    await click("Paste a YouTube link");
    await waitFor(dialogOpen, "YouTube dialog opens");
    assert.equal(await evaluate("document.activeElement?.id"), "yt-import-url", "the link field has focus");

    // Not YouTube: refused before anything is downloaded.
    await typeInto("#yt-import-url", "https://vimeo.com/12345");
    await click("Find");
    await waitFor(() => evaluate('document.querySelector(".yt-import .lib-prompt-error")?.textContent.includes("isn\'t a YouTube link")'), "not-YouTube message");
    await shot("youtube-import-1-not-youtube");
    await pause(900);

    // Age-restricted: yt-dlp's refusal becomes a clear message.
    await typeInto("#yt-import-url", "https://youtu.be/AgeRestrict");
    await click("Find");
    await waitFor(() => evaluate('document.querySelector(".yt-import .lib-prompt-error")?.textContent.includes("age-restricted")'), "age-restricted message");
    await shot("youtube-import-2-age-restricted");
    await pause(1200);

    await typeInto("#yt-import-url", "https://www.youtube.com/watch?v=Rick4stley0&list=PL1");
    await click("Find");
    await waitFor(async () => (await value("#yt-import-title-field")) === "Never Gonna Give You Up", "title prefilled");
    assert.equal(await value("#yt-import-artist-field"), "Rick Astley");
    assert.equal(await evaluate('Boolean(document.querySelector(".yt-import .lib-prompt-error"))'), false, "error cleared");
    await pause(800);
    await typeInto("#yt-import-title-field", "Never Gonna Give You Up (Live)");
    await pointAt('document.querySelector(\'input[name="yt-import-mode"][value="video"]\')');
    await evaluate('(() => { document.querySelector(\'input[name="yt-import-mode"][value="video"]\').click(); return true; })()');
    await pause(500);
    await shot("youtube-import-3-details-and-video-choice");
    await click("Import");
    await waitFor(async () => !(await dialogOpen()), "dialog closes after the import", 60000);

    const songs = await library.listSongs(context);
    assert.equal(songs.length, 1, "one project saved");
    const [song] = songs;
    assert.equal(song.meta.title, "Never Gonna Give You Up (Live)");
    assert.equal(song.meta.artist, "Rick Astley");
    assert.match(song.assets.audio, /\.opus$/);
    assert.match(song.assets.albumArt, /\.jpg$/);
    assert.equal(song.assets.background?.type, "video");
    assert.match(song.assets.background.file, /\.webm$/);
    await waitFor(() => evaluate('document.querySelector(".project-title-input")?.value === "Never Gonna Give You Up (Live)"'), "new project opens");
    await waitFor(async () => (await fs.readdir(path.join(context.cacheFolder, "youtube-import"))).length === 0, "download folder cleaned up");
    await pause(2500);
    await shot("youtube-import-4-project-opened");
    assert.deepEqual(errors, [], "renderer errors during the import");
    console.log("YouTube import UI: refused links, prefilled details, Video import, new project opens: passed");
  } finally {
    win?.destroy();
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error) => console.warn(`[cleanup] ${error.message}`));
  }
}

app.on("window-all-closed", () => {});
app.whenReady().then(main).then(() => app.quit()).catch((error) => { console.error(error); app.exit(1); });
