import fs from "node:fs";
import { readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Checks that the output directory is writeable
 * @param {string} directory
 * @returns {string | undefined}
 */
function getError(directory) {
  if (!fs.existsSync(directory)) {
    return "does not exist";
  }
  if (!fs.statSync(directory).isDirectory()) {
    return "exists, but is not a directory";
  }
  const tmpfile = path.join(directory, `.wbo-check-${Math.random()}`);
  try {
    fs.writeFileSync(tmpfile, "", { flag: "wx" });
    fs.unlinkSync(tmpfile);
  } catch (_e) {
    let errorMessage = "does not allow file creation and deletion. ";
    try {
      const { uid, gid } = os.userInfo();
      errorMessage +=
        "Check the permissions of the directory, and if needed change them so that " +
        `user with UID ${uid} has access to them. This can be achieved by running the command: chown ${uid}:${gid} on the directory`;
    } catch {}
    return errorMessage;
  }
  return undefined;
}

/**
 * Checks that the output directory is writeable,
 * and exits the current process with an error otherwise.
 * @param {string} directory
 */
export async function check_output_directory(directory) {
  let error = getError(directory);
  if (!error) {
    const entries = await readdir(directory, { withFileTypes: true });
    const names = new Set(entries.map(({ name }) => name));
    const unmigrated = entries.find((entry) => {
      const { name } = entry;
      if (!entry.isFile() || !/^board-.+\.json$/s.test(name)) return false;
      const svg = `${name.slice(0, -5)}.svg`;
      return !names.has(svg) && !names.has(`${svg}.bak`);
    });
    if (unmigrated) {
      error =
        `contains unmigrated legacy JSON boards (for example ${JSON.stringify(unmigrated.name)}). ` +
        "Run `node scripts/migrate-json-boards.mjs <history-directory>` before starting WBO. " +
        "The script leaves the JSON files in place";
    }
  }
  if (!error) return;
  // This is a fatal startup error. Write it before exiting even if logging is disabled.
  fs.writeSync(
    process.stderr.fd,
    `WBO_HISTORY_DIR (${JSON.stringify(directory)}) ${error}.\n`,
  );
  process.exit(1);
}
