import fs from "fs";

const { version, minAppVersion } = JSON.parse(
	fs.readFileSync("manifest.json", "utf8")
);

const versionsJsonPath = "versions.json";
const versions = JSON.parse(fs.readFileSync(versionsJsonPath, "utf8"));

versions[version] = minAppVersion;

fs.writeFileSync(versionsJsonPath, JSON.stringify(versions, null, "\t"));
console.log(`Updated versions.json to ${version}`);
