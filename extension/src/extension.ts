import * as vscode from 'vscode';
import * as http from 'http';

let server: http.Server | undefined;
let outputChannel: vscode.OutputChannel;
let inCompile = false;

export function activate(context: vscode.ExtensionContext) {
  outputChannel = vscode.window.createOutputChannel('Overleaf MCP Helper');
  outputChannel.appendLine('Overleaf MCP Helper extension activated');

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('overleafMcpHelper.start', () => startServer(context)),
    vscode.commands.registerCommand('overleafMcpHelper.stop', stopServer)
  );

  // Auto-start if configured
  const config = vscode.workspace.getConfiguration('overleafMcpHelper');
  if (config.get<boolean>('autoStart', true)) {
    startServer(context);
  }
}

export function deactivate() {
  stopServer();
}

// ============================================================
// Helpers
// ============================================================

/** Get the workspace root folder (first one) */
function getWsRoot(): vscode.WorkspaceFolder {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error('No workspace folder open');
  }
  return folders[0];
}

/** Resolve a relative path to an absolute URI within the workspace */
function resolveWsPath(relPath: string): vscode.Uri {
  const root = getWsRoot();
  const cleanPath = relPath.replace(/^\/+/, '');
  if (!cleanPath) {
    return root.uri;
  }
  return vscode.Uri.joinPath(root.uri, cleanPath);
}

function jsonResponse(res: http.ServerResponse, status: number, data: any) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data, null, 2) + '\n');
}

function textResponse(res: http.ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

// ============================================================
// HTTP Server
// ============================================================

async function startServer(context: vscode.ExtensionContext) {
  if (server) {
    outputChannel.appendLine('Server already running');
    return;
  }

  const config = vscode.workspace.getConfiguration('overleafMcpHelper');
  const basePort = config.get<number>('port', 23119);
  const maxRetries = 10;

  const wsName = vscode.workspace.workspaceFolders?.[0]?.name || 'unknown';
  const wsScheme = vscode.workspace.workspaceFolders?.[0]?.uri.scheme || 'file';

  const httpServer = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const actualPort = (httpServer.address() as any)?.port || basePort;
      const url = new URL(req.url || '/', `http://localhost:${actualPort}`);
      const pathname = url.pathname;

      // ---- Health & Info ----

      if (pathname === '/health') {
        jsonResponse(res, 200, {
          status: 'ok',
          version: '1.1.0',
          workspace: wsName,
          scheme: wsScheme,
          port: actualPort,
        });
      }
      else if (pathname === '/workspaces') {
        const folders = vscode.workspace.workspaceFolders || [];
        jsonResponse(res, 200, folders.map(f => ({
          name: f.name,
          uri: f.uri.toString(),
          scheme: f.uri.scheme,
          index: f.index,
        })));
      }

      // ---- Directory listing ----
      // GET /ws/ls?path=<relative-path>
      else if (pathname === '/ws/ls') {
        const relPath = url.searchParams.get('path') || '/';
        const uri = resolveWsPath(relPath);
        outputChannel.appendLine(`ls: ${relPath} -> ${uri.toString()}`);
        const entries = await vscode.workspace.fs.readDirectory(uri);
        jsonResponse(res, 200, entries.map(([name, type]) => ({
          name,
          type: type === vscode.FileType.File ? 'file'
              : type === vscode.FileType.Directory ? 'directory'
              : type === vscode.FileType.SymbolicLink ? 'symlink'
              : 'unknown',
        })));
      }

      // ---- Read file ----
      // GET /ws/read?path=<relative-path>
      else if (pathname === '/ws/read') {
        const relPath = url.searchParams.get('path') || '';
        if (!relPath) { jsonResponse(res, 400, { error: 'Missing path parameter' }); return; }
        const uri = resolveWsPath(relPath);
        outputChannel.appendLine(`read: ${relPath} -> ${uri.toString()}`);

        let text: string | undefined;
        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          text = doc.getText();
          outputChannel.appendLine(`  openTextDocument OK, ${text.length} chars`);
        } catch (err: any) {
          outputChannel.appendLine(`  openTextDocument failed: ${err.message}, trying fs.readFile`);
        }

        if (text === undefined) {
          const data = await vscode.workspace.fs.readFile(uri);
          text = new TextDecoder().decode(data);
          outputChannel.appendLine(`  fs.readFile OK, ${text.length} chars`);
        }

        textResponse(res, text);
      }

      // ---- Read file (binary) ----
      // GET /ws/read_binary?path=<relative-path>
      // Returns raw bytes with Content-Type application/octet-stream.
      // Used for binary assets such as the compiled output.pdf.
      else if (pathname === '/ws/read_binary') {
        const relPath = url.searchParams.get('path') || '';
        if (!relPath) { jsonResponse(res, 400, { error: 'Missing path parameter' }); return; }
        const uri = resolveWsPath(relPath);
        outputChannel.appendLine(`read_binary: ${relPath} -> ${uri.toString()}`);
        const data = await vscode.workspace.fs.readFile(uri);
        outputChannel.appendLine(`  read_binary OK, ${data.byteLength} bytes`);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(data.byteLength),
        });
        res.end(Buffer.from(data));
      }

      // ---- Stat file ----
      // GET /ws/stat?path=<relative-path>
      else if (pathname === '/ws/stat') {
        const relPath = url.searchParams.get('path') || '/';
        const uri = resolveWsPath(relPath);
        const stat = await vscode.workspace.fs.stat(uri);
        jsonResponse(res, 200, {
          type: stat.type === vscode.FileType.File ? 'file'
              : stat.type === vscode.FileType.Directory ? 'directory'
              : 'other',
          size: stat.size,
          ctime: stat.ctime,
          mtime: stat.mtime,
        });
      }

      // ---- Write file ----
      // POST /ws/write  body: { path, content }
      else if (pathname === '/ws/write' && req.method === 'POST') {
        const body = await readBody(req);
        const { path: relPath, content } = JSON.parse(body);
        if (!relPath || content === undefined) {
          jsonResponse(res, 400, { error: 'Missing path or content' });
          return;
        }
        const uri = resolveWsPath(relPath);
        outputChannel.appendLine(`write: ${relPath} -> ${uri.toString()}, ${content.length} chars`);

        try {
          const doc = await vscode.workspace.openTextDocument(uri);
          const edit = new vscode.WorkspaceEdit();
          const fullRange = new vscode.Range(
            doc.positionAt(0),
            doc.positionAt(doc.getText().length)
          );
          edit.replace(uri, fullRange, content);
          const ok = await vscode.workspace.applyEdit(edit);
          if (ok) {
            await doc.save();
            outputChannel.appendLine(`  write via WorkspaceEdit OK`);
            jsonResponse(res, 200, { success: true });
            return;
          }
        } catch (err: any) {
          outputChannel.appendLine(`  WorkspaceEdit failed: ${err.message}, trying fs.writeFile`);
        }

        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content));
        outputChannel.appendLine(`  write via fs.writeFile OK`);
        jsonResponse(res, 200, { success: true });
      }

      // ---- Delete file ----
      // POST /ws/delete  body: { path }
      else if (pathname === '/ws/delete' && req.method === 'POST') {
        const body = await readBody(req);
        const { path: relPath } = JSON.parse(body);
        if (!relPath) {
          jsonResponse(res, 400, { error: 'Missing path parameter' });
          return;
        }

        // Safety: prevent deleting root
        const cleanPath = relPath.replace(/^\/+/, '').replace(/\/+$/, '');
        if (!cleanPath) {
          jsonResponse(res, 400, { error: 'Cannot delete the workspace root' });
          return;
        }

        const uri = resolveWsPath(relPath);
        outputChannel.appendLine(`delete: ${relPath} -> ${uri.toString()}`);

        // Check it exists and is a file (not directory)
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type === vscode.FileType.Directory) {
          jsonResponse(res, 400, { error: 'Cannot delete a directory. Only files can be deleted for safety.' });
          return;
        }

        await vscode.workspace.fs.delete(uri);
        outputChannel.appendLine(`  delete OK`);
        jsonResponse(res, 200, { success: true });
      }

      // ---- Rename / Move file ----
      // POST /ws/rename  body: { oldPath, newPath }
      else if (pathname === '/ws/rename' && req.method === 'POST') {
        const body = await readBody(req);
        const { oldPath, newPath } = JSON.parse(body);
        if (!oldPath || !newPath) {
          jsonResponse(res, 400, { error: 'Missing oldPath or newPath parameter' });
          return;
        }

        const oldUri = resolveWsPath(oldPath);
        const newUri = resolveWsPath(newPath);
        outputChannel.appendLine(`rename: ${oldPath} -> ${newPath}`);

        // overwrite: false to prevent accidental overwrites
        await vscode.workspace.fs.rename(oldUri, newUri, { overwrite: false });
        outputChannel.appendLine(`  rename OK`);
        jsonResponse(res, 200, { success: true });
      }

      // ---- Find files ----
      // GET /ws/find?pattern=<glob>
      else if (pathname === '/ws/find') {
        const pattern = url.searchParams.get('pattern') || '**/*';
        const uris = await vscode.workspace.findFiles(pattern, undefined, 1000);
        const rootPath = getWsRoot().uri.path;
        jsonResponse(res, 200, uris.map(u => {
          let rel = u.path;
          if (rel.startsWith(rootPath)) {
            rel = rel.slice(rootPath.length);
            if (!rel.startsWith('/')) { rel = '/' + rel; }
          }
          return { path: rel, scheme: u.scheme };
        }));
      }

      // ---- Tree view ----
      // GET /ws/tree?depth=N
      else if (pathname === '/ws/tree') {
        const maxDepth = parseInt(url.searchParams.get('depth') || '2', 10);
        const rootUri = getWsRoot().uri;
        const tree = await buildTree(rootUri, '', maxDepth, 0);
        jsonResponse(res, 200, tree);
      }

      // ---- Compile ----
      // POST /ws/compile  body: { timeout?: number }
      // Triggers the Overleaf Workshop compile command and waits for
      // <outputFolder>/output.pdf to be written (mtime advanced past the
      // baseline captured at request time). Returns when the compile
      // completes or the timeout elapses.
      else if (pathname === '/ws/compile' && req.method === 'POST') {
        if (inCompile) {
          jsonResponse(res, 409, {
            error: 'Compile already in progress (another /ws/compile request is in flight)',
          });
          return;
        }
        inCompile = true;
        const startTime = Date.now();
        try {
          const body = await readBody(req);
          const opts = body ? JSON.parse(body) : {};
          const timeoutMs = typeof opts.timeout === 'number' ? opts.timeout : 60000;

          const owConfig = vscode.workspace.getConfiguration('overleaf-workshop');
          const outputFolder = owConfig.get<string>('compileOutputFolderName', '.output') || '.output';
          const root = getWsRoot();
          const pdfUri = vscode.Uri.joinPath(root.uri, outputFolder, 'output.pdf');
          const logUri = vscode.Uri.joinPath(root.uri, outputFolder, 'output.log');
          const outputFolderRel = `/${outputFolder}`;

          let baselineMtime = 0;
          try {
            const stat = await vscode.workspace.fs.stat(pdfUri);
            baselineMtime = stat.mtime;
          } catch { /* no prior PDF */ }

          outputChannel.appendLine(
            `compile: outputFolder=${outputFolder}, baselineMtime=${baselineMtime}, timeout=${timeoutMs}ms`
          );

          // Fire the compile command. It returns before the async chain
          // inside Overleaf Workshop finishes, so we do not await it.
          Promise.resolve(
            vscode.commands.executeCommand('overleaf-workshop.compileManager.compile')
          ).then(
            () => outputChannel.appendLine('  compile command dispatched'),
            (err: any) => outputChannel.appendLine(`  compile command dispatch error: ${err?.message}`)
          );

          // Poll for output.pdf mtime to advance past the baseline.
          const pollInterval = 500;
          const deadline = startTime + timeoutMs;
          let success = false;
          while (Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, pollInterval));
            try {
              const stat = await vscode.workspace.fs.stat(pdfUri);
              if (stat.mtime > baselineMtime) {
                success = true;
                break;
              }
            } catch { /* PDF not written yet */ }
          }

          const durationMs = Date.now() - startTime;
          let logExists = false;
          try {
            await vscode.workspace.fs.stat(logUri);
            logExists = true;
          } catch { /* no log */ }

          if (!success) {
            outputChannel.appendLine(`  compile did not produce output.pdf within ${timeoutMs}ms`);
            jsonResponse(res, 504, {
              error: 'Compile timed out or produced no output.pdf update',
              durationMs,
              timeoutMs,
              outputFolder: outputFolderRel,
              logPath: logExists ? `${outputFolderRel}/output.log` : null,
            });
            return;
          }

          outputChannel.appendLine(`  compile OK, durationMs=${durationMs}`);
          jsonResponse(res, 200, {
            success: true,
            durationMs,
            outputFolder: outputFolderRel,
            pdfPath: `${outputFolderRel}/output.pdf`,
            logPath: logExists ? `${outputFolderRel}/output.log` : null,
          });
        } catch (err: any) {
          outputChannel.appendLine(`  compile error: ${err.message}`);
          jsonResponse(res, 500, { error: err.message });
        } finally {
          inCompile = false;
        }
      }

      else {
        jsonResponse(res, 404, {
          error: 'Not found',
          endpoints: [
            'GET  /health',
            'GET  /workspaces',
            'GET  /ws/ls?path=',
            'GET  /ws/read?path=',
            'GET  /ws/read_binary?path=',
            'GET  /ws/stat?path=',
            'POST /ws/write    {path, content}',
            'POST /ws/delete   {path}',
            'POST /ws/rename   {oldPath, newPath}',
            'GET  /ws/find?pattern=',
            'GET  /ws/tree?depth=N',
            'POST /ws/compile  {timeout?}',
          ],
        });
      }
    } catch (err: any) {
      outputChannel.appendLine(`Error: ${err.message}\n${err.stack}`);
      jsonResponse(res, 500, { error: err.message });
    }
  });

  // Try ports from basePort to basePort+maxRetries
  let actualPort = basePort;
  for (let i = 0; i <= maxRetries; i++) {
    actualPort = basePort + i;
    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(actualPort, '127.0.0.1', () => {
          httpServer.removeListener('error', reject);
          resolve();
        });
      });
      server = httpServer;
      outputChannel.appendLine(`Overleaf MCP Helper v1.1.0 on http://127.0.0.1:${actualPort} (workspace: ${wsName}, scheme: ${wsScheme})`);
      vscode.window.showInformationMessage(`Overleaf MCP Helper: port ${actualPort} (${wsName})`);
      context.subscriptions.push({ dispose: stopServer });
      return;
    } catch (err: any) {
      if (err.code === 'EADDRINUSE') {
        outputChannel.appendLine(`Port ${actualPort} in use, trying next...`);
        continue;
      }
      throw err;
    }
  }

  outputChannel.appendLine(`All ports ${basePort}-${actualPort} in use.`);
  vscode.window.showErrorMessage(`Overleaf MCP Helper: All ports ${basePort}-${actualPort} in use`);
}

function stopServer() {
  if (server) {
    server.close();
    server = undefined;
    outputChannel.appendLine('Overleaf MCP Helper server stopped');
  }
}

// ============================================================
// Tree builder
// ============================================================

interface TreeEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'unknown';
  children?: TreeEntry[];
}

async function buildTree(baseUri: vscode.Uri, prefix: string, maxDepth: number, depth: number): Promise<TreeEntry[]> {
  if (depth >= maxDepth) { return []; }
  const entries = await vscode.workspace.fs.readDirectory(baseUri);
  const result: TreeEntry[] = [];
  for (const [name, type] of entries) {
    const typeStr = type === vscode.FileType.File ? 'file' as const
        : type === vscode.FileType.Directory ? 'directory' as const
        : type === vscode.FileType.SymbolicLink ? 'symlink' as const
        : 'unknown' as const;
    const entry: TreeEntry = { name, type: typeStr };
    if (type === vscode.FileType.Directory && depth + 1 < maxDepth) {
      try {
        entry.children = await buildTree(vscode.Uri.joinPath(baseUri, name), prefix + name + '/', maxDepth, depth + 1);
      } catch { /* skip unreadable dirs */ }
    }
    result.push(entry);
  }
  return result;
}
