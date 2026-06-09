import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Resolve the context file relative to this server file
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTEXT_FILE = path.resolve(__dirname, "..", "PROJECT_MASTER_CONTEXT.md");

function readContext() {
  if (!fs.existsSync(CONTEXT_FILE)) {
    throw new Error(`Context file not found: ${CONTEXT_FILE}`);
  }
  return fs.readFileSync(CONTEXT_FILE, "utf-8");
}

/** Parse top-level ## sections from the markdown */
function parseSections(content) {
  const sections = [];
  const lines = content.split("\n");
  let current = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^## (.+)/);
    if (match) {
      if (current) {
        current.end = i - 1;
        current.body = lines.slice(current.start, i).join("\n").trim();
        sections.push(current);
      }
      current = { title: match[1].trim(), start: i, end: null, body: null };
    }
  }
  if (current) {
    current.end = lines.length - 1;
    current.body = lines.slice(current.start).join("\n").trim();
    sections.push(current);
  }
  return sections;
}

// ─── Server ───────────────────────────────────────────────────────────────────

const server = new McpServer({
  name: "et-orderservice-context",
  version: "1.0.0",
});

// ── Tool: get_full_context ────────────────────────────────────────────────────
server.tool(
  "get_full_context",
  "Returns the complete PROJECT_MASTER_CONTEXT.md. Use this when starting a new chat about OrderService or when you need full architectural context.",
  {},
  async () => {
    const content = readContext();
    return {
      content: [{ type: "text", text: content }],
    };
  }
);

// ── Tool: list_sections ───────────────────────────────────────────────────────
server.tool(
  "list_sections",
  "Lists all top-level sections (## headings) in the project context with their index numbers. Use before calling get_section so you know which number to request.",
  {},
  async () => {
    const content = readContext();
    const sections = parseSections(content);
    const list = sections
      .map((s, i) => `[${i + 1}] ${s.title}`)
      .join("\n");
    return {
      content: [{ type: "text", text: list }],
    };
  }
);

// ── Tool: get_section ─────────────────────────────────────────────────────────
server.tool(
  "get_section",
  "Returns a single named section from the project context. Use list_sections first to see available section titles.",
  {
    title: z
      .string()
      .describe(
        'Section title to retrieve (partial match OK, e.g. "Executive Summary", "ADR", "Roadmap")'
      ),
  },
  async ({ title }) => {
    const content = readContext();
    const sections = parseSections(content);
    const query = title.toLowerCase();
    const match = sections.find((s) => s.title.toLowerCase().includes(query));
    if (!match) {
      const available = sections.map((s) => `• ${s.title}`).join("\n");
      return {
        content: [
          {
            type: "text",
            text: `Section not found: "${title}"\n\nAvailable sections:\n${available}`,
          },
        ],
      };
    }
    return {
      content: [{ type: "text", text: match.body }],
    };
  }
);

// ── Tool: search_context ──────────────────────────────────────────────────────
server.tool(
  "search_context",
  "Full-text search over the project context. Returns matching lines with surrounding context. Useful for finding specific ADRs, ticket IDs, decisions, or keywords.",
  {
    query: z.string().describe("Search term or pattern (case-insensitive)"),
    context_lines: z
      .number()
      .int()
      .min(0)
      .max(20)
      .default(3)
      .describe("Number of lines to include before and after each match (default 3)"),
  },
  async ({ query, context_lines }) => {
    const content = readContext();
    const lines = content.split("\n");
    const pattern = new RegExp(query, "gi");
    const results = [];
    const seen = new Set();

    lines.forEach((line, i) => {
      if (pattern.test(line)) {
        const start = Math.max(0, i - context_lines);
        const end = Math.min(lines.length - 1, i + context_lines);
        for (let j = start; j <= end; j++) seen.add(j);
      }
    });

    if (seen.size === 0) {
      return {
        content: [{ type: "text", text: `No matches found for: "${query}"` }],
      };
    }

    // Group consecutive lines with separators
    const sortedLines = [...seen].sort((a, b) => a - b);
    let prev = -2;
    for (const idx of sortedLines) {
      if (idx > prev + 1) results.push("---");
      const lineNum = String(idx + 1).padStart(4, " ");
      results.push(`${lineNum}: ${lines[idx]}`);
      prev = idx;
    }

    return {
      content: [
        {
          type: "text",
          text: `Search results for "${query}" (${seen.size} lines):\n\n${results.join("\n")}`,
        },
      ],
    };
  }
);

// ── Tool: update_section ──────────────────────────────────────────────────────
server.tool(
  "update_section",
  "Replaces the content of a named section in PROJECT_MASTER_CONTEXT.md. The section heading line is preserved; only the body below it is replaced. Always show the user the new content before calling this.",
  {
    title: z
      .string()
      .describe("Exact or partial section title to update (must match exactly one section)"),
    new_body: z
      .string()
      .describe(
        "New markdown content to replace the section body (do NOT include the ## heading line — it is preserved automatically)"
      ),
  },
  async ({ title, new_body }) => {
    const content = readContext();
    const sections = parseSections(content);
    const query = title.toLowerCase();
    const matches = sections.filter((s) =>
      s.title.toLowerCase().includes(query)
    );

    if (matches.length === 0) {
      const available = sections.map((s) => `• ${s.title}`).join("\n");
      return {
        content: [
          {
            type: "text",
            text: `Section not found: "${title}"\n\nAvailable sections:\n${available}`,
          },
        ],
      };
    }
    if (matches.length > 1) {
      return {
        content: [
          {
            type: "text",
            text: `Ambiguous title — matched ${matches.length} sections:\n${matches.map((s) => `• ${s.title}`).join("\n")}\n\nPlease be more specific.`,
          },
        ],
      };
    }

    const target = matches[0];
    const lines = content.split("\n");
    // Keep the heading line, replace everything below it until next ## or EOF
    const headingLine = lines[target.start];
    const before = lines.slice(0, target.start).join("\n");
    const after =
      target.end < lines.length - 1
        ? "\n" + lines.slice(target.end + 1).join("\n")
        : "";

    const updated = `${before ? before + "\n" : ""}${headingLine}\n\n${new_body.trim()}${after}`;
    fs.writeFileSync(CONTEXT_FILE, updated, "utf-8");

    return {
      content: [
        {
          type: "text",
          text: `Section "${target.title}" updated successfully. Remember to git commit and push so teammates see the change.`,
        },
      ],
    };
  }
);

// ── Tool: get_status ──────────────────────────────────────────────────────────
server.tool(
  "get_status",
  "Returns the header metadata block and Section 1 (Executive Summary) + Section 16 (Current Implementation Status). Quick way to get the project pulse without loading the full document.",
  {},
  async () => {
    const content = readContext();
    const sections = parseSections(content);

    // Extract front-matter (everything before the first ##)
    const firstSectionStart = sections[0]?.start ?? 0;
    const lines = content.split("\n");
    const frontMatter = lines.slice(0, firstSectionStart).join("\n").trim();

    const exec = sections.find((s) =>
      s.title.toLowerCase().includes("executive summary")
    );
    const status = sections.find((s) =>
      s.title.toLowerCase().includes("current implementation status")
    );

    const parts = [frontMatter];
    if (exec) parts.push(exec.body);
    if (status) parts.push(status.body);

    return {
      content: [{ type: "text", text: parts.join("\n\n---\n\n") }],
    };
  }
);

// ─── Start ────────────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
