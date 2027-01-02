/* ==========================================================================
   Alive — 真实部署前端逻辑（对接 alive 自身内部 API）
   --------------------------------------------------------------------------
   对话与登录通过 fetch 访问同源部署的 alive 接口：
     POST /chat      发送消息（默认 SSE 流式；?stream=false 返回一次性 JSON）
     GET  /history   读取历史
     GET  /file      下载智能体发出的文件（需 Authorization 头）
     POST /stop      中断当前回合
   所有请求带 `Authorization: Bearer <token>` 与
   `Makers-Conversation-Id: <conversationId>` 头。
   ========================================================================== */
'use strict';

(() => {
  // -------------------------------------------------------------------------
  // 常量
  // -------------------------------------------------------------------------
  const TOKEN_KEY = 'alive.token';
  const SETTINGS_KEY = 'alive.settings';
  const CONVERSATION_KEY = 'alive.conversationId';

  const THEME_COLORS = {
    red: '#EF4444',
    orange: '#F97316',
    yellow: '#EAB308',
    green: '#22C55E',
    blue: '#3B82F6',
  };
  const MODES = ['light', 'system', 'dark'];
  const DEFAULT_SETTINGS = Object.freeze({
    themeMode: 'system',
    themeColor: 'red',
    customColor: '#7C5CFF',
    stream: true,
    thinking: true,
    tools: true,
    summary: true,
    heartbeat: true,
  });
  const BOOL_KEYS = ['stream', 'thinking', 'tools', 'summary', 'heartbeat'];
  const HEX_RE = /^#[0-9a-f]{6}$/i;
  // Kept in parity with the server: agents/chat.ts MAX_IMAGES_PER_REQUEST = 4
  // and MAX_FILES_PER_REQUEST = 4. One attachment contributes AT MOST one
  // image entry and one file entry (raster image → images[] + files[]; SVG →
  // files[] + rasterized PNG in images[]; plain file → files[] only), so 4
  // attachments never exceed either server cap.
  const MAX_ATTACHMENTS = 4;
  // Server per-file / per-image cap is 4MB (MAX_FILE_BYTES / MAX_IMAGE_BYTES);
  // pre-check on the client so the user gets a clear notice instead of a 400.
  const MAX_FILE_SIZE = 4 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // alive 服务端对单张图片的上限
  // Rasterization budget (svgToPngDataUrl): long edge and total pixels.
  const RASTER_MAX_EDGE = 1568;
  const RASTER_MAX_AREA = 4_000_000;
  const ABORTED = 'ABORTED';
  // SSE 结束哨兵
  const SSE_DONE = '[DONE]';
  const DONE_RE = /^\[DONE\]$/;

  // -------------------------------------------------------------------------
  // 纯函数核心（浏览器 + Node 双可用，便于 node:test 测试）
  // -------------------------------------------------------------------------
  /** SSE 字段行前缀：data/event/id/retry/冒号注释。用于识别事件边界。 */
  function isSSEFieldStart(line) {
    return (
      line === '' ||
      line.startsWith('data:') ||
      line.startsWith('event:') ||
      line.startsWith('id:') ||
      line.startsWith('retry:') ||
      line.startsWith(':')
    );
  }

  /**
   * 把 SSE 字节串按事件边界切成完整事件块，返回 `{ events, remainder }`。
   * `events` 是已闭合（以空行收尾）的事件块数组，`remainder` 是末尾尚未闭合的半截缓冲。
   * 事件以空行分隔；但空行后若紧跟的仍是上一事件 data 的续行（非新字段、非注释），
   * 则该空行属于 data 内容而非事件边界——这样 data 值里含 `\n\n` 时不会把事件切错块。
   * `\r\n` 与 `\n` 两种行分隔都被 `/\r?\n/` 识别。
   */
  function splitSSEEvents(text) {
    if (!text) return { events: [], remainder: '' };
    const lines = text.split(/\r?\n/);
    const blocks = [];
    let cur = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === '') {
        const next = lines[i + 1];
        if (next === undefined || isSSEFieldStart(next)) {
          // 空行后是结束或新事件 → 当前事件闭合。
          if (cur.length) blocks.push(cur);
          cur = [];
          continue;
        }
        // 空行后是 data 续行 → 空行是 data 内容的一部分，保留。
        cur.push('');
        continue;
      }
      cur.push(line);
    }
    return {
      events: blocks.map((b) => b.join('\n')),
      remainder: cur.join('\n'),
    };
  }

  /**
   * 把一个 SSE 字节串按事件边界解析成事件行。返回 `{ data:string }[]`。
   * 只关心 `data:` 行；多行 data 值按续行拼接（含内部空行）。空 data 行被过滤。
   */
  function parseSSEChunk(text) {
    if (!text) return [];
    // A block passed in may be ONE complete event without a trailing blank line
    // (splitSSEEvents leaves it in `remainder`), or several blank-separated
    // events. Parse both the isolated events and the trailing remainder.
    const { events: blocks, remainder } = splitSSEEvents(text);
    const all = remainder ? [...blocks, remainder] : blocks;
    const events = [];
    for (const block of all) {
      const lines = block.split(/\r?\n/);
      let data = '';
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const value = line.slice(5);
          // SSE 规定：data 行以单个空格开头时去掉该空格；空 data 行=空串。
          data += value.startsWith(' ') ? value.slice(1) : value;
        } else if (
          !line.startsWith('event:') &&
          !line.startsWith('id:') &&
          !line.startsWith('retry:') &&
          !line.startsWith(':')
        ) {
          // 续行：多行 data 值的一部分（SSE 以 \n 拼接）。
          data += (data ? '\n' : '') + line;
        }
        // 其它字段（event:/id:/retry:）对 /chat 无用，忽略。
      }
      if (data) events.push({ data });
    }
    return events;
  }

  /**
   * 把一条 SSE `data:` 原始串解析成事件对象。
   * `[DONE]` → `{ done:true }`；JSON → `{ done:false, type, content?, ... }`；
   * 非法 JSON → `{ done:false, type:'malformed', raw }`。
   */
  function parseSSELine(raw) {
    if (typeof raw !== 'string') return { done: false, type: 'malformed', raw };
    const value = raw.trim();
    if (DONE_RE.test(value)) return { done: true };
    if (!value) return { done: false, type: 'malformed', raw: '' };
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') {
        return Object.assign({ done: false }, parsed);
      }
      return { done: false, type: 'malformed', raw: value };
    } catch {
      return { done: false, type: 'malformed', raw: value };
    }
  }

  /**
   * 把 SSE 字节串解析成事件对象数组（先切块再逐条解析，供流式消费）。
   */
  function parseSSE(text) {
    return parseSSEChunk(text)
      .map((c) => c.data)
      .map(parseSSELine);
  }

  /**
   * 把一条 SSE 事件流中的 `data:` 数据累积成一个完整文本（供[手动]解析）。
   */
  function sseDataLines(text) {
    return parseSSEChunk(text).map((c) => c.data);
  }

  /**
   * 依据文件名/类型判断是图片还是普通文件。
   */
  function classifyMime(name, type) {
    const n = name || '';
    const t = (type || '').toLowerCase();
    const raster = /^image\/(png|jpe?g|gif|webp|bmp|avif)\b/.test(t);
    const isSvg = /\.svg$/i.test(n) || /^image\/svg(\+xml)?\b/.test(t);
    const isImage = (raster || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(n)) && !isSvg;
    return isImage ? 'image' : 'file';
  }

  /** Approximate decoded byte length of a base64 data URL (padding-aware). */
  function dataUrlByteLength(dataUrl) {
    if (typeof dataUrl !== 'string') return 0;
    const comma = dataUrl.indexOf(',');
    if (comma < 0) return 0;
    const b64 = dataUrl.slice(comma + 1);
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
  }

  /**
   * 把栅格化尺寸压进视觉预算：长边 ≤ maxEdge、总像素 ≤ maxArea，保持宽高比，
   * 绝不放大。尺寸非法时回落 512×512。纯函数，可在 node 里单测。
   */
  function fitRasterSize(w, h, maxEdge, maxArea) {
    const edge = maxEdge || RASTER_MAX_EDGE;
    const area = maxArea || RASTER_MAX_AREA;
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return { w: 512, h: 512 };
    let scale = Math.min(1, edge / Math.max(w, h));
    if (w * h * scale * scale > area) scale = Math.sqrt(area / (w * h));
    return {
      w: Math.max(1, Math.round(w * scale)),
      h: Math.max(1, Math.round(h * scale)),
    };
  }

  /**
   * 生成符合 alive 规范的 conversationId：
   * 6-36 字符，只含 [0-9a-zA-Z-_.]。形如 `conv_<hex 去连字符>`，总长 ≤ 36。
   */
  function generateConversationId() {
    let hex = '';
    try {
      if (crypto && typeof crypto.randomUUID === 'function') {
        hex = crypto.randomUUID().replace(/-/g, '');
      }
    } catch { /* fallthrough */ }
    if (hex.length < 6) {
      // 兜底：纯 JS 伪随机（够用即可，非加密需求）
      const rand = Math.random().toString(16).slice(2);
      hex = (rand + Math.random().toString(16).slice(2)).replace(/[^0-9a-f]/gi, '');
    }
    // 保证总长 ≤ 36（conv_ 前缀 5 字符 + hex ≤ 31）。
    return 'conv_' + hex.slice(0, 31);
  }

  /**
   * 把 File 对象转成 data URL 字符串（异步，读文件）。
   * 图片走 images[] 用原始 data URL；其它文件走 files[] 用 `data:...;base64,...`。
   */
  function fileToDataURL(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
      reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
  }

  // -------------------------------------------------------------------------
  // 安全 Markdown 渲染（纯函数：解析与链接消毒不依赖 DOM，node:test 可测）
  // 只支持安全子集：粗体/斜体/行内代码/代码块/标题/列表/链接/引用/分隔线。
  // 渲染阶段只用 createElement + textContent 构建 DOM，绝不 innerHTML 拼原文。
  // -------------------------------------------------------------------------
  function safeHref(url) {
    if (typeof url !== 'string') return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('mailto:')) return trimmed;
    if (lower.startsWith('#')) return trimmed; // 页内锚点
    // 无 scheme 的相对路径放行；带危险 scheme（javascript:/data:/vbscript: 等）一律拦截。
    if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return trimmed;
    return null;
  }

  /** 解析行内 token：粗体/斜体/行内代码/链接/纯文本。返回 token 数组。 */
  function parseInline(src) {
    const out = [];
    let buffer = '';
    const flush = () => { if (buffer) { out.push({ t: 'text', v: buffer }); buffer = ''; } };
    let i = 0;
    const n = src.length;
    while (i < n) {
      const ch = src[i];
      if (ch === '`') {
        const close = src.indexOf('`', i + 1);
        if (close !== -1) { flush(); out.push({ t: 'code', v: src.slice(i + 1, close) }); i = close + 1; continue; }
      }
      if (ch === '*' && src[i + 1] === '*') {
        const close = src.indexOf('**', i + 2);
        if (close !== -1) { flush(); out.push({ t: 'strong', children: parseInline(src.slice(i + 2, close)) }); i = close + 2; continue; }
      }
      if (ch === '*' && src[i + 1] !== '*') {
        const close = src.indexOf('*', i + 1);
        if (close !== -1) { flush(); out.push({ t: 'em', children: parseInline(src.slice(i + 1, close)) }); i = close + 1; continue; }
      }
      if (ch === '_' && src[i + 1] !== '_') {
        const close = src.indexOf('_', i + 1);
        if (close !== -1) { flush(); out.push({ t: 'em', children: parseInline(src.slice(i + 1, close)) }); i = close + 1; continue; }
      }
      if (ch === '[') {
        const closeB = src.indexOf(']', i + 1);
        if (closeB !== -1 && src[closeB + 1] === '(') {
          const closeP = src.indexOf(')', closeB + 2);
          if (closeP !== -1) {
            const label = src.slice(i + 1, closeB);
            const url = src.slice(closeB + 2, closeP);
            flush();
            out.push({ t: 'link', url, children: parseInline(label) });
            i = closeP + 1;
            continue;
          }
        }
      }
      buffer += ch;
      i++;
    }
    flush();
    return out;
  }

  const MD_BLOCK_START = /^\s*(#{1,6}\s|```|~~~|>|[-*+]\s|\d+\.\s)/;
  const MD_HR_RE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;

  function isBlockStart(line) {
    return MD_BLOCK_START.test(line) || MD_HR_RE.test(line);
  }

  /** 解析 Markdown 为块结构树（纯对象，供 DOM 渲染器消费）。 */
  function markdownToBlocks(md) {
    if (md == null) md = '';
    const lines = String(md).split(/\r?\n/);
    const blocks = [];
    let i = 0;
    const n = lines.length;
    while (i < n) {
      const line = lines[i];
      const fence = line.match(/^\s*(```+|~~~+)/);
      if (fence) {
        const mark = fence[1];
        const lang = line.slice(line.indexOf(mark) + mark.length).trim();
        const code = [];
        i++;
        while (i < n && !/^\s*(```+|~~~+)\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
        i++; // 跳过闭合围栏
        blocks.push({ type: 'code', lang, code: code.join('\n') });
        continue;
      }
      const heading = line.match(/^(\s{0,3})(#{1,6})\s+(.*)$/);
      if (heading) {
        blocks.push({ type: 'heading', level: heading[2].length, children: parseInline(heading[3]) });
        i++;
        continue;
      }
      if (MD_HR_RE.test(line)) { blocks.push({ type: 'hr' }); i++; continue; }
      if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (i < n && /^\s*>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
        blocks.push({ type: 'blockquote', blocks: markdownToBlocks(quote.join('\n')) });
        continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < n && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push({ type: 'item', children: parseInline(lines[i].replace(/^\s*[-*+]\s+/, '')) });
          i++;
        }
        blocks.push({ type: 'list', ordered: false, items });
        continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < n && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push({ type: 'item', children: parseInline(lines[i].replace(/^\s*\d+\.\s+/, '')) });
          i++;
        }
        blocks.push({ type: 'list', ordered: true, items });
        continue;
      }
      if (line.trim() === '' || isBlockStart(line)) { i++; continue; }
      // 段落：合并连续文本行直到空行或新块起点。
      const para = [];
      while (i < n && lines[i].trim() !== '' && !isBlockStart(lines[i])) { para.push(lines[i]); i++; }
      if (para.length) blocks.push({ type: 'paragraph', children: parseInline(para.join('\n')) });
    }
    return blocks;
  }

  /**
   * Reusable source-label classifier for a history message. Returns a display
   * label when the message was produced by a non-user source (heartbeat
   * introspection, timer wake, think/dream/play logs, …), or null for ordinary
   * user-driven chat replies. Reads `metadata.logKind` (the appendLog marker
   * that has existed since the start) so OLD rows and future log kinds are
   * recognised automatically without new backend fields.
   */
  function sourceLabelOf(m) {
    if (!m || typeof m !== 'object') return null;
    if (m.role !== 'assistant' && m.kind !== 'assistant') return null;
    const md = m.metadata;
    if (!md || typeof md !== 'object') return null;
    const logKind = typeof md.logKind === 'string' ? md.logKind : '';
    if (!logKind || logKind === 'chat') return null;
    const LABELS = { heartbeat: '心跳', timer: '定时', think: '思考', dream: '梦', play: '自娱' };
    return LABELS[logKind] || logKind;
  }

  const CORE = {
    parseSSEChunk,
    parseSSELine,
    parseSSE,
    sseDataLines,
    splitSSEEvents,
    classifyMime,
    isSvgAttachment,
    svgToPngDataUrl,
    generateConversationId,
    fileToDataURL,
    buildRequestBody,
    dataUrlByteLength,
    fitRasterSize,
    planHistoryOps,
    deliveredFileFromKey,
    safeHref,
    parseInline,
    markdownToBlocks,
    sourceLabelOf,
    MAX_FILE_SIZE,
    MAX_IMAGE_BYTES,
    MAX_ATTACHMENTS,
  };

  // -------------------------------------------------------------------------
  // 小工具
  // -------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  function safeGet(area, key) {
    try { return window[area].getItem(key); } catch { return null; }
  }
  function safeSet(area, key, value) {
    try { window[area].setItem(key, value); return true; } catch { return false; }
  }
  function safeRemove(area, key) {
    try { window[area].removeItem(key); } catch { /* ignore */ }
  }

  function systemDark() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch { return false; }
  }
  function resolveTheme(mode) {
    if (mode === 'dark') return 'dark';
    if (mode === 'light') return 'light';
    return systemDark() ? 'dark' : 'light';
  }

  /** WCAG 相对亮度 → 选择强调色上的文字颜色 */
  function onAccent(hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255;
    const g = parseInt(hex.slice(3, 5), 16) / 255;
    const b = parseInt(hex.slice(5, 7), 16) / 255;
    const lin = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    const L = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    return (1.05 / (L + 0.05)) >= 3 ? '#FFFFFF' : '#111111';
  }

  function normalizeHex(value) {
    return typeof value === 'string' && HEX_RE.test(value) ? value.toLowerCase() : null;
  }

  function formatSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    const kb = n / 1024;
    if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
    const mb = kb / 1024;
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }

  function makeSnippet(input) {
    if (!input) return '（仅附件）';
    const collapsed = input.replace(/\s+/g, ' ');
    return collapsed.slice(0, 26) + (input.length > 26 ? '…' : '');
  }

  // -------------------------------------------------------------------------
  // 内联 SVG（仅静态常量，通过 <template> 克隆，不拼接任何用户数据）
  // -------------------------------------------------------------------------
  const SVG_SRC = {
    file: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    image: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="M21 15.5l-4.6-4.6L6.5 20"/></svg>',
    search: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-3.7-3.7"/></svg>',
    spark: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 3.5l1.8 5.2 5.2 1.8-5.2 1.8L11 17.5l-1.8-5.2L4 10.5l5.2-1.8z"/><path d="M18.5 15.5l.7 1.9 1.9.7-1.9.7-.7 1.9-.7-1.9-1.9-.7 1.9-.7z"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.2 4.2L19 7"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6L6 18"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    thought: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4.2a4.8 4.8 0 0 0-4.4 6.7A3.4 3.4 0 0 0 9 17.4h6a3.4 3.4 0 0 0 1.4-6.5A4.8 4.8 0 0 0 12 4.2z"/><path d="M10 20.3h4"/></svg>',
  };

  function iconEl(name, size) {
    const tpl = document.createElement('template');
    tpl.innerHTML = SVG_SRC[name] || '';
    const svg = tpl.content.firstElementChild;
    if (svg && size) {
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
    }
    return svg;
  }

  // -------------------------------------------------------------------------
  // 设置：读取（逐字段校验）/ 写入
  // -------------------------------------------------------------------------
  function normalizeSettings(raw) {
    const out = { ...DEFAULT_SETTINGS };
    if (raw && typeof raw === 'object') {
      if (MODES.includes(raw.themeMode)) out.themeMode = raw.themeMode;
      if (typeof raw.themeColor === 'string'
        && (Object.prototype.hasOwnProperty.call(THEME_COLORS, raw.themeColor) || raw.themeColor === 'custom')) {
        out.themeColor = raw.themeColor;
      }
      const hex = normalizeHex(raw.customColor);
      if (hex) out.customColor = hex;
      for (const k of BOOL_KEYS) {
        if (typeof raw[k] === 'boolean') out[k] = raw[k];
      }
    }
    return out;
  }

  let memorySettings = { ...DEFAULT_SETTINGS };

  function loadSettings() {
    const raw = safeGet('localStorage', SETTINGS_KEY);
    if (raw === null) return { ...memorySettings };
    try {
      memorySettings = normalizeSettings(JSON.parse(raw));
    } catch {
      /* 解析失败：保留上一次可用的内存值（首次即默认值） */
    }
    return { ...memorySettings };
  }

  function saveSettings() {
    memorySettings = { ...state.settings };
    safeSet('localStorage', SETTINGS_KEY, JSON.stringify(state.settings));
  }

  // -------------------------------------------------------------------------
  // 全局状态
  // -------------------------------------------------------------------------
  const state = {
    authed: false,
    view: 'chat',
    settings: loadSettings(),
    messages: [],
    composer: { attachments: [] },
    run: null,
  };
  let attachmentSeq = 0;
  let composerErrorTimer = 0;
  // 所有在渲染中创建的智能体文件对象（含 blobUrl），resetConversation 统一回收。
  let assistantFileRefs = new Set();

  // DOM 引用
  const el = {};

  // -------------------------------------------------------------------------
  // 主题与设置生效
  // -------------------------------------------------------------------------
  function accentHex(s = state.settings) {
    return s.themeColor === 'custom' ? s.customColor : THEME_COLORS[s.themeColor];
  }

  function applySettingsEffects() {
    const s = state.settings;
    const root = document.documentElement;
    const resolved = resolveTheme(s.themeMode);
    const accent = accentHex(s);

    root.dataset.theme = resolved;
    root.dataset.themeMode = s.themeMode;
    root.dataset.thinking = s.thinking ? 'on' : 'off';
    root.dataset.tools = s.tools ? 'on' : 'off';
    root.dataset.summary = s.summary ? 'on' : 'off';

    root.style.setProperty('--accent', accent);
    root.style.setProperty('--on-accent', onAccent(accent));
    root.style.setProperty('--custom-color', s.customColor);
    root.style.setProperty('--custom-on', onAccent(s.customColor));
    root.style.colorScheme = resolved;
  }

  function syncSettingsUI() {
    const s = state.settings;

    el.themeModeGroup.dataset.active = String(Math.max(0, MODES.indexOf(s.themeMode)));
    el.themeModeGroup.querySelectorAll('.mode-btn').forEach((btn) => {
      const checked = btn.dataset.mode === s.themeMode;
      btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      btn.tabIndex = checked ? 0 : -1;
    });

    el.swatches.querySelectorAll('.swatch[data-color]').forEach((btn) => {
      const hex = THEME_COLORS[btn.dataset.color];
      // 显式设定 --c（预设色）与对勾颜色，保证 5 个预设色板始终正确显示。
      btn.style.setProperty('--c', hex);
      btn.style.color = onAccent(hex);
      btn.setAttribute('aria-checked', btn.dataset.color === s.themeColor ? 'true' : 'false');
    });

    const upperCustom = s.customColor.toUpperCase();
    el.swatchCustom.setAttribute('aria-checked', s.themeColor === 'custom' ? 'true' : 'false');
    el.swatchCustom.setAttribute('title', `自定义主题色 ${upperCustom}`);
    el.swatchCustom.setAttribute('aria-label', `自定义主题色 ${upperCustom}`);
    if (el.customColorInput.value.toLowerCase() !== s.customColor) el.customColorInput.value = s.customColor;
    el.customHex.textContent = (s.themeColor === 'custom' ? s.customColor : accentHex(s)).toUpperCase();

    el.swatches.querySelectorAll('.swatch').forEach((sw) => {
      const value = sw.dataset.color || 'custom';
      sw.tabIndex = value === s.themeColor ? 0 : -1;
    });

    el.switches.forEach((sw) => {
      const key = sw.dataset.setting;
      sw.setAttribute('aria-checked', s[key] ? 'true' : 'false');
    });
  }

  function setThemeMode(mode) {
    if (!MODES.includes(mode)) return;
    state.settings.themeMode = mode;
    applySettingsEffects();
    saveSettings();
    syncSettingsUI();
  }

  function selectThemeColor(color) {
    if (color !== 'custom' && !Object.prototype.hasOwnProperty.call(THEME_COLORS, color)) return;
    state.settings.themeColor = color;
    applySettingsEffects();
    saveSettings();
    syncSettingsUI();
  }

  function setBoolSetting(key, value) {
    if (!BOOL_KEYS.includes(key)) return;
    state.settings[key] = !!value;
    applySettingsEffects();
    saveSettings();
    syncSettingsUI();
  }

  // -------------------------------------------------------------------------
  // 认证与对话 ID
  // -------------------------------------------------------------------------
  function readStoredToken() {
    const local = safeGet('localStorage', TOKEN_KEY);
    const session = safeGet('sessionStorage', TOKEN_KEY);
    return local || session || '';
  }

  function persistToken(remember) {
    if (remember) {
      safeSet('localStorage', TOKEN_KEY, state.token);
      safeRemove('sessionStorage', TOKEN_KEY);
    } else {
      safeSet('sessionStorage', TOKEN_KEY, state.token);
      safeRemove('localStorage', TOKEN_KEY);
    }
  }

  function clearToken() {
    safeRemove('localStorage', TOKEN_KEY);
    safeRemove('sessionStorage', TOKEN_KEY);
  }

  /** 取当前 token（内存优先，其次存储）。 */
  function currentToken() {
    if (state.token) return state.token;
    return readStoredToken();
  }

  /** 取 conversationId：存在则复用，否则生成并持久化。 */
  function ensureConversationId() {
    const existing = safeGet('localStorage', CONVERSATION_KEY);
    if (existing && existing.length >= 6 && existing.length <= 36 && /^[0-9a-zA-Z-_.]+$/.test(existing)) {
      return existing;
    }
    const fresh = generateConversationId();
    safeSet('localStorage', CONVERSATION_KEY, fresh);
    return fresh;
  }

  function clearConversationId() {
    safeRemove('localStorage', CONVERSATION_KEY);
  }

  /** 构造带鉴权的请求头。 */
  function authHeaders(conversationId, json) {
    const headers = {
      'Authorization': `Bearer ${currentToken()}`,
      'Makers-Conversation-Id': conversationId,
    };
    if (json) headers['Content-Type'] = 'application/json';
    return headers;
  }

  /** 试探 /history 校验 token：401 → false，其余视为可用。 */
  async function verifyToken() {
    const conversationId = ensureConversationId();
    let res;
    try {
      res = await fetch(`/history?days=7&limit=1&include=all`, { headers: authHeaders(conversationId, false) });
    } catch (e) {
      return { ok: false, error: '网络错误：无法连接 alive 服务' };
    }
    if (res.status === 401) return { ok: false, error: '令牌不正确，请再试一次' };
    if (!res.ok) return { ok: true, error: null }; // 服务可达即可进（历史缺失不代表令牌错）
    return { ok: true, error: null };
  }

  // -------------------------------------------------------------------------
  // 认证：登录 / 退出
  // -------------------------------------------------------------------------
  function showLogin(options = {}) {
    state.authed = false;
    el.app.hidden = true;
    el.login.hidden = false;

    el.loginError.textContent = '';
    el.tokenWrap.classList.remove('is-error');
    el.tokenInput.value = '';
    el.tokenInput.type = 'password';
    el.tokenToggle.setAttribute('aria-pressed', 'false');
    el.tokenToggle.setAttribute('aria-label', '显示令牌');
    el.tokenToggle.setAttribute('title', '显示令牌');

    if (options.focus) el.tokenInput.focus();
  }

  function showLoginError(message) {
    el.loginError.textContent = message || '令牌不正确，请再试一次';
    el.tokenWrap.classList.add('is-error');
    el.loginCard.classList.remove('shake');
    void el.loginCard.offsetWidth;
    el.loginCard.classList.add('shake');
    el.tokenInput.focus();
  }

  function clearLoginError() {
    if (el.loginError.textContent) el.loginError.textContent = '';
    if (el.tokenWrap.classList.contains('is-error')) el.tokenWrap.classList.remove('is-error');
  }

  function enterApp(options = {}) {
    state.authed = true;
    el.login.hidden = true;
    el.app.hidden = false;

    applySettingsEffects();
    syncSettingsUI();
    setView('chat');
    updateSendState();

    // 进入对话视图后加载历史
    loadHistory().catch((err) => {
      console.error('[alive] 加载历史失败：', err);
    });

    if (options.focusComposer) el.composerInput.focus();
  }

  // -------------------------------------------------------------------------
  // 视图切换
  // -------------------------------------------------------------------------
  function setView(view) {
    if (view !== 'chat' && view !== 'settings') return;
    state.view = view;
    const isChat = view === 'chat';

    el.viewChat.hidden = !isChat;
    el.viewSettings.hidden = isChat;

    el.navTabs.dataset.active = isChat ? '0' : '1';
    el.tabChat.setAttribute('aria-selected', isChat ? 'true' : 'false');
    el.tabSettings.setAttribute('aria-selected', isChat ? 'false' : 'true');
    el.tabChat.tabIndex = isChat ? 0 : -1;
    el.tabSettings.tabIndex = isChat ? -1 : 0;
  }

  // -------------------------------------------------------------------------
  // 附件（待发送）
  // -------------------------------------------------------------------------
  function showComposerError(message) {
    el.composerError.textContent = message;
    if (composerErrorTimer) clearTimeout(composerErrorTimer);
    composerErrorTimer = setTimeout(() => {
      el.composerError.textContent = '';
      composerErrorTimer = 0;
    }, 3000);
  }

  function classifyFile(file) {
    const name = file.name || '';
    const type = file.type || '';
    return CORE.classifyMime(name, type);
  }

  function addFiles(fileList) {
    const incoming = Array.from(fileList || []);
    if (!incoming.length) return;

    let notice = '';
    for (const file of incoming) {
      if (state.composer.attachments.length >= MAX_ATTACHMENTS) {
        notice = `最多添加 ${MAX_ATTACHMENTS} 个附件`;
        break;
      }
      const kind = classifyFile(file);
      const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_FILE_SIZE;
      if (Number(file.size) > limit) {
        notice = `「${file.name || '未命名文件'}」超过 ${Math.round(limit / 1024 / 1024)}MB，未添加`;
        continue;
      }
      let url = null;
      if (kind === 'image') {
        try { url = URL.createObjectURL(file); } catch { url = null; }
      }
      state.composer.attachments.push({
        id: ++attachmentSeq,
        kind: kind === 'image' && url ? 'image' : 'file',
        name: file.name || (kind === 'image' ? '粘贴的图片' : '未命名文件'),
        size: Number(file.size) || 0,
        type: file.type || '',
        url,
        // 保留 File/Blob 引用，发送时一次 FileReader.readAsDataURL 即可，避免两次转换。
        blob: file,
      });
    }

    if (notice) showComposerError(notice);
    renderComposerAttachments();
    updateSendState();
  }

  function removeComposerAttachment(id) {
    const idx = state.composer.attachments.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const [att] = state.composer.attachments.splice(idx, 1);
    if (att.url) {
      try { URL.revokeObjectURL(att.url); } catch { /* ignore */ }
    }
    renderComposerAttachments();
    updateSendState();
    el.composerInput.focus();
  }

  function buildFileChipContent(att, iconSize) {
    const frag = document.createDocumentFragment();
    const ic = document.createElement('span');
    ic.className = 'att-icon';
    ic.appendChild(iconEl('file', iconSize));
    const meta = document.createElement('span');
    meta.className = 'att-meta';
    const name = document.createElement('span');
    name.className = 'att-name';
    name.textContent = att.name;
    name.title = att.name;
    const size = document.createElement('span');
    size.className = 'att-size';
    size.textContent = formatSize(att.size);
    meta.append(name, size);
    frag.append(ic, meta);
    return frag;
  }

  function renderComposerAttachments() {
    const list = state.composer.attachments;
    el.composerAttachments.replaceChildren();
    el.composerAttachments.hidden = list.length === 0;
    for (const att of list) {
      const chip = document.createElement('div');
      chip.className = 'att-chip ' + (att.kind === 'image' ? 'is-image' : 'is-file');
      if (att.kind === 'image') {
        const img = document.createElement('img');
        img.src = att.url;
        img.alt = att.name;
        img.draggable = false;
        chip.appendChild(img);
      } else {
        chip.appendChild(buildFileChipContent(att, 18));
      }
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'att-remove';
      rm.setAttribute('aria-label', `移除附件 ${att.name}`);
      rm.title = '移除附件';
      rm.appendChild(iconEl('close'));
      rm.addEventListener('click', () => removeComposerAttachment(att.id));
      chip.appendChild(rm);
      el.composerAttachments.appendChild(chip);
    }
  }

  // -------------------------------------------------------------------------
  // 输入框 / 发送按钮
  // -------------------------------------------------------------------------
  const TEXTAREA_MAX_H = 192;

  function autosize() {
    const ta = el.composerInput;
    ta.style.height = 'auto';
    const next = Math.min(ta.scrollHeight, TEXTAREA_MAX_H);
    ta.style.height = next + 'px';
    ta.style.overflowY = ta.scrollHeight > TEXTAREA_MAX_H ? 'auto' : 'hidden';
  }

  function updateSendState() {
    const btn = el.sendBtn;
    if (state.run) {
      btn.disabled = false;
      btn.classList.add('is-stop');
      btn.setAttribute('aria-label', '停止生成');
      btn.setAttribute('title', '停止生成');
      return;
    }
    btn.classList.remove('is-stop');
    const ready = el.composerInput.value.trim().length > 0 || state.composer.attachments.length > 0;
    btn.disabled = !ready;
    btn.setAttribute('aria-label', '发送');
    btn.setAttribute('title', '发送');
  }

  function stopRun() {
    if (state.run) state.run.abort();
  }

  function submitComposer() {
    if (state.run) return;
    const text = el.composerInput.value.trim();
    const attachments = state.composer.attachments.slice();
    if (!text && attachments.length === 0) return;

    el.composerInput.value = '';
    state.composer.attachments = [];
    autosize();
    renderComposerAttachments();
    if (el.composerError.textContent) el.composerError.textContent = '';

    startExchange(text, attachments);
  }

  // -------------------------------------------------------------------------
  // 消息 DOM
  // -------------------------------------------------------------------------
  function isNearBottom() {
    return el.chatScroll.scrollHeight - el.chatScroll.scrollTop - el.chatScroll.clientHeight <= 72;
  }
  function scrollToBottom() {
    el.chatScroll.scrollTop = el.chatScroll.scrollHeight;
  }
  function withAutoScroll(fn) {
    const stick = isNearBottom();
    fn();
    if (stick) scrollToBottom();
  }

  function buildUserAttachment(att) {
    if (att.kind === 'image' && att.url) {
      const tile = document.createElement('div');
      tile.className = 'att-tile is-image';
      const img = document.createElement('img');
      img.src = att.url;
      img.alt = att.name || '图片附件';
      img.draggable = false;
      img.loading = 'lazy';
      img.addEventListener('load', () => { if (isNearBottom()) scrollToBottom(); });
      tile.appendChild(img);
      return tile;
    }
    const chip = document.createElement('div');
    chip.className = 'att-tile is-file';
    chip.appendChild(buildFileChipContent(att, 16));
    return chip;
  }

  function addUserMessage(text, attachments) {
    el.chatEmpty.hidden = true;
    const wrap = document.createElement('div');
    wrap.className = 'msg-user';

    if (attachments.length) {
      const row = document.createElement('div');
      row.className = 'msg-attachments';
      for (const att of attachments) row.appendChild(buildUserAttachment(att));
      wrap.appendChild(row);
    }
    if (text) {
      const t = document.createElement('div');
      t.className = 'msg-text';
      t.textContent = text;
      wrap.appendChild(t);
    }
    el.messages.appendChild(wrap);
  }

  // ----- 助手消息 -----
  function createAssistant() {
    const root = document.createElement('div');
    root.className = 'msg-assistant is-generating';

    const body = document.createElement('div');
    body.className = 'assistant-body';

    const actions = document.createElement('div');
    actions.className = 'msg-actions';

    root.append(body);

    return {
      root,
      body,
      actions,
      run: null,
      finalized: false,
      thinking: null,
      tools: null,
      toolRows: [],
      pendingToolRows: [], // 本回合已收到 tool_call、等待 tool_result 配对的工具行（队首配对）。
      answer: null,
      paragraphs: [],
      plainParagraphs: [],
      summary: null,
      files: null,
      fileRefs: [], // 智能体发的文件对象（含 blobUrl），finalize/reset 时统一回收
    };
  }

  // ----- 思考块 -----
  function ensureThinking(a) {
    if (a.thinking) return a.thinking;
    const wrap = document.createElement('div');
    wrap.className = 'thinking';

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'thinking-head';
    head.setAttribute('aria-expanded', 'false');

    const ic = iconEl('thought');
    ic.classList.add('thinking-icon');
    const label = document.createElement('span');
    label.className = 'thinking-label';
    label.textContent = '思考中…';
    const chev = iconEl('chevron');
    chev.classList.add('thinking-chev');
    head.append(ic, label, chev);

    const body = document.createElement('div');
    body.className = 'thinking-body';
    const inner = document.createElement('div');
    inner.className = 'thinking-body-inner';
    const text = document.createElement('div');
    text.className = 'thinking-text';
    inner.appendChild(text);
    body.appendChild(inner);
    wrap.append(head, body);

    head.addEventListener('click', () => {
      setThinkingOpen(a.thinking, !wrap.classList.contains('is-open'));
    });

    // 稳定顺序：思考 → 工具 → 正文。思考块始终插在工具/正文之前。
    if (a.tools) a.body.insertBefore(wrap, a.tools);
    else if (a.answer) a.body.insertBefore(wrap, a.answer);
    else a.body.appendChild(wrap);

    a.thinking = { wrap, head, label, text, done: false };
    return a.thinking;
  }

  function setThinkingOpen(t, open) {
    if (!t) return;
    t.wrap.classList.toggle('is-open', open);
    t.head.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  // ----- 工具调用 -----
  function makeSpinner() {
    const sp = document.createElement('span');
    sp.className = 'tool-spinner';
    sp.setAttribute('aria-hidden', 'true');
    return sp;
  }

  /** 折叠/展开工具卡片（默认折叠，头部为按钮，支持键盘操作，ARIA 齐全）。 */
  function createToolRow(spec) {
    const row = document.createElement('div');
    row.className = 'tool-row is-pending';
    row.setAttribute('role', 'listitem');

    // 头部按钮：icon + 标题 + 状态 + 折叠箭头。
    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'tool-head';
    head.setAttribute('aria-expanded', 'false');
    head.setAttribute('aria-controls', '');

    const icon = document.createElement('span');
    icon.className = 'tool-icon';
    icon.appendChild(iconEl(spec.icon || 'search', 16));

    const title = document.createElement('span');
    title.className = 'tool-title';
    title.textContent = spec.title;

    const status = document.createElement('span');
    status.className = 'tool-status';

    const chev = iconEl('chevron');
    chev.classList.add('tool-chev');
    chev.setAttribute('aria-hidden', 'true');

    head.append(icon, title, status, chev);

    // 可折叠正文：入参（输入）与输出分区。
    const body = document.createElement('div');
    body.className = 'tool-body';
    const bodyInner = document.createElement('div');
    bodyInner.className = 'tool-body-inner';
    const bodyPad = document.createElement('div');
    bodyPad.className = 'tool-body-pad';

    const argsWrap = document.createElement('div');
    argsWrap.className = 'tool-sec tool-args-sec';
    const argsLabel = document.createElement('div');
    argsLabel.className = 'tool-sec-label';
    argsLabel.textContent = '入参';
    const args = document.createElement('pre');
    args.className = 'tool-args';
    args.textContent = spec.args || '（无参数）';
    argsWrap.append(argsLabel, args);

    const resultWrap = document.createElement('div');
    resultWrap.className = 'tool-sec tool-result-sec';
    const resultLabel = document.createElement('div');
    resultLabel.className = 'tool-sec-label';
    resultLabel.textContent = '输出';
    const result = document.createElement('pre');
    result.className = 'tool-result';
    result.textContent = spec.result || '（等待结果）';
    resultWrap.append(resultLabel, result);

    bodyPad.append(argsWrap, resultWrap);
    bodyInner.appendChild(bodyPad);
    body.appendChild(bodyInner);

    row.append(head, body);
    row.setAttribute('aria-label', `${spec.title}，等待中`);

    head.addEventListener('click', () => {
      const open = row.classList.toggle('is-open');
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    const api = {
      row,
      spec,
      setRunning() {
        row.classList.remove('is-pending', 'is-done', 'is-cancelled');
        row.classList.add('is-running');
        status.replaceChildren(makeSpinner());
        const t = document.createElement('span');
        t.className = 'tool-status-text';
        t.textContent = '运行中';
        status.appendChild(t);
        row.setAttribute('aria-label', `${spec.title}，运行中`);
      },
      setDone() {
        row.classList.remove('is-pending', 'is-running', 'is-cancelled');
        row.classList.add('is-done');
        const c = document.createElement('span');
        c.className = 'tool-check';
        c.appendChild(iconEl('check'));
        status.replaceChildren(c);
        if (spec.result) result.textContent = spec.result;
        resultLabel.textContent = spec.result ? '输出' : '无结果';
        row.setAttribute('aria-label', `${spec.title}，已完成`);
      },
      setCancelled() {
        row.classList.remove('is-pending', 'is-running', 'is-done');
        row.classList.add('is-cancelled');
        status.textContent = '已取消';
        row.setAttribute('aria-label', `${spec.title}，已取消`);
      },
      isFinished() {
        return row.classList.contains('is-done') || row.classList.contains('is-cancelled');
      },
    };
    return api;
  }

  function ensureToolGroup(a) {
    if (!a.tools) {
      a.tools = document.createElement('div');
      a.tools.className = 'tool-group';
      a.tools.setAttribute('role', 'list');
      a.tools.setAttribute('aria-label', '工具调用');
      // 稳定顺序：思考 → 工具 → 正文。工具组始终在正文之前、思考之后。
      if (a.answer) a.body.insertBefore(a.tools, a.answer);
      else a.body.appendChild(a.tools);
    }
    return a.tools;
  }

  // ----- 正文 -----
  function ensureAnswer(a) {
    if (!a.answer) {
      a.answer = document.createElement('div');
      a.answer.className = 'answer';
      // 正文固定最后（在思考/工具组之后），保持 思考 → 工具 → 正文。
      a.body.appendChild(a.answer);
    }
    return a.answer;
  }

  // ----- 摘要 -----
  function appendSummary(a, items) {
    const box = document.createElement('div');
    box.className = 'summary';
    const title = document.createElement('div');
    title.className = 'summary-title';
    title.textContent = '摘要';
    const ul = document.createElement('ul');
    ul.className = 'summary-list';
    for (const it of items) {
      const li = document.createElement('li');
      li.textContent = it;
      ul.appendChild(li);
    }
    box.append(title, ul);
    a.body.appendChild(box);
    a.summary = box;
  }

  // ----- 智能体发的文件卡片 -----
  /**
   * 渲染一个智能体发出的文件：图片用 <img>（src 为已鉴权的 blob URL 或 data URL），
   * 其它文件给下载链接。卡片里保留一个可点击重取按钮以防 blob 过期。
   */
  function appendFileCard(a, file) {
    if (!a.files) {
      a.files = document.createElement('div');
      a.files.className = 'file-group';
      a.files.setAttribute('role', 'list');
      a.files.setAttribute('aria-label', '文件');
      a.body.appendChild(a.files);
    }
    // 记录文件对象引用，finalize/reset 时统一回收其 blob URL。
    a.fileRefs.push(file);
    assistantFileRefs.add(file);
    const card = document.createElement('div');
    card.className = 'file-card ' + (file.mime && file.mime.startsWith('image/') ? 'is-image' : 'is-file');
    card.setAttribute('role', 'listitem');

    const title = document.createElement('div');
    title.className = 'file-title';
    title.textContent = file.name || '文件';

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = formatSize(file.size);

    if (file.mime && file.mime.startsWith('image/')) {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'file-image';
      const img = document.createElement('img');
      img.alt = file.name || '图片';
      img.loading = 'lazy';
      img.draggable = false;
      if (file.blobUrl) {
        img.src = file.blobUrl;
      } else if (file.dataUrl) {
        img.src = file.dataUrl;
      } else {
        img.classList.add('is-loading');
        loadFileIntoImage(file, img);
      }
      // 图片释放（被浏览器卸载/从 DOM 移除）时兜底回收 blob URL。
      img.onunload = () => { if (file && file.blobUrl) revokeFileBlob(file); };
      imgWrap.appendChild(img);
      card.appendChild(imgWrap);
    } else {
      const ic = document.createElement('span');
      ic.className = 'file-icon';
      ic.appendChild(iconEl('file', 18));
      card.appendChild(ic);
    }

    const row = document.createElement('div');
    row.className = 'file-row';
    row.append(title, meta);

    const dl = document.createElement('a');
    dl.className = 'file-download';
    dl.textContent = '下载';
    dl.href = '#';
    dl.setAttribute('aria-label', `下载 ${file.name || '文件'}`);
    dl.addEventListener('click', (e) => {
      e.preventDefault();
      downloadAuthFile(file);
    });
    row.appendChild(dl);

    card.appendChild(row);
    a.files.appendChild(card);

    if (file.description) {
      const desc = document.createElement('div');
      desc.className = 'file-desc';
      desc.textContent = file.description;
      card.appendChild(desc);
    }
    return card;
  }

  /** 预取鉴权图片到 blob URL，成功后回填 img.src。 */
  async function loadFileIntoImage(file, img) {
    try {
      const url = await resolveAuthFileUrl(file);
      if (img && url) {
        img.src = url;
        img.classList.remove('is-loading');
      }
    } catch (err) {
      if (img) {
        img.classList.remove('is-loading');
        img.classList.add('is-error');
        img.alt = '图片加载失败';
      }
      console.error('[alive] 加载文件失败：', err);
    }
  }

  /**
   * 从 send_file_to_user 的 key 推断下载卡片的元数据（纯函数，可测）：
   * - name 取 basename，并去掉时间戳前缀（`uploads/123-foo.png` → `foo.png`）
   * - mime 从扩展名推断（png/jpg/jpeg/gif/webp → 对应 image/*，其它 → application/octet-stream）
   */
  function deliveredFileFromKey(key) {
    const raw = String(key == null ? '' : key);
    let name = raw.replace(/\\/g, '/').split('/').pop() || raw;
    name = name.replace(/^\d+-/, '');
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    const MIME_BY_EXT = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
    };
    return {
      key: raw,
      name,
      mime: MIME_BY_EXT[ext] || 'application/octet-stream',
    };
  }

  /**
   * 历史记录里重建 send_file_to_user 的下载卡片（不依赖 assistant 对象 a）。
   * 追加到 tool 记录所属的 group 里：图片异步取 blob URL 渲染，文件给下载按钮。
   * 全部用 createElement + textContent，绝不 innerHTML 拼 key/name（防 XSS）。
   */
  function appendHistoryDeliveredFile(group, key) {
    const file = deliveredFileFromKey(key);
    file.url = `/file?key=${encodeURIComponent(file.key)}`;
    const isImage = file.mime.startsWith('image/');

    const files = document.createElement('div');
    files.className = 'file-group';
    files.setAttribute('role', 'list');
    files.setAttribute('aria-label', '文件');

    const card = document.createElement('div');
    card.className = 'file-card ' + (isImage ? 'is-image' : 'is-file');
    card.setAttribute('role', 'listitem');

    const title = document.createElement('div');
    title.className = 'file-title';
    title.textContent = file.name || '文件';

    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = isImage ? '图片' : '文件';

    if (isImage) {
      const imgWrap = document.createElement('div');
      imgWrap.className = 'file-image';
      const img = document.createElement('img');
      img.alt = file.name || '图片';
      img.loading = 'lazy';
      img.draggable = false;
      img.classList.add('is-loading');
      loadFileIntoImage(file, img);
      imgWrap.appendChild(img);
      card.appendChild(imgWrap);
    } else {
      const ic = document.createElement('span');
      ic.className = 'file-icon';
      ic.appendChild(iconEl('file', 16));
      card.appendChild(ic);
    }

    const row = document.createElement('div');
    row.className = 'file-row';
    row.append(title, meta);

    const dl = document.createElement('a');
    dl.className = 'file-download';
    dl.textContent = '下载';
    dl.href = '#';
    dl.setAttribute('aria-label', `下载 ${file.name || '文件'}`);
    dl.addEventListener('click', (e) => {
      e.preventDefault();
      downloadAuthFile(file);
    });
    row.appendChild(dl);

    card.appendChild(row);
    files.appendChild(card);
    group.appendChild(files);
    return card;
  }

  // ----- 动作行 -----
  async function onCopyClick(btn, a) {
    const text = a.plainParagraphs.join('\n\n');
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) return;
    btn.textContent = '已复制';
    if (btn._resetTimer) clearTimeout(btn._resetTimer);
    btn._resetTimer = setTimeout(() => { btn.textContent = '复制'; }, 1200);
  }

  function buildActions(a, outcome) {
    a.actions.replaceChildren();
    if (outcome === 'done') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'action-btn';
      btn.textContent = '复制';
      btn.setAttribute('aria-label', '复制回复');
      btn.addEventListener('click', () => { onCopyClick(btn, a); });
      a.actions.appendChild(btn);
    } else {
      const note = document.createElement('span');
      note.className = 'action-note';
      note.textContent = '已停止生成';
      a.actions.appendChild(note);
    }
    a.body.appendChild(a.actions);
  }

  // ----- finalize：幂等 -----
  function finalize(a, outcome) {
    if (a.finalized) return;
    a.finalized = true;

    const stopped = outcome === 'stopped';

    if (a.thinking && !a.thinking.done) {
      a.thinking.done = true;
      // 真取消（用户中止）标“思考已停止”；正常结束只收起，不误标“已停止”。
      a.thinking.label.textContent = stopped ? '思考已停止' : '已结束';
    }

    for (const t of a.toolRows) {
      if (!t.isFinished()) t.setCancelled();
    }

    // 回收本回合智能体文件缓存的所有 blob URL，防止内存泄漏。
    for (const f of (a.fileRefs || [])) {
      revokeFileBlob(f);
      assistantFileRefs.delete(f);
    }

    a.root.classList.remove('is-generating');

    buildActions(a, outcome);

    el.messages.removeAttribute('aria-busy');
    if (state.run === a.run) state.run = null;
    updateSendState();
  }

  // -------------------------------------------------------------------------
  // 真实 API 对接
  // -------------------------------------------------------------------------
  /** 从 /file 取回鉴权内容为 blob URL（img 标签无法带 Authorization 头）。 */
  async function resolveAuthFileUrl(file) {
    if (file.blobUrl) return file.blobUrl;
    if (file.dataUrl) return file.dataUrl;
    const conversationId = ensureConversationId();
    const res = await fetch(`/file?key=${encodeURIComponent(file.key)}`, {
      headers: authHeaders(conversationId, false),
    });
    if (!res.ok) throw new Error(`文件加载失败 (${res.status})`);
    const blob = await res.blob();
    const blobUrl = URL.createObjectURL(blob);
    file.blobUrl = blobUrl; // 缓存到文件对象，避免重复请求
    return blobUrl;
  }

  /** 释放一个文件对象的 blob URL（幂等），防止内存泄漏。 */
  function revokeFileBlob(file) {
    if (file && file.blobUrl) {
      try { URL.revokeObjectURL(file.blobUrl); } catch { /* ignore */ }
      file.blobUrl = null;
    }
  }

  /** 下载一个鉴权文件：先取 blob 再触发浏览器下载（跨域安全下载）。 */
  async function downloadAuthFile(file) {
    try {
      const blobUrl = await resolveAuthFileUrl(file);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = file.name || 'file';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      console.error('[alive] 下载失败：', err);
      showComposerError('文件下载失败');
    }
  }

  /** 浏览器端把附件转成 base64 data URL：优先用保留的 File/Blob，一次 FileReader 读取。 */
  async function attachmentToDataUrl(att) {
    let blob = att && att.blob;
    if (!blob && att && att.url && att.url.startsWith('blob:')) {
      try { blob = await (await fetch(att.url)).blob(); } catch { /* fallthrough */ }
    }
    if (!blob) return (att && att.dataUrl) || '';
    try { return await CORE.fileToDataURL(blob); } catch { return ''; }
  }

  /**
   * 判断附件是否为 SVG：类型是 `image/svg+xml`（大小写不敏感、可带 `;charset` 等），
   * 或 文件名以 `.svg` 结尾（忽略大小写）。
   * 注意：buildRequestBody 里 kind 已是 'file'（SVG 被 classifyMime 归为 file），
   * 这里在 file 内再细分出 SVG，实现"既看图、又能读源码"。
   */
  function isSvgAttachment(att) {
    const attName = (att && att.name) || '';
    const blobName = (att && att.blob && att.blob.name) || '';
    const type = (att && att.type) || '';
    return /^image\/svg(\+xml)?\b/i.test(type) || /\.svg$/i.test(attName) || /\.svg$/i.test(blobName);
  }

  /**
   * 浏览器端把 SVG 栅格化成 PNG 的 data URL（async）。
   * 纯浏览器环境：用 window.Image + canvas 绘制，把渲染后的图交给视觉模型。
   * 失败（无 Image/canvas、SVG 渲染失败、尺寸异常）→ 返回空串，静默降级，不抛错。
   * 测试环境（node）没有 window/document，靠特性检测安全跳过。
   */
  async function svgToPngDataUrl(att, read, preloadedDataUrl) {
    try {
      if (typeof Image === 'undefined' || typeof document === 'undefined') return '';
      // Callers that already read the file pass `preloadedDataUrl` so the
      // blob is never read twice (P2). Same read predicate as buildRequestBody.
      const reader = read || attachmentToDataUrl;
      const dataUrl = preloadedDataUrl || att.dataUrl || ((att.blob || att.url) ? await reader(att) : '');
      if (!dataUrl) return '';
      const img = new Image();
      img.src = dataUrl;
      if (typeof img.decode === 'function') {
        try { await img.decode(); } catch { return ''; }
      } else {
        await new Promise((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = () => reject(new Error('svg load failed'));
        });
      }
      const naturalW = img.naturalWidth || img.width || 0;
      const naturalH = img.naturalHeight || img.height || 0;
      // Cap the bitmap: a huge SVG (`width="20000"`) would otherwise allocate
      // a gigantic canvas (P1-1). Aspect ratio preserved, never upscaled.
      let { w, h } = fitRasterSize(naturalW, naturalH);
      const canvas = document.createElement('canvas');
      const render = () => {
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) return '';
        ctx.drawImage(img, 0, 0, w, h);
        return canvas.toDataURL('image/png');
      };
      let png = render();
      if (!png || !png.startsWith('data:image/png')) return '';
      // P1-2: the server rejects any image > 4MB (which fails the whole turn).
      // Downsample once when the PNG is too big; if it is STILL too big,
      // degrade to '' — the original SVG still ships in files[], so sending
      // must never fail because of the raster.
      const bytes = dataUrlByteLength(png);
      if (bytes > MAX_IMAGE_BYTES) {
        const factor = Math.sqrt(MAX_IMAGE_BYTES / bytes) * 0.9;
        w = Math.max(1, Math.floor(w * factor));
        h = Math.max(1, Math.floor(h * factor));
        png = render();
        if (!png || !png.startsWith('data:image/png') || dataUrlByteLength(png) > MAX_IMAGE_BYTES) return '';
      }
      return png;
    } catch { return ''; }
  }

  /**
   * 把待发送附件转成 alive 需要的 body（纯逻辑，可测）：
   * 图片 → images[]（base64 data URL），其它 → files[]。
   * SVG 附件特殊处理：原始 SVG 进 files[]，同时栅格化成 PNG 进 images[]（既看图、又能读源码）。
   * `toDataUrl` 由浏览器注入（FileReader 读 File/Blob），测试时可用假读取器替换；
   * `svgToPng` 是可选的 SVG 栅格化器，浏览器默认用 svgToPngDataUrl，测试时可注入假的。
   * 附件在 addFiles 时保留了原始 File/Blob 引用，因此只需一次 FileReader.readAsDataURL。
   */
  async function buildRequestBody(text, attachments, toDataUrl, svgToPng) {
    const read = toDataUrl || attachmentToDataUrl;
    const rasterize = svgToPng || svgToPngDataUrl;
    const images = [];
    const files = [];
    for (const att of attachments || []) {
      // A file attachment has url === null (only raster images get an object
      // URL), so the read predicate must accept the retained File/Blob too —
      // otherwise SVG / plain-file attachments were silently dropped (P0-2).
      const dataUrl = att.dataUrl || ((att.blob || att.url) ? await read(att) : '');
      if (!dataUrl) continue;
      // Never send an upload over the server's 4MB cap (addFiles already
      // pre-checks; this is the belt-and-braces guard for pasted/legacy atts).
      if (dataUrlByteLength(dataUrl) > MAX_IMAGE_BYTES) continue;
      if (att.kind === 'image') {
        images.push(dataUrl);
        // Raster images (PNG/JPG/...): give the model the image AND also store
        // a copy to blob (files[]) so it persists for later reads / history.
        files.push({ name: att.name, type: att.type || 'image/png', data: dataUrl });
      } else {
        const isSvg = isSvgAttachment(att);
        files.push({ name: att.name, type: att.type || (isSvg ? 'image/svg+xml' : ''), data: dataUrl });
        if (isSvg) {
          // Pass the already-read dataUrl so the blob is not read a second time.
          const png = await rasterize(att, read, dataUrl);
          if (png && dataUrlByteLength(png) <= MAX_IMAGE_BYTES) images.push(png);
        }
      }
    }
    const body = { message: text };
    if (images.length) body.images = images;
    if (files.length) body.files = files;
    return body;
  }

  /** 暴露给 /chat 调用：用浏览器注入的读取器构建 body。 */
  async function buildChatBody(text, attachments) {
    return buildRequestBody(text, attachments, attachmentToDataUrl);
  }

  /** 读 SSE 响应流，逐事件回调。 */
  async function consumeSSE(response, onEvent, signal) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // 用事件边界感知的分割器切完整事件，末尾半截留在 buffer 等下一块拼齐。
      const { events, remainder } = CORE.splitSSEEvents(buffer);
      buffer = remainder;
      for (const block of events) {
        const parsedEvents = CORE.parseSSEChunk(block);
        for (const ev of parsedEvents) {
          const parsed = CORE.parseSSELine(ev.data);
          if (signal && signal.aborted) return;
          onEvent(parsed);
          if (parsed.done) return;
        }
      }
    }
    // 末尾残留（流结束但无收尾空行）
    if (buffer) {
      const { events } = CORE.splitSSEEvents(buffer);
      for (const block of events) {
        const parsedEvents = CORE.parseSSEChunk(block);
        for (const ev of parsedEvents) {
          const parsed = CORE.parseSSELine(ev.data);
          if (signal && signal.aborted) return;
          onEvent(parsed);
        }
      }
    }
  }

  /** 发送 /stop 中断当前回合（尽力而为，失败静默）。 */
  async function requestStop() {
    const conversationId = ensureConversationId();
    try {
      await fetch('/stop', {
        method: 'POST',
        headers: authHeaders(conversationId, true),
        body: JSON.stringify({ conversation_id: conversationId }),
      });
    } catch (err) {
      console.error('[alive] 停止请求失败：', err);
    }
  }

  /** 流式发送 /chat，处理各类 SSE 事件。 */
  async function runStreamExchange(a, body, s, run) {
    const conversationId = ensureConversationId();
    const controller = new AbortController();
    run.controller = controller;
    const abortHandler = () => controller.abort();
    run.signalHandler = abortHandler;
    run.addEventListener('abort', abortHandler);

    let finalText = '';
    try {
      const res = await fetch('/chat', {
        method: 'POST',
        headers: authHeaders(conversationId, true),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).error || ''; } catch { /* ignore */ }
        throw new Error(detail || `请求失败 (${res.status})`);
      }
      if (!res.body) {
        // 无流（理论上 /chat 默认 SSE 必有 body）
        throw new Error('未收到响应流');
      }

      const onEvent = (ev) => {
        if (ev.done) return;
        switch (ev.type) {
          case 'queued':
            if (s.thinking && !a.thinking) ensureThinking(a);
            if (a.thinking) { a.thinking.text.textContent = ev.content || '已排队，等待上一回合结束…'; }
            break;
          case 'reasoning_delta': {
            // 用户关闭“显示思考过程”时不渲染思考块。
            if (!s.thinking) break;
            const t = ensureThinking(a);
            if (!t.done) {
              t.text.textContent += ev.content || '';
              // ensureThinking 已按“思考 → 工具 → 正文”顺序挂载，无需再手动 append。
              setThinkingOpen(t, true);
            }
            break;
          }
          case 'ai_response': {
            const answer = ensureAnswer(a);
            finalText += ev.content || '';
            // 追加文本（保留换行，按段落渲染）
            appendStreamText(answer, a, ev.content || '');
            withAutoScroll(() => { /* already appended */ });
            break;
          }
          case 'tool_call':
          case 'tool_result': {
            // 用户关闭“显示工具调用”时不渲染工具卡片。
            if (!s.tools) break;
            const g = ensureToolGroup(a);
            if (ev.type === 'tool_call') {
              // 新工具开始：创建一行并挂到本回合“pending 队列”队尾，等待配对。
              const sSpec = {
                title: `调用工具 ${ev.name || '…'}`,
                args: typeof ev.arguments === 'string' ? ev.arguments : JSON.stringify(ev.arguments ?? ''),
                result: '',
                icon: 'search',
              };
              const row = createToolRow(sSpec);
              row.setRunning();
              a.toolRows.push(row);
              a.pendingToolRows.push(row);
              withAutoScroll(() => g.appendChild(row.row));
            } else {
              // tool_result：后端按序紧跟同工具的 tool_call，从队首取行配对。
              let row = a.pendingToolRows.shift();
              if (!row) {
                // 防御：队列空（异常/事件乱序），新建一行兜底。
                const fallback = createToolRow({
                  title: `${ev.name || '工具'} 结果`,
                  args: '',
                  result: '',
                  icon: 'search',
                });
                row = fallback;
                a.toolRows.push(fallback);
                withAutoScroll(() => g.appendChild(fallback.row));
              }
              row.spec.result = ev.content || '';
              row.setDone();
            }
            break;
          }
          case 'file': {
            withAutoScroll(() => appendFileCard(a, {
              key: ev.key,
              name: ev.name || '文件',
              mime: ev.mime || '',
              size: ev.size,
              url: ev.url,
              description: ev.description,
            }));
            break;
          }
          case 'summary': {
            // 流式路径补 summary case：后端若发摘要事件则按开关渲染。
            if (!s.summary) break;
            const items = Array.isArray(ev.content) ? ev.content
              : (typeof ev.content === 'string' && ev.content ? [ev.content] : []);
            if (items.length) withAutoScroll(() => appendSummary(a, items));
            break;
          }
          case 'declined':
            appendDeclined(a, ev.content);
            break;
          case 'error_message':
            appendError(a, ev.content || '生成出错');
            break;
          case 'ping':
            break;
          default:
            break;
        }
      };

      await consumeSSE(res, onEvent, controller.signal);
    } catch (err) {
      if (err && err.name === 'AbortError') throw ABORTED;
      throw err;
    } finally {
      run.removeEventListener('abort', abortHandler);
    }
    return finalText;
  }

  /** 追加流式文本到正文（保持段落结构）。 */
  function appendStreamText(answer, a, chunk) {
    if (!chunk) return;
    // 把流式原文累积为“按行拆分”的 plainParagraphs（join 可还原 markdown 原文供复制/重渲染）。
    const lines = chunk.split('\n');
    for (let i = 0; i < lines.length; i++) {
      // 首段初始为空字符串占位；跨行追加到最后一个元素。
      if (a.plainParagraphs.length === 0) a.plainParagraphs.push('');
      const last = a.plainParagraphs.length - 1;
      a.plainParagraphs[last] = (a.plainParagraphs[last] || '') + lines[i];
      if (i < lines.length - 1) a.plainParagraphs.push('');
    }
    // 每次流式增量都用累积的 markdown 原文整体安全重渲染（增量重建正文，保留原始分隔）。
    setAnswerMarkdown(a, a.plainParagraphs.join('\n'));
  }

  /** 用安全 Markdown 渲染器重建正文（只 createElement/textContent，绝不 innerHTML 拼原文）。 */
  function setAnswerMarkdown(a, text) {
    const answer = ensureAnswer(a);
    renderMarkdownInto(answer, markdownToBlocks(text), document);
  }

  /** 把 Markdown 块树渲染进容器。链接做协议消毒，仅白名单 scheme 才可点击。 */
  function renderMarkdownInto(container, blocks, doc) {
    container.replaceChildren();
    for (const b of blocks) {
      const el = doc.createElement(markdownBlockTag(b));
      el.className = 'md-block ' + 'md-' + b.type + (b.type === 'heading' ? ' md-h-' + Math.max(2, Math.min(6, b.level)) : '');
      switch (b.type) {
        case 'heading':
          appendMarkdownInline(el, b.children, doc);
          break;
        case 'code':
          el.textContent = b.code;
          break;
        case 'hr':
          break;
        case 'blockquote':
          renderMarkdownInto(el, b.blocks, doc);
          break;
        case 'list':
          for (const it of b.items) {
            const li = doc.createElement('li');
            appendMarkdownInline(li, it.children, doc);
            el.appendChild(li);
          }
          break;
        case 'paragraph':
          appendMarkdownInline(el, b.children, doc);
          break;
      }
      container.appendChild(el);
    }
  }

  function markdownBlockTag(b) {
    switch (b.type) {
      case 'heading': return 'h' + Math.max(2, Math.min(6, b.level));
      case 'code': return 'pre';
      case 'blockquote': return 'blockquote';
      case 'list': return b.ordered ? 'ol' : 'ul';
      default: return 'p';
    }
  }

  /** 追加行内 token 到父节点；纯文本里的换行渲染为 <br>。 */
  function appendMarkdownInline(parent, tokens, doc) {
    for (const tok of tokens || []) {
      if (tok.t === 'text') {
        appendTextWithBreaks(parent, tok.v, doc);
      } else if (tok.t === 'strong') {
        const el = doc.createElement('strong');
        appendMarkdownInline(el, tok.children, doc);
        parent.appendChild(el);
      } else if (tok.t === 'em') {
        const el = doc.createElement('em');
        appendMarkdownInline(el, tok.children, doc);
        parent.appendChild(el);
      } else if (tok.t === 'code') {
        const el = doc.createElement('code');
        el.textContent = tok.v;
        parent.appendChild(el);
      } else if (tok.t === 'link') {
        const url = safeHref(tok.url);
        if (url == null) {
          // 危险协议：仅以纯文本展示链接地址，不生成可点击链接。
          const s = doc.createElement('span');
          s.textContent = tok.url;
          parent.appendChild(s);
        } else {
          const a = doc.createElement('a');
          a.href = url;
          if (/^https?:/i.test(url)) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
          appendMarkdownInline(a, tok.children, doc);
          parent.appendChild(a);
        }
      }
    }
  }

  function appendTextWithBreaks(parent, text, doc) {
    const parts = String(text).split('\n');
    parts.forEach((p, idx) => {
      if (idx > 0) parent.appendChild(doc.createElement('br'));
      if (p) { const s = doc.createElement('span'); s.textContent = p; parent.appendChild(s); }
    });
  }

  function appendDeclined(a, content) {
    const note = document.createElement('div');
    note.className = 'declined';
    note.textContent = content || '智能体选择不回复这条消息。';
    a.body.appendChild(note);
  }

  function appendError(a, message) {
    const note = document.createElement('div');
    note.className = 'composer-error';
    note.style.display = 'block';
    note.textContent = message;
    a.body.appendChild(note);
  }

  /** 非流式发送：调 /chat?stream=false 拿到一次性 JSON。 */
  async function runJsonExchange(a, body, s, run) {
    const conversationId = ensureConversationId();
    const controller = new AbortController();
    run.controller = controller;
    const abortHandler = () => controller.abort();
    run.signalHandler = abortHandler;
    run.addEventListener('abort', abortHandler);

    try {
      const res = await fetch(`/chat?stream=false`, {
        method: 'POST',
        headers: authHeaders(conversationId, true),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).error || ''; } catch { /* ignore */ }
        throw new Error(detail || `请求失败 (${res.status})`);
      }
      const data = await res.json();

      if (data.error) throw new Error(data.error);
      if (data.declined) {
        appendDeclined(a, data.message || '智能体选择不回复这条消息。');
        return '';
      }
      const reply = data.text || '';

      if (s.thinking && data.reasoningContent) {
        const t = ensureThinking(a);
        t.text.textContent = data.reasoningContent;
        t.label.textContent = '已思考';
        t.done = true;
        setThinkingOpen(t, false);
        withAutoScroll(() => { if (!t.wrap.parentNode) a.body.appendChild(t.wrap); });
      }

      if (reply) {
        const answer = ensureAnswer(a);
        // 记录原文（供复制），并以安全 Markdown 渲染。
        a.plainParagraphs = String(reply).split('\n');
        a.paragraphs = [];
        setAnswerMarkdown(a, String(reply));
      }

      if (s.summary && Array.isArray(data.summary) && data.summary.length) {
        withAutoScroll(() => appendSummary(a, data.summary));
      }

      if (Array.isArray(data.files) && data.files.length) {
        withAutoScroll(() => {
          for (const f of data.files) {
            appendFileCard(a, {
              key: f.key,
              name: f.name || '文件',
              mime: f.mime || '',
              size: f.size,
              url: f.url,
              description: f.description,
            });
          }
        });
      }

      return reply;
    } catch (err) {
      if (err && err.name === 'AbortError') throw ABORTED;
      throw err;
    } finally {
      run.removeEventListener('abort', abortHandler);
    }
  }

  /** 一次完整会话：发用户消息 + 助手生成（流式或非流式）。 */
  async function runExchange(a, body, s, run) {
    let stopped = false;
    try {
      if (s.stream) {
        await runStreamExchange(a, body, s, run);
      } else {
        await runJsonExchange(a, body, s, run);
      }
    } catch (e) {
      if (e !== ABORTED) throw e;
      stopped = true;
    } finally {
      finalize(a, stopped ? 'stopped' : 'done');
    }
  }

  async function startExchange(text, attachments) {
    if (state.run) return;

    state.messages.push({ role: 'user', text, attachments });
    withAutoScroll(() => addUserMessage(text, attachments));

    const a = createAssistant();
    withAutoScroll(() => el.messages.appendChild(a.root));

    const s = { ...state.settings };
    const run = new EventTarget();
    run.startedAt = performance.now();
    run.assistant = a;
    run.aborted = false;
    run.abort = () => {
      if (run.aborted) return;
      run.aborted = true;
      run.dispatchEvent(new Event('abort'));
      // 通知后端中断当前回合（POST /stop）。
      requestStop();
    };
    state.run = run;
    a.run = run;
    el.messages.setAttribute('aria-busy', 'true');
    updateSendState();

    try {
      const body = await buildChatBody(text, attachments);
      await runExchange(a, body, s, run);
    } catch (err) {
      console.error('[alive] 生成回复出现异常：', err);
      if (!a.finalized) {
        appendError(a, (err && err.message) || '请求出错');
        finalize(a, 'done');
      }
    }
  }

  // -------------------------------------------------------------------------
  // 历史加载
  // -------------------------------------------------------------------------
  /** 从 /history 加载历史消息，渲染 user / assistant / heartbeat / summary。 */
  async function loadHistory() {
    const conversationId = ensureConversationId();
    const res = await fetch(`/history?conversation_id=${encodeURIComponent(conversationId)}&days=7&limit=100&include=all`, {
      headers: authHeaders(conversationId, false),
    });
    if (!res.ok) {
      if (res.status === 401) {
        // 令牌已失效：回到登录视图（错误信息在登录视图可见），并可聚焦输入。
        clearToken();
        clearConversationId();
        state.token = '';
        showLogin({ focus: true });
        showLoginError('令牌已失效，请重新登录');
        return;
      }
      return;
    }
    const data = await res.json();
    const messages = Array.isArray(data.messages) ? data.messages : [];
    if (messages.length === 0) return;

    const s = state.settings;
    el.chatEmpty.hidden = true;
    el.messages.replaceChildren();

    // 归属/分组决策抽成纯函数（可单测）：返回有序渲染指令。
    const ops = planHistoryOps(messages, s);
    for (const op of ops) {
      if (op.op === 'system') {
        appendSystemRow(op.kind, op.content);
        continue;
      }
      if (op.op === 'user') {
        addHistoryUser(op.content);
        continue;
      }
      if (op.op === 'tool-group') {
        if (!op.tools.length) continue;
        const g = document.createElement('div');
        g.className = 'tool-group';
        g.setAttribute('role', 'list');
        withAutoScroll(() => el.messages.appendChild(g));
        for (const toolMsg of op.tools) appendToolHistoryRow(toolMsg, null, g);
        continue;
      }
      // assistant 气泡：同一 turn 的 思考 + 工具 + 正文 合并成一个气泡（与实时流式一致）。
      let a = null;
      if (op.reasoning) {
        a = createAssistant();
        const t = ensureThinking(a);
        t.text.textContent = op.reasoning;
        t.label.textContent = '已思考';
        t.done = true;
        setThinkingOpen(t, false);
        if (op.content) {
          const answer = ensureAnswer(a);
          a.plainParagraphs = String(op.content).split('\n');
          a.paragraphs = [];
          setAnswerMarkdown(a, String(op.content));
        }
        a.finalized = true;
        withAutoScroll(() => el.messages.appendChild(a.root));
      } else if (op.content) {
        a = appendHistoryAssistant(op.content);
      }
      if (a) {
        for (const toolMsg of op.tools) appendToolHistoryRow(toolMsg, a);
      }
    }

    if (el.messages.childElementCount === 0) el.chatEmpty.hidden = false;
    scrollToBottom();
  }

  /**
   * 纯函数历史规划器（暴露在 ALIVE_CORE 便于单测）：把 /history 的原始消息
   * 列表翻译成有序的渲染指令，使「批次边界 / 工具归属 / 心跳抑制」规则可脱离
   * DOM 测试。
   *
   * 指令（ops）：
   *  - { op:'system', kind, content }      心跳 / 摘要 / 免打扰 系统行
   *  - { op:'user', content }              用户气泡
   *  - { op:'assistant', index, reasoning, content, tools:[msg,…] }
   *      一个 assistant 气泡；tools 是归属它的工具行（渲染在正文之前）
   *  - { op:'tool-group', tools:[msg,…] }  无归属工具，聚合成一个独立工具组
   *
   * 规则：
   *  - `turn` 是「单次 /chat 请求内的轮次序号」（chat.ts 每次请求都从 1 重新
   *    计数），所以 turn→气泡 映射在每个批次边界（user 行 / heartbeat 行）
   *    必须清空，否则纯工具轮不产生 assistant 行时 turn=1 会命中上一次请求
   *    的气泡（P1-4）。
   *  - 没有 turn 的工具行（心跳轮）先缓存，归入下一个创建的 assistant 气泡；
   *    遇到 user / heartbeat / summary 行时先把缓存冲刷成独立工具组（放在该行
   *    之前），绝不泄漏进后续气泡（P1-3）。
   *  - 「显示心跳」关闭时，属于心跳轮的缓存工具直接丢弃（不显示心跳工具）。
   *  - 末尾兜底：剩余工具（如只有工具没有回复的回合）聚合成一个独立工具组。
   */
  function planHistoryOps(messages, settings) {
    const s = settings || {};
    const showHeartbeat = s.heartbeat !== false;
    const showSummary = s.summary !== false;
    const showTools = s.tools !== false;
    const showThinking = s.thinking !== false;
    const ops = [];
    // turn（单次请求内的轮次序号）→ 该轮 assistant 指令
    const turnAssistants = new Map();
    let pending = [];
    // 见到心跳触发行之后、下一个真实 user 行之前为 true：期间的工具属于心跳轮。
    let inHeartbeat = false;
    const flushPending = (discard) => {
      if (!pending.length) return;
      if (!discard) ops.push({ op: 'tool-group', tools: pending });
      pending = [];
    };
    for (let index = 0; index < (messages || []).length; index++) {
      const m = messages[index];
      const role = m.role;
      const kind = m.kind || role;
      const content = typeof m.content === 'string' ? m.content : (m.content ? JSON.stringify(m.content) : '');
      const reasoning = typeof m.reasoningContent === 'string' ? m.reasoningContent : '';
      const turn = (m.turn === undefined || m.turn === null) ? null : m.turn;

      // 心跳：批次边界 + 系统行（按开关显示）
      if (kind === 'heartbeat') {
        flushPending(!showHeartbeat);
        turnAssistants.clear();
        inHeartbeat = true;
        if (showHeartbeat) ops.push({ op: 'system', kind, content });
        continue;
      }
      // 摘要：批次边界（冲刷此前缓存），按开关显示
      if (kind === 'summary') {
        flushPending(inHeartbeat && !showHeartbeat);
        if (showSummary) ops.push({ op: 'system', kind, content });
        continue;
      }
      if (kind === 'tool') {
        if (!showTools) continue;
        // 归入本 turn 的 assistant 气泡；没有就缓存，等下一个 assistant 气泡
        // 出现再归入（绝不回退到上一轮气泡）。
        if (turn !== null) {
          const target = turnAssistants.get(turn);
          if (target) {
            target.tools.push(m);
            continue;
          }
        }
        pending.push(m);
        continue;
      }
      if (role === 'user') {
        // 批次边界：先把此前缓存冲刷成独立工具组（放在该行之前）。
        flushPending(inHeartbeat && !showHeartbeat);
        turnAssistants.clear();
        inHeartbeat = false;
        if (kind === 'dnd-blocked') {
          ops.push({ op: 'system', kind, content });
          continue;
        }
        ops.push({ op: 'user', content });
        continue;
      }
      // assistant
      const sourceLabel = sourceLabelOf(m);
      // "显示心跳"关闭时，不显示心跳来源的回复。
      if (sourceLabel === '心跳' && !showHeartbeat) continue;
      const hasThinking = !!(reasoning && showThinking);
      if (!hasThinking && !content) continue;
      const op = {
        op: 'assistant',
        index,
        reasoning: hasThinking ? reasoning : '',
        content,
        tools: pending,
      };
      pending = [];
      ops.push(op);
      if (turn !== null) turnAssistants.set(turn, op);
    }
    // 末尾兜底：剩余工具聚合成一个独立工具组（隐藏心跳轮的则丢弃）。
    flushPending(inHeartbeat && !showHeartbeat);
    return ops;
  }

  function addHistoryUser(content) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-user';
    const t = document.createElement('div');
    t.className = 'msg-text';
    t.textContent = content;
    wrap.appendChild(t);
    el.messages.appendChild(wrap);
  }

  function appendHistoryAssistant(content) {
    const a = createAssistant();
    const answer = ensureAnswer(a);
    a.plainParagraphs = String(content).split('\n');
    a.paragraphs = [];
    setAnswerMarkdown(a, String(content));
    a.finalized = true;
    buildActions(a, 'done');
    el.messages.appendChild(a.root);
    return a;
  }

  /**
   * 历史工具行：取入参（metadata.toolArgs）与真实输出（\n结果： 之后的内容），
   * 避免入参在“入参”区与“输出”区重复显示。
   * 若 a 存在，则把工具行合并进该 assistant 气泡的工具组（保证 思考→工具→正文 顺序）；
   * 否则独立成组兜底。
   */
  function appendToolHistoryRow(m, a, group) {
    const name = (m.metadata && m.metadata.toolName) || 'tool';
    // Structured args (new records) or parsed from the text line (older rows).
    let args = '';
    const md = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
    if (md.toolArgs && typeof md.toolArgs === 'object') {
      try { args = JSON.stringify(md.toolArgs); } catch { args = ''; }
    }
    if (!args && typeof m.content === 'string') {
      const hit = /参数=(\{.*?\})(?:\n|$)/.exec(m.content);
      if (hit) args = hit[1];
    }
    const spec = {
      title: `工具调用 · ${name}`,
      args,
      // 只取 \n结果： 之后的真实输出；无标记则回退到整段 content。
      result: toolResultFromContent(m),
      icon: 'search',
    };
    const row = createToolRow(spec);
    row.setDone();
    let g;
    if (a) {
      // 归入该轮 assistant 气泡的工具组（ensureToolGroup 保证插在正文之前、思考之后）。
      g = ensureToolGroup(a);
      withAutoScroll(() => { g.appendChild(row.row); });
    } else if (group) {
      // 独立工具组（多条无归属工具聚合成同一个组）。
      g = group;
      g.appendChild(row.row);
    } else {
      g = document.createElement('div');
      g.className = 'tool-group';
      g.setAttribute('role', 'list');
      g.appendChild(row.row);
      el.messages.appendChild(g);
    }

    // send_file_to_user：按工具调用重建 AI 发给用户的文件下载卡片（历史刷新后可见）。
    if (name === 'send_file_to_user') {
      const key = deliveredKeyOf(m, args);
      if (key) appendHistoryDeliveredFile(g, key);
    }
  }

  /** 从历史工具记录的整段 content 里提取真实输出：取 \n结果： 之后的部分。 */
  function toolResultFromContent(m) {
    const content = typeof m.content === 'string' ? m.content : '';
    const mark = '结果：';
    const idx = content.indexOf(mark);
    if (idx !== -1) {
      return content.slice(idx + mark.length).replace(/^\s+/, '');
    }
    return content;
  }

  /**
   * 从 send_file_to_user 记录里取出文件 key：
   * 优先 metadata.toolArgs.key；再尝试解析 JSON 化的 args；旧记录再从 content 文本解析。
   */
  function deliveredKeyOf(m, jsonArgs) {
    const md = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
    if (md.toolArgs && typeof md.toolArgs === 'object' && typeof md.toolArgs.key === 'string' && md.toolArgs.key) {
      return md.toolArgs.key;
    }
    if (jsonArgs) {
      try {
        const parsed = JSON.parse(jsonArgs);
        if (parsed && typeof parsed.key === 'string' && parsed.key) return parsed.key;
      } catch { /* fallthrough */ }
    }
    if (typeof m.content === 'string') {
      const hit = /参数=\{\s*"key"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/.exec(m.content);
      if (hit && hit[1]) return hit[1];
    }
    return '';
  }

  /** 弱化的系统行（心跳 / 摘要 / 免打扰）：居中、小字、半透明，可折叠展开看全文。 */
  function appendSystemRow(kind, content) {
    const text = typeof content === 'string' ? content : (content ? JSON.stringify(content) : '');
    const row = document.createElement('div');
    row.className = 'sys-line sys-' + kind;

    const head = document.createElement('button');
    head.type = 'button';
    head.className = 'sys-head';
    head.setAttribute('aria-expanded', 'false');

    const prefix = document.createElement('span');
    prefix.className = 'sys-prefix';
    prefix.textContent = kind === 'heartbeat' ? '心跳' : kind === 'summary' ? '摘要' : kind === 'dnd-blocked' ? '免打扰' : kind;

    const summary = document.createElement('span');
    summary.className = 'sys-summary';
    summary.textContent = sysFirstLine(text);

    const chev = iconEl('chevron');
    chev.classList.add('sys-chev');
    chev.setAttribute('aria-hidden', 'true');

    head.append(prefix, summary, chev);

    const body = document.createElement('div');
    body.className = 'sys-body';
    const bodyInner = document.createElement('div');
    bodyInner.className = 'sys-body-inner';
    const full = document.createElement('div');
    full.className = 'sys-text';
    full.textContent = text;
    bodyInner.appendChild(full);
    body.appendChild(bodyInner);

    row.append(head, body);
    head.addEventListener('click', () => {
      const open = row.classList.toggle('is-open');
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    el.messages.appendChild(row);
  }

  /** 取首行作为折叠摘要，超长加省略号。 */
  function sysFirstLine(t) {
    const s = String(t);
    const nl = s.indexOf('\n');
    if (nl === -1) return s;
    return s.slice(0, nl) + (s.length > nl ? '…' : '');
  }

  // -------------------------------------------------------------------------
  // 事件绑定
  // -------------------------------------------------------------------------
  function cacheDom() {
    el.login = $('view-login');
    el.loginForm = $('login-form');
    el.loginCard = el.loginForm;
    el.tokenWrap = $('token-wrap');
    el.tokenInput = $('token-input');
    el.tokenToggle = $('token-toggle');
    el.loginError = $('login-error');
    el.remember = $('remember-me');

    el.app = $('app');
    el.navTabs = $('nav-tabs');
    el.tabChat = $('tab-chat');
    el.tabSettings = $('tab-settings');
    el.logoutBtn = $('logout-btn');

    el.viewChat = $('view-chat');
    el.viewSettings = $('view-settings');
    el.chatScroll = $('chat-scroll');
    el.chatEmpty = $('chat-empty');
    el.messages = $('messages');
    el.composer = $('composer');
    el.composerInput = $('composer-input');
    el.composerAttachments = $('composer-attachments');
    el.composerError = $('composer-error');
    el.sendBtn = $('send-btn');

    el.themeModeGroup = $('theme-mode-group');
    el.swatches = $('swatches');
    el.swatchCustom = $('swatch-custom');
    el.customColorInput = $('custom-color-input');
    el.customHex = $('custom-hex');
    el.switches = Array.from(document.querySelectorAll('.switch[data-setting]'));
  }

  function bindLogin() {
    el.loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const value = el.tokenInput.value.trim();
      if (!value) { showLoginError('请输入访问令牌'); return; }
      el.loginSubmit.disabled = true;
      el.loginError.textContent = '校验中…';
      try {
        state.token = value;
        const result = await verifyToken();
        if (result.ok) {
          persistToken(el.remember.checked);
          clearLoginError();
          enterApp({ focusComposer: true });
        } else {
          state.token = '';
          clearToken();
          showLoginError(result.error);
        }
      } catch (err) {
        state.token = '';
        clearToken();
        showLoginError('无法连接 alive 服务');
      } finally {
        el.loginSubmit.disabled = false;
      }
    });

    el.tokenInput.addEventListener('input', clearLoginError);

    el.tokenToggle.addEventListener('click', () => {
      const show = el.tokenInput.type === 'password';
      el.tokenInput.type = show ? 'text' : 'password';
      el.tokenToggle.setAttribute('aria-pressed', show ? 'true' : 'false');
      el.tokenToggle.setAttribute('aria-label', show ? '隐藏令牌' : '显示令牌');
      el.tokenToggle.setAttribute('title', show ? '隐藏令牌' : '显示令牌');
      el.tokenInput.focus();
      const len = el.tokenInput.value.length;
      try { el.tokenInput.setSelectionRange(len, len); } catch { /* ignore */ }
    });
  }

  function bindNav() {
    el.tabChat.addEventListener('click', () => setView('chat'));
    el.tabSettings.addEventListener('click', () => setView('settings'));

    el.navTabs.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      const next = (e.key === 'ArrowRight' || e.key === 'End') ? 'settings' : 'chat';
      setView(next);
      (next === 'chat' ? el.tabChat : el.tabSettings).focus();
    });

    el.logoutBtn.addEventListener('click', () => {
      if (state.run) stopRun();
      resetConversation();
      clearToken();
      clearConversationId();
      state.token = '';
      showLogin({ focus: true });
    });
  }

  function bindSettings() {
    el.themeModeGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('.mode-btn');
      if (btn && btn.dataset.mode) setThemeMode(btn.dataset.mode);
    });
    el.themeModeGroup.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const btns = Array.from(el.themeModeGroup.querySelectorAll('.mode-btn'));
      let idx = btns.findIndex((b) => b.dataset.mode === state.settings.themeMode);
      if (idx < 0) idx = 0;
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const next = btns[(idx + step + btns.length) % btns.length];
      setThemeMode(next.dataset.mode);
      next.focus();
    });

    el.swatches.addEventListener('click', (e) => {
      const btn = e.target.closest('.swatch[data-color]');
      if (btn && btn.dataset.color) selectThemeColor(btn.dataset.color);
    });
    el.swatches.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.target === el.customColorInput) return;
      const items = Array.from(el.swatches.querySelectorAll('.swatch'));
      let idx = items.findIndex((sw) => (sw.dataset.color || 'custom') === state.settings.themeColor);
      if (idx < 0) idx = 0;
      e.preventDefault();
      const step = e.key === 'ArrowRight' ? 1 : -1;
      const next = items[(idx + step + items.length) % items.length];
      selectThemeColor(next.dataset.color || 'custom');
      next.focus();
    });

    el.swatchCustom.addEventListener('click', () => {
      if (state.settings.themeColor !== 'custom') selectThemeColor('custom');
    });
    el.swatchCustom.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target === el.customColorInput) return;
      e.preventDefault();
      if (state.settings.themeColor !== 'custom') selectThemeColor('custom');
      el.customColorInput.click();
    });

    el.customColorInput.addEventListener('input', () => {
      const hex = normalizeHex(el.customColorInput.value);
      if (!hex) return;
      state.settings.customColor = hex;
      state.settings.themeColor = 'custom';
      applySettingsEffects();
      syncSettingsUI();
    });
    el.customColorInput.addEventListener('change', () => {
      const hex = normalizeHex(el.customColorInput.value);
      if (!hex) return;
      state.settings.customColor = hex;
      state.settings.themeColor = 'custom';
      applySettingsEffects();
      saveSettings();
      syncSettingsUI();
    });

    document.querySelectorAll('.row-switch').forEach((row) => {
      row.addEventListener('click', () => {
        const key = row.dataset.setting;
        if (!BOOL_KEYS.includes(key)) return;
        setBoolSetting(key, !state.settings[key]);
      });
    });

    try {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      const onChange = () => {
        if (state.settings.themeMode === 'system') applySettingsEffects();
      };
      if (mql.addEventListener) mql.addEventListener('change', onChange);
      else if (mql.addListener) mql.addListener(onChange);
    } catch { /* ignore */ }
  }

  function bindComposer() {
    const ta = el.composerInput;

    ta.addEventListener('input', () => {
      autosize();
      updateSendState();
    });

    ta.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (state.run) return;
        e.preventDefault();
        submitComposer();
      }
    });

    el.composer.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape' && state.run) {
        e.preventDefault();
        stopRun();
      }
    });

    ta.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const files = [];
      if (cd.files && cd.files.length > 0) {
        for (const f of cd.files) files.push(f);
      } else if (cd.items && cd.items.length > 0) {
        for (const item of cd.items) {
          if (item.kind === 'file') {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length === 0) return;
      e.preventDefault();
      addFiles(files);
    });

    el.composer.addEventListener('submit', (e) => {
      e.preventDefault();
      if (state.run) {
        if (performance.now() - state.run.startedAt > 300) stopRun();
        return;
      }
      submitComposer();
    });
  }

  function bindChatExtras() {
    document.querySelectorAll('.chip[data-suggestion]').forEach((chip) => {
      chip.addEventListener('click', () => {
        if (state.run) return;
        const text = chip.dataset.suggestion || '';
        if (text) startExchange(text, []);
      });
    });
  }

  function resetConversation() {
    for (const m of state.messages) {
      if (!m.attachments) continue;
      for (const att of m.attachments) {
        if (att.url) { try { URL.revokeObjectURL(att.url); } catch { /* ignore */ } }
      }
    }
    state.messages = [];
    // 回收所有智能体文件 blob URL（含流式中创建的图片/文件）。
    for (const f of assistantFileRefs) revokeFileBlob(f);
    assistantFileRefs = new Set();
    el.messages.replaceChildren();
    el.messages.removeAttribute('aria-busy');
    el.chatEmpty.hidden = false;
    el.chatScroll.scrollTop = 0;

    for (const att of state.composer.attachments) {
      if (att.url) { try { URL.revokeObjectURL(att.url); } catch { /* ignore */ } }
    }
    state.composer.attachments = [];
    el.composerInput.value = '';
    autosize();
    renderComposerAttachments();
    if (el.composerError.textContent) el.composerError.textContent = '';
    if (composerErrorTimer) { clearTimeout(composerErrorTimer); composerErrorTimer = 0; }
    updateSendState();
  }

  // -------------------------------------------------------------------------
  // 启动
  // -------------------------------------------------------------------------
  function init() {
    cacheDom();
    el.loginSubmit = $('login-submit');

    bindLogin();
    bindNav();
    bindSettings();
    bindComposer();
    bindChatExtras();

    autosize();
    applySettingsEffects();
    syncSettingsUI();
    setView('chat');

    const stored = readStoredToken();
    if (stored) {
      state.token = stored;
      enterApp();
    } else {
      showLogin();
    }
  }

  // 暴露纯函数核心，供浏览器调试 / node:test 测试。
  if (typeof globalThis !== 'undefined') {
    globalThis.ALIVE_CORE = CORE;
  }

  // 仅在浏览器环境下初始化（node:test 直接 import 时不触碰 DOM）。
  if (typeof document !== 'undefined' && document.getElementById) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
