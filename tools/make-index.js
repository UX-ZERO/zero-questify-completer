// Writes dist/external.json, the plugin index Sunbird reads when this repo is
// added as a plugin repository (it fetches releases/latest/download/external.json
// and downloads questify-completer.js from beside it, checking the SHA-256).
// Usage: node tools/make-index.js
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const root = path.join(__dirname, "..");
const file = path.join(root, "questify-completer.js");
const source = fs.readFileSync(file);
const header = name => new RegExp(`^// @${name} (.+)$`, "m").exec(source.toString())?.[1]?.trim();

const index = [{
  name: "questify-completer",
  description: header("description"),
  warning: "Vibecoded and unofficial. Completing quests with a plugin can get your Discord account warned or banned.",
  sha256: crypto.createHash("sha256").update(source).digest("hex"),
}];

fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "external.json"), JSON.stringify(index, null, 2) + "\n");
console.log(`dist/external.json for v${header("version")} (${index[0].sha256})`);
