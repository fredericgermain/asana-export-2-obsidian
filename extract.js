#!/usr/bin/env node

/**
 * asana-to-obsidian — Extract Asana projects → Obsidian markdown vault
 *
 * API strategy:
 *   Uses the same bulk-expand endpoint Asana's own UI uses:
 *     GET /projects/{gid}/tasks?opt_expand=(this|subtasks+)
 *   This returns every task with ALL fields + full recursive subtask tree
 *   in a single request per project — no per-task API calls needed.
 *   Stories (comments) require a separate call per task (not covered by expand).
 *
 * Vault layout:
 *   obsidian_asana/
 *     _cache/
 *       workspaces.json                      ← workspace list
 *       projects-{wsGid}.json                ← project list per workspace
 *       sections-{projectGid}.json           ← section list per project
 *       expanded-{projectGid}.json           ← bulk-expanded task data (main cache)
 *       stories-{taskGid}.json               ← stories/comments per task
 *       backup-{projectGid}.json             ← full project backup (all tasks + stories)
 *     {Workspace}/
 *       {Project}/
 *         {sectionIdx}-{Section}/
 *           {taskIdx}-{Task}.md
 *
 * Caching rules:
 *   • Any cache file present → used as-is, API skipped.
 *   • --refresh         ignore ALL caches, re-fetch everything.
 *   • --refresh-tasks   re-fetch expanded tasks + stories (keep workspace/project/section caches).
 *   • No ASANA_TOKEN    runs 100% offline when all caches exist.
 *
 * Usage:
 *   ASANA_TOKEN=<pat> node extract.js                      # all workspaces
 *   ASANA_TOKEN=<pat> node extract.js --workspace <gid>    # one workspace
 *   ASANA_TOKEN=<pat> node extract.js --project <gid>      # one project
 *                     node extract.js --workspace <gid>    # offline (cache must exist)
 *                     node extract.js --refresh            # full re-fetch
 *                     node extract.js --refresh-tasks      # re-fetch tasks + stories only
 */

const https = require("https");
const fs    = require("fs");
const path  = require("path");

// ─── Config ───────────────────────────────────────────────────────────────────

const TOKEN          = process.env.ASANA_TOKEN;
const OUTPUT_DIR     = path.resolve("obsidian_asana");
const CACHE_DIR      = path.join(OUTPUT_DIR, "_cache");
const BASE_URL       = "https://app.asana.com/api/1.0";

function requireToken(context) {
  if (!TOKEN) {
    console.error(`❌  ASANA_TOKEN not set — needed to fetch ${context}.`);
    console.error("    Run with a token, or make sure the cache exists for offline use.");
    process.exit(1);
  }
}

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args       = process.argv.slice(2);
const FLAG       = (f) => args.includes(f);
const AFTER_FLAG = (f) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : null; };

const FILTER_WS     = AFTER_FLAG("--workspace");
const FILTER_PROJ   = AFTER_FLAG("--project");
const REFRESH_ALL   = FLAG("--refresh");
const REFRESH_TASKS = FLAG("--refresh-tasks");
const NO_STORIES    = FLAG("--no-stories");   // skip comment fetching entirely (fastest)
const CONCURRENCY   = parseInt(AFTER_FLAG("--concurrency") || "10", 10); // parallel story fetches

// ─── Cache helpers ────────────────────────────────────────────────────────────

function cacheRead(file) {
  const p = path.join(CACHE_DIR, file);
  if (!fs.existsSync(p)) return null;
  try   { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch { return null; }
}

function cacheWrite(file, data) {
  ensureDir(CACHE_DIR);
  fs.writeFileSync(path.join(CACHE_DIR, file), JSON.stringify(data, null, 2), "utf8");
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

function asanaGetRaw(endpoint) {
  requireToken(endpoint);
  return new Promise((resolve, reject) => {
    const url     = endpoint.startsWith("http") ? endpoint : `${BASE_URL}${endpoint}`;
    const options = { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } };
    https.get(url, options, (res) => {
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
        catch (e) { reject(new Error(`Bad JSON from ${url.slice(0, 80)}: ${body.slice(0, 200)}`)); }
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

// Standard paginated fetch (for workspaces, projects, sections, stories)
async function asanaGetAll(endpoint, fields = "") {
  const sep   = endpoint.includes("?") ? "&" : "?";
  const query = fields ? `${sep}opt_fields=${fields}&limit=100` : `${sep}limit=100`;
  let   url   = `${endpoint}${query}`;
  const items = [];
  while (url) {
    const raw = await asanaGetRaw(url);
    items.push(...(raw.data || []));
    url = raw.next_page?.uri ? raw.next_page.uri.replace(BASE_URL, "") : null;
  }
  return items;
}

// ─── Bulk expand fetch ────────────────────────────────────────────────────────
//
// Mirrors what Asana's UI calls:
//   GET /projects/{gid}/tasks?opt_expand=(this|subtasks+)
//
// Returns every task with ALL fields expanded, including fully recursive subtasks.
// Paginated — Asana may split large projects across multiple pages.

async function fetchExpandedTasks(projectGid) {
  requireToken(`expanded tasks for project ${projectGid}`);
  console.log(`  🌐  expanded tasks for project ${projectGid} (API)`);

  const items = [];
  let   url   = `/projects/${projectGid}/tasks?opt_expand=(this%7Csubtasks%2B)&limit=100`;

  while (url) {
    const raw = await asanaGetRaw(url);
    items.push(...(raw.data || []));
    url = raw.next_page?.uri ? raw.next_page.uri.replace(BASE_URL, "") : null;
  }

  return items;
}

// ─── Cached structure fetchers ────────────────────────────────────────────────

async function getWorkspaces() {
  const file = "workspaces.json";
  if (!REFRESH_ALL) {
    const c = cacheRead(file);
    if (c) { console.log("  💾  workspaces (cache)"); return c; }
  }
  console.log("  🌐  workspaces (API)");
  const data = await asanaGetAll("/workspaces", "gid,name");
  cacheWrite(file, data);
  return data;
}

async function getProjects(wsGid) {
  const file = `projects-${wsGid}.json`;
  if (!REFRESH_ALL) {
    const c = cacheRead(file);
    if (c) { console.log(`  💾  projects for workspace ${wsGid} (cache)`); return c; }
  }
  console.log(`  🌐  projects for workspace ${wsGid} (API)`);
  const data = await asanaGetAll(`/projects?workspace=${wsGid}&archived=false`, "gid,name");
  cacheWrite(file, data);
  return data;
}

async function getSingleProject(projectGid) {
  if (!REFRESH_ALL) {
    for (const f of (fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []).filter(f => f.startsWith("projects-"))) {
      const list = cacheRead(f);
      const found = list?.find((p) => p.gid === projectGid);
      if (found) { console.log(`  💾  project ${projectGid} (cache)`); return found; }
    }
  }
  console.log(`  🌐  project ${projectGid} (API)`);
  const raw = await asanaGetRaw(`/projects/${projectGid}?opt_fields=gid,name`);
  return raw.data;
}

async function getSections(projectGid) {
  const file = `sections-${projectGid}.json`;
  if (!REFRESH_ALL) {
    const c = cacheRead(file);
    if (c) return c;
  }
  const data = await asanaGetAll(`/projects/${projectGid}/sections`, "gid,name");
  cacheWrite(file, data);
  return data;
}

// Returns expanded tasks from cache or API. Each task already has all fields + subtasks.
async function getExpandedTasks(projectGid) {
  const file = `expanded-${projectGid}.json`;
  if (!REFRESH_ALL && !REFRESH_TASKS) {
    const c = cacheRead(file);
    if (c) { console.log(`  💾  expanded tasks (cache)`); return c; }
  }
  const data = await fetchExpandedTasks(projectGid);
  cacheWrite(file, data);
  return data;
}

// Stories are not included in the expand — fetch + cache separately per task.
async function getStories(taskGid) {
  const file = `stories-${taskGid}.json`;
  if (!REFRESH_ALL && !REFRESH_TASKS) {
    const c = cacheRead(file);
    if (c) return c;
  }
  const data = await asanaGetAll(`/tasks/${taskGid}/stories`, "type,text,created_at,created_by.name");
  cacheWrite(file, data);
  return data;
}

// ─── File-system helpers ──────────────────────────────────────────────────────

function sanitize(name) {
  return (name || "Untitled")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function pad(n, width = 3) { return String(n).padStart(width, "0"); }

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

/**
 * Stamp atime + mtime from Asana task metadata.
 * mtime ← modified_at → created_at → now
 * birthtime is OS-managed; cannot be set from Node on Linux.
 */
function setFileTimes(filePath, task) {
  try {
    const ts = task.modified_at || task.created_at;
    const t  = ts ? new Date(ts) : new Date();
    fs.utimesSync(filePath, t, t);
  } catch (_) {}
}

// ─── Markdown builder ─────────────────────────────────────────────────────────

function buildMarkdown(task, sectionName, projectName, workspaceName) {
  const lines = [];

  lines.push("---");
  lines.push(`title: "${(task.name || "").replace(/"/g, '\\"')}"`);
  lines.push(`asana_gid: "${task.gid}"`);
  lines.push(`workspace: "${workspaceName}"`);
  lines.push(`project: "${projectName}"`);
  lines.push(`section: "${sectionName}"`);
  lines.push(`completed: ${task.completed}`);
  if (task.due_on)      lines.push(`due: ${task.due_on}`);
  if (task.start_on)    lines.push(`start: ${task.start_on}`);
  if (task.assignee)    lines.push(`assignee: "${task.assignee.name}"`);
  if (task.created_at)  lines.push(`created: ${task.created_at}`);
  if (task.modified_at) lines.push(`modified: ${task.modified_at}`);

  if (task.tags?.length)
    lines.push(`tags: [${task.tags.map((t) => `"${t.name}"`).join(", ")}]`);

  if (task.custom_fields?.length) {
    lines.push("custom_fields:");
    for (const cf of task.custom_fields) {
      const val = cf.display_value ?? cf.text_value ?? cf.number_value ?? cf.enum_value?.name ?? "";
      lines.push(`  ${cf.name}: "${val}"`);
    }
  }

  lines.push("---", "");
  lines.push(`# ${task.name || "Untitled"}`, "");

  if (task.notes?.trim()) lines.push(task.notes.trim(), "");

  // Subtasks — now fully recursive from the expand
  function renderSubtasks(subtasks, depth = 0) {
    if (!subtasks?.length) return;
    if (depth === 0) { lines.push("## Subtasks", ""); }
    const indent = "  ".repeat(depth);
    for (const st of subtasks) {
      lines.push(`${indent}- [${st.completed ? "x" : " "}] ${st.name}`);
      if (st.subtasks?.length) renderSubtasks(st.subtasks, depth + 1);
    }
    if (depth === 0) lines.push("");
  }
  renderSubtasks(task.subtasks);

  if (task.attachments?.length) {
    lines.push("## Attachments", "");
    for (const att of task.attachments)
      lines.push(`- [${att.name}](${att.download_url || att.view_url || "#"})`);
    lines.push("");
  }

  if (task.stories?.length) {
    const comments = task.stories.filter((s) => s.type === "comment");
    if (comments.length) {
      lines.push("## Comments", "");
      for (const c of comments) {
        const author = c.created_by?.name || "unknown";
        const date   = c.created_at?.slice(0, 10) || "";
        lines.push(`> **${author}** _(${date})_`);
        lines.push(`> ${(c.text || "").replace(/\n/g, "\n> ")}`, "");
      }
    }
  }

  return lines.join("\n");
}

// ─── Concurrency limiter (no dependencies) ───────────────────────────────────

function pLimit(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    fn().then((v) => { active--; resolve(v); next(); })
        .catch((e) => { active--; reject(e);  next(); });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

// ─── Project processor ────────────────────────────────────────────────────────

async function processProject(project, workspaceName) {
  const workspaceDir = path.join(OUTPUT_DIR, sanitize(workspaceName));
  const projectDir   = path.join(workspaceDir, sanitize(project.name));
  console.log(`\n📁  Project: ${project.name}`);

  // Sections (for ordering) + expanded tasks (all fields, one API call)
  const sections     = await getSections(project.gid);
  const expandedTasks = await getExpandedTasks(project.gid);

  // Index expanded tasks by gid for quick lookup
  const taskByGid = {};
  for (const t of expandedTasks) taskByGid[t.gid] = t;

  // Group by section gid (memberships still present in expanded response)
  const tasksBySection = {};
  for (const t of expandedTasks) {
    const sid = t.memberships?.[0]?.section?.gid || "__none__";
    if (!tasksBySection[sid]) tasksBySection[sid] = [];
    tasksBySection[sid].push(t);
  }

  const allSections = sections.length ? sections : [{ gid: "__none__", name: "No Section" }];

  let written = 0, failed = 0;
  const backupSections = [];

  // ── Step 1: fetch all stories in parallel across the whole project ──────────
  if (!NO_STORIES) {
    const limit = pLimit(CONCURRENCY);
    const total = expandedTasks.length;
    let   done  = 0;
    process.stdout.write(`  ⚡  fetching stories for ${total} tasks (concurrency=${CONCURRENCY})… `);

    await Promise.all(
      expandedTasks.map((task) =>
        limit(async () => {
          task.stories = await getStories(task.gid);
          done++;
          if (done % 20 === 0 || done === total)
            process.stdout.write(`${done}/${total}… `);
        })
      )
    );
    console.log("✅");
  }

  // ── Step 2: write markdown files (synchronous, instant) ─────────────────────
  for (let si = 0; si < allSections.length; si++) {
    const section     = allSections[si];
    const sectionName = sanitize(section.name);
    const sectionDir  = path.join(projectDir, `${pad(si + 1)}-${sectionName}`);
    const tasks       = tasksBySection[section.gid] || [];

    if (!tasks.length) continue;

    ensureDir(sectionDir);
    console.log(`  📂  [${pad(si + 1)}] ${section.name} — ${tasks.length} task(s)`);

    const backupTasks = [];

    for (let ti = 0; ti < tasks.length; ti++) {
      const task     = tasks[ti];
      const taskName = sanitize(task.name);
      const mdPath   = path.join(sectionDir, `${pad(ti + 1)}-${taskName}.md`);

      try {
        fs.writeFileSync(mdPath, buildMarkdown(task, section.name, project.name, workspaceName), "utf8");
        setFileTimes(mdPath, task);
        backupTasks.push(task);
        written++;
      } catch (err) {
        console.log(`  ❌  ${task.name.slice(0, 60)}: ${err.message}`);
        failed++;
      }
    }

    backupSections.push({ gid: section.gid, name: section.name, tasks: backupTasks });
  }

  // Write full project backup
  const backupFile = `backup-${project.gid}.json`;
  cacheWrite(backupFile, {
    gid:         project.gid,
    name:        project.name,
    workspace:   workspaceName,
    exported_at: new Date().toISOString(),
    sections:    backupSections,
  });
  const totalTasks = backupSections.reduce((n, s) => n + s.tasks.length, 0);
  console.log(`  💾  backup → _cache/${backupFile}  (${totalTasks} tasks)`);
  console.log(`  📊  ${written} written · ${failed} failed`);
}

// ─── Entry point ─────────────────────────────────────────────────────────────

async function main() {
  ensureDir(OUTPUT_DIR);
  ensureDir(CACHE_DIR);

  if (REFRESH_ALL)   console.log("🔄  --refresh: ignoring all caches");
  if (REFRESH_TASKS) console.log("🔄  --refresh-tasks: re-fetching expanded tasks + stories");

  const projectQueue = []; // [{ project, workspaceName }]

  if (FILTER_PROJ) {
    const project = await getSingleProject(FILTER_PROJ);
    // Resolve workspace name from cache
    let workspaceName = "Unknown";
    for (const f of (fs.existsSync(CACHE_DIR) ? fs.readdirSync(CACHE_DIR) : []).filter(f => f.startsWith("projects-"))) {
      const list = cacheRead(f);
      if (list?.find((p) => p.gid === FILTER_PROJ)) {
        const wsGid  = f.replace("projects-", "").replace(".json", "");
        const wsList = cacheRead("workspaces.json");
        const ws     = wsList?.find((w) => w.gid === wsGid);
        if (ws) workspaceName = ws.name;
        break;
      }
    }
    projectQueue.push({ project, workspaceName });
  } else {
    const workspaces = await getWorkspaces();
    const targetWs   = FILTER_WS ? workspaces.filter((w) => w.gid === FILTER_WS) : workspaces;

    if (!targetWs.length) {
      console.error(`❌  Workspace ${FILTER_WS} not found in cache or API.`);
      process.exit(1);
    }

    for (const ws of targetWs) {
      console.log(`\n🏢  Workspace: ${ws.name}`);
      const wsProjects = await getProjects(ws.gid);
      for (const project of wsProjects) projectQueue.push({ project, workspaceName: ws.name });
    }
  }

  if (!projectQueue.length) { console.log("⚠️  No projects found."); return; }

  console.log(`\n🔍  Found ${projectQueue.length} project(s). Starting extraction…`);

  for (const { project, workspaceName } of projectQueue) {
    await processProject(project, workspaceName);
  }

  console.log(`\n✨  Done! Vault written to:  ${OUTPUT_DIR}`);
  console.log(`📦  Caches stored in:        ${CACHE_DIR}`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
