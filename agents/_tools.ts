/**
 * Unified tool registry for the heartbeat turn (and anything else that opts in).
 *
 * Registers Blob tools (persistent, sandbox-independent), diary tools
 * (diary_append — timestamped append; diary_read / diary_search — opt-in
 * recall), chatlog retrieval tools (chatlog_search / chatlog_read — the
 * complete, never-compacted conversation archive), workspace tools
 * (sandbox-backed, auto-mirrored to Blob), the AnySearch web_search executor and
 * the EdgeOne-native web_fetch / web_download executors.
 * A pure-text heartbeat never calls any of them, so it stays sandbox-free.
 */
import {
  MAX_IMAGE_BYTES,
  type DeliverFile,
  type MakersContext,
} from './_shared.ts'
import type { LlmToolDef, ToolRunner } from './_llm.ts'
import {
  blobDeleteTool,
  blobEditTool,
  blobFromSandboxTool,
  blobListTool,
  blobReadTool,
  blobToSandboxTool,
  blobWriteTool,
  bytesToBase64,
  clampDataUrlToMaxBytes,
  imageMimeFromKey,
  sendFileToUserTool,
} from './_blob-tools.ts'
import {
  ensureWorkspace,
  editWorkspaceFiles,
  listWorkspaceFiles,
  MAX_LIST_ITEMS,
  readWorkspaceFile,
  runWorkspaceCommand,
  workspaceRoot,
  writeWorkspaceFile,
} from './_workspace-tools.ts'
import {
  browserClickTool,
  browserEvaluateTool,
  browserFetchTool,
  browserScreenshotTool,
  browserTypeTool,
} from './_browser-tools.ts'
import { executeWebDownload, executeWebFetch, executeWebSearch } from './_web.ts'
import { buildMcpTools, cachedMcpClients, discoverMcpClients } from './_mcp.ts'
import { applyDndClear, applyDndGet, applyDndSet, dndDisabled, resolveDndSources } from './_dnd.ts'
import {
  appendDailyLog,
  dateFromDay,
  listDailyFiles,
  readChatlogFile,
  readDailyFile,
  readRecentChatlog,
  renderChatlogMessages,
  searchChatlogJSON,
  searchDaily,
} from './_memory.ts'

export interface ToolContext {
  context: MakersContext
  conversationId: string
  /** Turn-level abort signal (play's controller) so tools stop on timeout. */
  signal?: AbortSignal
  /** Turn deadline (epoch ms). Long-running tools clamp their own timeout to fit. */
  deadlineAt?: number
  /**
   * Fired (synchronously) when a sandbox-backed `workspace_*` tool is actually
   * invoked. Lets the turn track "did we touch the sandbox?" at the tool-call
   * point — needed by heartbeat's failure path so it only snapshots when a
   * workspace tool ran, even when the LLM call itself throws mid-loop and
   * `result.toolResults` is unavailable.
   */
  onWorkspaceTool?: (name: string) => void
}

/**
 * Result of one tool execution. `declined` / `declineReason` are set ONLY by
 * `decline_response` — the LLM loop reads them to end the turn without text.
 * `media` carries optional multimodal image parts (blob_read/workspace_read
 * `asMedia`) that the LLM loop composes into a content array for the next round.
 */
export interface ToolResult {
  content: string
  isError?: boolean
  declined?: boolean
  declineReason?: string
  media?: { type: 'image_url'; image_url: { url: string } }[]
  /**
   * Optional "deliver this blob file to the user" intent set ONLY by
   * `send_file_to_user`. The /chat response accumulates every deliverFile across
   * the turn and surfaces them as a `file` SSE event (streaming) or a `files`
   * JSON field (heartbeat / ?stream=false). The tool run only "registers" the
   * intent — the actual download is served later via /file?key=….
   */
  deliverFile?: DeliverFile
}

/** One registry entry: `run` returns a `ToolResult` (decline-aware). */
type ToolEntry = {
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<ToolResult>
}

/**
 * Human-readable declined-row content. With a reason it is included (clamped to
 * ~100 chars); without, the plain "不回应" marker is used. This is the ONLY
 * legal "no text output" exit of a turn.
 */
export function formatDeclinedContent(reason?: string): string {
  const trimmed = reason?.trim() ?? ''
  if (!trimmed) return '（选择不回应）'
  const clamped = trimmed.length > 100 ? trimmed.slice(0, 100) : trimmed
  return `（选择不回应：${clamped}）`
}

/** Clamp a requested tool timeout (seconds) to the remaining turn budget. */
function clampTimeoutToDeadline(requestedSeconds: number, deadlineAt: number | undefined): number {
  const clamped = Math.min(Math.max(Math.round(requestedSeconds), 1), 300)
  if (deadlineAt === undefined) return clamped
  const remainingSeconds = Math.floor((deadlineAt - Date.now()) / 1000)
  if (remainingSeconds <= 0) return 1
  return Math.min(clamped, remainingSeconds)
}

const stringSchema = (description: string): Record<string, unknown> => ({
  type: 'string',
  description,
})
const optionalString = (description: string): Record<string, unknown> => ({
  type: 'string',
  description,
})

const BLOB_TOOLS: Array<{
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}> = [
  {
    name: 'blob_read',
    description: 'Read a persisted text file by key. 键以 "memory/" 开头是全局（跨会话），其余是会话隔离。asMedia:true 时，图片类 key（png/jpg/gif/webp 扩展名）返回可直看的 image_url 内容（≤4MB）；非图片 key 忽略 asMedia 仍返回文本。示例：{ "key": "memory/daily/2026-09-18.md" }。',
    parameters: {
      key: stringSchema('Blob key to read'),
      asMedia: { type: 'boolean', description: 'Optional; true returns image blobs as multimodal image_url content (default false = plain text)' },
    },
    run: (tc, args) => blobReadTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'blob_write',
    description: 'Create or replace a persisted text file by key. key 格式：全局键以 "memory/" 开头（如 "memory/notes/todo.md"），其余为会话隔离键（如 "notes/a.md"）。示例：{ "key": "memory/daily/2026-09-18.md", "content": "今天……" }。写入后下一次读取立即可见。',
    parameters: {
      key: stringSchema('Blob key to write'),
      content: stringSchema('Full text content'),
    },
    run: (tc, args) => blobWriteTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'blob_edit',
    description: 'Edit one persisted text file using the apply_patch Begin Patch format. Supports exactly one file per call.',
    parameters: {
      key: stringSchema('Blob key to edit'),
      input: stringSchema('Patch text with *** Begin Patch / *** End Patch'),
    },
    run: (tc, args) => blobEditTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'blob_list',
    description: 'List persisted blob keys under a prefix.',
    parameters: { prefix: optionalString('Optional key prefix, e.g. "workspace/"') },
    run: (tc, args) => blobListTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'blob_delete',
    description: 'Delete a persisted blob key (idempotent).',
    parameters: { key: stringSchema('Blob key to delete') },
    run: (tc, args) => blobDeleteTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'blob_to_sandbox',
    description: 'Copy a persisted blob file into the sandbox workspace (e.g. to resume project work).',
    parameters: {
      key: stringSchema('Blob key to read'),
      sandbox_path: optionalString('Target sandbox path relative to workspace root (default: key)'),
    },
    run: (tc, args) => blobToSandboxTool(tc.context, tc.conversationId, workspaceRoot(tc.conversationId), args),
  },
  {
    name: 'blob_from_sandbox',
    description: 'Copy a sandbox workspace file back into persisted Blob.',
    parameters: {
      key: stringSchema('Blob key to write'),
      sandbox_path: optionalString('Sandbox path relative to workspace root (default: key)'),
    },
    run: (tc, args) => blobFromSandboxTool(tc.context, tc.conversationId, workspaceRoot(tc.conversationId), args),
  },
]

/**
 * Diary tools: zero-sandbox, pure strong-consistency Blob. `diary_append`
 * writes through `appendDailyLog` (timestamped, never overwrites); the reads
 * are opt-in because the diary is NOT auto-injected into the heartbeat prompt.
 */
const DIARY_TOOLS: Array<{
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}> = [
  {
    name: 'diary_append',
    description: 'Append a diary entry to today\'s diary file (memory/daily/YYYY-MM-DD.md). Auto-appends with timestamp; never overwrites. Use for writing your journal. 示例：{ "content": "今天学会了……" }；day 可选（YYYY-MM-DD，默认今天）。',
    parameters: {
      content: stringSchema('Diary entry text to append'),
      day: optionalString('Date in YYYY-MM-DD format (optional; defaults to today)'),
    },
    run: async (tc, args) => {
      try {
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        if (!content) return { content: 'diary_append requires "content".', isError: true }
        const rawDay = typeof args.day === 'string' ? args.day.trim() : ''
        let at: Date
        if (rawDay) {
          const parsed = dateFromDay(rawDay)
          if (parsed === null) {
            return { content: 'diary_append "day" must be a valid YYYY-MM-DD date.', isError: true }
          }
          at = parsed
        } else {
          at = new Date()
        }
        const key = await appendDailyLog(tc.context, content, at)
        return { content: `Appended diary entry to ${key}.` }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'diary_read',
    description: 'Read one diary day (memory/daily/YYYY-MM-DD.md), or omit "day" to list the most recent diary files.',
    parameters: {
      day: optionalString('Date in YYYY-MM-DD format, or a full memory/daily/… key (optional; defaults to listing recent days)'),
    },
    run: async (tc, args) => {
      try {
        const rawDay = typeof args.day === 'string' ? args.day.trim() : ''
        if (!rawDay) {
          const keys = await listDailyFiles(tc.context, 7)
          return { content: keys.length === 0 ? 'No diary entries yet.' : keys.join('\n') }
        }
        const day = normalizeDailyDay(rawDay)
        if (day === null) {
          return { content: 'diary_read "day" must be YYYY-MM-DD or a memory/daily/… key.', isError: true }
        }
        const content = await readDailyFile(tc.context, day)
        if (content === null) return { content: `No diary for ${day}.`, isError: true }
        return { content: `## ${day}\n${content}` }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'diary_search',
    description: 'Case-insensitive keyword search across recent diary files; returns per-day matching snippets.',
    parameters: {
      keyword: stringSchema('Keyword to search for in recent diary files'),
      days: { type: 'number', description: 'How many recent days to search (default 14, clamped 1-90)' },
    },
    run: async (tc, args) => {
      try {
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : ''
        if (!keyword) return { content: 'diary_search requires "keyword".', isError: true }
        const requested = typeof args.days === 'number' ? args.days : 14
        const days = Math.min(Math.max(Math.round(requested), 1), 90)
        const hits = await searchDaily(tc.context, keyword, days)
        if (hits.length === 0) return { content: `No diary matches for "${keyword}".` }
        const blocks = hits.map((hit) => `## ${hit.day}\n${hit.snippets.map((line) => `- ${line}`).join('\n')}`)
        return { content: blocks.join('\n\n') }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
]

/**
 * DND (免打扰) tools: the agent's own quiet switch. State lives in the
 * system-reserved `_internal/dnd.json` (AI-invisible / AI-untouchable via the
 * generic blob tools). While a window is active, incoming messages whose body
 * `source` is in the blocked set are persisted into context but not answered
 * until the next turn.
 *
 * Built per request because the source set is dynamic:
 *  - `resolveDndSources(context)` provides the blockable sources (from the
 *    `ALIVE_DND_SOURCES` env var; default user/heartbeat/timer) and drives the
 *    `dnd_set.blocked` enum.
 *  - When `dndDisabled(context)` is true (`ALIVE_DND_SOURCES` contains `none`
 *    anywhere — alone or mixed like `timer,none` / `none,mail`), DND is fully
 *    disabled and NO dnd tool is registered.
 */
function buildDndTools(context: MakersContext): ToolEntry[] {
  if (dndDisabled(context)) return []
  const sources = resolveDndSources(context)
  const enumValues = [...sources]
  const sourcesText = sources.join(' / ')
  return [
    {
      name: 'dnd_set',
      description:
        `开启免打扰：在指定时间内屏蔽 ${sourcesText} 来源的消息（不立即回复，但会进入上下文下次一起处理）。blocked 缺省 = 全部屏蔽；durationSeconds 最长 12 小时（超出截断）；expiresAt 必须是未来时间（ISO 时间戳或毫秒时间戳）；reason 可选。`,
      parameters: {
        durationSeconds: { type: 'number', description: '免打扰持续秒数（1-43200，默认 43200 = 12 小时；超出截断到 12 小时）' },
        expiresAt: { type: 'string', description: '截止时间（ISO 时间戳或毫秒时间戳；必须晚于现在；与 durationSeconds 二选一，durationSeconds 优先）' },
        blocked: {
          type: 'array',
          description: `要屏蔽的来源数组：${sourcesText}（缺省 = 全部屏蔽）`,
          items: { type: 'string', enum: enumValues },
        },
        reason: { type: 'string', description: '可选原因（≤200 字，写入状态，AI 下次能看到）' },
      },
      run: (tc, args) => applyDndSet(tc.context, args),
    },
    {
      name: 'dnd_clear',
      description: '关闭免打扰：删除当前免打扰状态。',
      parameters: {},
      run: (tc) => applyDndClear(tc.context),
    },
    {
      name: 'dnd_get',
      description: '查看当前免打扰状态：截止时间、屏蔽了哪些来源、原因；无则提示"当前无免打扰"。',
      parameters: {},
      run: (tc) => applyDndGet(tc.context),
    },
  ]
}

/** Accept a bare YYYY-MM-DD or a full daily blob key; return the date or null. */
function normalizeDailyDay(value: string): string | null {
  const stem = value.trim().replace(/^memory\/daily\//, '').replace(/\.md$/, '')
  // Round-trip validation (rejects impossible dates like 2026-02-31), same as
  // diary_append and readDailyFile so all read/write paths share one rule.
  return dateFromDay(stem) ? stem : null
}

/**
 * Chatlog retrieval tools: zero-sandbox, pure strong-consistency Blob reads of
 * the complete conversation archive. The archive is append-only and never
 * touched by compact, so these tools see the FULL original history — unlike the
 * model's context, which compact folds into summaries.
 */
const CHATLOG_TOOLS: Array<{
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}> = [
  {
    name: 'chatlog_search',
    description: 'Case-insensitive keyword search across the recent chatlog archive (the complete, never-compacted conversation history; matches both message content and the assistant thinking / reasoning). Returns per-day matching messages.',
    parameters: {
      keyword: stringSchema('Keyword to search for in the chatlog archive'),
      days: { type: 'number', description: 'How many recent days to search (default 30, clamped 1-90)' },
    },
    run: async (tc, args) => {
      try {
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : ''
        if (!keyword) return { content: 'chatlog_search requires "keyword".', isError: true }
        const requested = typeof args.days === 'number' ? args.days : 30
        const days = Math.min(Math.max(Math.round(requested), 1), 90)
        const hits = await searchChatlogJSON(tc.context, tc.conversationId, keyword, days)
        if (hits.length === 0) return { content: `No chatlog matches for "${keyword}".` }
        const blocks = hits.map((hit) => `## ${hit.day}\n${renderChatlogMessages(hit.messages)}`)
        return { content: blocks.join('\n\n') }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'chatlog_read',
    description: 'Read one chatlog archive day (chatlog/YYYY-MM-DD.jsonl) as structured messages (role, kind, content, timestamp, and the assistant reasoning when present), or omit "day" to read the most recent N days of the complete conversation history (heartbeat triggers, tool calls, compact summaries and all).',
    parameters: {
      day: optionalString('Date in YYYY-MM-DD format, or a full chatlog/… key (optional)'),
      days: { type: 'number', description: 'How many recent days to read when "day" is omitted (default 7, clamped 1-90)' },
    },
    run: async (tc, args) => {
      try {
        const rawDay = typeof args.day === 'string' ? args.day.trim() : ''
        if (rawDay) {
          const day = normalizeChatlogDay(rawDay)
          if (day === null) {
            return { content: 'chatlog_read "day" must be YYYY-MM-DD or a chatlog/… key.', isError: true }
          }
          const messages = await readChatlogFile(tc.context, tc.conversationId, day)
          if (messages === null) return { content: `No chatlog for ${day}.`, isError: true }
          return { content: `## ${day}\n${renderChatlogMessages(messages)}` }
        }
        const requested = typeof args.days === 'number' ? args.days : 7
        const days = Math.min(Math.max(Math.round(requested), 1), 90)
        const content = await readRecentChatlog(tc.context, tc.conversationId, days)
        return { content: content || 'No chatlog entries yet.' }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
]

/** Accept a bare YYYY-MM-DD or a full chatlog blob key; return the date or null. */
function normalizeChatlogDay(value: string): string | null {
  const stem = value.trim().replace(/^chatlog\//, '').replace(/\.jsonl$/, '')
  // Round-trip validation (rejects impossible dates like 2026-02-31), matching
  // readChatlogFile and the diary read/write paths.
  return dateFromDay(stem) ? stem : null
}

const WORKSPACE_TOOLS: Array<{
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}> = [
  {
    name: 'workspace_list',
    description: 'List files in the coding workspace (paths relative to workspace root).',
    parameters: {},
    run: async (tc) => {
      try {
        const root = await ensureWorkspace(tc.context, tc.conversationId)
        const items = await listWorkspaceFiles(tc.context, tc.conversationId, root)
        return { content: JSON.stringify({ root, items: items.slice(0, MAX_LIST_ITEMS) }) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'workspace_read',
    description: 'Read one UTF-8 source file from the workspace using a relative path. 传 asMedia:true 时，图片类路径（png/jpg/gif/webp）返回 OpenAI 多模态 image_url 数据（≤4MB），否则回退文本。',
    parameters: {
      path: stringSchema('Relative path in the workspace'),
      asMedia: { type: 'boolean', description: 'Optional; true returns image files as multimodal image_url content (default false = plain text)' },
    },
    run: async (tc, args) => {
      try {
        const path = typeof args.path === 'string' ? args.path : ''
        if (!path) return { content: 'workspace_read requires "path".', isError: true }
        const asMedia = args.asMedia === true
        const root = await ensureWorkspace(tc.context, tc.conversationId)
        const file = await readWorkspaceFile(tc.context, tc.conversationId, root, path)
        if (asMedia) {
          const mime = imageMimeFromKey(path)
          if (mime !== null) {
            const bytes = new TextEncoder().encode(file.content)
            const base64 = bytesToBase64(bytes)
            const url = clampDataUrlToMaxBytes(`data:${mime};base64,${base64}`, MAX_IMAGE_BYTES)
            if (url !== null) return { content: '', media: [{ type: 'image_url', image_url: { url } }] }
            return { content: `File '${path}' is an image over ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB — read it to the sandbox instead.`, isError: true }
          }
        }
        return { content: JSON.stringify(file) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'workspace_write',
    description: 'Create or replace one complete UTF-8 source file in the workspace. Use one call per file.',
    parameters: {
      path: stringSchema('Relative path in the workspace'),
      content: stringSchema('Complete file content'),
    },
    run: async (tc, args) => {
      try {
        const path = typeof args.path === 'string' ? args.path : ''
        const content = typeof args.content === 'string' ? args.content : ''
        if (!path) return { content: 'workspace_write requires "path".', isError: true }
        const root = await ensureWorkspace(tc.context, tc.conversationId)
        const result = await writeWorkspaceFile(tc.context, tc.conversationId, root, path, content)
        return { content: JSON.stringify(result) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'workspace_edit',
    description: 'Apply a multi-file apply_patch envelope (*** Begin Patch / *** End Patch) to the workspace.',
    parameters: { input: stringSchema('Patch text with *** Begin Patch / *** End Patch') },
    run: async (tc, args) => {
      try {
        const input = typeof args.input === 'string' ? args.input : ''
        if (!input) return { content: 'workspace_edit requires "input".', isError: true }
        const root = await ensureWorkspace(tc.context, tc.conversationId)
        const result = await editWorkspaceFiles(tc.context, tc.conversationId, root, input)
        return { content: result.text }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
  {
    name: 'workspace_run_command',
    description: 'Run a shell command in the workspace. Use for dependency installs, builds, tests and diagnostics. 示例：{ "command": "npm test", "timeout": 60 }。',
    parameters: {
      command: stringSchema('Shell command'),
      timeout: { type: 'number', description: 'Timeout in seconds (1-300, default 60)' },
    },
    run: async (tc, args) => {
      try {
        const command = typeof args.command === 'string' ? args.command : ''
        if (!command) return { content: 'workspace_run_command requires "command".', isError: true }
        const timeout = typeof args.timeout === 'number' ? args.timeout : 60
        // Bound the command by the turn deadline so a long build can never
        // overshoot the play timeout (abort checkpoints live in _llm/_tools).
        const boundedTimeout = clampTimeoutToDeadline(timeout, tc.deadlineAt)
        const root = await ensureWorkspace(tc.context, tc.conversationId)
        const result = await runWorkspaceCommand(tc.context, tc.conversationId, root, command, boundedTimeout, tc.signal)
        return { content: JSON.stringify(result) }
      } catch (error) {
        return { content: error instanceof Error ? error.message : String(error), isError: true }
      }
    },
  },
]

/**
 * Browser tools: the EdgeOne-native real-Chromium surface
 * (`context.sandbox.browser`), which `web_fetch` cannot replace (JS rendering,
 * screenshots, clicks, typing, in-page evaluation). Gated on the sandbox
 * exposing a `browser`; when it does not, each tool degrades to a clear error.
 */
const BROWSER_TOOLS: Array<{
  name: string
  description: string
  parameters: Record<string, unknown>
  run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }>
}> = [
  {
    name: 'browser_fetch',
    description: '用真实浏览器（Chromium）打开一个 URL，等待 JS 渲染后返回页面元信息（标题/URL）+ 渲染后的 HTML（截断到前 4K 字符）。适合需要 JS 执行后的页面内容（SPA、动态加载）；静态页面用 web_fetch 更省。',
    parameters: { url: stringSchema('要打开的 http(s) URL（必填）') },
    run: (tc, args) => browserFetchTool(tc.context, args),
  },
  {
    name: 'browser_screenshot',
    description: '对当前页面（或给定 url 打开后）截图。若平台返回 base64 图片，会存成 PNG blob（screenshots/<时间戳>.png）并返回 key，可用 blob_read key=… asMedia:true 调取看图。fullPage:true 截整页。',
    parameters: {
      url: optionalString('要打开并截图的 URL（可选；不传则截当前页面）'),
      fullPage: { type: 'boolean', description: 'Optional; true 截整页，默认只截当前视口' },
    },
    run: (tc, args) => browserScreenshotTool(tc.context, tc.conversationId, args),
  },
  {
    name: 'browser_click',
    description: '在当前页面上用 CSS 选择器点击一个元素（常用于网页交互，如点按钮/链接）。',
    parameters: { selector: stringSchema('要点击元素的 CSS 选择器（必填）') },
    run: (tc, args) => browserClickTool(tc.context, args),
  },
  {
    name: 'browser_type',
    description: '在当前页面上用 CSS 选择器定位输入框并输入文本。',
    parameters: {
      selector: stringSchema('目标输入框的 CSS 选择器（必填）'),
      text: stringSchema('要输入的文本（必填）'),
    },
    run: (tc, args) => browserTypeTool(tc.context, args),
  },
  {
    name: 'browser_evaluate',
    description: '在当前页面上下文执行一段 JavaScript 并返回其结果（结果会截断到前 4K 字符）。可用于读取页面状态、获取 DOM 数据、触发事件等。',
    parameters: { script: stringSchema('要在页面里执行的 JavaScript（必填）') },
    run: (tc, args) => browserEvaluateTool(tc.context, args),
  },
]

const SEARCH_TOOL: { name: string; description: string; parameters: Record<string, unknown>; run: (tc: ToolContext, args: Record<string, unknown>) => Promise<{ content: string; isError?: boolean }> } = {
  name: 'web_search',
  description: 'Search the web via AnySearch (anonymous, no API key needed). Returns titled result snippets. 示例：{ "query": "DeepSeek V4 发布", "max_results": 5 }。时间过滤：time_range（day/week/month/year）与 start_date/end_date 互斥，只能二选一；不传则不限定时间。',
  parameters: {
    query: stringSchema('Search query'),
    max_results: { type: 'number', description: 'Max results 1-20 (default 5)' },
    search_depth: { type: 'string', description: 'basic or advanced' },
    topic: { type: 'string', description: 'general or news' },
    time_range: { type: 'string', description: 'day/week/month/year（与 start_date/end_date 互斥，二选一，默认不限定时间）' },
    start_date: { type: 'string', description: 'YYYY-MM-DD（使用 start_date/end_date 时不要再传 time_range，二者互斥）' },
    end_date: { type: 'string', description: 'YYYY-MM-DD（使用 start_date/end_date 时不要再传 time_range，二者互斥）' },
  },
  run: (tc, args) => executeWebSearch('', args, tc.signal),
}

const FETCH_TOOL: ToolEntry = {
  name: 'web_fetch',
  description: '抓取网页正文内容（直接 fetch 页面 + 本地剥标签，无需 API key），输入 url 列表，返回每页标题+正文片段。示例：{ "urls": ["https://example.com/a", "https://example.com/b"] }。适合需要网页正文/特定页面的场景；web_search 适合找链接列表。',
  parameters: {
    urls: { type: 'array', description: '1-5 个要抓取的 URL（字符串数组，必填）', items: { type: 'string' } },
    max_chars: { type: 'number', description: '每页正文最多返回字符数（100-8000，默认 3000）' },
  },
  run: (tc, args) => executeWebFetch('', args, tc.signal),
}

const DOWNLOAD_TOOL: ToolEntry = {
  name: 'web_download',
  description: '下载一个 http(s) URL 的文件并存入 Blob（SSRF 防护，拒绝私有/内网地址；单文件 ≤25MB；超时 30s）。返回 blob_key、字节数、contentType。',
  parameters: {
    url: stringSchema('要下载的 http(s) URL（必填）'),
    blob_key: optionalString('存入 Blob 的 key（可选，默认按 URL 文件名生成）'),
  },
  run: (tc, args) => executeWebDownload(tc.context, tc.conversationId, args, tc.signal),
}

/**
 * `send_file_to_user`: the agent's explicit "give this blob file to the user"
 * exit. The tool run only REGISTERS the deliver intent (reads the blob key's
 * metadata, returns it via `ToolResult.deliverFile`); the actual download is
 * served at the end of the /chat turn through the `/file?key=…` endpoint, which
 * the frontend hits with the download URL. The file must be a conversation-scoped
 * blob (never `memory/`, never `_internal/`) so private memory cannot leak out.
 */
const SEND_FILE_TO_USER_TOOL: ToolEntry = {
  name: 'send_file_to_user',
  description:
    '把某个 blob 文件（blob key）发给用户：在 /chat 响应末尾附上一个下载地址，前端可据此下载/直接显示（图片可内联查看）。key 是文件在 Blob 里的键（如 "uploads/1234-photo.png"），通常来自消息/工具返回里告知的 key，别自己猜。只登记发送意图，真正下发由本轮响应完成；description 是可选的一句话说明。不能发送 memory/ 与 _internal/ 下的隐私内容。示例：{ "key": "uploads/1234-photo.png", "description": "这是截图" }。',
  parameters: {
    key: stringSchema('要发给用户的 blob key（Blob 里的键，如 uploads/…，通常来自消息告知的 key）'),
    description: optionalString('可选，给用户的一句话说明'),
  },
  run: (tc, args) => sendFileToUserTool(tc.context, tc.conversationId, args),
}

/**
 * `decline_response`: the model's explicit "I choose not to answer" exit. The
 * tool returns `declined: true` so the LLM loop ends the turn immediately with
 * no assistant text, persists a `kind:'declined'` history row, and (in chat)
 * emits a `declined` SSE event instead of an error. The loop never reaches the
 * forced-text last turn when this fires (tools are withheld there, so the model
 * MUST answer in words on the final round — decline is only legal mid-turn).
 */
const DECLINE_TOOL: ToolEntry = {
  name: 'decline_response',
  description:
    '当你判断用户无需回应、或你不应/不能回应（超出能力、敏感、不适合）时调用；调用后本轮立即结束，不产出文字。正常对话必须回复，不要滥用。',
  parameters: {
    reason: optionalString('可选的原因说明（≤100 字），会写进上下文让 AI 下次记得为什么拒绝'),
  },
  run: async (_tc, args) => {
    const reason = typeof args.reason === 'string' ? args.reason.trim().slice(0, 100) : ''
    return { content: '已选择不回应，本轮结束。', declined: true, declineReason: reason }
  },
}

export interface ToolRegistry {
  definitions: LlmToolDef[]
  run: ToolRunner
}

/** Build the full registry for a request (e.g. a heartbeat turn). */
export function buildTools(tc: ToolContext): ToolRegistry {
  const entries: ToolEntry[] = [
    ...BLOB_TOOLS,
    ...WORKSPACE_TOOLS,
    ...BROWSER_TOOLS,
    ...DIARY_TOOLS,
    ...buildDndTools(tc.context),
    ...CHATLOG_TOOLS,
    SEARCH_TOOL,
    FETCH_TOOL,
    DOWNLOAD_TOOL,
    SEND_FILE_TO_USER_TOOL,
    DECLINE_TOOL,
  ]
  // MCP tools: merged from the per-instance cache (warmed by `buildToolsAsync`
  // or a prior request). Each tool is namespaced `<server>_<name>` so it can
  // never shadow a handwritten tool. Never throws — a failed discovery simply
  // leaves the handwritten tools standing.
  const usedNames = new Set(entries.map((entry) => entry.name))
  for (const def of buildMcpTools(cachedMcpClients())) {
    if (usedNames.has(def.name)) continue
    usedNames.add(def.name)
    // MCP tools expose a FULL JSON Schema in `def.parameters` (`inputSchema`,
    // with `type` / `properties` / `required` / `$schema` / `additionalProperties`).
    // buildChatBody wraps every tool's parameters as
    //   { type: 'object', properties: <params>, required: Object.keys(<params>) },
    // so a full schema here would nest `properties: <entire schema>` and
    // `required: <schema top-level keys>` — a malformed schema that 400s the
    // DeepSeek gateway. Normalize to the flat property-map shape the handwritten
    // tools use (`{ key: <prop schema> }`): all keys become `required`, matching
    // the handwritten tools' "everything is required" semantics. Missing /
    // non-object properties degenerate to `{}` (valid, like a no-arg tool).
    const rawParams = def.parameters && typeof def.parameters === 'object'
      ? (def.parameters as Record<string, unknown>)
      : {}
    const mcpParams =
      rawParams.properties && typeof rawParams.properties === 'object'
        ? (rawParams.properties as Record<string, unknown>)
        : {}
    entries.push({
      name: def.name,
      description: def.description,
      parameters: mcpParams,
      run: (_tc, args) => def.run(args, _tc.signal),
    })
  }
  const definitions: LlmToolDef[] = entries.map((entry) => ({
    name: entry.name,
    description: entry.description,
    parameters: entry.parameters,
  }))
  const byName = new Map(entries.map((entry) => [entry.name, entry]))
  const run: ToolRunner = async (name, args, signal) => {
    if (signal?.aborted || tc.signal?.aborted) {
      const abort = new Error('Tool execution aborted')
      abort.name = 'AbortError'
      throw abort
    }
    const tool = byName.get(name)
    if (!tool) return { content: `Unknown tool: ${name}.`, isError: true }
    // Mark sandbox-backed calls before executing so a throw from the LLM loop
    // later can still know that the sandbox was actually touched.
    if (name.startsWith('workspace_')) tc.onWorkspaceTool?.(name)
    return tool.run(tc, args)
  }
  return { definitions, run }
}

/**
 * Async registry builder for production callers. Warms the MCP client cache
 * (best-effort — a failed discovery never throws, it just yields the handwritten
 * tools) and then delegates to the synchronous `buildTools`, which
 * merges the cached MCP tools. Kept separate from `buildTools` so existing
 * synchronous callers (and the test suite) are untouched.
 */
export async function buildToolsAsync(tc: ToolContext): Promise<ToolRegistry> {
  await discoverMcpClients(tc.context, tc.signal)
  return buildTools(tc)
}


