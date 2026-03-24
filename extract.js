#!/usr/bin/env node

/**
 * asana-to-obsidian — Extract Asana projects → Obsidian markdown vault
 *
 * Vault layout:
 *   obsidian_asana/{Project}/
 *     {sectionIdx}-{Section}/
 *       {taskIdx}-{Task}.md        ← note
 *       {taskIdx}-{Task}.json      ← metadata
 *
 * Usage:
 *   ASANA_TOKEN=<pat> node extract.js [--workspace <gid>] [--project <gid>]
 *   ASANA_TOKEN=<pat> node extract.js --all
 */

const https = require("https");
const fs    = require("fs");
const path  = require("path");

// ─── Config ──────────────────────────────────────────────────────────────────

const TOKEN      = process.env.ASANA_TOKEN;
const OUTPUT_DIR = path.resolve("obsidian_asana");
const BASE_URL   = "https://app.asana.com/api/1.0";

if (!TOKEN) {
  console.error("❌  Set ASANA_TOKEN environment variable first.");
  process.exit(1);
}

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args        = process.argv.slice(2);
const FLAG        = (flag) => args.includes(flag);
const AFTER_FLAG  = (flag) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : null; };

const ALL_PROJECTS  = FLAG("--all");
const FILTER_WS     = AFTER_FLAG("--workspace");
const FILTER_PROJ   = AFTER_FLAG("--project");

// ─── HTTP helper ─────────────────────────────────────────────────────────────

function asanaGet(endpoint) {
  return new Promise((resolve, reject) => {
    const url = `${BASE_URL}${endpoint}`;
    const options = {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Accept":      "application/json",
      },
    };
    https.get(url, options, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode === 429) {
          const retry = parseInt(res.headers["retry-after"] || "10", 10);
          console.warn(`⏳  Rate-limited — waiting ${retry}s…`);
          setTimeout(() => asanaGet(endpoint).then(resolve).catch(reject), retry * 1000);
          return;
        }
        try {
          const json = JSON.parse(body);
          if (json.errors) return reject(new Error(json.errors[0].message));
          resolve(json.data);
        } catch (e) {
          reject(new Error(`Bad JSON from ${url}: ${body.slice(0, 200)}`));
        }
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

// Paginate through all pages of a collection
async function asanaGetAll(endpoint, fields = "") {
  const sep    = endpoint.includes("?") ? "&" : "?";
  const query  = fields ? `${sep}opt_fields=${fields}&limit=100` : `${sep}limit=100`;
  let   url    = `${endpoint}${query}`;
  const items  = [];

  while (url) {
    const raw = await asanaGetRaw(url);
    items.push(...raw.data);
    url = raw.next_page?.uri ? raw.next_page.uri.replace(BASE_URL, "") : null;
  }
  return items;
}

// Raw response (keeps pagination info)
function asanaGetRaw(endpoint) {
  return new Promise((resolve, reject) => {
    const url = endpoint.startsWith("http") ? endpoint : `${BASE_URL}${endpoint}`;
    const options = {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/json",
      },
    };
    const req = https.get(url, options, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        if (res.statusCode === 429) {
          const retry = parseInt(res.headers["retry-after"] || "10", 10);
          console.warn(`⏳  Rate-limited — waiting ${retry}s…`);
          setTimeout(() => asanaGetRaw(endpoint).then(resolve).catch(reject), retry * 1000);
          return;
        }
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error(`Bad JSON: ${body.slice(0, 200)}`)); }
      });
      res.on("error", reject);
    });
    req.on("error", reject);
  });
}

// ─── File-system helpers ──────────────────────────────────────────────────────

function sanitize(name) {
  return (name || "Untitled")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function pad(n, width = 3) {
  return String(n).padStart(width, "0");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// ─── Markdown builder ─────────────────────────────────────────────────────────

function buildMarkdown(task, sectionName, projectName) {
  const lines = [];

  // YAML front-matter
  lines.push("---");
  lines.push(`title: "${(task.name || "").replace(/"/g, '\\"')}"`);
  lines.push(`asana_gid: "${task.gid}"`);
  lines.push(`project: "${projectName}"`);
  lines.push(`section: "${sectionName}"`);
  lines.push(`completed: ${task.completed}`);
  if (task.due_on)     lines.push(`due: ${task.due_on}`);
  if (task.start_on)   lines.push(`start: ${task.start_on}`);
  if (task.assignee)   lines.push(`assignee: "${task.assignee.name}"`);
  if (task.created_at) lines.push(`created: ${task.created_at}`);
  if (task.modified_at) lines.push(`modified: ${task.modified_at}`);

  if (task.tags?.length) {
    const tagList = task.tags.map((t) => `"${t.name}"`).join(", ");
    lines.push(`tags: [${tagList}]`);
  }

  if (task.custom_fields?.length) {
    lines.push("custom_fields:");
    for (const cf of task.custom_fields) {
      const val = cf.display_value ?? cf.text_value ?? cf.number_value ?? cf.enum_value?.name ?? "";
      lines.push(`  ${cf.name}: "${val}"`);
    }
  }

  lines.push("---");
  lines.push("");

  // Title
  lines.push(`# ${task.name || "Untitled"}`);
  lines.push("");

  // Notes / description
  if (task.notes && task.notes.trim()) {
    lines.push(task.notes.trim());
    lines.push("");
  }

  // Sub-tasks
  if (task.subtasks?.length) {
    lines.push("## Subtasks");
    lines.push("");
    for (const st of task.subtasks) {
      const check = st.completed ? "x" : " ";
      lines.push(`- [${check}] ${st.name}`);
    }
    lines.push("");
  }

  // Attachments
  if (task.attachments?.length) {
    lines.push("## Attachments");
    lines.push("");
    for (const att of task.attachments) {
      lines.push(`- [${att.name}](${att.download_url || att.view_url || "#"})`);
    }
    lines.push("");
  }

  // Story / comments
  if (task.stories?.length) {
    const comments = task.stories.filter((s) => s.type === "comment");
    if (comments.length) {
      lines.push("## Comments");
      lines.push("");
      for (const c of comments) {
        const author = c.created_by?.name || "unknown";
        const date   = c.created_at ? c.created_at.slice(0, 10) : "";
        lines.push(`> **${author}** _(${date})_`);
        lines.push(`> ${(c.text || "").replace(/\n/g, "\n> ")}`);
        lines.push("");
      }
    }
  }

  return lines.join("\n");
}

// ─── Core extraction ──────────────────────────────────────────────────────────

async function extractTask(task) {
  const taskFields = [
    "gid", "name", "notes", "completed", "due_on", "start_on",
    "created_at", "modified_at",
    "assignee.name",
    "tags.name",
    "custom_fields.name,custom_fields.display_value,custom_fields.text_value,custom_fields.number_value,custom_fields.enum_value",
    "subtasks.name,subtasks.completed",
    "attachments.name,attachments.download_url,attachments.view_url",
    "memberships.section.name,memberships.project.name",
  ].join(",");

  const full = await asanaGet(`/tasks/${task.gid}?opt_fields=${taskFields}`);

  // Stories (comments) — separate call
  try {
    const stories = await asanaGetAll(`/tasks/${task.gid}/stories`, "type,text,created_at,created_by.name");
    full.stories = stories;
  } catch (_) {
    full.stories = [];
  }

  return full;
}

async function processProject(project) {
  const projectName    = sanitize(project.name);
  const projectDir     = path.join(OUTPUT_DIR, projectName);
  console.log(`\n📁  Project: ${project.name}`);

  // Get sections
  const sections = await asanaGetAll(`/projects/${project.gid}/sections`, "gid,name");

  // Get ALL tasks for the project in one call (faster than per-section)
  const taskFields = "gid,name,memberships.section.gid,completed";
  const allTasks   = await asanaGetAll(
    `/projects/${project.gid}/tasks`,
    taskFields
  );

  // Group tasks by section gid
  const tasksBySection = {};
  for (const t of allTasks) {
    const sectionGid = t.memberships?.[0]?.section?.gid || "__none__";
    if (!tasksBySection[sectionGid]) tasksBySection[sectionGid] = [];
    tasksBySection[sectionGid].push(t);
  }

  // Sections that have no explicit entry (no-section bucket)
  const noneSection = { gid: "__none__", name: "No Section" };
  const allSections = sections.length ? sections : [noneSection];

  for (let si = 0; si < allSections.length; si++) {
    const section     = allSections[si];
    const sectionName = sanitize(section.name);
    const sectionDir  = path.join(projectDir, `${pad(si + 1)}-${sectionName}`);
    const tasks       = tasksBySection[section.gid] || [];

    if (!tasks.length) continue;

    ensureDir(sectionDir);
    console.log(`  📂  [${pad(si + 1)}] ${section.name} — ${tasks.length} task(s)`);

    for (let ti = 0; ti < tasks.length; ti++) {
      const task     = tasks[ti];
      const taskName = sanitize(task.name);
      const base     = path.join(sectionDir, `${pad(ti + 1)}-${taskName}`);

      process.stdout.write(`       ✏️  ${task.name.slice(0, 60)}… `);

      try {
        const full = await extractTask(task);

        // .md
        const md = buildMarkdown(full, section.name, project.name);
        fs.writeFileSync(`${base}.md`, md, "utf8");

        // .json
        fs.writeFileSync(`${base}.json`, JSON.stringify(full, null, 2), "utf8");

        console.log("✅");
      } catch (err) {
        console.log(`❌  ${err.message}`);
      }

      // Small pause to respect rate limits (Asana: 1500 req/min)
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

// ─── Entry point ─────────────────────────────────────────────────────────────

async function main() {
  ensureDir(OUTPUT_DIR);

  let projects = [];

  if (FILTER_PROJ) {
    // Single project by GID
    const p = await asanaGet(`/projects/${FILTER_PROJ}?opt_fields=gid,name`);
    projects = [p];
  } else {
    // Fetch all accessible workspaces (or filter by --workspace)
    const workspaces = await asanaGetAll("/workspaces", "gid,name");
    const targetWs   = FILTER_WS
      ? workspaces.filter((w) => w.gid === FILTER_WS)
      : workspaces;

    for (const ws of targetWs) {
      console.log(`🏢  Workspace: ${ws.name}`);
      const wsProjects = await asanaGetAll(
        `/projects?workspace=${ws.gid}&archived=false`,
        "gid,name"
      );
      projects.push(...wsProjects);
    }
  }

  if (!projects.length) {
    console.log("⚠️  No projects found. Check your token permissions.");
    return;
  }

  console.log(`\n🔍  Found ${projects.length} project(s). Starting extraction…`);

  for (const project of projects) {
    await processProject(project);
  }

  console.log(`\n✨  Done! Vault written to: ${OUTPUT_DIR}`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
