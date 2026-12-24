import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export const hardProjectBudget = Object.freeze({ calls: 48, promptTokens: 5_000_000, completionTokens: 800_000 });
export const planningBudget = Object.freeze({ calls: 2, promptTokens: 300_000, completionTokens: 16_384 });
export const scoutPlanningBudget = Object.freeze({ calls: 4, promptTokens: 550_000, completionTokens: 24_576 });

export function plannedBudget(count, audited = false, scouted = false) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 23) throw new Error("Invalid checkpoint plan length.");
  return {
    calls: Math.min(hardProjectBudget.calls, 2 * (count + 1) + 8 + (audited ? 6 : 0) + (scouted ? 2 : 0)),
    promptTokens: Math.min(hardProjectBudget.promptTokens, planningBudget.promptTokens + 200_000 * count + 800_000 + (audited ? 700_000 : 0) + (scouted ? 250_000 : 0)),
    completionTokens: Math.min(hardProjectBudget.completionTokens,
      Math.ceil(((4096 + count * 16_384) * 2 + 81_920 + (audited ? 32_768 : 0) + (scouted ? 8_192 : 0)) / 25_000) * 25_000),
  };
}

export function fingerprintProject(root, names) {
  const hash = createHash("sha256");
  for (const name of [...names].sort()) {
    const bytes = fs.readFileSync(path.join(root, name));
    hash.update(JSON.stringify([name, bytes.length]) + "\n");
    hash.update(bytes);
  }
  return hash.digest("hex");
}

const maximumBytes = 32 * 1024 * 1024;
export function readCheckpoint(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumBytes) throw new Error("Invalid project checkpoint file.");
  let data;
  try { data = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { throw new Error("Project checkpoint is incomplete or invalid JSON; refusing to restart paid generation."); }
  if (data?.version !== 1) throw new Error("Unsupported project checkpoint version.");
  return data;
}

export function writeCheckpoint(file, data) {
  if (!file) return;
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > maximumBytes) throw new Error("Project checkpoint is too large.");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp";
  fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temp, file);
}
