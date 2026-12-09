// Copies the repo's Markdown docs into Starlight's content folder, so the
// files on GitHub stay the only source. Rerun safe: it rewrites the folder.
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repo = resolve(site, "..");
const out = join(site, "src/content/docs");
const blob = "https://github.com/TextorHQ/treadle/blob/main";

// Sidebar order follows this list. A page whose file is not written yet is left out.
const pages = [
  { src: "docs/brief.md", slug: "brief", title: "What Treadle is", description: "What Treadle owns, the principles it keeps and the first steps." },
  { src: "docs/contract.md", slug: "contract", title: "The contract", description: "The OpenID Connect claims and the SCIM profile a Textor product accepts." },
  { src: "docs/workos.md", slug: "workos", title: "WorkOS findings", description: "What WorkOS costs, where it hosts data and how it is managed." },
  { src: "ICONS.md", slug: "icons", title: "The mark", description: "The treadle, the name and the rules for using them." },
  { src: "CONTRIBUTING.md", slug: "contributing", title: "Contributing", description: "How to report bugs, propose changes and send them." },
  { src: "SECURITY.md", slug: "security", title: "Security", description: "How to report a vulnerability privately." },
].filter((p) => existsSync(join(repo, p.src)));

const bySource = new Map(pages.map((p) => [p.src, p]));

function rewriteLink(target, from) {
  if (/^([a-z]+:|#|\/)/i.test(target)) return target;
  const [path, hash = ""] = target.split("#");
  const file = posix.normalize(posix.join(posix.dirname(from), path));
  if (!existsSync(join(repo, file))) throw new Error(`${from}: broken link to ${target}`);
  const anchor = hash ? `#${hash}` : "";
  const page = bySource.get(file);
  return page ? `/${page.slug}/${anchor}` : `${blob}/${file}${anchor}`;
}

function convert(markdown, page) {
  const body = markdown
    .replace(/^# .*\n+/, "")
    .replace(/\]\(([^)\s]+)\)/g, (_, target) => `](${rewriteLink(target, page.src)})`);
  const front = [
    "---",
    `title: ${JSON.stringify(page.title)}`,
    `description: ${JSON.stringify(page.description)}`,
    `editUrl: ${JSON.stringify(`https://github.com/TextorHQ/treadle/edit/main/${page.src}`)}`,
    `sidebar: { order: ${pages.indexOf(page)} }`,
    "---",
    "",
  ].join("\n");
  return `${front}<!-- Generated from ${page.src} by site/scripts/sync-docs.mjs. Edit that file. -->\n\n${body}`;
}

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const page of pages) {
  const markdown = await readFile(join(repo, page.src), "utf8");
  await writeFile(join(out, `${page.slug}.md`), convert(markdown, page));
}
console.log(`synced ${pages.length} pages into ${relative(repo, out)}`);
