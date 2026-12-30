import fs from "fs";

const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));

// Update manifest.json (Obsidian's source of truth for the plugin version)
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
const minAppVersion = manifest.minAppVersion;
manifest.version = version;
fs.writeFileSync("manifest.json", JSON.stringify(manifest, null, "\t") + "\n");

// Update versions.json (map of plugin version -> minimum Obsidian version)
const versionsJsonPath = "versions.json";
const versions = JSON.parse(fs.readFileSync(versionsJsonPath, "utf8"));
versions[version] = minAppVersion;
fs.writeFileSync(versionsJsonPath, JSON.stringify(versions, null, "\t") + "\n");

console.log(`Updated manifest.json and versions.json to ${version}`);
