/**
 * `fec-analyst render-site` \u2014 zero-dep static HTML from stored briefs.
 *
 * Generates a browsable site from the entity-memory DB:
 *   index.html             catalog of every entity with stored briefs
 *   entities/<key>.html    all briefs + notes for one entity
 *   skills/<skill>.html    every entity covered by a given skill
 *
 * Plain HTML + inline CSS. No JS, no build, no deps. The markdown \u2192 HTML
 * converter handles the small subset the briefs actually use: headings,
 * paragraphs, bullets, tables, bold/italic, links, and fenced code blocks.
 * Anything it can't parse is emitted verbatim inside a `<pre>` fallback.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveConfig } from "../core/config.ts";
import { openDb } from "../db/engine.ts";
import { entityKey } from "../db/repos.ts";
import type { EntityKind } from "../core/types.ts";

interface Flags {
  outDir: string | null;
}

function parseFlags(args: string[]): Flags {
  const getVal = (key: string): string | undefined => {
    const hit = args.find((a) => a.startsWith(`--${key}=`));
    return hit ? hit.slice(`--${key}=`.length) : undefined;
  };
  return { outDir: getVal("out") ?? null };
}

// ---------------------------------------------------------------------------
// Markdown \u2192 HTML (subset used by the briefs)
// ---------------------------------------------------------------------------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function inline(text: string): string {
  // Links first so the URL doesn't eat downstream replacements.
  let out = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, t: string, u: string) => {
    return `<a href="${escapeHtml(u)}">${escapeHtml(t)}</a>`;
  });
  // After links, escape the remaining text (but don't re-escape generated tags).
  // Simple approach: escape the text, then unescape the tags we just emitted.
  const marker = "\u0001LINK\u0001";
  const links: string[] = [];
  out = out.replace(/<a href=".*?">.*?<\/a>/g, (m) => {
    links.push(m);
    return marker;
  });
  out = escapeHtml(out);
  out = out.replace(new RegExp(marker, "g"), () => links.shift() ?? "");
  // Bold / italic. Bold before italic so the single-star rule doesn't eat
  // the second star of a `**`.
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  return out;
}

function mdToHtml(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  while (i < lines.length) {
    const line = lines[i] ?? "";
    // Fenced code block
    if (line.startsWith("```")) {
      closeList();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.startsWith("```")) {
        body.push(lines[i]!);
        i++;
      }
      i++; // skip closing fence
      out.push(`<pre><code>${escapeHtml(body.join("\n"))}</code></pre>`);
      continue;
    }
    // Horizontal rule
    if (/^---+\s*$/.test(line)) {
      closeList();
      out.push("<hr>");
      i++;
      continue;
    }
    // Heading
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      closeList();
      const level = heading[1]!.length;
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      i++;
      continue;
    }
    // Table (two consecutive lines starting with |, second being the separator)
    if (line.startsWith("|") && i + 1 < lines.length && /^\|[\s:-|]+\|\s*$/.test(lines[i + 1] ?? "")) {
      closeList();
      const headerCells = line
        .slice(1, line.endsWith("|") ? -1 : undefined)
        .split("|")
        .map((c) => c.trim());
      i += 2; // consume header + separator
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.startsWith("|")) {
        const row = lines[i]!;
        const cells = row
          .slice(1, row.endsWith("|") ? -1 : undefined)
          .split("|")
          .map((c) => c.trim());
        bodyRows.push(cells);
        i++;
      }
      out.push("<table>");
      out.push("<thead><tr>" + headerCells.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead>");
      out.push("<tbody>");
      for (const row of bodyRows) {
        out.push("<tr>" + row.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
      }
      out.push("</tbody></table>");
      continue;
    }
    // Bullet list (`- `, `* `)
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      const text = line.replace(/^\s*[-*]\s+/, "");
      out.push(`<li>${inline(text)}</li>`);
      i++;
      continue;
    }
    // Blank line
    if (line.trim() === "") {
      closeList();
      i++;
      continue;
    }
    // Paragraph
    closeList();
    out.push(`<p>${inline(line)}</p>`);
    i++;
  }
  closeList();
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Page shell
// ---------------------------------------------------------------------------

const CSS = `
:root {
  --fg: #1a1a1a;
  --muted: #666;
  --bg: #fafafa;
  --panel: #ffffff;
  --rule: #e2e2e2;
  --accent: #1f4788;
  --accent-soft: #eaf0fa;
}
* { box-sizing: border-box; }
body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  color: var(--fg);
  background: var(--bg);
  margin: 0;
  line-height: 1.55;
}
main {
  max-width: 960px;
  margin: 0 auto;
  padding: 32px 24px 64px;
}
header.site {
  background: var(--panel);
  border-bottom: 1px solid var(--rule);
  padding: 16px 24px;
}
header.site .inner { max-width: 960px; margin: 0 auto; display: flex; align-items: baseline; gap: 16px; }
header.site h1 { font-size: 18px; margin: 0; color: var(--accent); }
header.site a { color: var(--fg); text-decoration: none; }
header.site nav { display: flex; gap: 12px; font-size: 14px; color: var(--muted); }
h1 { margin-top: 32px; }
h2 { margin-top: 28px; border-bottom: 1px solid var(--rule); padding-bottom: 4px; }
h3 { margin-top: 24px; }
a { color: var(--accent); }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 14px; background: var(--panel); }
th, td { padding: 6px 10px; border: 1px solid var(--rule); text-align: left; vertical-align: top; }
th { background: var(--accent-soft); font-weight: 600; }
td:has(+ td:empty) + td { color: var(--muted); }
code { background: #f2f2f2; padding: 1px 5px; border-radius: 3px; font-size: 90%; }
pre { background: #f2f2f2; padding: 12px; border-radius: 4px; overflow-x: auto; font-size: 13px; }
hr { border: none; border-top: 1px solid var(--rule); margin: 32px 0; }
.entity-card { background: var(--panel); padding: 16px; border: 1px solid var(--rule); border-radius: 6px; margin-bottom: 12px; }
.entity-card h3 { margin: 0 0 8px; }
.brief-meta { color: var(--muted); font-size: 13px; }
.note { padding: 8px 12px; background: var(--accent-soft); border-left: 3px solid var(--accent); margin: 8px 0; }
.skill-tag { display: inline-block; padding: 2px 8px; font-size: 12px; background: var(--accent-soft); color: var(--accent); border-radius: 3px; margin-right: 6px; }
footer { color: var(--muted); font-size: 13px; text-align: center; padding: 24px 0; }
`;

function page(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} \u00b7 fec-analyst</title>
<style>${CSS}</style>
</head>
<body>
<header class="site">
  <div class="inner">
    <h1><a href="../index.html">fec-analyst</a></h1>
    <nav><a href="../index.html">All entities</a></nav>
  </div>
</header>
<main>
${bodyHtml}
<footer>Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC.</footer>
</main>
</body>
</html>`;
}

// Home page has a shorter nav (no "../" parent).
function indexPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} \u00b7 fec-analyst</title>
<style>${CSS}</style>
</head>
<body>
<header class="site">
  <div class="inner">
    <h1><a href="index.html">fec-analyst</a></h1>
    <nav><a href="index.html">All entities</a></nav>
  </div>
</header>
<main>
${bodyHtml}
<footer>Generated by fec-analyst on ${new Date().toISOString().slice(0, 10)}. Data from OpenFEC.</footer>
</main>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main renderer
// ---------------------------------------------------------------------------

interface EntityRow {
  entity_id: string;
  kind: string;
  fec_id: string | null;
  display: string;
  last_seen: string;
}

interface BriefRow {
  brief_id: number;
  entity_id: string;
  skill: string;
  cycle: number;
  generated_at: string;
  envelope_json: string;
  markdown: string;
}

interface AnnotationRow {
  created_at: string;
  note: string;
}

function slug(entityId: string): string {
  return entityId.replace(/[^a-zA-Z0-9-]/g, "_");
}

export async function runRenderSite(args: string[]): Promise<number> {
  const flags = parseFlags(args);
  let cfg;
  try {
    cfg = await resolveConfig();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
  const outDir = flags.outDir ?? join(homedir(), ".fec-analyst", "site");
  await mkdir(join(outDir, "entities"), { recursive: true });
  await mkdir(join(outDir, "skills"), { recursive: true });

  const db = await openDb({ dataDir: cfg.data_dir });
  try {
    const entities = await db.query<EntityRow>(
      `SELECT entity_id, kind, fec_id, display, last_seen FROM entities ORDER BY last_seen DESC`,
    );
    const briefs = await db.query<BriefRow>(
      `SELECT brief_id, entity_id, skill, cycle, generated_at, envelope_json, markdown FROM briefs ORDER BY generated_at DESC`,
    );
    const briefsByEntity = new Map<string, BriefRow[]>();
    for (const b of briefs) {
      const arr = briefsByEntity.get(b.entity_id) ?? [];
      arr.push(b);
      briefsByEntity.set(b.entity_id, arr);
    }
    const briefsBySkill = new Map<string, BriefRow[]>();
    for (const b of briefs) {
      const arr = briefsBySkill.get(b.skill) ?? [];
      arr.push(b);
      briefsBySkill.set(b.skill, arr);
    }

    // --- Home page ---------------------------------------------------------
    {
      const rows: string[] = [];
      rows.push(`<h1>Entity memory (${entities.length})</h1>`);
      rows.push(
        `<p>Every entity fec-analyst has run a brief for. ${briefs.length} brief(s) total across ${briefsBySkill.size} skill(s).</p>`,
      );
      const skills = Array.from(briefsBySkill.keys()).sort();
      rows.push(
        `<p>Skills:${skills.map((s) => ` <a class="skill-tag" href="skills/${slug(s)}.html">${escapeHtml(s)}</a>`).join("")}</p>`,
      );
      rows.push("<h2>Entities</h2>");
      for (const e of entities) {
        const cnt = briefsByEntity.get(e.entity_id)?.length ?? 0;
        rows.push(`<div class="entity-card">`);
        rows.push(
          `<h3><a href="entities/${slug(e.entity_id)}.html">${escapeHtml(e.display)}</a>  <span class="brief-meta">[${escapeHtml(e.kind)}]${e.fec_id ? ` ${escapeHtml(e.fec_id)}` : ""}</span></h3>`,
        );
        rows.push(
          `<div class="brief-meta">${cnt} brief(s) \u00b7 last seen ${escapeHtml(e.last_seen)}</div>`,
        );
        rows.push(`</div>`);
      }
      await writeFile(join(outDir, "index.html"), indexPage("Entity memory", rows.join("\n")));
    }

    // --- Per-entity pages --------------------------------------------------
    for (const e of entities) {
      const entBriefs = briefsByEntity.get(e.entity_id) ?? [];
      const annotations = await db.query<AnnotationRow>(
        `SELECT created_at, note FROM annotations WHERE entity_id = ? ORDER BY created_at ASC`,
        [e.entity_id],
      );
      const parts: string[] = [];
      parts.push(
        `<h1>${escapeHtml(e.display)}</h1>`,
      );
      parts.push(
        `<p class="brief-meta">kind: <strong>${escapeHtml(e.kind)}</strong>${e.fec_id ? ` \u00b7 FEC id: <code>${escapeHtml(e.fec_id)}</code>` : ""} \u00b7 entity_id: <code>${escapeHtml(e.entity_id)}</code></p>`,
      );
      if (annotations.length > 0) {
        parts.push("<h2>Notes</h2>");
        for (const a of annotations) {
          parts.push(
            `<div class="note"><strong>${escapeHtml(a.created_at)}:</strong> ${escapeHtml(a.note)}</div>`,
          );
        }
      }
      parts.push("<h2>Stored briefs</h2>");
      if (entBriefs.length === 0) {
        parts.push("<p>(No stored briefs \u2014 entity was upserted without a brief save.)</p>");
      } else {
        for (const b of entBriefs) {
          parts.push(
            `<h3>${escapeHtml(b.skill)} \u2014 cycle ${b.cycle}</h3>`,
          );
          parts.push(
            `<p class="brief-meta">Generated ${escapeHtml(b.generated_at)} \u00b7 <a href="../skills/${slug(b.skill)}.html">more ${escapeHtml(b.skill)} briefs</a></p>`,
          );
          parts.push(mdToHtml(b.markdown));
          parts.push("<hr>");
        }
      }
      await writeFile(
        join(outDir, "entities", `${slug(e.entity_id)}.html`),
        page(e.display, parts.join("\n")),
      );
    }

    // --- Per-skill pages ---------------------------------------------------
    for (const [skill, rows] of briefsBySkill) {
      const parts: string[] = [];
      parts.push(`<h1>Skill: ${escapeHtml(skill)} (${rows.length} briefs)</h1>`);
      parts.push("<ul>");
      for (const b of rows) {
        const ent = entities.find((e) => e.entity_id === b.entity_id);
        if (!ent) continue;
        parts.push(
          `<li><a href="../entities/${slug(b.entity_id)}.html">${escapeHtml(ent.display)}</a> \u2014 cycle ${b.cycle} \u2014 <span class="brief-meta">${escapeHtml(b.generated_at)}</span></li>`,
        );
      }
      parts.push("</ul>");
      await writeFile(
        join(outDir, "skills", `${slug(skill)}.html`),
        page(`skill: ${skill}`, parts.join("\n")),
      );
    }

    process.stderr.write(
      `render-site: wrote ${entities.length} entities + ${briefsBySkill.size} skill pages to ${outDir}\n`,
    );
    process.stderr.write(`open ${join(outDir, "index.html")} to view\n`);
    return 0;
  } finally {
    await db.close();
  }
}
