#!/usr/bin/env node

/**
 * asana-to-obsidian — Extract Asana projects → Obsidian markdown vault
 *
 * Vault layout:
 *   obsidian_asana/
 *     _cache/
 *       workspaces.json                    ← workspace list
 *       projects-{wsGid}.json              ← project list per workspace
 *       sections-{projectGid}.json         ← section list per project
 *       tasks-{projectGid}.json            ← task list (shallow) per project
 *       tasks/
 *         {taskGid}.json                   ← full task detail (canonical task cache)
 *     {Workspace}/
 *       {Project}/
 *         {sectionIdx}-{Section}/
 *           {taskIdx}-{Task}.md            ← Obsidian note
 *           {taskIdx}-{Task}.json          ← symlinked/copied task detail (sidecar)
 *
 * Caching rules (all layers):
 *   • Any cache file present → used as-is, API skipped entirely.
 *   • --refresh         ignore ALL caches, re-fetch everything.
 *   • --refresh-tasks   re-fetch only individual task details (keep structure caches).
 *   • No ASANA_TOKEN    runs 100% offline as long as all caches exist.
 *
 * Usage:
 *   ASANA_TOKEN=<pat> node extract.js                      # all workspaces
 *   ASANA_TOKEN=<pat> node extract.js --workspace <gid>    # one workspace
 *   ASANA_TOKEN=<pat> node extract.js --project <gid>      # one project
 *                     node extract.js --workspace <gid>    # offline (cache must exist)
 *                     node extract.js --refresh            # full re-fetch
 *                     node extract.js --refresh-tasks      # re-fetch task details only
 */

const https = require("https");
const fs    = require("fs");
const path  = require("path");

// ─── Config ───────────────────────────────────────────────────────────────────

const TOKEN          = process.env.ASANA_TOKEN;
const OUTPUT_DIR     = path.resolve("obsidian_asana");
const CACHE_DIR      = path.join(OUTPUT_DIR, "_cache");
const TASK_CACHE_DIR = path.join(CACHE_DIR, "tasks");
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

// ─── Generic cache helpers ────────────────────────────────────────────────────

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

// Task-specific cache (stored in _cache/tasks/{gid}.json)
function taskCacheRead(gid) {
  const p = path.join(TASK_CACHE_DIR, `${gid}.json`);
  if (!fs.existsSync(p)) return null;
  try   { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch { return null; }
}

function taskCacheWrite(gid, data) {
  ensureDir(TASK_CACHE_DIR);
  const p = path.join(TASK_CACHE_DIR, `${gid}.json`);
  fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
  setFileTimes(p, data);
}

// ─── HTTP helpers ─────────────────────────────────────────────────────────────

function asanaGet(endpoint) {
  requireToken(endpoint);
  return new Promise((resolve, reject) => {
    const url     = `${BASE_URL}${endpoint}`;
    const options = { headers: { Authorization: `Bearer ${TOKEN}`, Accept: "application/json" } };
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
        } catch (e) { reject(new Error(`Bad JSON from ${url}: ${body.slice(0, 200)}`)); }
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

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
        catch (e) { reject(new Error(`Bad JSON: ${body.slice(0, 200)}`)); }
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

async function asanaGetAll(endpoint, fields = "") {
  const sep   = endpoint.includes("?") ? "&" : "?";
  const query = fields ? `${sep}opt_fields=${fields}&limit=100` : `${sep}limit=100`;
  let   url   = `${endpoint}${query}`;
  const items = [];
  while (url) {
    const raw = await asanaGetRaw(url);
    items.push(...raw.data);
    url = raw.next_page?.uri ? raw.next_page.uri.replace(BASE_URL, "") : null;
  }
  return items;
}

// ─── Cached structure fetchers ────────────────────────────────────────────────

async function getWorkspaces() {
  const cacheFile = "workspaces.json";
  if (!REFRESH_ALL) {
    const cached = cacheRead(cacheFile);
    if (cached) { console.log("  💾  workspaces (cache)"); return cached; }
  }
  console.log("  🌐  workspaces (API)");
  const data = await asanaGetAll("/workspaces", "gid,name");
  cacheWrite(cacheFile, data);
  return data;
}

async function getProjects(wsGid) {
  const cacheFile = `projects-${wsGid}.json`;
  if (!REFRESH_ALL) {
    const cached = cacheRead(cacheFile);
    if (cached) { console.log(`  💾  projects for workspace ${wsGid} (cache)`); return cached; }
  }
  console.log(`  🌐  projects for workspace ${wsGid} (API)`);
  const data = await asanaGetAll(`/projects?workspace=${wsGid}&archived=false`, "gid,name");
  cacheWrite(cacheFile, data);
  return data;
}

async function getSingleProject(projectGid) {
  if (!REFRESH_ALL) {
    const cacheFiles = fs.existsSync(CACHE_DIR)
      ? fs.readdirSync(CACHE_DIR).filter((f) => f.startsWith("projects-"))
      : [];
    for (const f of cacheFiles) {
      const list = cacheRead(f);
      if (list) {
        const found = list.find((p) => p.gid === projectGid);
        if (found) { console.log(`  💾  project ${projectGid} (cache)`); return found; }
      }
    }
  }
  console.log(`  🌐  project ${projectGid} (API)`);
  return asanaGet(`/projects/${projectGid}?opt_fields=gid,name`);
}

async function getSections(projectGid) {
  const cacheFile = `sections-${projectGid}.json`;
  if (!REFRESH_ALL) {
    const cached = cacheRead(cacheFile);
    if (cached) return cached;
  }
  const data = await asanaGetAll(`/projects/${projectGid}/sections`, "gid,name");
  cacheWrite(cacheFile, data);
  return data;
}

async function getTaskList(projectGid) {
  const cacheFile = `tasks-${projectGid}.json`;
  if (!REFRESH_ALL) {
    const cached = cacheRead(cacheFile);
    if (cached) return cached;
  }
  const data = await asanaGetAll(
    `/projects/${projectGid}/tasks`,
    "gid,name,memberships.section.gid,completed"
  );
  cacheWrite(cacheFile, data);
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
 * Stamp a file's atime + mtime from Asana task metadata.
 *   mtime / atime ← modified_at → fallback created_at → fallback now
 *
 * birthtime is OS-managed and cannot be set from Node on Linux.
 * created_at is preserved faithfully in YAML front-matter and .json.
 */
function setFileTimes(filePath, task) {
  try {
    const ts    = task.modified_at || task.created_at;
    const mtime = ts ? new Date(ts) : new Date();
    fs.utimesSync(filePath, mtime, mtime);
  } catch (_) {
    // Non-fatal — silently skip if the FS doesn't support it
  }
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

  if (task.tags?.length) {
    lines.push(`tags: [${task.tags.map((t) => `"${t.name}"`).join(", ")}]`);
  }

  if (task.custom_fields?.length) {
    lines.push("custom_fields:");
    for (const cf of task.custom_fields) {
      const val = cf.display_value ?? cf.text_value ?? cf.number_value ?? cf.enum_value?.name ?? "";
      lines.push(`  ${cf.name}: "${val}"`);
    }
  }

  lines.push("---", "");
  lines.push(`# ${task.name || "Untitled"}`, "");

  if (task.notes?.trim()) { lines.push(task.notes.trim(), ""); }

  if (task.subtasks?.length) {
    lines.push("## Subtasks", "");
    for (const st of task.subtasks) lines.push(`- [${st.completed ? "x" : " "}] ${st.name}`);
    lines.push("");
  }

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

// ─── Individual task fetch (with _cache/tasks/{gid}.json as canonical cache) ──

async function extractTask(task) {
  const skipTaskCache = REFRESH_ALL || REFRESH_TASKS;

  if (!skipTaskCache) {
    const cached = taskCacheRead(task.gid);
    if (cached) {
      process.stdout.write("💾  ");
      return { data: cached, fromCache: true };
    }
  }

  requireToken(`task ${task.gid}`);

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

  try {
    full.stories = await asanaGetAll(
      `/tasks/${task.gid}/stories`,
      "type,text,created_at,created_by.name"
    );
  } catch (_) { full.stories = []; }

  // Save to canonical task cache
  taskCacheWrite(task.gid, full);

  return { data: full, fromCache: false };
}

// ─── Project processor ────────────────────────────────────────────────────────

async function processProject(project, workspaceName) {
  const workspaceDir = path.join(OUTPUT_DIR, sanitize(workspaceName));
  const projectDir   = path.join(workspaceDir, sanitize(project.name));
  console.log(`\n📁  Project: ${project.name}`);

  const sections = await getSections(project.gid);
  const allTasks = await getTaskList(project.gid);

  // Group tasks by section gid
  const tasksBySection = {};
  for (const t of allTasks) {
    const sid = t.memberships?.[0]?.section?.gid || "__none__";
    if (!tasksBySection[sid]) tasksBySection[sid] = [];
    tasksBySection[sid].push(t);
  }

  const allSections = sections.length ? sections : [{ gid: "__none__", name: "No Section" }];

  let cached = 0, fetched = 0, failed = 0;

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
      const mdPath   = `${base}.md`;

      process.stdout.write(`       ✏️  ${task.name.slice(0, 60)}… `);

      try {
        const { data: full, fromCache } = await extractTask(task);

        // Always regenerate .md
        fs.writeFileSync(mdPath, buildMarkdown(full, section.name, project.name, workspaceName), "utf8");
        setFileTimes(mdPath, full);

        fromCache ? cached++ : fetched++;
        console.log("✅");
      } catch (err) {
        console.log(`❌  ${err.message}`);
        failed++;
      }

      await new Promise((r) => setTimeout(r, 50)); // rate-limit courtesy pause
    }
  }

  console.log(`  📊  ${fetched} fetched from API · ${cached} from cache · ${failed} failed`);
}

// ─── Entry point ─────────────────────────────────────────────────────────────

async function main() {
  ensureDir(OUTPUT_DIR);
  ensureDir(CACHE_DIR);
  ensureDir(TASK_CACHE_DIR);

  if (REFRESH_ALL)   console.log("🔄  --refresh: ignoring all caches");
  if (REFRESH_TASKS) console.log("🔄  --refresh-tasks: re-fetching task details only");

  // Collect projects with their workspace name attached
  const projectQueue = []; // [{ project, workspaceName }]

  if (FILTER_PROJ) {
    const project = await getSingleProject(FILTER_PROJ);
    // Workspace name: try to resolve from any projects cache, fall back to "Unknown"
    let workspaceName = "Unknown";
    if (fs.existsSync(CACHE_DIR)) {
      for (const f of fs.readdirSync(CACHE_DIR).filter((f) => f.startsWith("projects-"))) {
        const list = cacheRead(f);
        if (list?.find((p) => p.gid === FILTER_PROJ)) {
          // Try to match wsGid → workspace name from workspaces cache
          const wsGid = f.replace("projects-", "").replace(".json", "");
          const wsList = cacheRead("workspaces.json");
          const ws = wsList?.find((w) => w.gid === wsGid);
          if (ws) workspaceName = ws.name;
          break;
        }
      }
    }
    projectQueue.push({ project, workspaceName });
  } else {
    const workspaces = await getWorkspaces();
    const targetWs   = FILTER_WS
      ? workspaces.filter((w) => w.gid === FILTER_WS)
      : workspaces;

    if (!targetWs.length) {
      console.error(`❌  Workspace ${FILTER_WS} not found in cache or API.`);
      process.exit(1);
    }

    for (const ws of targetWs) {
      console.log(`\n🏢  Workspace: ${ws.name}`);
      const wsProjects = await getProjects(ws.gid);
      for (const project of wsProjects) {
        projectQueue.push({ project, workspaceName: ws.name });
      }
    }
  }

  if (!projectQueue.length) {
    console.log("⚠️  No projects found.");
    return;
  }

  console.log(`\n🔍  Found ${projectQueue.length} project(s). Starting extraction…`);

  for (const { project, workspaceName } of projectQueue) {
    await processProject(project, workspaceName);
  }

  console.log(`\n✨  Done! Vault written to:  ${OUTPUT_DIR}`);
  console.log(`📦  Caches stored in:        ${CACHE_DIR}`);
  console.log(`🗂   Task cache:              ${TASK_CACHE_DIR}`);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
