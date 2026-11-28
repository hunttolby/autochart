#!/usr/bin/env node
// Makes a Custom model folder from an installed Fretformer 2 folder: every file
// the folder manifest names, plus a manifest.json relabeled as the Custom
// model. A trained model then replaces the transcriber graphs (encoder,
// decoder_step, prefix_tables.npz, transcriber_manifest.json) in that folder.
//
//   node scripts/make-custom-model-folder.cjs <fretformer-v2 folder> <new folder> [--link]
//
// --link hard-links the graphs instead of copying them (same drive only).

const fs = require("fs/promises");
const path = require("path");

function usage() {
  return "Usage: node scripts/make-custom-model-folder.cjs <fretformer-v2 folder> <new folder> [--link]";
}

async function placeFile(source, target, link) {
  await fs.rm(target, { force: true });
  if (link) {
    try {
      await fs.link(source, target);
      return;
    } catch (error) {
      if (!["EXDEV", "EPERM", "ENOTSUP"].includes(error.code)) throw error;
    }
  }
  await fs.copyFile(source, target);
}

async function main() {
  const args = process.argv.slice(2);
  const link = args.includes("--link");
  const [sourceArg, targetArg] = args.filter((arg) => arg !== "--link");
  if (!sourceArg || !targetArg) throw new Error(usage());
  const source = path.resolve(sourceArg);
  const target = path.resolve(targetArg);
  if (source === target) throw new Error("The new folder must differ from the source folder.");

  const manifest = JSON.parse(await fs.readFile(path.join(source, "manifest.json"), "utf8"));
  const files = new Set(Object.values(manifest.graphs || {}).map((graph) => String(graph?.file || "")).filter(Boolean));
  const transcriber = manifest.stages?.transcriber || {};
  if (transcriber.prefixConditioning?.file) files.add(transcriber.prefixConditioning.file);
  if (manifest.transcriber_reference_manifest?.file) files.add(manifest.transcriber_reference_manifest.file);

  await fs.mkdir(target, { recursive: true });
  for (const file of files) {
    if (path.isAbsolute(file) || file.split(/[\\/]/).includes("..")) throw new Error(`Unsafe file name in manifest: ${file}`);
    await placeFile(path.join(source, file), path.join(target, file), link);
    console.log(`${link ? "linked" : "copied"} ${file}`);
  }

  const custom = {
    ...manifest,
    profileId: "fretformer-custom",
    label: "Custom (ONNX)",
    note: `Custom model folder made from ${manifest.profileId || "a Fretformer 2 folder"}. ${manifest.note || ""}`.trim(),
  };
  await fs.writeFile(path.join(target, "manifest.json"), `${JSON.stringify(custom, null, 2)}\n`, "utf8");
  console.log(`wrote manifest.json\nCustom model folder ready: ${target}`);
}

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
