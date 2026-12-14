import { accessSync, constants } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const user = userInfo();
if (process.platform !== "darwin" || user.uid === 0) {
  throw new Error("Render the LaunchDaemon on the Mac mini as the non-root account that will run Throughline.");
}

const [, , dataDirectory = join(user.homedir, "Library", "Application Support", "Throughline"), node = process.execPath] = process.argv;
if (process.argv.length > 4 || !isAbsolute(node)) {
  throw new Error("Usage: node scripts/render-macos-service.mjs [data-directory] [absolute-node-path]");
}
accessSync(node, constants.X_OK);

const state = resolve(dataDirectory);
const entryPoint = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const envFile = join(state, "service.env");

function xml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

process.stdout.write(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.throughline.server</string>
  <key>UserName</key>
  <string>${xml(user.username)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(node)}</string>
    <string>--env-file=${xml(envFile)}</string>
    <string>${xml(entryPoint)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(state)}</string>
  <key>KeepAlive</key>
  <true/>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${xml(join(state, "stdout.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(state, "stderr.log"))}</string>
</dict>
</plist>
`);
