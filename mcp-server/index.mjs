#!/usr/bin/env node

/**
 * Overleaf MCP Helper — MCP Server v1.1.0
 *
 * Connects to the Overleaf MCP Helper VSCode extension's local HTTP server,
 * which provides access to vscode.workspace.fs (including Overleaf
 * and other virtual file systems).
 *
 * Tools:
 *   - list_projects     List all open workspaces
 *   - list_files         List all files (recursive)
 *   - read_file          Read a single file
 *   - read_multiple_files Read multiple files at once
 *   - edit_file          Safe substring replacement (must match exactly once)
 *   - create_file        Create new file (rejects if exists)
 *   - delete_file        Delete a file (rejects directories)
 *   - rename_file        Rename or move a file
 *   - search_in_project  Regex search across all text files
 *   - get_compile_log    Parse LaTeX compile log for errors/warnings
 *   - compile            Trigger a LaTeX compile and wait for output.pdf
 *   - get_compiled_pdf   Download the compiled PDF to a local temp file
 *   - tree               Directory tree view
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import http from "http";
import fs from "fs";
import os from "os";
import path from "path";

// ============================================================
// Configuration (environment variables)
// ============================================================

const BASE_PORT = parseInt(process.env.VFS_BRIDGE_PORT || "23119", 10);
const MAX_SCAN = 10;
const REQUEST_TIMEOUT = parseInt(process.env.VFS_BRIDGE_TIMEOUT || "10000", 10);
const WRITE_TIMEOUT = parseInt(process.env.VFS_BRIDGE_WRITE_TIMEOUT || "15000", 10);
const MAX_RETRIES = parseInt(process.env.VFS_BRIDGE_RETRIES || "2", 10);
const RETRY_DELAY = 1000; // ms

// ============================================================
// HTTP client — auto-discovers the right VFS Bridge instance
// ============================================================

let discoveredPort = null;

function httpGet(url, timeout = REQUEST_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf-8");
        resolve({ status: res.statusCode, body });
      });
    });
    req.on("error", reject);
    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error(`Request timeout after ${timeout}ms`));
    });
  });
}

function httpGetBinary(url, timeout = REQUEST_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks) });
      });
    });
    req.on("error", reject);
    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error(`Request timeout after ${timeout}ms`));
    });
  });
}

function httpPost(url, data, timeout = WRITE_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const req = http.request(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve({ status: res.statusCode, body: text });
      });
    });
    req.on("error", reject);
    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error(`Request timeout after ${timeout}ms`));
    });
    req.write(body);
    req.end();
  });
}

async function discoverBridgePort() {
  if (discoveredPort) return discoveredPort;

  const instances = [];
  const checks = [];
  for (let i = 0; i < MAX_SCAN; i++) {
    const port = BASE_PORT + i;
    checks.push(
      httpGet(`http://127.0.0.1:${port}/health`, 3000)
        .then(({ status, body }) => {
          if (status === 200) {
            try { instances.push({ port, ...JSON.parse(body) }); } catch {}
          }
        })
        .catch(() => {})
    );
  }
  await Promise.all(checks);

  if (instances.length === 0) {
    throw new Error(
      "No Overleaf MCP Helper extension instance found. " +
      "Make sure the extension is installed and a workspace is open in VSCode/CodeBuddy."
    );
  }

  // Prefer overleaf-workshop scheme
  const overleaf = instances.find((i) => i.scheme === "overleaf-workshop");
  const chosen = overleaf || instances[0];
  discoveredPort = chosen.port;
  return chosen.port;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err) {
  return (
    err.code === "ECONNREFUSED" ||
    err.code === "ECONNRESET" ||
    err.message?.includes("timeout")
  );
}

async function bridgeGet(path) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const port = await discoverBridgePort();
      const { status, body } = await httpGet(`http://127.0.0.1:${port}${path}`);
      if (status >= 400) throw new Error(`HTTP ${status}: ${body}`);
      return body;
    } catch (err) {
      lastErr = err;
      if (isRetryableError(err) && attempt < MAX_RETRIES) {
        discoveredPort = null; // invalidate cache
        await sleep(RETRY_DELAY);
        continue;
      }
      break;
    }
  }
  discoveredPort = null; // ensure cache is cleared on final failure
  throw lastErr;
}

async function bridgePost(path, data, timeoutMs) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const port = await discoverBridgePort();
      const { status, body } = await httpPost(`http://127.0.0.1:${port}${path}`, data, timeoutMs);
      if (status >= 400) throw new Error(`HTTP ${status}: ${body}`);
      return body;
    } catch (err) {
      lastErr = err;
      if (isRetryableError(err) && attempt < MAX_RETRIES) {
        discoveredPort = null;
        await sleep(RETRY_DELAY);
        continue;
      }
      break;
    }
  }
  discoveredPort = null;
  throw lastErr;
}

async function bridgeGetBinary(path, timeoutMs) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const port = await discoverBridgePort();
      const { status, body } = await httpGetBinary(`http://127.0.0.1:${port}${path}`, timeoutMs);
      if (status >= 400) throw new Error(`HTTP ${status}: ${body.toString("utf-8")}`);
      return body;
    } catch (err) {
      lastErr = err;
      if (isRetryableError(err) && attempt < MAX_RETRIES) {
        discoveredPort = null;
        await sleep(RETRY_DELAY);
        continue;
      }
      break;
    }
  }
  discoveredPort = null;
  throw lastErr;
}

// ============================================================
// Recursive directory listing
// ============================================================

async function listAllFiles(basePath = "/") {
  const raw = await bridgeGet(`/ws/ls?path=${encodeURIComponent(basePath)}`);
  const entries = JSON.parse(raw);
  const results = [];

  for (const entry of entries) {
    const entryPath = basePath === "/" ? `/${entry.name}` : `${basePath}/${entry.name}`;
    if (entry.type === "directory") {
      const subFiles = await listAllFiles(entryPath);
      results.push(...subFiles);
    } else {
      results.push({ path: entryPath, type: entry.type });
    }
  }
  return results;
}

// ============================================================
// MCP Server
// ============================================================

const server = new McpServer({
  name: "overleaf-mcp-helper",
  version: "1.1.0",
});

// --- Tool: list_projects ---
server.tool(
  "list_projects",
  "List all open workspaces (Overleaf projects) in the current CodeBuddy windows",
  {},
  async () => {
    try {
      discoveredPort = null;
      const instances = [];
      const checks = [];
      for (let i = 0; i < MAX_SCAN; i++) {
        const port = BASE_PORT + i;
        checks.push(
          httpGet(`http://127.0.0.1:${port}/health`, 3000)
            .then(({ status, body }) => {
              if (status === 200) {
                try { instances.push(JSON.parse(body)); } catch {}
              }
            })
            .catch(() => {})
        );
      }
      await Promise.all(checks);
      return {
        content: [{ type: "text", text: JSON.stringify(instances, null, 2) }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: list_files ---
server.tool(
  "list_files",
  "List all files in the current Overleaf project (recursive)",
  {},
  async () => {
    try {
      const files = await listAllFiles("/");
      const formatted = files.map((f) => `[${f.type}] ${f.path}`).join("\n");
      return {
        content: [{ type: "text", text: formatted || "(empty project)" }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: read_file ---
server.tool(
  "read_file",
  "Read a text file from the Overleaf project by its relative path (e.g. /usenix.tex, /tex/intro.tex)",
  {
    file_path: z.string().describe("Relative file path, e.g. /usenix.tex or /tex/intro.tex"),
  },
  async ({ file_path }) => {
    try {
      const content = await bridgeGet(`/ws/read?path=${encodeURIComponent(file_path)}`);
      return {
        content: [{ type: "text", text: content }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error reading "${file_path}": ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: read_multiple_files ---
server.tool(
  "read_multiple_files",
  "Read multiple text files from the Overleaf project at once",
  {
    file_paths: z.array(z.string()).describe("Array of relative file paths to read"),
  },
  async ({ file_paths }) => {
    const results = await Promise.all(
      file_paths.map(async (fp) => {
        try {
          const content = await bridgeGet(`/ws/read?path=${encodeURIComponent(fp)}`);
          return `===== ${fp} =====\n${content}`;
        } catch (err) {
          return `===== ${fp} =====\n[ERROR] ${err.message}`;
        }
      })
    );
    return {
      content: [{ type: "text", text: results.join("\n\n") }],
    };
  }
);

// --- Tool: edit_file ---
server.tool(
  "edit_file",
  "Edit a text file in the Overleaf project by replacing an exact substring with new content. " +
  "The old_str must match exactly ONE location in the file (including whitespace and indentation). " +
  "If old_str is not found or matches multiple locations, the edit is rejected (file unchanged). " +
  "Use read_file first to see the current content, then provide the exact old_str to replace.",
  {
    file_path: z.string().describe("Relative file path, e.g. /tex/intro.tex"),
    old_str: z.string().describe("The exact existing text to find and replace (must be unique in the file)"),
    new_str: z.string().describe("The new text to replace old_str with"),
  },
  async ({ file_path, old_str, new_str }) => {
    try {
      const current = await bridgeGet(`/ws/read?path=${encodeURIComponent(file_path)}`);

      const idx = current.indexOf(old_str);
      if (idx === -1) {
        return {
          content: [{ type: "text", text: `Edit rejected: old_str not found in "${file_path}". File unchanged.` }],
          isError: true,
        };
      }
      const secondIdx = current.indexOf(old_str, idx + 1);
      if (secondIdx !== -1) {
        return {
          content: [{
            type: "text",
            text: `Edit rejected: old_str matches multiple locations in "${file_path}" (at positions ${idx} and ${secondIdx}). ` +
                  `Provide more surrounding context to make old_str unique. File unchanged.`,
          }],
          isError: true,
        };
      }

      const updated = current.substring(0, idx) + new_str + current.substring(idx + old_str.length);
      await bridgePost("/ws/write", { path: file_path, content: updated });
      return {
        content: [{
          type: "text",
          text: `Successfully edited "${file_path}" — replaced ${old_str.length} chars at position ${idx} with ${new_str.length} chars.`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error editing "${file_path}": ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: create_file ---
server.tool(
  "create_file",
  "Create a new text file in the Overleaf project. " +
  "This will ONLY create a file if it does NOT already exist. " +
  "If the file already exists, the operation is rejected to prevent accidental overwrites. " +
  "Use edit_file to modify existing files.",
  {
    file_path: z.string().describe("Relative file path for the new file, e.g. /tex/conclusion.tex"),
    content: z.string().describe("Content for the new file"),
  },
  async ({ file_path, content }) => {
    try {
      let exists = false;
      try {
        await bridgeGet(`/ws/read?path=${encodeURIComponent(file_path)}`);
        exists = true;
      } catch {
        // File doesn't exist — good
      }

      if (exists) {
        return {
          content: [{
            type: "text",
            text: `Create rejected: "${file_path}" already exists. Use edit_file to modify existing files. File unchanged.`,
          }],
          isError: true,
        };
      }

      await bridgePost("/ws/write", { path: file_path, content });
      return {
        content: [{ type: "text", text: `Successfully created "${file_path}" (${content.length} chars)` }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error creating "${file_path}": ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: delete_file ---
server.tool(
  "delete_file",
  "Delete a file from the Overleaf project. " +
  "Only files can be deleted (not directories) for safety. " +
  "The file must exist, otherwise the operation is rejected.",
  {
    file_path: z.string().describe("Relative file path to delete, e.g. /tex/old-draft.tex"),
  },
  async ({ file_path }) => {
    try {
      // 1. Verify the file exists and is a file (not directory)
      const statRaw = await bridgeGet(`/ws/stat?path=${encodeURIComponent(file_path)}`);
      const stat = JSON.parse(statRaw);

      if (stat.type === "directory") {
        return {
          content: [{
            type: "text",
            text: `Delete rejected: "${file_path}" is a directory. Only files can be deleted for safety.`,
          }],
          isError: true,
        };
      }

      // 2. Perform deletion
      await bridgePost("/ws/delete", { path: file_path });
      return {
        content: [{ type: "text", text: `Successfully deleted "${file_path}".` }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error deleting "${file_path}": ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: rename_file ---
server.tool(
  "rename_file",
  "Rename or move a file within the Overleaf project. " +
  "The source file must exist and the destination must NOT exist (no overwriting).",
  {
    old_path: z.string().describe("Current relative file path, e.g. /tex/draft.tex"),
    new_path: z.string().describe("New relative file path, e.g. /tex/final.tex"),
  },
  async ({ old_path, new_path }) => {
    try {
      // 1. Verify source exists
      try {
        await bridgeGet(`/ws/stat?path=${encodeURIComponent(old_path)}`);
      } catch {
        return {
          content: [{
            type: "text",
            text: `Rename rejected: source "${old_path}" does not exist.`,
          }],
          isError: true,
        };
      }

      // 2. Verify destination does NOT exist
      try {
        await bridgeGet(`/ws/stat?path=${encodeURIComponent(new_path)}`);
        return {
          content: [{
            type: "text",
            text: `Rename rejected: destination "${new_path}" already exists. Choose a different name.`,
          }],
          isError: true,
        };
      } catch {
        // Destination doesn't exist — good
      }

      // 3. Perform rename
      await bridgePost("/ws/rename", { oldPath: old_path, newPath: new_path });
      return {
        content: [{
          type: "text",
          text: `Successfully renamed "${old_path}" → "${new_path}".`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error renaming "${old_path}": ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: search_in_project ---
server.tool(
  "search_in_project",
  "Search for a text pattern across all text files in the Overleaf project",
  {
    pattern: z.string().describe("Search pattern (regex supported)"),
    file_extensions: z.array(z.string()).optional().describe("Filter by extensions, e.g. ['.tex', '.bib']"),
  },
  async ({ pattern, file_extensions }) => {
    try {
      const allFiles = await listAllFiles("/");
      const textExts = [".tex", ".bib", ".bst", ".txt", ".sty", ".cls", ".bck", ".log"];
      const targetFiles = allFiles.filter((f) => {
        if (f.type !== "file") return false;
        const exts = file_extensions && file_extensions.length > 0 ? file_extensions : textExts;
        return exts.some((ext) => f.path.endsWith(ext));
      });

      const regex = new RegExp(pattern, "gi");
      const matches = [];

      for (const file of targetFiles) {
        try {
          const content = await bridgeGet(`/ws/read?path=${encodeURIComponent(file.path)}`);
          const lines = content.split("\n");
          lines.forEach((line, idx) => {
            if (regex.test(line)) {
              matches.push({ file: file.path, line: idx + 1, text: line.trim() });
            }
            regex.lastIndex = 0;
          });
        } catch {
          // Skip unreadable files
        }
      }

      if (matches.length === 0) {
        return { content: [{ type: "text", text: `No matches found for "${pattern}"` }] };
      }
      const formatted = matches.map((m) => `${m.file}:${m.line}: ${m.text}`).join("\n");
      return {
        content: [{ type: "text", text: `Found ${matches.length} match(es):\n${formatted}` }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// --- Tool: get_compile_log ---
server.tool(
  "get_compile_log",
  "Read and parse the LaTeX compile log from the Overleaf project. " +
  "Extracts errors, warnings, and bad boxes from the .log file. " +
  "If no log_path is provided, it will search for .log files in the project root.",
  {
    log_path: z.string().optional().describe("Path to the .log file (e.g. /output.log). If omitted, auto-detects."),
  },
  async ({ log_path }) => {
    try {
      let logContent;
      let resolvedPath = log_path;

      if (!resolvedPath) {
        // Auto-detect: look for .log files in project root
        const files = await listAllFiles("/");
        const logFiles = files.filter((f) => f.path.endsWith(".log"));
        if (logFiles.length === 0) {
          return {
            content: [{
              type: "text",
              text: "No .log file found in the project. Compile the project in Overleaf first, then try again.",
            }],
          };
        }
        // Prefer output.log or main.log
        const preferred = logFiles.find((f) =>
          f.path === "/output.log" || f.path === "/main.log"
        );
        resolvedPath = preferred ? preferred.path : logFiles[0].path;
      }

      logContent = await bridgeGet(`/ws/read?path=${encodeURIComponent(resolvedPath)}`);

      // Parse LaTeX log
      const lines = logContent.split("\n");
      const errors = [];
      const warnings = [];
      const badBoxes = [];

      const errorPattern = /^!\s+(.+)/;
      const warningPattern = /LaTeX Warning:\s*(.+)/i;
      const badBoxPattern = /(Overfull|Underfull)\s+\\[hv]box\s+(.+)/i;
      const lineRefPattern = /l\.(\d+)/;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        // Errors
        const errMatch = line.match(errorPattern);
        if (errMatch) {
          let errorMsg = errMatch[1];
          // Look ahead for line number
          let lineNum = null;
          for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
            const refMatch = lines[j].match(lineRefPattern);
            if (refMatch) {
              lineNum = parseInt(refMatch[1], 10);
              break;
            }
          }
          errors.push({
            message: errorMsg,
            line: lineNum,
            logLine: i + 1,
          });
        }

        // Warnings
        const warnMatch = line.match(warningPattern);
        if (warnMatch) {
          warnings.push({
            message: warnMatch[1].trim(),
            logLine: i + 1,
          });
        }

        // Bad boxes
        const boxMatch = line.match(badBoxPattern);
        if (boxMatch) {
          badBoxes.push({
            type: boxMatch[1],
            detail: boxMatch[2].trim(),
            logLine: i + 1,
          });
        }
      }

      // Format output
      const sections = [];
      sections.push(`📄 Log file: ${resolvedPath} (${lines.length} lines)`);

      if (errors.length > 0) {
        sections.push(`\n❌ ERRORS (${errors.length}):`);
        errors.forEach((e) => {
          const loc = e.line ? ` (source line ${e.line})` : "";
          sections.push(`  • ${e.message}${loc}`);
        });
      }

      if (warnings.length > 0) {
        sections.push(`\n⚠️  WARNINGS (${warnings.length}):`);
        warnings.forEach((w) => {
          sections.push(`  • ${w.message}`);
        });
      }

      if (badBoxes.length > 0) {
        sections.push(`\n📏 BAD BOXES (${badBoxes.length}):`);
        badBoxes.forEach((b) => {
          sections.push(`  • ${b.type} — ${b.detail}`);
        });
      }

      if (errors.length === 0 && warnings.length === 0 && badBoxes.length === 0) {
        sections.push("\n✅ No errors, warnings, or bad boxes found. Compilation looks clean!");
      }

      return {
        content: [{ type: "text", text: sections.join("\n") }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error reading compile log: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tool: compile ---
server.tool(
  "compile",
  "Trigger a LaTeX compile of the currently open Overleaf project via the Overleaf Workshop extension. " +
  "Blocks until <outputFolder>/output.pdf is written (or the timeout elapses) and returns " +
  "{ success, durationMs, pdfPath, logPath, outputFolder }. After this returns, use get_compile_log " +
  "to inspect errors/warnings and get_compiled_pdf to retrieve the PDF bytes locally.",
  {
    timeout: z
      .number()
      .optional()
      .describe("Max wait in milliseconds before giving up (default 60000). Self-hosted compiles can be slow on first run."),
  },
  async ({ timeout }) => {
    try {
      const timeoutMs = typeof timeout === "number" ? timeout : 60000;
      // Give the HTTP client a bit of headroom past the compile timeout so
      // the bridge has time to finalize its response.
      const httpTimeout = timeoutMs + 5000;
      const raw = await bridgePost("/ws/compile", { timeout: timeoutMs }, httpTimeout);
      const resp = JSON.parse(raw);
      return {
        content: [{ type: "text", text: JSON.stringify(resp, null, 2) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error compiling: ${err.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tool: get_compiled_pdf ---
server.tool(
  "get_compiled_pdf",
  "Download the compiled PDF from the Overleaf project (default /.output/output.pdf) and save it " +
  "to a local temp file. Returns { path, size, source } where `path` is a local filesystem path " +
  "that can be passed to the Read tool. Run `compile` first if the PDF is missing or stale.",
  {
    pdf_path: z
      .string()
      .optional()
      .describe("Relative path of the PDF inside the Overleaf project (default: /.output/output.pdf)"),
  },
  async ({ pdf_path }) => {
    const relPath = pdf_path || "/.output/output.pdf";
    try {
      // PDFs can be several MB; allow more time than the default GET timeout.
      const bytes = await bridgeGetBinary(
        `/ws/read_binary?path=${encodeURIComponent(relPath)}`,
        30000
      );
      const baseName = path.basename(relPath) || "output.pdf";
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "overleaf-pdf-"));
      const localPath = path.join(tempDir, baseName);
      fs.writeFileSync(localPath, bytes);
      return {
        content: [{
          type: "text",
          text: JSON.stringify(
            { path: localPath, size: bytes.byteLength, source: relPath },
            null,
            2
          ),
        }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Error reading PDF "${relPath}": ${err.message}` }],
        isError: true,
      };
    }
  }
);

// --- Tool: tree ---
server.tool(
  "tree",
  "Get a tree view of the project directory structure",
  {
    depth: z.number().optional().describe("Max depth (default 3)"),
  },
  async ({ depth }) => {
    try {
      const d = depth || 3;
      const raw = await bridgeGet(`/ws/tree?depth=${d}`);
      const tree = JSON.parse(raw);

      function format(entries, indent = "") {
        let out = "";
        for (const e of entries) {
          const icon = e.type === "directory" ? "📁" : "📄";
          out += `${indent}${icon} ${e.name}\n`;
          if (e.children) {
            out += format(e.children, indent + "  ");
          }
        }
        return out;
      }

      return {
        content: [{ type: "text", text: format(tree) }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
    }
  }
);

// ============================================================
// Start
// ============================================================

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
