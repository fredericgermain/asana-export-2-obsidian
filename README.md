# asana-to-obsidian

Export every Asana project into a plain-text Obsidian vault — no dependencies, pure Node.js.

## Vault layout

```
obsidian_asana/
└── {Project}/
    └── 001-{Section}/
        ├── 001-{Task}.md      ← Obsidian note (YAML front-matter + body)
        └── 001-{Task}.json    ← Full task metadata
```

## Vault & cache layout

```
obsidian_asana/
├── _cache/
│   ├── workspaces.json              ← all workspaces
│   ├── projects-{wsGid}.json        ← project list per workspace
│   ├── sections-{projectGid}.json   ← sections per project
│   ├── tasks-{projectGid}.json      ← shallow task list per project
│   └── tasks/
│       └── {taskGid}.json           ← full task detail (canonical task cache)
└── {Workspace}/
    └── {Project}/
        └── 001-{Section}/
            ├── 001-{Task}.md        ← Obsidian note
            └── 001-{Task}.json      ← task detail sidecar (copy of cache)
```

The canonical task cache lives in `_cache/tasks/{gid}.json`. The `.json` sidecar next to each `.md` is a convenience copy — always in sync, timestamped from Asana metadata.

Every layer is cached independently. On re-runs, any file already on disk is used as-is — no API call is made. The `.md` is always regenerated from the cached data (cheap and idempotent).

## Setup

1. **Create an Asana Personal Access Token**
   → https://app.asana.com/0/my-profile-settings/apps → *Personal access tokens*

2. **Export the token**
   ```bash
   export ASANA_TOKEN=your_token_here
   ```

3. **Run** (no `npm install` needed)
   ```bash
   node extract.js
   ```

## CLI options

| Flag | Description |
|---|---|
| *(none)* | Extract all projects across all workspaces |
| `--workspace <gid>` | Limit to one workspace |
| `--project <gid>` | Extract a single project |
| `--refresh` | Ignore all caches — re-fetch everything from the API |
| `--refresh-tasks` | Re-fetch individual task details only (keep structure caches) |

```bash
# First run — fetches everything and populates all caches
ASANA_TOKEN=xxx node extract.js --workspace 123456789

# Subsequent runs — fully offline, no token needed
node extract.js --workspace 123456789

# Force re-fetch everything
ASANA_TOKEN=xxx node extract.js --refresh

# Re-fetch only task content (keep project/section/task-list caches)
ASANA_TOKEN=xxx node extract.js --refresh-tasks
```

Find GIDs in any Asana URL: `https://app.asana.com/0/{workspace_gid}/{project_gid}/...`

## What each `.md` file contains

```yaml
---
title: "Task name"
asana_gid: "1234567890"
project: "My Project"
section: "In Progress"
completed: false
due: 2024-06-01
assignee: "Jane Smith"
created: 2024-01-15T10:00:00.000Z
modified: 2024-05-20T14:30:00.000Z
tags: ["urgent", "backend"]
custom_fields:
  Priority: "High"
  Story points: "5"
---

# Task name

Task description / notes here…

## Subtasks
- [ ] Subtask one
- [x] Subtask two (done)

## Attachments
- [design.png](https://…)

## Comments
> **Jane Smith** _(2024-05-20)_
> Reviewed and approved.
```

## What each `.json` file contains

The raw Asana task object — useful for scripting, re-importing, or building custom views.

## Notes

- Filenames are sanitised (removes `:`, `/`, `\`, `<>`, `"`, `?`, `*`)
- Completed tasks are included (front-matter `completed: true`)
- Sections with no tasks are skipped
- Rate limits are respected (50 ms pause between tasks + auto-retry on 429)
