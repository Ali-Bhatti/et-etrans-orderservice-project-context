# et-etrans-orderservice-project-context

Shared architectural context for the **OrderService** async processing modernisation project — plus an MCP server that exposes it to AI coding assistants (Claude, Cursor, etc.).

---

## What's in this repo

| Path | Purpose |
|------|---------|
| `PROJECT_MASTER_CONTEXT.md` | The canonical source of truth — architecture decisions, ADRs, roadmap, status |
| `mcp-server/` | Node.js MCP server that lets AI assistants read and update the context file |

---

## MCP Server — Quick Setup (per developer)

### Prerequisites
- Node.js 18+
- Git

### 1 — Clone the repo

```bash
git clone <your-org>/et-etrans-orderservice-project-context.git
cd et-etrans-orderservice-project-context/mcp-server
npm install
```

### 2 — Register the MCP server in your AI tool

#### Claude Desktop / Cowork

Open `%APPDATA%\Claude\claude_desktop_config.json` and add:

```json
{
  "mcpServers": {
    "orderservice-context": {
      "command": "node",
      "args": ["~/et-etrans-orderservice-project-context/mcp-server/index.js"]
    }
  }
}
```

Restart Claude. The tools will appear automatically.

#### Cursor

Open **Settings → MCP** and add a new server:

```json
{
  "name": "orderservice-context",
  "command": "node",
  "args": ["~/et-etrans-orderservice-project-context/mcp-server/index.js"]
}
```

#### VS Code (Copilot / Cline / Continue)

Add to `.vscode/mcp.json` in any workspace:

```json
{
  "servers": {
    "orderservice-context": {
      "type": "stdio",
      "command": "node",
      "args": ["~/et-etrans-orderservice-project-context/mcp-server/index.js"]
    }
  }
}
```

---

## Available MCP Tools

| Tool | What it does |
|------|-------------|
| `get_status` | Returns the header + Executive Summary + Current Status — best first call in any new chat |
| `get_full_context` | Returns the entire `PROJECT_MASTER_CONTEXT.md` |
| `list_sections` | Lists all `##` sections with their numbers |
| `get_section` | Returns a single section by partial title match |
| `search_context` | Full-text search with surrounding context lines |
| `update_section` | Replaces a section body and saves the file |

---

## Keeping the context up to date

1. Pull latest before starting a session: `git pull`
2. When an ADR is closed, a phase completes, or a decision changes — use `update_section` via your AI tool or edit `PROJECT_MASTER_CONTEXT.md` directly.
3. Commit and push: `git add PROJECT_MASTER_CONTEXT.md && git commit -m "docs: update status after OS-105" && git push`
4. All teammates pick up the change on their next `git pull`.

---

## Recommended prompt to start a new session

Paste this at the start of any new AI chat about OrderService:

```
Use the orderservice-context MCP tool `get_status` to load the current project status, then answer my question.
```

Or for deep work:

```
Use `get_full_context` from the orderservice-context MCP to load the full architecture document before we begin.
```
