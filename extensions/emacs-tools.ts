import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  getAgentDir,
  truncateHead,
} from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Type } from "@sinclair/typebox";

type EmacsToolsConfig = {
  emacsclientPath: string;
  socketName?: string;
  serverFile?: string;
  timeoutSeconds: number;
  maxReadChars: number;
  allowOpenOutsideWorkspace: boolean;
  allowedRoots: string[];
};

type EmacsRunConfig = {
  emacsclientPath: string;
  socketName?: string;
  serverFile?: string;
  timeoutSeconds: number;
};

type InsertPlacement = {
  at: "point" | "bob" | "eob" | "line_column";
  line?: number;
  column?: number;
  undoBoundary: boolean;
};

const CONFIG_FILE_NAME = "emacs-tools.json";
const MAX_STDIO_BYTES = 2 * 1024 * 1024;
const MAX_CURRENT_CHARS_HARD_LIMIT = 200_000;
const MIN_CURRENT_CHARS_HARD_LIMIT = 256;

const DEFAULT_CONFIG: EmacsToolsConfig = {
  emacsclientPath: "emacsclient",
  timeoutSeconds: 5,
  maxReadChars: 24_000,
  allowOpenOutsideWorkspace: false,
  allowedRoots: [],
};

const LIST_SCHEMA = Type.Object({
  includeFrames: Type.Optional(Type.Boolean()),
  includeWindows: Type.Optional(Type.Boolean()),
});

const READ_SCHEMA = Type.Object({
  buffer: Type.Optional(Type.String({ description: "Buffer name to read. If omitted, reads the user's currently active window." })),
  view: Type.Optional(
    StringEnum(["visible", "around_point", "region"] as const, {
      description: "What slice of text to return.",
    }),
  ),
  maxChars: Type.Optional(
    Type.Number({
      minimum: MIN_CURRENT_CHARS_HARD_LIMIT,
      maximum: MAX_CURRENT_CHARS_HARD_LIMIT,
      description: "Maximum number of characters to return.",
    }),
  ),
});

const OPEN_SCHEMA = Type.Object({
  path: Type.String({ description: "Path to open in Emacs." }),
  line: Type.Optional(Type.Number({ minimum: 1 })),
  column: Type.Optional(Type.Number({ minimum: 0 })),
  focus: Type.Optional(Type.Boolean()),
});

const INSERT_SCHEMA = Type.Object({
  text: Type.String({ description: "Text to insert." }),
  buffer: Type.Optional(Type.String({ description: "Buffer name. If omitted, inserts into the user's active buffer." })),
  at: Type.Optional(StringEnum(["point", "bob", "eob", "line_column"] as const)),
  line: Type.Optional(Type.Number({ minimum: 1 })),
  column: Type.Optional(Type.Number({ minimum: 0 })),
  undoBoundary: Type.Optional(Type.Boolean()),
});

const EDIT_SCHEMA = Type.Object({
  buffer: Type.String({ description: "Buffer name to edit." }),
  old_string: Type.String({ description: "Exact text to find and replace." }),
  new_string: Type.String({ description: "Replacement text." }),
});

const EVAL_SCHEMA = Type.Object({
  expression: Type.String({ description: "Emacs Lisp expression to evaluate." }),
});

let emacsQueue: Promise<void> = Promise.resolve();

function serializeEmacsCall<T>(fn: () => Promise<T>): Promise<T> {
  const run = emacsQueue.then(fn, fn);
  emacsQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function parseString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function requireString(
  params: Record<string, unknown>,
  key: string,
  options?: { trim?: boolean; allowEmpty?: boolean },
): string {
  const value = params[key];
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  const trim = options?.trim ?? true;
  const normalized = trim ? value.trim() : value;
  if (!options?.allowEmpty && normalized.length === 0) {
    throw new Error(`${key} is required`);
  }
  return normalized;
}

function optionalString(
  params: Record<string, unknown>,
  key: string,
  options?: { trim?: boolean; allowEmpty?: boolean },
): string | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  const trim = options?.trim ?? true;
  const normalized = trim ? value.trim() : value;
  if (!options?.allowEmpty && normalized.length === 0) return undefined;
  return normalized;
}

function parseOptionalInt(params: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = params[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${key} must be a number`);
  }
  return Math.max(min, Math.floor(value));
}

function parseCurrentView(value: unknown): "visible" | "around_point" | "region" {
  if (typeof value !== "string") return "visible";
  const normalized = value.trim().toLowerCase();
  if (normalized === "around_point" || normalized === "around-point" || normalized === "point") {
    return "around_point";
  }
  if (normalized === "region") return "region";
  return "visible";
}

function parseInsertPlacement(params: Record<string, unknown>): InsertPlacement {
  const atRaw = optionalString(params, "at")?.toLowerCase();
  const line = parseOptionalInt(params, "line", 1);
  const column = parseOptionalInt(params, "column", 0) ?? 0;
  const undoBoundary = parseBoolean(params.undoBoundary, true);

  let at: InsertPlacement["at"] = "point";
  if (atRaw === "bob" || atRaw === "beginning") at = "bob";
  else if (atRaw === "eob" || atRaw === "end") at = "eob";
  else if (atRaw === "line_column" || atRaw === "line-column" || atRaw === "line") at = "line_column";

  if ((at === "line_column" || line !== undefined) && line === undefined) {
    throw new Error("line required when at=line_column");
  }
  if (line !== undefined) at = "line_column";

  return { at, line, column, undoBoundary };
}

function normalizeForPathCompare(input: string): string {
  const normalized = path.normalize(input);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizeForPathCompare(candidatePath);
  const root = normalizeForPathCompare(rootPath);
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function expandUserHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || input.startsWith("~\\")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function resolveAbsolutePath(input: string, baseDir?: string): string {
  const expanded = expandUserHome(input.trim());
  if (!expanded) return "";
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return path.resolve(baseDir ?? process.cwd(), expanded);
}

function normalizePathArg(input: string): string {
  return input.startsWith("@") ? input.slice(1) : input;
}

function getConfigPath(): string {
  return path.join(getAgentDir(), CONFIG_FILE_NAME);
}

function configToEditableJson(config: EmacsToolsConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

function normalizeConfig(raw: unknown, baseDir?: string): EmacsToolsConfig {
  const record = asRecord(raw);
  const allowedRootsRaw = Array.isArray(record.allowedRoots)
    ? record.allowedRoots.filter((entry): entry is string => typeof entry === "string")
    : [];

  const allowedRoots = allowedRootsRaw
    .map((entry) => resolveAbsolutePath(entry, baseDir))
    .filter(Boolean);

  return {
    emacsclientPath: parseString(record.emacsclientPath) ?? DEFAULT_CONFIG.emacsclientPath,
    socketName: parseString(record.socketName),
    serverFile: parseString(record.serverFile),
    timeoutSeconds: parseNumber(record.timeoutSeconds, DEFAULT_CONFIG.timeoutSeconds, 1, 120),
    maxReadChars: parseNumber(
      record.maxReadChars,
      DEFAULT_CONFIG.maxReadChars,
      MIN_CURRENT_CHARS_HARD_LIMIT,
      MAX_CURRENT_CHARS_HARD_LIMIT,
    ),
    allowOpenOutsideWorkspace: parseBoolean(
      record.allowOpenOutsideWorkspace,
      DEFAULT_CONFIG.allowOpenOutsideWorkspace,
    ),
    allowedRoots,
  };
}

async function loadConfig(baseDir?: string): Promise<EmacsToolsConfig> {
  const configPath = getConfigPath();
  try {
    const raw = await readFile(configPath, "utf8");
    return normalizeConfig(JSON.parse(raw), baseDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return normalizeConfig(DEFAULT_CONFIG, baseDir);
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${configPath}: ${error.message}`);
    }
    throw error;
  }
}

async function writeConfig(config: EmacsToolsConfig): Promise<string> {
  const configPath = getConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(configPath, configToEditableJson(config), "utf8");
  return configPath;
}

function resolveRunConfig(cfg: EmacsToolsConfig): EmacsRunConfig {
  return {
    emacsclientPath: cfg.emacsclientPath,
    socketName: cfg.socketName,
    serverFile: cfg.serverFile,
    timeoutSeconds: cfg.timeoutSeconds,
  };
}

function toElispBase64DecodeExpr(value: string): string {
  const b64 = Buffer.from(value, "utf8").toString("base64");
  return `(decode-coding-string (base64-decode-string "${b64}") 'utf-8)`;
}

function toElispStringOrNil(value: string | undefined): string {
  return value ? toElispBase64DecodeExpr(value) : "nil";
}

function toElispNumberOrNil(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? String(Math.floor(value)) : "nil";
}

function toElispBool(value: boolean): string {
  return value ? "t" : "nil";
}

function summarizeCommandFailure(command: string, stderr: string, stdout: string): string {
  const combined = `${stderr}\n${stdout}`.toLowerCase();
  if (
    combined.includes("can't find socket") ||
    combined.includes("no socket") ||
    combined.includes("no running emacs") ||
    combined.includes("connection refused")
  ) {
    return `${command} could not connect to a running Emacs server. Start Emacs daemon (for example: emacs --daemon) and ensure socket/server-file settings match.`;
  }
  const detail = (stderr.trim() || stdout.trim() || "unknown error").slice(0, 600);
  return `${command} failed: ${detail}`;
}

function tryParseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function runEmacsEval(
  runCfg: EmacsRunConfig,
  elispExpression: string,
  signal?: AbortSignal,
): Promise<unknown> {
  const args: string[] = [];

  if (runCfg.socketName) args.push("--socket-name", runCfg.socketName);
  if (runCfg.serverFile) args.push("--server-file", runCfg.serverFile);

  args.push("--timeout", String(runCfg.timeoutSeconds));
  args.push("--eval", elispExpression);

  const timeoutMs = Math.max(1_000, runCfg.timeoutSeconds * 1_000 + 1_000);

  const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(runCfg.emacsclientPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let bytes = 0;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };

    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } finally {
        finish(() => reject(new Error("emacsclient execution aborted")));
      }
    };

    const addChunk = (target: "stdout" | "stderr", chunk: unknown) => {
      const text = String(chunk);
      bytes += Buffer.byteLength(text, "utf8");
      if (bytes > MAX_STDIO_BYTES) {
        try {
          child.kill("SIGKILL");
        } finally {
          finish(() => reject(new Error("emacsclient output exceeded limit")));
        }
        return;
      }
      if (target === "stdout") stdout += text;
      else stderr += text;
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => addChunk("stdout", chunk));
    child.stderr?.on("data", (chunk) => addChunk("stderr", chunk));

    child.once("error", (err) => {
      finish(() => reject(new Error(`failed to run emacsclient: ${String(err)}`)));
    });

    child.once("close", (code) => {
      finish(() => resolve({ code, stdout, stderr }));
    });

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } finally {
        finish(() => reject(new Error("emacsclient execution timed out")));
      }
    }, timeoutMs);
  });

  if (result.code !== 0) {
    throw new Error(summarizeCommandFailure("emacsclient", result.stderr, result.stdout));
  }

  const trimmed = result.stdout.trim();
  if (!trimmed) return { ok: true };

  const parsed = tryParseJson(trimmed);
  if (parsed !== undefined) {
    if (typeof parsed === "string") {
      const nestedSource = parsed.trim();
      if (nestedSource.startsWith("{") || nestedSource.startsWith("[")) {
        const nested = tryParseJson(nestedSource);
        if (nested !== undefined) return nested;
      }
    }
    return parsed;
  }

  return { ok: true, raw: trimmed };
}

async function writeTempJson(payload: unknown): Promise<string> {
  const dir = path.join(tmpdir(), "pi-emacs-tools");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `emacs-tools-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(file, JSON.stringify(payload, null, 2), "utf8");
  return file;
}

async function payloadToToolResult(payload: unknown) {
  const pretty = JSON.stringify(payload, null, 2);
  const truncation = truncateHead(pretty, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });

  let text = truncation.content;
  if (truncation.truncated) {
    const tempFile = await writeTempJson(payload);
    text += `\n\n[Output truncated: ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}). Full output saved to: ${tempFile}]`;
  }

  return {
    content: [{ type: "text" as const, text }],
    details: payload,
  };
}

function assertOpenPathAllowed(requestedPath: string, cwd: string, cfg: EmacsToolsConfig): string {
  const normalizedRequest = normalizePathArg(requestedPath);
  const absolutePath = resolveAbsolutePath(normalizedRequest, cwd);
  if (!absolutePath) throw new Error("path required");

  const roots = [cwd, ...cfg.allowedRoots];
  const allowedByRoot = roots.some((root) => isWithinRoot(absolutePath, root));

  if (!cfg.allowOpenOutsideWorkspace && !allowedByRoot) {
    throw new Error(
      `path must be inside cwd or allowedRoots (resolved: ${absolutePath}, cwd: ${cwd})`,
    );
  }

  return absolutePath;
}

const ELISP_HELPERS = `
  (defvar openclaw-last-user-window nil)
  (defvar openclaw-last-user-frame nil)
  (unless (fboundp 'openclaw--track-user-window)
    (defun openclaw--track-user-window ()
      (setq openclaw-last-user-window (selected-window))
      (setq openclaw-last-user-frame (selected-frame))))
  (unless (memq #'openclaw--track-user-window post-command-hook)
    (add-hook 'post-command-hook #'openclaw--track-user-window))
  (unless (fboundp 'openclaw--frame-id)
    (defun openclaw--frame-id (f) (format "%s" f)))
  (unless (fboundp 'openclaw--window-id)
    (defun openclaw--window-id (w) (format "%s" w)))
  (unless (fboundp 'openclaw--window-tty)
    (defun openclaw--window-tty (w)
      (let ((term (frame-terminal (window-frame w))))
        (when term (terminal-name term)))))
  (unless (fboundp 'openclaw--user-active-window)
    (defun openclaw--user-active-window ()
      (if (and openclaw-last-user-window (window-live-p openclaw-last-user-window))
          openclaw-last-user-window
        (selected-window))))
  (unless (fboundp 'openclaw--emit-json-result)
    (defun openclaw--emit-json-result (_tool _summary payload)
      (require 'json)
      (json-encode payload)))
`.trim();

function registerCommands(pi: ExtensionAPI) {
  pi.registerCommand("emacs-tools-config", {
    description: "Edit Emacs tools config (~/.pi/agent/emacs-tools.json)",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const config = await loadConfig(ctx.cwd);
      const configPath = getConfigPath();

      if (trimmed === "path") {
        ctx.ui.notify(configPath, "info");
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify(`Config file: ${configPath}`, "info");
        return;
      }

      const edited = await ctx.ui.editor("Edit Emacs tools config", configToEditableJson(config));
      if (edited === undefined) return;

      let normalized: EmacsToolsConfig;
      try {
        normalized = normalizeConfig(JSON.parse(edited), ctx.cwd);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        return;
      }

      await writeConfig(normalized);
      ctx.ui.notify(`Saved ${configPath}`, "info");
    },
  });

  pi.registerCommand("emacs-tools-status", {
    description: "Show Emacs tools connectivity and effective config",
    handler: async (_args, ctx) => {
      const config = await loadConfig(ctx.cwd);
      const runCfg = resolveRunConfig(config);
      let server: unknown;
      let error: string | undefined;

      try {
        server = await serializeEmacsCall(() =>
          runEmacsEval(
            runCfg,
            `
(progn
  ${ELISP_HELPERS}
  (openclaw--emit-json-result
   "emacs_tools_status"
   "ok"
   \`((ok . t)
     (emacsVersion . ,emacs-version)
     (currentBuffer . ,(buffer-name (window-buffer (openclaw--user-active-window))))
     (currentFile . ,(with-current-buffer (window-buffer (openclaw--user-active-window))
                       (buffer-file-name)))
     (windowId . ,(openclaw--window-id (openclaw--user-active-window)))
     (frameId . ,(openclaw--frame-id (window-frame (openclaw--user-active-window)))))))
`.trim(),
            ctx.signal,
          ),
        );
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      const status = {
        configPath: getConfigPath(),
        config,
        server,
        error,
      };

      const text = JSON.stringify(status, null, 2);
      if (ctx.hasUI) {
        await ctx.ui.editor("Emacs Tools Status", `${text}\n`);
      } else {
        ctx.ui.notify(text, error ? "error" : "info");
      }
    },
  });
}

export default function (pi: ExtensionAPI) {
  registerCommands(pi);

  pi.registerTool({
    name: "emacs_list",
    label: "Emacs List",
    description: "List Emacs buffers and optionally frames/windows, including stable ids for deterministic targeting.",
    promptSnippet: "Inspect Emacs buffers, frames, and windows before operating on editor state.",
    promptGuidelines: [
      "Use emacs_list first when you need to discover buffers or stable window/frame ids.",
    ],
    parameters: LIST_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const includeFrames = parseBoolean(params.includeFrames, true);
        const includeWindows = parseBoolean(params.includeWindows, true);

        const expr = `
(progn
  ${ELISP_HELPERS}
  (let* ((include-frames ${toElispBool(includeFrames)})
         (include-windows ${toElispBool(includeWindows)})
         (buffers
          (mapcar
           (lambda (b)
             (with-current-buffer b
               (let ((file (buffer-file-name b)))
                 \`((name . ,(buffer-name b))
                   (file . ,file)
                   (modified . ,(if (buffer-modified-p b) t :json-false))
                   (mode . ,(symbol-name major-mode))))))
           (buffer-list)))
         (frames
          (if include-frames
              (mapcar
               (lambda (f)
                 (let* ((term (frame-terminal f))
                        (tty (when term (terminal-name term))))
                   \`((frameId . ,(openclaw--frame-id f))
                     (name . ,(frame-parameter f 'name))
                     (tty . ,tty)
                     (selected . ,(if (eq f (selected-frame)) t :json-false)))))
               (frame-list))
            []))
         (windows
          (if include-windows
              (apply #'append
                     (mapcar
                      (lambda (f)
                        (mapcar
                         (lambda (w)
                           (let* ((buf (window-buffer w))
                                  (pt (window-point w))
                                  (line (with-current-buffer buf
                                          (save-excursion
                                            (goto-char pt)
                                            (line-number-at-pos pt))))
                                  (col (with-current-buffer buf
                                         (save-excursion
                                           (goto-char pt)
                                           (current-column))))
                                  (start (window-start w))
                                  (end (window-end w t)))
                             \`((windowId . ,(openclaw--window-id w))
                               (frameId . ,(openclaw--frame-id (window-frame w)))
                               (tty . ,(openclaw--window-tty w))
                               (buffer . ,(buffer-name buf))
                               (selected . ,(if (eq w (selected-window)) t :json-false))
                               (point . ,pt)
                               (line . ,line)
                               (column . ,col)
                               (start . ,start)
                               (end . ,end))))
                         (window-list f 'no-minibuffer)))
                      (frame-list)))
            [])))
    (openclaw--emit-json-result
     "emacs_list"
     "ok"
     \`((ok . t)
       (count . ,(length buffers))
       (buffers . ,buffers)
       (frames . ,frames)
       (windows . ,windows)
       (userActiveWindowId . ,(when (window-live-p openclaw-last-user-window)
                                (openclaw--window-id openclaw-last-user-window)))))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });

  pi.registerTool({
    name: "emacs_read",
    label: "Emacs Read",
    description: "Read text from an Emacs buffer. If buffer is omitted, reads the user's currently active window.",
    promptSnippet: "Read visible or around-point text from Emacs without leaving the editor context.",
    promptGuidelines: [
      "Prefer emacs_read when the relevant text is in Emacs and you want the user's active editing context.",
      "Use view=visible to inspect what the user is looking at and view=around_point to inspect local context around the cursor.",
    ],
    parameters: READ_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const bufferName = optionalString(params, "buffer");
        const view = parseCurrentView(params.view);
        const requestedMaxChars = params.maxChars;
        const maxChars =
          typeof requestedMaxChars === "number"
            ? Math.max(MIN_CURRENT_CHARS_HARD_LIMIT, Math.min(MAX_CURRENT_CHARS_HARD_LIMIT, Math.floor(requestedMaxChars)))
            : config.maxReadChars;

        const bufferExpr = bufferName ? toElispBase64DecodeExpr(bufferName) : "nil";

        const expr = `
(progn
  ${ELISP_HELPERS}
  (let* ((buffer-name-arg ${bufferExpr})
         (view-mode ${toElispStringOrNil(view)})
         (limit ${maxChars})
         (win (if buffer-name-arg
                 (let ((buf (get-buffer buffer-name-arg)))
                   (unless buf (error "buffer not found: %s" buffer-name-arg))
                   (or (get-buffer-window buf t) nil))
               (openclaw--user-active-window)))
         (buf (if buffer-name-arg
                  (get-buffer buffer-name-arg)
                (window-buffer win)))
         (point (if win (window-point win)
                  (with-current-buffer buf (point))))
         (line (with-current-buffer buf
                 (save-excursion (goto-char point) (line-number-at-pos point))))
         (column (with-current-buffer buf
                   (save-excursion (goto-char point) (current-column))))
         (region-active (with-current-buffer buf (and (bound-and-true-p mark-active) (mark))))
         (region-start (when region-active
                         (with-current-buffer buf (region-beginning))))
         (region-end (when region-active
                       (with-current-buffer buf (region-end))))
         (effective-view view-mode)
         (start nil)
         (end nil))
    (cond
     ((string= view-mode "region")
      (if region-active
          (setq start region-start end region-end effective-view "region")
        (setq effective-view "around_point")))
     ((string= view-mode "around_point")
      (setq start nil end nil effective-view "around_point"))
     (t
      (if win
          (setq start (window-start win)
                end (window-end win t)
                effective-view "visible")
        (setq effective-view "around_point"))))

    (when (and (string= effective-view "around_point") (or (null start) (null end)))
      (let* ((half (max 1 (/ limit 2)))
             (min-pos (with-current-buffer buf (point-min)))
             (max-pos (with-current-buffer buf (point-max))))
        (setq start (max min-pos (- point half)))
        (setq end (min max-pos (+ point half)))))

    (let* ((raw (with-current-buffer buf (buffer-substring-no-properties start end)))
           (raw-len (length raw))
           (truncated (> raw-len limit))
           (visible (if truncated (substring raw 0 limit) raw)))
      (openclaw--emit-json-result
       "emacs_read"
       "ok"
       \`((ok . t)
         (requestedView . ,view-mode)
         (effectiveView . ,effective-view)
         (buffer . ,(buffer-name buf))
         (file . ,(with-current-buffer buf (buffer-file-name buf)))
         (windowId . ,(when win (openclaw--window-id win)))
         (frameId . ,(when win (openclaw--frame-id (window-frame win))))
         (tty . ,(when win (openclaw--window-tty win)))
         (point . ,point)
         (line . ,line)
         (column . ,column)
         (regionActive . ,(if region-active t :json-false))
         (regionStart . ,region-start)
         (regionEnd . ,region-end)
         (start . ,start)
         (end . ,end)
         (visibleText . ,visible)
         (visibleTextLength . ,(length visible))
         (totalSliceLength . ,raw-len)
         (truncated . ,(if truncated t :json-false)))))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });

  pi.registerTool({
    name: "emacs_open",
    label: "Emacs Open",
    description: "Open a file in Emacs in the active user window, with optional line and column.",
    promptSnippet: "Open a file in Emacs in the user's active editor window.",
    promptGuidelines: [
      "Use emacs_open before reading or editing a file in Emacs when you want the editor to show that file.",
      "Respect workspace and allowedRoots restrictions when choosing paths.",
    ],
    parameters: OPEN_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const requestedPath = requireString(params, "path");
        const absolutePath = assertOpenPathAllowed(requestedPath, ctx.cwd, config);
        const line = parseOptionalInt(params, "line", 1);
        const column = parseOptionalInt(params, "column", 0);
        const focus = parseBoolean(params.focus, true);

        const expr = `
(progn
  ${ELISP_HELPERS}
  (let* ((target-path ${toElispStringOrNil(absolutePath)})
         (line-value ${toElispNumberOrNil(line)})
         (column-value ${toElispNumberOrNil(column)})
         (focus-window ${toElispBool(focus)})
         (win (openclaw--user-active-window))
         (buf (find-file-noselect target-path)))
    (unless (window-live-p win)
      (error "could not resolve target window"))
    (set-window-buffer win buf)
    (with-current-buffer buf
      (when line-value
        (goto-char (point-min))
        (forward-line (max 0 (1- line-value))))
      (when column-value
        (move-to-column column-value t))
      (set-window-point win (point))
      (when focus-window
        (select-window win))
      (let* ((frame (window-frame win))
             (point (window-point win))
             (line (save-excursion (goto-char point) (line-number-at-pos point)))
             (column (save-excursion (goto-char point) (current-column))))
        (openclaw--emit-json-result
         "emacs_open"
         "ok"
         \`((ok . t)
           (buffer . ,(buffer-name buf))
           (file . ,(buffer-file-name buf))
           (windowId . ,(openclaw--window-id win))
           (frameId . ,(openclaw--frame-id frame))
           (tty . ,(openclaw--window-tty win))
           (point . ,point)
           (line . ,line)
           (column . ,column)
           (focused . ,(if focus-window t :json-false)))))))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });

  pi.registerTool({
    name: "emacs_insert",
    label: "Emacs Insert",
    description: "Insert text into an Emacs buffer at point, beginning, end, or a line/column.",
    promptSnippet: "Insert text into an Emacs buffer at a precise location.",
    promptGuidelines: [
      "Use emacs_insert for additive edits when exact replacement is not appropriate.",
    ],
    parameters: INSERT_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const text = requireString(params, "text", { trim: false, allowEmpty: true });
        const bufferName = optionalString(params, "buffer");
        const placement = parseInsertPlacement(params);
        const bufferExpr = bufferName ? toElispBase64DecodeExpr(bufferName) : "nil";

        const expr = `
(progn
  ${ELISP_HELPERS}
  (let* ((txt ${toElispStringOrNil(text)})
         (buffer-name-arg ${bufferExpr})
         (at-mode ${toElispStringOrNil(placement.at)})
         (at-line ${toElispNumberOrNil(placement.line)})
         (at-column ${toElispNumberOrNil(placement.column)})
         (with-undo-boundary ${toElispBool(placement.undoBoundary)})
         (win (if buffer-name-arg
                  (let ((buf (get-buffer buffer-name-arg)))
                    (unless buf (error "buffer not found: %s" buffer-name-arg))
                    (or (get-buffer-window buf t)
                        (let ((w (openclaw--user-active-window)))
                          (set-window-buffer w buf) w)))
                (openclaw--user-active-window))))
    (unless (window-live-p win)
      (error "could not resolve target window"))
    (let* ((frame (window-frame win))
           (buf (window-buffer win)))
      (with-current-buffer buf
        (cond
         ((string= at-mode "bob")
          (goto-char (point-min)))
         ((string= at-mode "eob")
          (goto-char (point-max)))
         ((string= at-mode "line_column")
          (unless at-line
            (error "at=line_column requires line"))
          (goto-char (point-min))
          (forward-line (max 0 (1- at-line)))
          (move-to-column (or at-column 0) t))
         (t
          (goto-char (window-point win))))

        (when with-undo-boundary (undo-boundary))
        (insert txt)
        (when with-undo-boundary (undo-boundary))

        (let* ((point (point))
               (line (save-excursion (goto-char point) (line-number-at-pos point)))
               (column (save-excursion (goto-char point) (current-column))))
          (set-window-point win point)
          (openclaw--emit-json-result
           "emacs_insert"
           "ok"
           \`((ok . t)
             (buffer . ,(buffer-name buf))
             (file . ,(buffer-file-name buf))
             (windowId . ,(openclaw--window-id win))
             (frameId . ,(openclaw--frame-id frame))
             (tty . ,(openclaw--window-tty win))
             (point . ,point)
             (line . ,line)
             (column . ,column)
             (insertedChars . ,(length txt))
             (at . ,at-mode)
             (undoBoundary . ,(if with-undo-boundary t :json-false))))))))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });

  pi.registerTool({
    name: "emacs_edit",
    label: "Emacs Edit",
    description: "Replace exact text in an Emacs buffer. The old_string must match exactly and uniquely.",
    promptSnippet: "Apply precise exact-match replacements in an Emacs buffer.",
    promptGuidelines: [
      "Use emacs_edit for surgical exact-text replacement inside an Emacs buffer.",
      "Make old_string as specific as needed so it matches exactly one location.",
    ],
    parameters: EDIT_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const bufferName = requireString(params, "buffer");
        const oldString = requireString(params, "old_string", { trim: false, allowEmpty: true });
        const newString = requireString(params, "new_string", { trim: false, allowEmpty: true });

        const expr = `
(progn
  ${ELISP_HELPERS}
  (let* ((buffer-name-str ${toElispBase64DecodeExpr(bufferName)})
         (old-text ${toElispBase64DecodeExpr(oldString)})
         (new-text ${toElispBase64DecodeExpr(newString)})
         (buf (get-buffer buffer-name-str)))
    (unless buf
      (error "buffer not found: %s" buffer-name-str))
    (with-current-buffer buf
      (save-excursion
        (goto-char (point-min))
        (let ((case-fold-search nil))
          (unless (search-forward old-text nil t)
            (error "old_string not found in buffer %s" buffer-name-str))
          (let ((match-start (match-beginning 0))
                (match-end (match-end 0)))
            (when (save-excursion (search-forward old-text nil t))
              (error "old_string matches multiple locations in buffer %s — make it more specific" buffer-name-str))
            (undo-boundary)
            (delete-region match-start match-end)
            (goto-char match-start)
            (insert new-text)
            (undo-boundary)
            (let* ((point (point))
                   (line (line-number-at-pos point))
                   (column (current-column)))
              (openclaw--emit-json-result
               "emacs_edit"
               "ok"
               \`((ok . t)
                 (buffer . ,(buffer-name buf))
                 (file . ,(buffer-file-name buf))
                 (point . ,point)
                 (line . ,line)
                 (column . ,column)
                 (replacedChars . ,(- match-end match-start))
                 (insertedChars . ,(length new-text)))))))))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });

  pi.registerTool({
    name: "emacs_eval",
    label: "Emacs Eval",
    description: "Evaluate arbitrary Emacs Lisp and return structured channels: value, stdout, messages, and stderr.",
    promptSnippet: "Evaluate Emacs Lisp for editor introspection or advanced editor control.",
    promptGuidelines: [
      "Use emacs_eval only when the user clearly wants Emacs-specific introspection or behavior that the other Emacs tools cannot provide.",
      "Prefer emacs_read, emacs_open, emacs_insert, and emacs_edit for normal reading and editing tasks.",
    ],
    parameters: EVAL_SCHEMA,
    async execute(_toolCallId, args, signal, _onUpdate, ctx) {
      return serializeEmacsCall(async () => {
        const config = await loadConfig(ctx.cwd);
        const runCfg = resolveRunConfig(config);
        const params = asRecord(args);
        const expression = requireString(params, "expression", { trim: false, allowEmpty: true });

        const expr = `
(progn
  ${ELISP_HELPERS}
  (require 'cl-lib)
  (let ((openclaw-out (generate-new-buffer " *openclaw-eval-out*"))
        (openclaw-msg (generate-new-buffer " *openclaw-eval-msg*"))
        (openclaw-err (generate-new-buffer " *openclaw-eval-err*"))
        (openclaw-ok t)
        (openclaw-error nil)
        (openclaw-value nil))
    (unwind-protect
        (progn
          (cl-letf (((symbol-function 'message)
                     (lambda (fmt &rest args)
                       (let ((txt (apply #'format fmt args)))
                         (with-current-buffer openclaw-msg
                           (insert txt "\\n"))
                         txt))))
            (let ((standard-output openclaw-out)
                  (standard-error openclaw-err))
              (condition-case err
                  (setq openclaw-value
                        ${expression})
                (error
                 (setq openclaw-ok nil)
                 (setq openclaw-error (error-message-string err))))))
          (openclaw--emit-json-result
           "emacs_eval"
           "ok"
           \`((ok . ,(if openclaw-ok t :json-false))
             (value . ,(prin1-to-string openclaw-value))
             (valueType . ,(symbol-name (type-of openclaw-value)))
             (stdout . ,(with-current-buffer openclaw-out
                          (buffer-substring-no-properties (point-min) (point-max))))
             (messages . ,(with-current-buffer openclaw-msg
                            (buffer-substring-no-properties (point-min) (point-max))))
             (stderr . ,(concat
                         (with-current-buffer openclaw-err
                           (buffer-substring-no-properties (point-min) (point-max)))
                         (if openclaw-error
                             (concat (if (> (buffer-size openclaw-err) 0) "\\n" "") openclaw-error)
                           "")))
             (hadError . ,(if openclaw-ok :json-false t)))))
      (kill-buffer openclaw-out)
      (kill-buffer openclaw-msg)
      (kill-buffer openclaw-err))))
`.trim();

        const payload = await runEmacsEval(runCfg, expr, signal ?? ctx.signal);
        return payloadToToolResult(payload);
      });
    },
  });
}
