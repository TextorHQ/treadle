#!/usr/bin/env node
// Writes the logo and the favicon from Loom's colours. Run with --check to fail when they are stale.
// The rules are in ICONS.md. Loom comes from the site's dependencies, so run `npm ci` in site/ first.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const { color } = read("site/node_modules/@textorhq/loom/dist/tokens.json");
const wordmark = read("design/logo/wordmark.json");
const treadle = read("design/logo/treadle.json");
const check = process.argv.includes("--check");

// The mark is the treadle: a pedal under the cloth that lifts one piece of it. Its paths are in
// design/logo/treadle.json. The mark is for 24 px and up. The compact treadle is heavier, for small sizes.
const ink = color.accent.light.toLowerCase(), paper = color.accent.dark.toLowerCase();
const draw = (paths) => paths.map((d) => `<path d="${d}"/>`).join("");
const svg = (width, height, body, extra = "") =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Treadle"${extra}>${body}</svg>\n`;

const mark = (fill) => svg(treadle.grid, treadle.grid, draw(treadle.mark), ` fill="${fill}"`);

// The lockup follows the Textor lockup, as Mordant's does: the mark at 2.95 times its grid, the name in
// Fraunces SemiBold at a cap height of 140, starting 239.17 from the left with its baseline at 165.98.
const lockupWidth = Math.ceil(239.17 + wordmark.left + wordmark.width + 4);
const lockup = (fill) =>
  svg(lockupWidth, 180, `<g transform="translate(0,-5.90) scale(2.95)">${draw(treadle.mark)}</g><path transform="translate(239.17,165.98)" d="${wordmark.d}"/>`, ` fill="${fill}"`);

// The favicon and the app icon: the treadle in paper on a square of ink. The system cuts the corners.
const favicon = svg(64, 64, `<rect width="64" height="64" fill="${ink}"/><g fill="${paper}">${draw(treadle.compact)}</g>`);
const icon = (ground, fill) =>
  svg(1024, 1024, `<rect width="1024" height="1024" fill="${ground}"/><g transform="translate(192,192) scale(10)" fill="${fill}">${draw(treadle.mark)}</g>`);

const files = new Map([
  ["design/logo/mark.svg", mark(ink)],
  ["design/logo/mark-dark.svg", mark(paper)],
  ["design/logo/mark-ink.svg", mark("currentColor")],
  ["design/logo/lockup.svg", lockup(ink)],
  ["design/logo/lockup-dark.svg", lockup(paper)],
  ["design/logo/lockup-ink.svg", lockup("currentColor")],
  ["design/logo/favicon.svg", favicon],
  ["design/logo/app-icon.svg", icon(ink, paper)],
  ["design/logo/app-icon-tinted.svg", icon("#000000", "#ffffff")],
  ["site/public/favicon.svg", favicon],
  ["site/public/logo.svg", lockup(ink)],
  ["site/public/logo-dark.svg", lockup(paper)],
  ["site/public/mark.svg", mark(ink)],
  ["site/public/mark-dark.svg", mark(paper)],
  ["site/src/assets/logo.svg", lockup(ink)],
  ["site/src/assets/logo-dark.svg", lockup(paper)],
]);

const stale = [];
for (const [path, text] of files) {
  const full = join(root, path);
  if (check) {
    if (!existsSync(full) || readFileSync(full, "utf8") !== text) stale.push(path);
  } else {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
}
if (stale.length > 0) {
  console.error(`Stale logo files. Run "npm run logo" in site/ and commit:\n${stale.join("\n")}`);
  process.exit(1);
}
console.log(check ? "Logo files are up to date." : `Wrote ${files.size} logo files.`);
