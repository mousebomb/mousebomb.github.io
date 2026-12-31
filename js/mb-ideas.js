// 博客读者想法（划词想法 / mb-ideas）前端
// - 原生 JS IIFE，无框架，风格对齐 mbcomments.js
// - 纯函数区（文本轴 / 选区偏移 / 锚点重定位 / 分组）可被 node --test 直接 require
// - 浏览器：读取文章内的 .mb-ideas-root 配置 → 拉取已通过想法 → 对齐渲染 → 选区写想法 / 面板追加
(function (global) {
  'use strict';

  /* ======================================================================== */
  /* 纯函数区（不依赖 DOM；Node 单测直接 require 本文件）                       */
  /* ======================================================================== */

  const CONTEXT_LEN = 32; // 锚点前后缀最多取 32 字
  const MAX_ANCHOR_TEXT = 200; // 锚点原文最多 200 字
  const MAX_IDEA_LENGTH = 100; // 想法正文最多 100 字
  const FUZZY_WINDOW = 60; // 模糊匹配在旧偏移前后 ±60 字窗口内搜索
  const FUZZY_MIN_SIDE = 6; // 模糊匹配前后缀各自至少命中 6 字
  const ADJACENT_GAP_MAX = 3; // 相邻锚点间隔 ≤3 字可合并为一组

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  /**
   * 把按块收集的文本节点序列拼成全篇文本轴。
   * runs: [{ el?, nodes: [{ node, text }] }]
   * 每个 run 之间固定用一个 \n 分隔（不在最后一个 run 后追加）。
   * 返回：
   *   text       全篇纯文本（JS UTF-16 下标）
   *   runs[]     { index, el, text, start, end, nodes:[{runIndex,node,text,localStart,localEnd}] }
   *   nodeMap    文本节点 -> 记录
   *   nodeList   全部文本节点记录（文档顺序）
   */
  function buildAxis(runs) {
    const outRuns = [];
    const nodeMap = new Map();
    const nodeList = [];
    const parts = [];
    let offset = 0;

    (Array.isArray(runs) ? runs : []).forEach((run, runIndex) => {
      const items = Array.isArray(run && run.nodes) ? run.nodes : [];
      const recs = [];
      let text = '';

      items.forEach((item) => {
        if (item == null) return;
        const hasTextProp = typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'text');
        const node = typeof item === 'object' && Object.prototype.hasOwnProperty.call(item, 'node')
          ? item.node
          : item;
        const raw = hasTextProp
          ? String(item.text == null ? '' : item.text)
          : String(node && node.nodeValue != null ? node.nodeValue : '');
        if (!raw) return;

        const localStart = text.length;
        text += raw;
        const rec = {
          runIndex,
          node,
          text: raw,
          localStart,
          localEnd: text.length,
        };
        recs.push(rec);
        nodeList.push(rec);
        if (node != null && !nodeMap.has(node)) nodeMap.set(node, rec);
      });

      const start = offset;
      const end = offset + text.length;
      outRuns.push({
        index: runIndex,
        el: run && run.el,
        text,
        start,
        end,
        nodes: recs,
      });
      parts.push(text);
      offset = end + 1; // 为下一个 run 预留 \n 分隔符
    });

    const fullText = parts.join('\n');
    return {
      text: fullText,
      length: fullText.length,
      runs: outRuns,
      nodeMap,
      nodeList,
    };
  }

  /** 文本节点内局部偏移 -> 全篇偏移；节点不在轴上返回 null */
  function offsetOfNode(axis, node, localOffset) {
    if (!axis || !node) return null;
    const rec = axis.nodeMap.get(node);
    if (!rec) return null;
    const run = axis.runs[rec.runIndex];
    return run.start + rec.localStart + clamp(Number(localOffset) || 0, 0, rec.localEnd - rec.localStart);
  }

  /** 全篇偏移 -> 所在文本节点与节点内偏移（用于浏览器 Range 定位） */
  function positionAtOffset(axis, offset) {
    if (!axis) return null;
    for (const run of axis.runs) {
      if (offset >= run.start && offset < run.end) {
        const local = offset - run.start;
        for (const rec of run.nodes) {
          if (local >= rec.localStart && local < rec.localEnd) {
            return {
              rec,
              node: rec.node,
              localOffset: local - rec.localStart,
            };
          }
        }
      }
    }
    return null;
  }

  /** 去首尾空白后的选区区段；全空白/空选区返回 null */
  function normalizeSelection(axis, startOffset, endOffset) {
    const text = axis && typeof axis.text === 'string' ? axis.text : '';
    const s = clamp(Number(startOffset) || 0, 0, text.length);
    const e = clamp(Number(endOffset) || 0, 0, text.length);
    if (e <= s) return null;

    const raw = text.slice(s, e);
    const lead = raw.length - raw.replace(/^\s+/, '').length;
    const trail = raw.length - raw.replace(/\s+$/, '').length;
    const ns = s + lead;
    const ne = e - trail;
    if (ne <= ns) return null;

    const trimmed = text.slice(ns, ne);
    return {
      startOffset: ns,
      endOffset: ne,
      text: trimmed,
      length: trimmed.length,
    };
  }

  /** 由偏移生成后端 POST /ideas 所需锚点字段 */
  function makeAnchorPayload(text, startOffset, endOffset) {
    const full = String(text == null ? '' : text);
    const s = clamp(Number(startOffset) || 0, 0, full.length);
    const e = clamp(Number(endOffset) || 0, 0, full.length);
    if (e <= s) return null;
    return {
      startOffset: s,
      endOffset: e,
      anchorText: full.slice(s, e),
      prefix: full.slice(Math.max(0, s - CONTEXT_LEN), s),
      suffix: full.slice(e, Math.min(full.length, e + CONTEXT_LEN)),
    };
  }

  function commonPrefixLen(a, b) {
    const max = Math.min(a.length, b.length);
    let n = 0;
    while (n < max && a.charCodeAt(n) === b.charCodeAt(n)) n++;
    return n;
  }

  function commonSuffixLen(a, b) {
    const max = Math.min(a.length, b.length);
    let n = 0;
    while (n < max && a.charCodeAt(a.length - 1 - n) === b.charCodeAt(b.length - 1 - n)) n++;
    return n;
  }

  /** anchorText 在 [start,end) 时与旧前后缀的匹配字数 */
  function contextScore(text, start, end, anchor) {
    const prefixRef = String(anchor && anchor.prefix != null ? anchor.prefix : '');
    const suffixRef = String(anchor && anchor.suffix != null ? anchor.suffix : '');
    const before = text.slice(Math.max(0, start - CONTEXT_LEN), start);
    const after = text.slice(end, Math.min(text.length, end + CONTEXT_LEN));
    const prefix = commonSuffixLen(before, prefixRef);
    const suffix = commonPrefixLen(after, suffixRef);
    return { prefix, suffix, total: prefix + suffix };
  }

  /** 在窗口 [winStart, winEnd) 内找 anchorText 最长前缀的命中位置（同长度取离旧起点最近） */
  function longestPrefixOccurrence(full, winStart, winEnd, anchorText, oldStart) {
    const maxK = Math.min(anchorText.length, winEnd - winStart);
    for (let k = maxK; k >= FUZZY_MIN_SIDE; k--) {
      const pattern = anchorText.slice(0, k);
      let pos = -1;
      let best = -1;
      let bestDist = Infinity;
      let from = winStart;
      while (from <= winEnd - k) {
        const idx = full.indexOf(pattern, from);
        if (idx === -1 || idx + k > winEnd) break;
        const dist = Math.abs(idx - oldStart);
        if (dist < bestDist) {
          bestDist = dist;
          best = idx;
        }
        pos = idx;
        from = idx + 1;
      }
      if (pos !== -1) return { len: k, pos: best };
    }
    return null;
  }

  /** 在窗口内找 anchorText 最长后缀的命中位置（同长度取离旧终点最近） */
  function longestSuffixOccurrence(full, winStart, winEnd, anchorText, oldEnd) {
    const maxK = Math.min(anchorText.length, winEnd - winStart);
    for (let k = maxK; k >= FUZZY_MIN_SIDE; k--) {
      const pattern = anchorText.slice(anchorText.length - k);
      let pos = -1;
      let best = -1;
      let bestDist = Infinity;
      let from = winStart;
      while (from <= winEnd - k) {
        const idx = full.indexOf(pattern, from);
        if (idx === -1 || idx + k > winEnd) break;
        const dist = Math.abs((idx + k) - oldEnd);
        if (dist < bestDist) {
          bestDist = dist;
          best = idx;
        }
        pos = idx;
        from = idx + 1;
      }
      if (pos !== -1) return { len: k, pos: best };
    }
    return null;
  }

  /**
   * 对齐一条锚点：
   * 1) 原偏移切片 === anchorText → exact（不写回）
   * 2) 全文查找所有 anchorText，前后缀匹配打分选最优 → relocated/refind（drifted）
   * 3) 旧偏移 ±60 字窗口内取最长前缀/后缀匹配 → relocated/fuzzy（drifted）
   * 4) 都失败 → unmatched（不显示、不写回）
   */
  function resolveAnchor(text, anchor) {
    const full = String(text == null ? '' : text);
    const base = {
      id: anchor && anchor.id,
      anchorText: anchor && anchor.anchorText != null ? String(anchor.anchorText) : '',
      oldStart: anchor ? Number(anchor.startOffset) : NaN,
      oldEnd: anchor ? Number(anchor.endOffset) : NaN,
    };

    if (!anchor || typeof anchor !== 'object') {
      return Object.assign(base, { status: 'unmatched', drifted: false });
    }
    const anchorText = base.anchorText;
    const start = base.oldStart;
    const end = base.oldEnd;
    if (!anchorText || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) {
      return Object.assign(base, { status: 'unmatched', drifted: false });
    }

    // 1) 精确命中
    if (end <= full.length && full.slice(start, end) === anchorText) {
      return Object.assign(base, {
        status: 'exact',
        method: 'exact',
        drifted: false,
        startOffset: start,
        endOffset: end,
        text: anchorText,
        score: 0,
      });
    }

    // 2) 全文重找 + 上下文打分
    const hits = [];
    let from = 0;
    while (from <= full.length) {
      const idx = full.indexOf(anchorText, from);
      if (idx === -1) break;
      const s = idx;
      const e = idx + anchorText.length;
      const score = contextScore(full, s, e, anchor);
      hits.push({
        startOffset: s,
        endOffset: e,
        score: score.total,
        distance: Math.abs(s - start),
      });
      from = idx + 1;
    }
    if (hits.length) {
      hits.sort((a, b) => b.score - a.score || a.distance - b.distance || a.startOffset - b.startOffset);
      const best = hits[0];
      return Object.assign(base, {
        status: 'relocated',
        method: 'refind',
        drifted: true,
        startOffset: best.startOffset,
        endOffset: best.endOffset,
        text: full.slice(best.startOffset, best.endOffset),
        score: best.score,
      });
    }

    // 3) 模糊匹配：旧偏移前后各 60 字窗口，最长前缀 + 最长后缀
    const winStart = Math.max(0, start - FUZZY_WINDOW);
    const winEnd = Math.min(full.length, end + FUZZY_WINDOW);
    const pre = longestPrefixOccurrence(full, winStart, winEnd, anchorText, start);
    const suf = longestSuffixOccurrence(full, winStart, winEnd, anchorText, end);
    if (pre && suf && pre.len >= FUZZY_MIN_SIDE && suf.len >= FUZZY_MIN_SIDE) {
      const total = pre.len + suf.len;
      const need = Math.max(FUZZY_MIN_SIDE, Math.ceil(anchorText.length * 0.5));
      const ns = pre.pos;
      const ne = suf.pos + suf.len;
      if (total >= need && pre.pos <= suf.pos && ne > ns && ne - ns <= MAX_ANCHOR_TEXT) {
        return Object.assign(base, {
          status: 'relocated',
          method: 'fuzzy',
          drifted: true,
          startOffset: ns,
          endOffset: ne,
          text: full.slice(ns, ne),
          score: total,
          prefixLen: pre.len,
          suffixLen: suf.len,
        });
      }
    }

    // 4) 放弃
    return Object.assign(base, { status: 'unmatched', drifted: false });
  }

  /** 按当前文本重新生成 realign 请求体（长度受后端 200 字限制） */
  function makeRealignPayload(text, resolved) {
    if (!resolved) return null;
    const payload = makeAnchorPayload(text, resolved.startOffset, resolved.endOffset);
    if (!payload || payload.anchorText.length > MAX_ANCHOR_TEXT) return null;
    return payload;
  }

  /**
   * 锚点分组：重叠必合并；相邻间隔 ≤3 字且同一行也可合并。
   * 返回 [{ start, end, keys:[id字符串], anchors:[原锚点] }]
   */
  function groupAnchors(anchors, text, opts) {
    const full = String(text == null ? '' : text);
    const sameLine = opts && typeof opts.sameLine === 'function' ? opts.sameLine : null;
    const list = (Array.isArray(anchors) ? anchors : [])
      .filter((a) => a && Number.isFinite(a.startOffset) && Number.isFinite(a.endOffset) && a.endOffset > a.startOffset)
      .map((a) => ({
        id: String(a.id),
        start: a.startOffset,
        end: a.endOffset,
        raw: a,
      }))
      .sort((a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    function canMergeAdjacent(gapStart, gapEnd) {
      if (gapStart < 0 || gapEnd > full.length) return false;
      if (full.slice(gapStart, gapEnd).indexOf('\n') !== -1) return false;
      if (!sameLine) return true;
      try {
        return !!sameLine(gapStart, gapEnd);
      } catch (err) {
        return true;
      }
    }

    const groups = [];
    for (const item of list) {
      const last = groups.length ? groups[groups.length - 1] : null;
      if (last && item.start < last.end) {
        // 重叠：并入当前组
        last.end = Math.max(last.end, item.end);
        if (last.keys.indexOf(item.id) === -1) last.keys.push(item.id);
        last.anchors.push(item.raw);
        continue;
      }
      if (last && item.start >= last.end) {
        const gap = item.start - last.end;
        if (gap <= ADJACENT_GAP_MAX && canMergeAdjacent(last.end, item.start)) {
          last.end = Math.max(last.end, item.end);
          if (last.keys.indexOf(item.id) === -1) last.keys.push(item.id);
          last.anchors.push(item.raw);
          continue;
        }
      }
      groups.push({
        start: item.start,
        end: item.end,
        keys: [item.id],
        anchors: [item.raw],
      });
    }
    return groups;
  }

  /** 把 [startOffset,endOffset) 按 run 拆成块内片段（跨段锚点渲染用） */
  function splitByRuns(axis, startOffset, endOffset) {
    const out = [];
    if (!axis || !Array.isArray(axis.runs)) return out;
    for (const run of axis.runs) {
      const s = Math.max(startOffset, run.start);
      const e = Math.min(endOffset, run.end);
      if (e > s) {
        out.push({
          runIndex: run.index,
          startOffset: s,
          endOffset: e,
          localStart: s - run.start,
          localEnd: e - run.start,
        });
      }
    }
    return out;
  }

  /** 当前已加载锚点中与选区重叠的锚点 */
  function overlappingAnchors(anchors, startOffset, endOffset) {
    return (Array.isArray(anchors) ? anchors : []).filter(
      (a) => a && a.startOffset < endOffset && a.endOffset > startOffset
    );
  }

  /**
   * 右栏悬停预览：在给定可用高度内，按顺序最多能放下几条卡片。
   * heights 为各条卡片自身高度，相邻卡片之间统一留 gap 间距；放不下时停止。
   * 第一条都放不下返回 0（调用方据此整块隐藏预览）。
   */
  function fitPreviewCount(heights, available, gap) {
    const list = Array.isArray(heights) ? heights : [];
    const space = Number(available) || 0;
    const spacing = Math.max(0, Number(gap) || 0);
    if (space <= 0) return 0;
    let used = 0;
    let count = 0;
    for (const h of list) {
      const itemHeight = Math.max(0, Number(h) || 0);
      const next = used + (count > 0 ? spacing : 0) + itemHeight;
      if (next > space + 0.5) break;
      used = next;
      count += 1;
    }
    return count;
  }

  const Core = {
    CONTEXT_LEN,
    MAX_ANCHOR_TEXT,
    MAX_IDEA_LENGTH,
    FUZZY_WINDOW,
    FUZZY_MIN_SIDE,
    ADJACENT_GAP_MAX,
    buildAxis,
    offsetOfNode,
    positionAtOffset,
    normalizeSelection,
    makeAnchorPayload,
    commonPrefixLen,
    commonSuffixLen,
    contextScore,
    resolveAnchor,
    makeRealignPayload,
    groupAnchors,
    splitByRuns,
    overlappingAnchors,
    fitPreviewCount,
  };

  // Node 单测：只导出纯函数，不执行浏览器代码
  if (typeof module === 'object' && module.exports) {
    module.exports = Core;
    return;
  }
  if (typeof document === 'undefined') return;

  /* ======================================================================== */
  /* 浏览器 UI                                                                */
  /* ======================================================================== */

  const marker = document.querySelector('.mb-ideas-root');
  if (!marker) return;
  const article = marker.closest('article.md-text') || marker.closest('article') || document.querySelector('article.md-text.content');
  if (!article) return;

  const postKey = String(marker.dataset.postKey || '').trim();
  const postTitle = String(marker.dataset.postTitle || '').trim();
  const apiBase = String(marker.dataset.apiBase || '').trim().replace(/\/+$/, '');
  const langRaw = String(marker.dataset.lang || 'zh').trim().toLowerCase();
  const isEn = langRaw.startsWith('en');
  const lang = isEn ? 'en' : 'zh';
  if (!postKey || !apiBase) return;

  const T = isEn
    ? {
        bubble: 'Write a thought',
        bubbleTooLong: 'Select at most 200 characters',
        panelTitle: 'Comments',
        aiBadge: 'AI companion',
        overlapHint: 'Someone has already commented on this passage. Join the discussion.',
        close: 'Close',
        quoteEmpty: '(No text selected)',
        namePh: 'Name (required)',
        emailPh: 'Email (required, never public)',
        urlPh: 'Website (optional)',
        contentPh: 'Share your thought (max 100 characters)…',
        reply: 'Reply',
        replyTo: (name) => `Reply @${name}`,
        replyPlaceholder: (name) => `Reply @${name} (max 100 characters)…`,
        cancelReply: 'Cancel reply',
        submit: 'Submit thought',
        submitting: 'Submitting…',
        submitted: 'Thought submitted. It will appear after review.',
        viewIdeas: 'View thoughts',
        openLink: 'Open link',
        countTitle: (n) => `${n} ${n === 1 ? 'thought' : 'thoughts'} in this paragraph`,
        errContentEmpty: 'Please write your thought.',
        errContentLong: (n) => `Thoughts can be at most 100 characters (currently ${n}).`,
        errNameEmpty: 'Please enter your name.',
        errNameLong: 'Name can be at most 50 characters.',
        errEmail: 'Please enter a valid email address.',
        errUrl: 'Website must be an http(s) URL of at most 200 characters.',
        errSubmit: 'Failed to submit. Please try again.',
        errNetwork: 'Network error. Please try again.',
        siteLabel: 'website',
        charLimit: 100,
      }
    : {
        bubble: '写评论',
        bubbleTooLong: '最多选择 200 字',
        panelTitle: '划词评论',
        aiBadge: '智能伙伴',
        overlapHint: '所选文字已经有人划词评论了，一起交流吧。',
        close: '关闭',
        quoteEmpty: '（未选中文字）',
        namePh: '昵称（必填）',
        emailPh: '邮箱（必填，不会公开）',
        urlPh: '网站（选填）',
        contentPh: '写下你的想法（最多 100 字）…',
        reply: '回复',
        replyTo: (name) => (name ? `回复 @${name}` : '回复'),
        replyPlaceholder: (name) => (name ? `回复 @${name}（最多 100 字）…` : '写下你的想法（最多 100 字）…'),
        cancelReply: '取消回复',
        submit: '提交想法',
        submitting: '提交中…',
        submitted: '想法已提交，审核通过后显示',
        viewIdeas: '查看想法',
        openLink: '打开链接',
        countTitle: (n) => `这段话一共有 ${n} 个想法`,
        errContentEmpty: '请写下你的想法。',
        errContentLong: (n) => `想法最多 100 字（当前 ${n} 字）。`,
        errNameEmpty: '请填写昵称。',
        errNameLong: '昵称最多 50 字。',
        errEmail: '请填写有效的邮箱。',
        errUrl: '网址需为 http(s) 地址，且不超过 200 字。',
        errSubmit: '提交失败，请重试。',
        errNetwork: '网络异常，请重试。',
        siteLabel: '网站',
        charLimit: 100,
      };

  /* ---------- 文本轴收集 ---------- */

  // 不参与读者想法文本轴的节点：
  // - pre 代码块、脚本样式、按钮、复制按钮、标题锚点
  // - AI 批注注入的 UI（隐藏批注列表、头像）；但 .ai-anno / .ai-anno-anchor 包裹的原文要保留
  // - 读者想法自己的数量角标、配置节点与自身 UI
  const EXCLUDE_SELECTOR = [
    'pre',
    'script',
    'style',
    'noscript',
    'textarea',
    'button',
    '.headerlink',
    '.heading-anchor',
    '.copy-btn',
    '.toolbar',
    '.ai-anno-store',
    '.ai-anno-avatars',
    '.ai-anno-avatar',
    '.mb-idea-avatars',
    '.mb-ideas-root',
    '[hidden]',
  ].join(',');
  const BLOCK_SELECTOR = 'p,li,h1,h2,h3,h4,h5,h6,td,th,blockquote,figcaption,dt,dd';

  function isExcludedElement(el) {
    return !!(el && el.nodeType === 1 && el.matches && el.matches(EXCLUDE_SELECTOR));
  }

  function collectRunsFromDom() {
    const runs = [];
    let current = null;

    function walk(node) {
      if (node.nodeType === 3) {
        const parent = node.parentElement;
        if (!parent || isExcludedElement(parent)) return;
        if (!node.nodeValue) return;
        let block = parent.closest(BLOCK_SELECTOR);
        if (block && !article.contains(block)) block = null;
        if (!block) {
          if (!node.nodeValue.trim()) return;
          block = article;
        } else if (!node.nodeValue.trim() && parent === block && block.querySelector(BLOCK_SELECTOR)) {
          // blockquote>p、li>p 这类容器自带的排版换行空白不是正文内容
          return;
        }
        if (!current || current.el !== block) {
          current = { el: block, nodes: [] };
          runs.push(current);
        }
        current.nodes.push({ node, text: node.nodeValue });
        return;
      }
      if (node.nodeType !== 1 && node !== article) return;
      if (node !== article && isExcludedElement(node)) return;
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) walk(children[i]);
    }

    walk(article);
    return runs;
  }

  function buildDomAxis() {
    return Core.buildAxis(collectRunsFromDom());
  }

  function clearRendered() {
    article.querySelectorAll('.mb-idea-avatars').forEach((n) => n.remove());
    article.querySelectorAll('mark.mb-idea-mark').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
    });
    article.normalize();
  }

  /* ---------- 渲染 ---------- */

  const state = {
    rawAnchors: [],
    anchors: [],
    groups: [],
    axis: null,
    mode: null,
    activeKeys: [],
    primaryAnchor: null,
    pendingSelection: null,
    pendingRange: null,
    bubbleRect: null,
    panelTrigger: null,
    panelFallbackRect: null,
    chooserMark: null,
    submitting: false,
    lockedScroll: false,
    replyTarget: null, // 回复态：{ id, authorName, anchorId }
  };
  const realignOnce = new Set();

  function findDomPosition(axis, offset) {
    const pos = Core.positionAtOffset(axis, offset);
    if (!pos) return null;
    return { node: pos.node, offset: pos.localOffset };
  }

  function rectsOnSameLine(rects) {
    const tops = [];
    for (const r of rects || []) {
      if (!r) continue;
      if (r.width === 0 && r.height === 0) continue;
      tops.push(r.top);
    }
    if (tops.length <= 1) return true;
    return Math.max.apply(null, tops) - Math.min.apply(null, tops) <= 2;
  }

  function sameLineInAxis(axis, start, end) {
    if (axis.text.slice(start, end).indexOf('\n') !== -1) return false;
    try {
      if (end > start) {
        const s = findDomPosition(axis, start);
        const e = findDomPosition(axis, end - 1);
        if (!s || !e) return true;
        const range = document.createRange();
        range.setStart(s.node, s.offset);
        range.setEnd(e.node, e.offset + 1);
        return rectsOnSameLine(Array.from(range.getClientRects()));
      }
      // gap 为 0：比较左右相邻字符是否同行
      const left = start > 0 ? findDomPosition(axis, start - 1) : null;
      const right = start < axis.length ? findDomPosition(axis, start) : null;
      if (!left || !right) return true;
      const lr = document.createRange();
      lr.setStart(left.node, left.offset);
      lr.setEnd(left.node, left.offset + 1);
      const rr = document.createRange();
      rr.setStart(right.node, right.offset);
      rr.setEnd(right.node, right.offset + 1);
      return rectsOnSameLine(Array.from(lr.getClientRects()).concat(Array.from(rr.getClientRects())));
    } catch (err) {
      return true;
    }
  }

  function renderMarks(axis, groups, resolved) {
    const piecesByRun = new Map();
    groups.forEach((group) => {
      const pieces = Core.splitByRuns(axis, group.start, group.end);
      pieces.forEach((piece) => {
        const arr = piecesByRun.get(piece.runIndex) || [];
        arr.push({ startOffset: piece.startOffset, endOffset: piece.endOffset, keys: group.keys });
        piecesByRun.set(piece.runIndex, arr);
      });
    });

    const marksByRun = new Map();
    axis.runs.forEach((run) => {
      const pieces = (piecesByRun.get(run.index) || [])
        .slice()
        .sort((a, b) => a.startOffset - b.startOffset);
      if (!pieces.length) return;

      const marks = [];
      run.nodes.forEach((rec) => {
        const node = rec.node;
        if (!node || !node.parentNode) return;
        const nodeStart = run.start + rec.localStart;
        const nodeEnd = nodeStart + rec.text.length;
        const covers = [];
        pieces.forEach((piece) => {
          const s = Math.max(piece.startOffset, nodeStart);
          const e = Math.min(piece.endOffset, nodeEnd);
          if (e > s) {
            covers.push({ start: s - nodeStart, end: e - nodeStart, keys: piece.keys });
          }
        });
        if (!covers.length) return;

        covers.sort((a, b) => a.start - b.start);
        const merged = [];
        covers.forEach((c) => {
          const last = merged[merged.length - 1];
          if (last && c.start <= last.end) {
            last.end = Math.max(last.end, c.end);
          } else {
            merged.push({ start: c.start, end: c.end, keys: c.keys });
          }
        });

        const text = node.nodeValue;
        const frag = document.createDocumentFragment();
        let pos = 0;
        merged.forEach((c) => {
          if (c.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, c.start)));
          const mark = document.createElement('mark');
          mark.className = 'mb-idea-mark';
          mark.setAttribute('data-idea-keys', c.keys.join(','));
          mark.setAttribute('role', 'button');
          mark.setAttribute('tabindex', '0');
          mark.setAttribute('aria-label', T.viewIdeas);
          mark.appendChild(document.createTextNode(text.slice(c.start, c.end)));
          frag.appendChild(mark);
          marks.push(mark);
          pos = c.end;
        });
        if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
        node.parentNode.replaceChild(frag, node);
      });

      if (marks.length) marksByRun.set(run.index, marks);
    });

    // 段落尾挂想法作者头像：按 run 聚合，显示在该段最后一个 mark 后面，替代原来的数字角标
    marksByRun.forEach((marks, runIndex) => {
      const run = axis.runs[runIndex];
      const runAnchors = resolved.filter((a) => a.startOffset < run.end && a.endOffset > run.start);
      if (!runAnchors.length) return;

      const ideas = [];
      const seenIdea = new Set();
      runAnchors.forEach((a) => {
        (a.ideas || []).forEach((idea) => {
          if (!idea) return;
          const key = idea.id != null ? String(idea.id) : `${idea.authorName || ''}|${idea.content || ''}`;
          if (seenIdea.has(key)) return;
          seenIdea.add(key);
          ideas.push(idea);
        });
      });
      if (!ideas.length) return;
      ideas.sort((a, b) => (Date.parse(a.createdAt || '') || 0) - (Date.parse(b.createdAt || '') || 0));

      // 同一作者只挂一个头像（一个人在同一段写了多条想法也只展示一次）
      const authors = [];
      const seenAuthor = new Set();
      ideas.forEach((idea) => {
        const name = String(idea.authorName || '').trim();
        const avatar = typeof idea.avatar === 'string' ? idea.avatar.trim() : '';
        const key = avatar || name || '?';
        if (seenAuthor.has(key)) return;
        seenAuthor.add(key);
        authors.push({ name, avatar });
      });
      if (!authors.length) return;

      const last = marks[marks.length - 1];
      const wrap = document.createElement('span');
      wrap.className = 'mb-idea-avatars';
      wrap.setAttribute('data-idea-keys', last.getAttribute('data-idea-keys') || '');
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('tabindex', '0');
      wrap.setAttribute('aria-label', T.viewIdeas);
      wrap.setAttribute('title', T.countTitle(ideas.length));

      authors.forEach((author) => {
        const avatar = document.createElement('span');
        avatar.className = 'mb-idea-avatar';
        avatar.setAttribute('data-author', author.name);
        const initial = initialOf(author.name);
        if (author.avatar && /^https?:\/\//i.test(author.avatar)) {
          const img = document.createElement('img');
          img.src = author.avatar;
          img.alt = '';
          img.loading = 'lazy';
          img.addEventListener('error', () => {
            img.remove();
            avatar.textContent = initial;
          }, { once: true });
          avatar.appendChild(img);
        } else {
          avatar.textContent = initial;
        }
        wrap.appendChild(avatar);
      });

      // 挂在最后一个 mark 后面；若 mark 在链接内，尽量挂到链接外，避免头像成为链接点击区域
      let afterEl = last;
      const linkAncestor = last.closest ? last.closest('a') : null;
      if (linkAncestor && article.contains(linkAncestor) && linkAncestor.contains(last)) afterEl = linkAncestor;
      if (afterEl.parentNode) afterEl.parentNode.insertBefore(wrap, afterEl.nextSibling);
    });
  }

  function initialOf(name) {
    const chars = Array.from(String(name || '?').trim());
    return (chars[0] || '?').toUpperCase();
  }

  function sendRealign(anchorId, payload) {
    fetch(`${apiBase}/ideas/realign/${encodeURIComponent(anchorId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        if (!res.ok) {
          return res.json().catch(() => null).then((data) => {
            console.warn('[mb-ideas] realign 被拒绝', anchorId, res.status, data && data.code);
          });
        }
      })
      .catch((err) => console.warn('[mb-ideas] realign 请求失败', anchorId, err));
  }

  function applyAnchors(anchors) {
    clearRendered();
    const axis = buildDomAxis();
    const resolved = [];

    (Array.isArray(anchors) ? anchors : []).forEach((a) => {
      if (!a || a.id == null) return;
      const r = Core.resolveAnchor(axis.text, a);
      if (r.status === 'unmatched') return;
      const item = {
        id: String(a.id),
        raw: a,
        ideas: Array.isArray(a.ideas) ? a.ideas.filter(Boolean) : [],
        startOffset: r.startOffset,
        endOffset: r.endOffset,
        anchorText: axis.text.slice(r.startOffset, r.endOffset),
        prefix: axis.text.slice(Math.max(0, r.startOffset - Core.CONTEXT_LEN), r.startOffset),
        suffix: axis.text.slice(r.endOffset, Math.min(axis.text.length, r.endOffset + Core.CONTEXT_LEN)),
        drifted: !!r.drifted,
        method: r.method || '',
      };
      resolved.push(item);

      if (r.drifted && Number(a.id) > 0 && !realignOnce.has(a.id)) {
        realignOnce.add(a.id);
        const payload = Core.makeRealignPayload(axis.text, r);
        if (payload) sendRealign(a.id, payload);
      }
    });

    const groups = Core.groupAnchors(resolved, axis.text, {
      sameLine: (start, end) => sameLineInAxis(axis, start, end),
    });
    renderMarks(axis, groups, resolved);

    state.rawAnchors = anchors;
    state.anchors = resolved;
    state.groups = groups;
    // 包 mark 后文本节点已被替换，重建轴供选区映射使用（文本与偏移不变）
    state.axis = buildDomAxis();
    // 想法异步加载/刷新后，之前悬停的预览数据可能过期（如少了人类想法），先收起再按自动模式刷新
    hidePreview();
    scheduleAutoPreview();
  }

  async function loadIdeas() {
    try {
      const url = `${apiBase}/ideas?postKey=${encodeURIComponent(postKey)}&lang=${encodeURIComponent(lang)}`;
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => null);
      if (!data) throw new Error('invalid json');
      applyAnchors(Array.isArray(data.anchors) ? data.anchors : []);
    } catch (err) {
      console.warn('[mb-ideas] 加载想法失败', err);
    }
  }

  /* ---------- UI 构建 ---------- */

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  function lsGet(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch (err) {
      return '';
    }
  }

  function lsSet(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch (err) {
      /* 隐私模式忽略 */
    }
  }

  function isMobile() {
    // 与 AI 批注保持一致：< 768px 用底部抽屉，>= 768px 用悬浮面板
    return !window.matchMedia('(min-width: 768px)').matches;
  }

  function formatDate(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(isEn ? 'en-US' : 'zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d);
    } catch (err) {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  const LS_NAME = 'mbc:name';
  const LS_EMAIL = 'mbc:email';
  const LS_URL = 'mbc:url';
  // 站长凭证：与评论共用同一 localStorage 键（书签写入），后端只认请求头 X-Comment-Token
  const LS_OWNER_TOKEN = 'mb-owner-token';

  const ui = el('div', 'mb-ideas-ui');
  const backdropEl = el('div', 'mb-ideas-backdrop');
  backdropEl.hidden = true;
  const hintToastEl = el('div', 'mb-ideas-toast', T.overlapHint);
  hintToastEl.setAttribute('role', 'status');
  hintToastEl.setAttribute('aria-live', 'polite');
  hintToastEl.hidden = true;
  const bubbleEl = el('button', 'mb-ideas-bubble');
  bubbleEl.type = 'button';
  bubbleEl.hidden = true;
  const chooserEl = el('div', 'mb-ideas-chooser');
  chooserEl.setAttribute('role', 'dialog');
  chooserEl.hidden = true;
  const chooserIdeasBtn = el('button', 'mb-ideas-choice mb-ideas-choice-ideas');
  chooserIdeasBtn.type = 'button';
  const chooserLink = el('a', 'mb-ideas-choice mb-ideas-choice-link');
  chooserLink.target = '_blank';
  chooserLink.rel = 'noopener noreferrer';
  chooserEl.appendChild(chooserIdeasBtn);
  chooserEl.appendChild(chooserLink);

  const panelEl = el('div', 'mb-ideas-panel');
  panelEl.setAttribute('role', 'dialog');
  panelEl.hidden = true;
  const panelHead = el('div', 'mb-ideas-panel-head');
  const panelTitle = el('span', 'mb-ideas-panel-title');
  const closeBtn = el('button', 'mb-ideas-close', '×');
  closeBtn.type = 'button';
  panelHead.appendChild(panelTitle);
  panelHead.appendChild(closeBtn);
  const panelBody = el('div', 'mb-ideas-panel-body');
  const panelHintEl = el('div', 'mb-ideas-panel-hint', T.overlapHint);
  panelHintEl.hidden = true;
  const quoteEl = el('blockquote', 'mb-ideas-quote');
  const ideasEl = el('div', 'mb-ideas-ideas');
  const form = el('form', 'mb-ideas-form');
  form.setAttribute('novalidate', 'novalidate');
  form.innerHTML = `
    <div class="mb-ideas-reply-chip" hidden>
      <span class="mb-ideas-reply-chip-text"></span>
      <button class="mb-ideas-reply-cancel" type="button">×</button>
    </div>
    <textarea class="mb-ideas-textarea" name="content" rows="3"></textarea>
    <div class="mb-ideas-limit"><span class="mb-ideas-len">0</span>/${MAX_IDEA_LENGTH}</div>
    <div class="mb-ideas-fields">
      <div class="mb-ideas-name-row">
        <span class="mb-ideas-avatar mb-ideas-avatar--preview" aria-hidden="true"></span>
        <input class="mb-ideas-input" name="authorName" type="text" maxlength="50" autocomplete="name">
      </div>
      <input class="mb-ideas-input" name="authorEmail" type="email" maxlength="190" autocomplete="email">
      <input class="mb-ideas-input" name="authorUrl" type="url" maxlength="200" autocomplete="url">
    </div>
    <input class="mb-ideas-hp" name="subject" type="text" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="mb-ideas-actions">
      <span class="mb-ideas-msg" role="status" aria-live="polite"></span>
      <button class="mb-ideas-submit" type="submit"></button>
    </div>
  `;
  panelBody.appendChild(panelHintEl);
  panelBody.appendChild(quoteEl);
  panelBody.appendChild(ideasEl);
  panelBody.appendChild(form);
  panelEl.appendChild(panelHead);
  panelEl.appendChild(panelBody);

  ui.appendChild(backdropEl);
  ui.appendChild(hintToastEl);
  ui.appendChild(bubbleEl);
  ui.appendChild(chooserEl);
  ui.appendChild(panelEl);
  document.body.appendChild(ui);

  const contentInput = form.elements.namedItem('content');
  const nameInput = form.elements.namedItem('authorName');
  const emailInput = form.elements.namedItem('authorEmail');
  const urlInput = form.elements.namedItem('authorUrl');
  const subjectInput = form.elements.namedItem('subject');
  const previewAvatar = form.querySelector('.mb-ideas-avatar--preview');
  const submitBtn = form.querySelector('.mb-ideas-submit');
  const msgBox = form.querySelector('.mb-ideas-msg');
  const lenEl = form.querySelector('.mb-ideas-len');
  const replyChip = form.querySelector('.mb-ideas-reply-chip');
  const replyChipText = form.querySelector('.mb-ideas-reply-chip-text');
  const replyCancelBtn = form.querySelector('.mb-ideas-reply-cancel');

  // 静态文案
  bubbleEl.textContent = T.bubble;
  chooserIdeasBtn.textContent = T.viewIdeas;
  chooserLink.textContent = T.openLink;
  closeBtn.setAttribute('aria-label', T.close);
  nameInput.placeholder = T.namePh;
  emailInput.placeholder = T.emailPh;
  urlInput.placeholder = T.urlPh;
  contentInput.placeholder = T.contentPh;
  replyCancelBtn.setAttribute('aria-label', T.cancelReply);
  submitBtn.textContent = T.submit;
  submitBtn.type = 'submit';

  /** 进入/退出回复态：表单顶部显示可取消的 @被回复人 标签 */
  function setReplyTarget(target) {
    const normalized = target && target.id != null ? target : null;
    state.replyTarget = normalized;
    if (!normalized) {
      replyChip.hidden = true;
      replyChipText.textContent = '';
      contentInput.placeholder = T.contentPh;
      return;
    }
    const name = String(normalized.authorName || '').trim();
    replyChipText.textContent = T.replyTo(name);
    replyChip.hidden = false;
    contentInput.placeholder = T.replyPlaceholder(name);
  }
  replyCancelBtn.addEventListener('click', (e) => {
    e.preventDefault();
    setReplyTarget(null);
    try {
      contentInput.focus({ preventScroll: true });
    } catch (err) {
      contentInput.focus();
    }
  });

  // 回填并持久化身份（与 mbcomments 共用 localStorage 键）
  nameInput.value = lsGet(LS_NAME);
  emailInput.value = lsGet(LS_EMAIL);
  urlInput.value = lsGet(LS_URL);

  const persistTimers = new WeakMap();
  const PERSIST_DELAY = 400;
  const identityFields = [
    [nameInput, LS_NAME],
    [emailInput, LS_EMAIL],
    [urlInput, LS_URL],
  ];

  function persistField(input, key) {
    clearTimeout(persistTimers.get(input));
    persistTimers.delete(input);
    lsSet(key, String(input.value || '').trim());
  }

  identityFields.forEach(([input, key]) => {
    input.addEventListener('input', () => {
      clearTimeout(persistTimers.get(input));
      persistTimers.set(input, setTimeout(() => persistField(input, key), PERSIST_DELAY));
    });
    input.addEventListener('change', () => persistField(input, key));
  });
  window.addEventListener('pagehide', () => {
    identityFields.forEach(([input, key]) => persistField(input, key));
  });

  // ---------- 邮箱头像预览 ----------
  // 与评论表单共用同一接口与算法：邮箱失焦后查头像，按邮箱缓存，请求序号防竞态；
  // 空邮箱 / 不合法 / 查询失败 / 查无头像时退回默认占位（默认头像图标）。
  const previewAvatarCache = new Map();
  let previewEmail = ''; // 当前头像对应的邮箱（含请求中）
  let previewSeq = 0;

  function normalizePreviewEmail(value) {
    return String(value || '').trim().toLowerCase();
  }

  function isValidPreviewEmail(email) {
    return email.length <= 190 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  function renderPreviewAvatar(url) {
    previewAvatar.textContent = '';
    if (!url || !/^https?:\/\//i.test(url)) return;
    const img = document.createElement('img');
    img.alt = '';
    // 等图片真正加载完再淡入，期间继续显示占位图标；加载失败保留占位
    img.addEventListener('load', () => img.classList.add('is-loaded'), { once: true });
    img.addEventListener('error', () => img.remove(), { once: true });
    img.src = url;
    previewAvatar.appendChild(img);
  }

  async function refreshPreviewAvatar() {
    const email = normalizePreviewEmail(emailInput.value);
    if (!isValidPreviewEmail(email)) {
      previewSeq++;
      previewEmail = '';
      renderPreviewAvatar('');
      return;
    }
    if (email === previewEmail) return;
    if (previewAvatarCache.has(email)) {
      previewSeq++;
      previewEmail = email;
      renderPreviewAvatar(previewAvatarCache.get(email));
      return;
    }
    const seq = ++previewSeq;
    previewEmail = email; // 请求中标记为当前邮箱，避免反复失焦重复请求
    try {
      const res = await fetch(`${apiBase}/comments/avatar`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => null);
      if (seq !== previewSeq) return;
      if (!res.ok || !data) throw new Error('avatar failed');
      const url = typeof data.avatar === 'string' ? data.avatar : '';
      // 合法邮箱查无头像也缓存空串，避免反复请求
      previewAvatarCache.set(email, url);
      renderPreviewAvatar(url);
    } catch (err) {
      // 失败不缓存，下次失焦可重试
      if (seq === previewSeq) {
        previewEmail = '';
        renderPreviewAvatar('');
      }
    }
  }

  emailInput.addEventListener('input', () => {
    // 邮箱变了先撤掉旧头像，等失焦后按新邮箱重新查
    if (normalizePreviewEmail(emailInput.value) !== previewEmail) {
      previewSeq++;
      previewEmail = '';
      renderPreviewAvatar('');
    }
  });
  emailInput.addEventListener('blur', () => {
    refreshPreviewAvatar();
  });

  function showMsg(text, isError) {
    msgBox.textContent = text;
    msgBox.classList.toggle('mb-ideas-msg--err', !!isError);
    msgBox.classList.toggle('mb-ideas-msg--ok', !!isError === false && !!text);
  }

  function updateLen() {
    const len = String(contentInput.value || '').length;
    lenEl.textContent = String(len);
    lenEl.classList.toggle('mb-ideas-len--over', len > MAX_IDEA_LENGTH);
  }
  contentInput.addEventListener('input', updateLen);

  /* ---------- 定位 ---------- */

  function triggerRect(trigger, fallback) {
    if (trigger && trigger.type === 'element' && trigger.el && trigger.el.isConnected) {
      const r = trigger.el.getBoundingClientRect();
      if (r && (r.width || r.height || r.top || r.left)) return r;
    }
    if (trigger && trigger.type === 'range' && trigger.range) {
      try {
        const r = trigger.range.getBoundingClientRect();
        if (r && (r.width || r.height)) return r;
        const rects = trigger.range.getClientRects();
        if (rects && rects.length) return rects[rects.length - 1];
      } catch (err) {
        /* 忽略失效 Range */
      }
    }
    return fallback || {
      left: window.innerWidth / 2,
      top: window.innerHeight / 2,
      right: window.innerWidth / 2,
      bottom: window.innerHeight / 2,
      width: 0,
      height: 0,
    };
  }

  function cloneRect(r) {
    if (!r) return null;
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    };
  }

  function placeFloating(el, rect, opts) {
    const gap = opts && opts.gap != null ? opts.gap : 8;
    const center = !!(opts && opts.center);
    const edge = 10;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left = center ? rect.left + rect.width / 2 - w / 2 : rect.left;
    left = Math.min(Math.max(left, edge), Math.max(edge, vw - w - edge));
    let top = rect.bottom + gap;
    if (top + h > vh - edge) {
      const above = rect.top - gap - h;
      top = above >= edge ? above : Math.max(edge, vh - h - edge);
    }
    el.style.left = Math.round(left) + 'px';
    el.style.top = Math.round(top) + 'px';
  }

  function unlockScroll() {
    if (state.lockedScroll) {
      document.documentElement.style.overflow = '';
      state.lockedScroll = false;
    }
  }

  function lockScroll() {
    if (!state.lockedScroll) {
      document.documentElement.style.overflow = 'hidden';
      state.lockedScroll = true;
    }
  }

  function positionPanel() {
    if (!panelEl || panelEl.hidden) return;
    if (isMobile()) {
      panelEl.style.left = '';
      panelEl.style.top = '';
      panelEl.style.maxHeight = '';
      panelEl.style.width = '';
      backdropEl.hidden = false;
      lockScroll();
      return;
    }
    backdropEl.hidden = true;
    unlockScroll();

    const rect = triggerRect(state.panelTrigger, state.panelFallbackRect);
    const gap = 10;
    const edge = 12;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 面板宽度按正文内容宽度的 2/3 自适应（不低于 320px，且不超出视口）
    const articleRect = article.getBoundingClientRect();
    const maxW = Math.max(0, vw - edge * 2);
    if (articleRect.width > 0) {
      const targetW = Math.max(320, Math.round(articleRect.width * (2 / 3)));
      panelEl.style.width = Math.min(targetW, maxW) + 'px';
    } else {
      panelEl.style.width = Math.min(440, maxW) + 'px';
    }
    const w = panelEl.offsetWidth;
    let left = rect.left;
    left = Math.min(Math.max(left, edge), Math.max(edge, vw - w - edge));

    const spaceBelow = vh - rect.bottom - gap - edge;
    const spaceAbove = rect.top - gap - edge;
    const below = spaceBelow >= spaceAbove;
    panelEl.style.maxHeight = Math.max(180, below ? spaceBelow : spaceAbove) + 'px';

    const h = panelEl.offsetHeight;
    let top = below ? rect.bottom + gap : rect.top - gap - h;
    top = Math.min(Math.max(top, edge), Math.max(edge, vh - h - edge));
    panelEl.style.left = Math.round(left) + 'px';
    panelEl.style.top = Math.round(top) + 'px';
  }

  function positionChooser() {
    if (chooserEl.hidden || !state.chooserMark || !state.chooserMark.isConnected) return;
    const r = state.chooserMark.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) {
      hideChooser();
      return;
    }
    placeFloating(chooserEl, r, { gap: 8 });
  }

  function positionBubble() {
    if (bubbleEl.hidden || !state.bubbleRect) return;
    placeFloating(bubbleEl, state.bubbleRect, { gap: 8, center: true });
  }

  let posRaf = 0;
  function schedulePosition() {
    if (posRaf) return;
    posRaf = window.requestAnimationFrame(() => {
      posRaf = 0;
      if (!panelEl.hidden) positionPanel();
      if (!chooserEl.hidden) positionChooser();
    });
  }

  window.addEventListener('scroll', () => {
    if (!chooserEl.hidden) hideChooser();
    if (!bubbleEl.hidden) hideBubble();
    hideOverlapHint();
    if (!panelEl.hidden) schedulePosition();
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (!bubbleEl.hidden) hideBubble();
    if (!chooserEl.hidden) hideChooser();
    hideOverlapHint();
    if (!panelEl.hidden) schedulePosition();
  });

  /* ---------- 气泡 / 面板 / 二选一 ---------- */

  function hideOverlapHint() {
    hintToastEl.hidden = true;
  }

  function showOverlapHint() {
    hintToastEl.hidden = false;
  }

  function hideBubble() {
    bubbleEl.hidden = true;
    bubbleEl.classList.remove('mb-ideas-bubble--warn');
    bubbleEl.disabled = false;
    state.bubbleRect = null;
    scheduleAutoPreview();
  }

  function showBubble(text, disabled, rect) {
    hidePreview();
    bubbleEl.textContent = text;
    bubbleEl.disabled = !!disabled;
    bubbleEl.classList.toggle('mb-ideas-bubble--warn', !!disabled);
    bubbleEl.hidden = false;
    state.bubbleRect = cloneRect(rect);
    positionBubble();
  }

  function hideChooser() {
    chooserEl.hidden = true;
    state.chooserMark = null;
    scheduleAutoPreview();
  }

  function showChooser(markEl, link) {
    closePanel();
    hideBubble();
    hidePreview();
    state.chooserMark = markEl;
    const href = link.getAttribute('href') || link.href || '';
    chooserLink.setAttribute('href', href);
    const target = link.getAttribute('target');
    if (target) chooserLink.setAttribute('target', target);
    else chooserLink.removeAttribute('target');
    const rel = link.getAttribute('rel');
    chooserLink.setAttribute('rel', rel || 'noopener noreferrer');
    chooserEl.hidden = false;
    positionChooser();
  }

  function closePanel() {
    if (!panelEl || panelEl.hidden) return;
    panelEl.hidden = true;
    panelEl.style.left = '';
    panelEl.style.top = '';
    panelEl.style.maxHeight = '';
    panelEl.style.width = '';
    backdropEl.hidden = true;
    unlockScroll();
    state.mode = null;
    state.activeKeys = [];
    state.primaryAnchor = null;
    state.pendingSelection = null;
    state.panelTrigger = null;
    state.panelFallbackRect = null;
    setReplyTarget(null);
    scheduleAutoPreview();
  }

  function openPanelElement() {
    hideChooser();
    hideBubble();
    hideOverlapHint();
    hidePreview();
    panelEl.hidden = false;
    positionPanel();
    if (!isMobile()) {
      try {
        contentInput.focus({ preventScroll: true });
      } catch (err) {
        contentInput.focus();
      }
    }
  }

  /* ---------- 文本范围 / 链接 / AI 批注目标 ---------- */

  /** 某个 DOM 根节点在文章文本轴上覆盖的偏移区间 */
  function textRangeOfRoot(axis, root) {
    if (!axis || !root) return null;
    let min = Infinity;
    let max = -Infinity;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const rec = axis.nodeMap.get(node);
      if (rec) {
        const run = axis.runs[rec.runIndex];
        if (run) {
          const s = run.start + rec.localStart;
          const e = run.start + rec.localEnd;
          if (e > s) {
            if (s < min) min = s;
            if (e > max) max = e;
          }
        }
      }
      node = walker.nextNode();
    }
    return max > min ? { start: min, end: max } : null;
  }

  /** 收集正文内原有链接在文本轴上的区间（引用区按原位置渲染成可点链接） */
  function collectAxisLinks(axis) {
    const links = [];
    if (!axis) return links;
    article.querySelectorAll('a[href]').forEach((a) => {
      // 兼容旧版 AI 批注：曾用 <a class="ai-anno-anchor" href="#anno-..."> 作为点击入口，
      // 不是原文链接；新版已改为 mark>span，不再生成这种内链
      if (a.classList && a.classList.contains('ai-anno-anchor')) return;
      const href = a.getAttribute('href');
      if (!href || !href.trim()) return;
      const range = textRangeOfRoot(axis, a);
      if (!range) return;
      links.push({
        start: range.start,
        end: range.end,
        href,
        target: a.getAttribute('target') || '',
        rel: a.getAttribute('rel') || '',
        title: a.getAttribute('title') || '',
      });
    });
    links.sort((a, b) => a.start - b.start || b.end - a.end);
    return links;
  }

  /** 收集文章内所有可见 AI 批注目标（划词 mark）的文本轴区间 */
  function collectAiTargets(axis) {
    if (!axis) return [];
    const map = new Map();
    article.querySelectorAll('.ai-anno[data-anno-target]').forEach((el) => {
      const id = el.getAttribute('data-anno-target');
      if (!id) return;
      const range = textRangeOfRoot(axis, el);
      if (!range) return;
      const prev = map.get(id);
      if (prev) {
        prev.start = Math.min(prev.start, range.start);
        prev.end = Math.max(prev.end, range.end);
      } else {
        map.set(id, { id, start: range.start, end: range.end });
      }
    });
    return Array.from(map.values());
  }

  function aiIdsOverlapping(start, end) {
    return collectAiTargets(state.axis)
      .filter((t) => t.start < end && t.end > start)
      .map((t) => t.id);
  }

  function aiRangeForIds(ids) {
    const wanted = (Array.isArray(ids) ? ids : []).map(String);
    let min = Infinity;
    let max = -Infinity;
    collectAiTargets(state.axis).forEach((t) => {
      if (wanted.indexOf(String(t.id)) === -1) return;
      if (t.start < min) min = t.start;
      if (t.end > max) max = t.end;
    });
    return max > min ? { start: min, end: max } : null;
  }

  /** 用 AI 批注 / 选区范围生成提交锚点；超过后端 200 字上限时返回 null（不允许留言） */
  function makePendingSelectionForRange(start, end) {
    if (!state.axis) return null;
    const normalized = Core.normalizeSelection(state.axis, start, end);
    if (!normalized || normalized.length > MAX_ANCHOR_TEXT) return null;
    return Core.makeAnchorPayload(state.axis.text, normalized.startOffset, normalized.endOffset);
  }

  /** 渲染引用区：原文中的链接保留在原位置，可点击 */
  function renderQuoteRange(start, end, fallback) {
    quoteEl.textContent = '';
    quoteEl.hidden = false;
    const axis = state.axis;
    if (!axis || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      quoteEl.textContent = fallback || T.quoteEmpty;
      return;
    }
    const links = collectAxisLinks(axis);
    let pos = start;
    links.forEach((link) => {
      if (link.end <= start || link.start >= end) return;
      const s = Math.max(link.start, start, pos);
      const e = Math.min(link.end, end);
      if (e <= s) return;
      if (s > pos) quoteEl.appendChild(document.createTextNode(axis.text.slice(pos, s)));
      const a = document.createElement('a');
      a.setAttribute('href', link.href);
      if (link.target) a.setAttribute('target', link.target);
      if (link.rel) a.setAttribute('rel', link.rel);
      else if (link.target === '_blank') a.setAttribute('rel', 'noopener noreferrer');
      if (link.title) a.setAttribute('title', link.title);
      a.textContent = axis.text.slice(s, e);
      quoteEl.appendChild(a);
      pos = e;
    });
    if (pos < end) quoteEl.appendChild(document.createTextNode(axis.text.slice(pos, end)));
    if (!quoteEl.childNodes.length) quoteEl.textContent = fallback || T.quoteEmpty;
  }

  /* ---------- 统一评论列表（AI 批注 + 人类想法） ---------- */

  function buildIdeaItem(idea, opts) {
    const item = el('li', 'mb-ideas-item');
    const avatar = el('span', 'mb-ideas-avatar');
    const initial = Array.from(String(idea.authorName || '?'))[0] || '?';
    avatar.dataset.initial = initial.toUpperCase();
    if (idea.avatar && /^https?:\/\//i.test(idea.avatar)) {
      const img = document.createElement('img');
      img.src = idea.avatar;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => img.remove(), { once: true });
      avatar.appendChild(img);
    }

    const main = el('div', 'mb-ideas-idea-main');
    const head = el('div', 'mb-ideas-idea-head');
    head.appendChild(el('span', 'mb-ideas-name', idea.authorName || ''));
    if (idea.authorUrl && /^https?:\/\//i.test(idea.authorUrl)) {
      const site = document.createElement('a');
      site.className = 'mb-ideas-site';
      site.href = idea.authorUrl;
      site.target = '_blank';
      site.rel = 'nofollow ugc noopener';
      site.textContent = T.siteLabel;
      head.appendChild(site);
    }
    const time = el('time', 'mb-ideas-time', formatDate(idea.createdAt));
    if (idea.createdAt) time.dateTime = idea.createdAt;
    head.appendChild(time);
    // 「回复」按钮只在可交互的面板里出现（预览卡片只读不渲染）
    if (opts && opts.replyable && idea.id != null && typeof opts.onReply === 'function') {
      const replyBtn = el('button', 'mb-ideas-reply-btn', T.reply);
      replyBtn.type = 'button';
      replyBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        opts.onReply(idea);
      });
      head.appendChild(replyBtn);
    }

    const content = el('div', 'mb-ideas-content');
    const replyName = String(idea.replyToAuthorName || '').trim();
    if (replyName) {
      content.appendChild(el('span', 'mb-ideas-reply-to', '@' + replyName));
      content.appendChild(document.createTextNode(' '));
    }
    content.appendChild(document.createTextNode(String(idea.content || '')));
    main.appendChild(head);
    main.appendChild(content);
    item.appendChild(avatar);
    item.appendChild(main);
    return item;
  }

  function appendAiCommentItems(aiIds, list) {
    (Array.isArray(aiIds) ? aiIds : []).forEach((id) => {
      const src = document.getElementById('anno-' + id);
      if (!src) return;
      src.querySelectorAll('.ai-anno-reaction').forEach((reaction) => {
        const item = el('li', 'mb-ideas-item mb-ideas-item--ai');
        const clone = reaction.cloneNode(true);
        const head = clone.querySelector('.ai-anno-reaction-head');
        if (head) {
          const badge = el('span', 'mb-ideas-ai-badge', T.aiBadge);
          const author = head.querySelector('.ai-anno-author');
          if (author) author.insertAdjacentElement('afterend', badge);
          else head.appendChild(badge);
        }
        item.appendChild(clone);
        list.appendChild(item);
      });
    });
  }

  function renderCommentList(aiIds, ideas, opts) {
    ideasEl.textContent = '';
    const list = el('ul', 'mb-ideas-list');
    appendAiCommentItems(aiIds, list);
    const options = opts || {};
    (ideas || []).forEach((idea) => {
      list.appendChild(buildIdeaItem(idea, options.canReply
        ? { replyable: true, onReply: options.onReply }
        : undefined));
    });
    if (list.childNodes.length) {
      ideasEl.appendChild(list);
      ideasEl.hidden = false;
    } else {
      ideasEl.hidden = true;
    }
  }

  function collectIdeas(anchors) {
    const map = new Map();
    anchors.forEach((a) => {
      (a.ideas || []).forEach((idea) => {
        if (idea && idea.id != null && !map.has(String(idea.id))) map.set(String(idea.id), idea);
      });
    });
    return Array.from(map.values()).sort((a, b) => {
      const ta = Date.parse(a.createdAt || '') || 0;
      const tb = Date.parse(b.createdAt || '') || 0;
      return ta - tb || (Number(a.id) || 0) - (Number(b.id) || 0);
    });
  }

  /* ---------- 桌面端右栏悬停预览（只读） ---------- */

  // 仅在桌面宽屏且具备真实鼠标悬停能力时启用；触屏/窄屏回退到现有点击面板
  const PREVIEW_MEDIA = '(min-width: 1181px) and (hover: hover) and (pointer: fine)';
  const PREVIEW_TRIGGER_SELECTOR = '.mb-idea-mark, .mb-idea-avatars, [data-anno-target]';

  let previewSlotEl = null;
  let previewListEl = null;
  let previewRightbarEl = null;
  let previewTocEl = null;
  let previewTriggerEl = null;
  let previewData = null;
  let previewHover = false;
  // 指针或键盘焦点在预览卡片内：保持当前卡片稳定并允许点击链接/选中文字
  let previewInteracting = false;
  let previewPointer = { x: 0, y: 0 };
  let previewRaf = 0;
  let autoRaf = 0;
  let autoShownKey = '';

  function previewMediaEnabled() {
    return !!(window.matchMedia && window.matchMedia(PREVIEW_MEDIA).matches);
  }

  /**
   * 槽位吸顶位置 = 吸顶 TOC 的底边 + 间距，让卡片始终贴在目录下方。
   * TOC 存在时读它的 sticky top 与实际高度；没有 TOC 时退回侧栏顶部间距。
   */
  function syncPreviewTop() {
    if (!previewSlotEl || !previewRightbarEl) return;
    let top = (parseFloat(window.getComputedStyle(previewRightbarEl).marginTop) || 24) + 16;
    if (previewTocEl && previewTocEl.isConnected) {
      const tocStickyTop = parseFloat(window.getComputedStyle(previewTocEl).top) || 0;
      top = tocStickyTop + previewTocEl.getBoundingClientRect().height + 16;
    }
    const next = Math.max(0, Math.round(top)) + 'px';
    if (previewSlotEl.style.getPropertyValue('--mb-ideas-preview-top') !== next) {
      previewSlotEl.style.setProperty('--mb-ideas-preview-top', next);
    }
  }

  /** 悬停预览槽位挂在右栏 .widgets 末尾（TOC 之后），随页面吸顶在 TOC 下方 */
  function ensurePreviewSlot() {
    if (previewSlotEl) return previewSlotEl;
    const rightbar = document.querySelector('.l_right');
    if (!rightbar) return null;
    const widgets = rightbar.querySelector('.widgets');
    // 没有右栏 widget 容器就不启用预览（避免凭空创建容器改变手机端右栏按钮的 :empty 判断）
    if (!widgets) return null;
    previewRightbarEl = rightbar;
    previewSlotEl = el('div', 'mb-ideas-preview-slot');
    previewSlotEl.hidden = true;
    previewListEl = el('ul', 'mb-ideas-list mb-ideas-preview-list');
    previewSlotEl.appendChild(previewListEl);
    widgets.appendChild(previewSlotEl);

    previewTocEl = widgets.querySelector('.widget-wrapper.toc');
    syncPreviewTop();

    if (typeof ResizeObserver === 'function' && previewTocEl) {
      // TOC 高度变化（窗口缩放、折叠/展开）时更新吸顶位置并重算能放几条；
      // 不观察槽位自身：它在 hidden/flex 间切换会多触发一次无意义的整块重建
      const observer = new ResizeObserver(() => {
        syncPreviewTop();
        schedulePreviewRefit();
      });
      observer.observe(previewTocEl);
    }
    return previewSlotEl;
  }

  function schedulePreviewRefit() {
    if (previewRaf) return;
    previewRaf = window.requestAnimationFrame(() => {
      previewRaf = 0;
      if (!previewData || !previewSlotEl || previewSlotEl.hidden) return;
      if (!previewMediaEnabled()) {
        hidePreview();
        return;
      }
      renderPreviewData(previewData);
    });
  }

  function previewTriggerOf(node) {
    if (!(node instanceof Element)) return null;
    const trigger = node.closest(PREVIEW_TRIGGER_SELECTOR);
    if (!trigger || !article.contains(trigger)) return null;
    return trigger;
  }

  /**
   * 悬停目标 → { aiIds, ideas }：与点击面板同一套聚合规则
   * - 人类想法划线/头像：按 data-idea-keys 取锚点，再取区间内重叠的 AI 批注
   * - AI 批注划线/头像：按 data-anno-target 取 AI 批注，再取与它重叠的人类想法锚点
   */
  function resolvePreviewData(trigger) {
    const aiIds = [];
    const addAi = (ids) => {
      (ids || []).forEach((id) => {
        if (id && aiIds.indexOf(String(id)) === -1) aiIds.push(String(id));
      });
    };

    const mark = trigger.closest('.mb-idea-mark, .mb-idea-avatars');
    let anchors = [];
    if (mark && article.contains(mark)) {
      const keys = keysOfMark(mark);
      anchors = state.anchors.filter((a) => keys.indexOf(String(a.id)) !== -1);
    }

    if (anchors.length) {
      anchors.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset || (a.id < b.id ? -1 : 1));
      const minStart = Math.min.apply(null, anchors.map((a) => a.startOffset));
      const maxEnd = Math.max.apply(null, anchors.map((a) => a.endOffset));
      addAi(aiIdsOverlapping(minStart, maxEnd));
    } else {
      const ids = aiIdsFromClicked(trigger);
      addAi(ids);
      if (ids.length) {
        const nearest = trigger.closest('[data-anno-target]');
        let baseRange = aiRangeForIds([ids[0]]);
        if (!baseRange && nearest && !(nearest.matches && nearest.matches('.ai-anno-avatar, .ai-anno-avatars'))) {
          baseRange = textRangeOfRoot(state.axis, nearest);
        }
        if (!baseRange) baseRange = aiRangeForIds(ids);
        if (baseRange) anchors = Core.overlappingAnchors(state.anchors, baseRange.start, baseRange.end);
      }
    }

    const ideas = collectIdeas(anchors);
    const sig = 'ai:' + aiIds.join(',') + '|idea:' + ideas.map((i) => String(i.id)).join(',');
    return { aiIds, ideas, sig };
  }

  /** 悬停/自动预览：复用面板条目渲染，卡片内可选中文字、点击链接 */
  function renderPreviewData(data) {
    const slot = ensurePreviewSlot();
    if (!slot || !previewListEl) return;
    previewListEl.textContent = '';
    appendAiCommentItems(data.aiIds, previewListEl);
    data.ideas.forEach((idea) => previewListEl.appendChild(buildIdeaItem(idea)));
    const cards = Array.from(previewListEl.children);
    if (!cards.length) {
      hidePreview();
      return;
    }
    cards.forEach((card) => {
      card.classList.add('mb-ideas-preview-card');
    });

    slot.hidden = false;
    // 可用高度 = 槽位分给列表的高度；兜底限制在当前视口剩余空间内
    const listRect = previewListEl.getBoundingClientRect();
    const viewportLimit = window.innerHeight - listRect.top - 16;
    const avail = Math.min(previewListEl.clientHeight, viewportLimit);
    const rowGap = parseFloat(window.getComputedStyle(previewListEl).rowGap) || 0;
    const heights = cards.map((card) => card.getBoundingClientRect().height);
    const count = Core.fitPreviewCount(heights, avail, rowGap);
    if (!count) {
      hidePreview();
      return;
    }
    cards.forEach((card, i) => {
      if (i >= count) card.style.display = 'none';
    });
  }

  function showPreview(trigger) {
    if (!previewMediaEnabled()) return;
    // 每次悬停都按当前 TOC 高度校准吸顶位置（字体加载/折叠等可能改变 TOC 高度）
    syncPreviewTop();
    const data = resolvePreviewData(trigger);
    if (!data.aiIds.length && !data.ideas.length) {
      hidePreview();
      scheduleAutoPreview();
      return;
    }
    // 同一组数据（同一锚点的多个分段 mark 之间移动）不重建，避免闪烁
    if (previewSlotEl && !previewSlotEl.hidden && previewData && previewData.sig === data.sig) {
      previewHover = true;
      previewTriggerEl = trigger;
      autoShownKey = '';
      return;
    }
    previewHover = true;
    previewTriggerEl = trigger;
    previewData = data;
    autoShownKey = '';
    renderPreviewData(data);
  }

  function hidePreview() {
    previewHover = false;
    previewInteracting = false;
    previewTriggerEl = null;
    previewData = null;
    autoShownKey = '';
    if (previewListEl) previewListEl.textContent = '';
    if (previewSlotEl) previewSlotEl.hidden = true;
  }

  /** 自动模式下用于短路重复解析的元素标识 */
  function previewElementKey(el) {
    return [
      (el.getAttribute && el.getAttribute('data-idea-keys')) || '',
      (el.getAttribute && el.getAttribute('data-anno-target')) || '',
      el.tagName,
    ].join('|');
  }

  /** 当前视口内、离右栏预览槽位顶部（TOC 底边 + 间距）最近的可预览锚点元素 */
  function pickAutoPreviewElement() {
    if (!previewSlotEl) return null;
    const slotTop = parseFloat(previewSlotEl.style.getPropertyValue('--mb-ideas-preview-top')) || 0;
    let best = null;
    let bestDist = Infinity;
    article.querySelectorAll(PREVIEW_TRIGGER_SELECTOR).forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return;
      if (r.bottom <= 0 || r.top >= window.innerHeight) return; // 不在当前视口内
      // 以锚点垂直中心到预览槽位顶部的距离为准（逐条滚动时预览跟随离槽位最近的批注）
      const dist = Math.abs((r.top + r.bottom) / 2 - slotTop);
      if (dist < bestDist) {
        bestDist = dist;
        best = el;
      }
    });
    return best;
  }

  /** 无悬停时自动展示：取当前视口内离预览区最近的批注；有悬停/浮层时让位 */
  function updateAutoPreview() {
    if (!previewSlotEl) return;
    if (previewHover || previewInteracting) return;
    if (!previewMediaEnabled() || hasOpenOverlay()) {
      if (!previewSlotEl.hidden) hidePreview();
      return;
    }
    syncPreviewTop();
    const candidate = pickAutoPreviewElement();
    if (!candidate) {
      if (!previewSlotEl.hidden || previewData) hidePreview();
      return;
    }
    const key = previewElementKey(candidate);
    if (autoShownKey === key && previewData && !previewSlotEl.hidden) return;
    const data = resolvePreviewData(candidate);
    if (!data.aiIds.length && !data.ideas.length) {
      hidePreview();
      return;
    }
    if (previewData && !previewSlotEl.hidden && previewData.sig === data.sig) {
      autoShownKey = key;
      return;
    }
    previewHover = false;
    previewTriggerEl = null;
    autoShownKey = key;
    previewData = data;
    renderPreviewData(data);
  }

  function scheduleAutoPreview() {
    if (autoRaf) return;
    autoRaf = window.requestAnimationFrame(() => {
      autoRaf = 0;
      updateAutoPreview();
    });
  }

  /** 面板/气泡等浮层打开时暂不显示预览，避免与面板内容重复 */
  function hasOpenOverlay() {
    return !panelEl.hidden || !bubbleEl.hidden || !chooserEl.hidden;
  }

  function bindPreviewEvents() {
    if (!ensurePreviewSlot()) return; // 没有右栏就没有预览位置

    const inPreviewSlot = (node) => !!(previewSlotEl && node instanceof Node && previewSlotEl.contains(node));
    const endPreviewInteraction = () => {
      previewInteracting = false;
      autoShownKey = '';
      scheduleAutoPreview();
    };

    article.addEventListener('mouseover', (e) => {
      if (!previewMediaEnabled() || hasOpenOverlay()) return;
      const trigger = previewTriggerOf(e.target);
      if (!trigger) return;
      previewPointer.x = e.clientX;
      previewPointer.y = e.clientY;
      showPreview(trigger);
    });

    article.addEventListener('mouseout', (e) => {
      if (!previewHover) return;
      const next = previewTriggerOf(e.relatedTarget);
      if (next) return; // 移到同一/另一个锚点：交给随后的 mouseover 更新
      // 从正文锚点移进右栏预览卡片：保留当前卡片，交给卡片内交互
      if (inPreviewSlot(e.relatedTarget)) {
        previewHover = false;
        previewTriggerEl = null;
        previewInteracting = true;
        return;
      }
      // 离开悬停后回到自动模式（由 rAF 展示当前视口内离预览区最近的批注，没有则隐藏）
      previewHover = false;
      previewTriggerEl = null;
      autoShownKey = '';
      scheduleAutoPreview();
    });

    // 指针进入预览卡片：固定当前卡片，不随自动选最近批注而变化
    previewSlotEl.addEventListener('mouseenter', () => {
      if (!previewMediaEnabled()) return;
      previewHover = false;
      previewTriggerEl = null;
      previewInteracting = true;
    });
    previewSlotEl.addEventListener('mouseleave', (e) => {
      if (inPreviewSlot(e.relatedTarget)) return;
      // 指针离开后若键盘焦点仍在卡片内，继续固定
      if (previewSlotEl.contains(document.activeElement)) return;
      endPreviewInteraction();
    });
    previewSlotEl.addEventListener('focusin', () => {
      previewInteracting = true;
    });
    previewSlotEl.addEventListener('focusout', (e) => {
      if (inPreviewSlot(e.relatedTarget) || inPreviewSlot(document.activeElement)) return;
      endPreviewInteraction();
    });

    // 记录最近指针位置，供滚动后校验锚点是否仍在指针下
    article.addEventListener('mousemove', (e) => {
      previewPointer.x = e.clientX;
      previewPointer.y = e.clientY;
    }, { passive: true });

    window.addEventListener('scroll', () => {
      // 滚动后指针下已不是原悬停锚点（或滚出了视口）→ 退出悬停，交给自动模式
      if (previewHover && previewTriggerEl && previewSlotEl && !previewSlotEl.hidden) {
        const under = document.elementFromPoint(previewPointer.x, previewPointer.y);
        const trigger = previewTriggerOf(under);
        const keepHover = !!trigger && previewData && resolvePreviewData(trigger).sig === previewData.sig;
        if (!keepHover) {
          previewHover = false;
          previewTriggerEl = null;
        }
      }
      scheduleAutoPreview();
    }, { passive: true });

    window.addEventListener('resize', () => {
      if (!previewMediaEnabled()) {
        hidePreview();
        return;
      }
      schedulePreviewRefit();
      scheduleAutoPreview();
    });

    // 首屏无悬停时也尝试自动展示
    scheduleAutoPreview();
  }

  function resetFormMessage() {
    contentInput.value = '';
    updateLen();
    showMsg('', false);
  }

  /** 与后端一致：多个重叠锚点时取重叠字数最多，并列取 id 最小 */
  function pickOverlapAnchor(anchors, start, end) {
    let best = null;
    let bestLen = -1;
    let bestId = Infinity;
    (Array.isArray(anchors) ? anchors : []).forEach((a) => {
      if (!a) return;
      const len = Math.min(a.endOffset, end) - Math.max(a.startOffset, start);
      if (len <= 0) return;
      const n = Number(a.id);
      const idNum = Number.isFinite(n) ? n : Infinity;
      if (len > bestLen || (len === bestLen && idNum < bestId)) {
        best = a;
        bestLen = len;
        bestId = idNum;
      }
    });
    return best;
  }

  /** 文本轴偏移区间映射回 DOM Range（用于把选区吸附到已有锚点范围） */
  function buildRangeForOffsets(start, end) {
    const axis = state.axis;
    if (!axis || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
    const s = findDomPosition(axis, start);
    const e = findDomPosition(axis, end - 1);
    if (!s || !e) return null;
    const range = document.createRange();
    try {
      range.setStart(s.node, s.offset);
      range.setEnd(e.node, e.offset + 1);
    } catch (err) {
      return null;
    }
    return range;
  }

  function setBrowserSelection(range) {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || !range) return false;
    try {
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    } catch (err) {
      return false;
    }
  }

  /** 按想法 id 找到它所属的已解析锚点（回复要带目标锚点，后端校验同锚点） */
  function findAnchorOfIdea(ideaId) {
    return state.anchors.find((a) => (a.ideas || []).some((i) => i && String(i.id) === String(ideaId))) || null;
  }

  /** 点击某条想法的「回复」：进入回复态并聚焦输入框 */
  function startReply(idea) {
    if (!idea || idea.id == null) return;
    const anchor = findAnchorOfIdea(idea.id);
    if (!anchor) return;
    setReplyTarget({
      id: Number(idea.id),
      authorName: String(idea.authorName || '').trim(),
      anchorId: anchor.id,
    });
    showMsg('', false);
    try {
      contentInput.focus({ preventScroll: true });
    } catch (err) {
      contentInput.focus();
    }
  }

  /** 打开统一「划词评论」面板：引用（含原位置链接）+ AI 批注 + 人类想法 + 表单 */
  function openCommentsPanel(cfg) {
    state.mode = cfg.mode;
    state.activeKeys = cfg.activeKeys || [];
    state.primaryAnchor = cfg.primaryAnchor || null;
    state.pendingSelection = cfg.pendingSelection || null;
    state.panelTrigger = cfg.trigger || null;
    state.panelFallbackRect = cloneRect(state.bubbleRect);

    panelTitle.textContent = T.panelTitle;
    panelHintEl.hidden = !cfg.showHint;
    // 没有可提交锚点（如 AI 批注整段超过 200 字）时直接隐藏留言表单，只读展示批注
    const canSubmit = state.mode === 'anchor' ? !!state.primaryAnchor : !!state.pendingSelection;
    form.hidden = !canSubmit;
    if (canSubmit) refreshPreviewAvatar(); // 打开面板时加载本地回填邮箱的头像
    setReplyTarget(null);
    renderQuoteRange(cfg.quoteStart, cfg.quoteEnd, cfg.quoteFallback);
    renderCommentList(cfg.aiIds || [], collectIdeas(cfg.anchors || []), {
      canReply: canSubmit,
      onReply: startReply,
    });
    resetFormMessage();
    openPanelElement();
  }

  function openNewPanel(selection, range, aiIds) {
    openCommentsPanel({
      mode: 'new',
      activeKeys: [],
      primaryAnchor: null,
      pendingSelection: selection,
      trigger: range ? { type: 'range', range } : null,
      quoteStart: selection.startOffset,
      quoteEnd: selection.endOffset,
      quoteFallback: selection.anchorText || selection.text,
      anchors: [],
      aiIds: Array.isArray(aiIds) ? aiIds : aiIdsOverlapping(selection.startOffset, selection.endOffset),
    });
  }

  function openAnchorPanel(keys, trigger, quoteRange, aiIdsOverride, opts) {
    const ids = (Array.isArray(keys) ? keys : []).map(String);
    if (!ids.length) return;
    const anchors = state.anchors.filter((a) => ids.indexOf(a.id) !== -1);
    if (!anchors.length) return;
    anchors.sort((a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset || (a.id < b.id ? -1 : 1));
    const options = opts || {};
    const primaryAnchor = (options.primaryAnchor && anchors.find((a) => a.id === options.primaryAnchor.id)) || anchors[0];

    const minStart = Math.min.apply(null, anchors.map((a) => a.startOffset));
    const maxEnd = Math.max.apply(null, anchors.map((a) => a.endOffset));
    const qStart = quoteRange && Number.isFinite(quoteRange.startOffset) ? quoteRange.startOffset : minStart;
    const qEnd = quoteRange && Number.isFinite(quoteRange.endOffset) ? quoteRange.endOffset : maxEnd;
    const aiIds = Array.isArray(aiIdsOverride) ? aiIdsOverride : aiIdsOverlapping(qStart, qEnd);
    const anchorQuote = state.axis ? state.axis.text.slice(qStart, qEnd).trim() : anchors.map((a) => a.anchorText).join(' … ').trim();

    openCommentsPanel({
      mode: 'anchor',
      activeKeys: anchors.map((a) => a.id),
      primaryAnchor,
      pendingSelection: null,
      trigger: trigger || null,
      quoteStart: qStart,
      quoteEnd: qEnd,
      quoteFallback: anchorQuote,
      anchors,
      aiIds,
      showHint: !!options.showHint,
    });
  }

  function keysOfMark(mark) {
    return String(mark && mark.getAttribute('data-idea-keys') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }

  function handleMarkClick(hit) {
    const isAvatars = hit.classList && hit.classList.contains('mb-idea-avatars');
    const markEl = hit.classList && hit.classList.contains('mb-idea-mark') ? hit : null;
    const triggerEl = markEl || hit;
    const keys = keysOfMark(triggerEl);
    if (!keys.length) return;

    // 链接内文字：先让用户选择「查看想法 / 打开链接」；头像入口直接开面板
    if (!isAvatars) {
      const link = triggerEl.closest ? triggerEl.closest('a[href]') : null;
      if (link && article.contains(link) && !link.classList.contains('ai-anno-anchor')) {
        showChooser(triggerEl, link);
        return;
      }
    }
    hideChooser();
    openAnchorPanel(keys, { type: 'element', el: triggerEl });
  }

  /** 从点击元素收集 AI 批注 id（头像/头像组只算自己；正文按由近到远收集词句级 + 整段级） */
  function aiIdsFromClicked(hit) {
    const nearest = hit && hit.closest ? hit.closest('[data-anno-target]') : null;
    if (!nearest || !article.contains(nearest)) return [];
    if (nearest.matches('.ai-anno-avatar, .ai-anno-avatars')) {
      const own = nearest.getAttribute('data-anno-target');
      return own ? [own] : [];
    }
    const ids = [];
    let el = nearest;
    while (el && article.contains(el)) {
      const id = el.getAttribute('data-anno-target');
      if (id && ids.indexOf(id) === -1) ids.push(id);
      el = el.parentElement ? el.parentElement.closest('[data-anno-target]') : null;
    }
    return ids;
  }

  /** 点击 AI 批注入口：与同位置的人类想法合并进同一个「划词评论」面板 */
  function openAiComments(hit) {
    const ids = aiIdsFromClicked(hit);
    if (!ids.length) return;
    const nearest = hit.closest('[data-anno-target]');
    // 同一个 AI 批注可能被拆成多段 mark：引用/聚合范围按该 id 的完整区间算
    let baseRange = aiRangeForIds([ids[0]]);
    if (!baseRange && nearest && !(nearest.matches && nearest.matches('.ai-anno-avatar, .ai-anno-avatars'))) {
      baseRange = textRangeOfRoot(state.axis, nearest);
    }
    if (!baseRange) baseRange = aiRangeForIds(ids);
    if (!baseRange) return;

    const overlapping = Core.overlappingAnchors(state.anchors, baseRange.start, baseRange.end);
    const trigger = { type: 'element', el: nearest || hit };
    if (overlapping.length) {
      // 与人类想法重叠：沿用后端复用规则，引用和提交都对齐到被复用的已有锚点
      const primary = pickOverlapAnchor(overlapping, baseRange.start, baseRange.end) || overlapping[0];
      openAnchorPanel(
        overlapping.map((a) => a.id),
        trigger,
        { startOffset: primary.startOffset, endOffset: primary.endOffset },
        ids,
        { primaryAnchor: primary, showHint: true }
      );
      return;
    }

    const pending = makePendingSelectionForRange(baseRange.start, baseRange.end);
    openCommentsPanel({
      mode: 'new',
      activeKeys: [],
      primaryAnchor: null,
      pendingSelection: pending,
      trigger,
      quoteStart: baseRange.start,
      quoteEnd: baseRange.end,
      quoteFallback: state.axis ? state.axis.text.slice(baseRange.start, baseRange.end) : '',
      anchors: [],
      aiIds: ids,
    });
  }

  chooserIdeasBtn.addEventListener('click', (e) => {
    e.preventDefault();
    const mark = state.chooserMark;
    if (!mark) return;
    hideChooser();
    openAnchorPanel(keysOfMark(mark), { type: 'element', el: mark });
  });
  chooserLink.addEventListener('click', () => {
    // 让默认导航发生，只收起二选一层
    setTimeout(hideChooser, 0);
  });
  closeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    closePanel();
  });
  backdropEl.addEventListener('click', (e) => {
    e.preventDefault();
    closePanel();
  });

  /* ---------- 选区 → 偏移 ---------- */

  function boundaryToOffset(node, offset, isEnd) {
    const axis = state.axis;
    if (!axis) return null;
    if (!node) return null;
    if (node.nodeType === 3) {
      const rec = axis.nodeMap.get(node);
      if (!rec) return null;
      const run = axis.runs[rec.runIndex];
      const len = rec.localEnd - rec.localStart;
      return run.start + rec.localStart + clamp(Number(offset) || 0, 0, len);
    }
    if (node.nodeType !== 1) return null;
    if (node !== article && node.closest && node.closest(EXCLUDE_SELECTOR)) return null;
    if (node !== article && isExcludedElement(node)) return null;

    const probe = document.createRange();
    try {
      probe.setStart(node, offset);
      probe.collapse(true);
    } catch (err) {
      return null;
    }

    if (!isEnd) {
      // 找到第一个起点位于边界之后（或边界上）的正文文本节点
      for (const rec of axis.nodeList) {
        try {
          const cmp = probe.comparePoint(rec.node, 0);
          if (cmp >= 0) {
            const run = axis.runs[rec.runIndex];
            return run.start + rec.localStart;
          }
        } catch (err) {
          return null;
        }
      }
      return null;
    }

    // 终点：最后一个结束位置在边界之前（或边界上）的正文文本节点
    let last = null;
    for (const rec of axis.nodeList) {
      try {
        const len = rec.text ? rec.text.length : rec.localEnd - rec.localStart;
        const cmp = probe.comparePoint(rec.node, len);
        if (cmp <= 0) last = rec;
        else break;
      } catch (err) {
        return null;
      }
    }
    if (!last) return 0;
    const run = axis.runs[last.runIndex];
    return run.start + last.localStart + (last.localEnd - last.localStart);
  }

  function mapRangeToAxis(range) {
    if (!state.axis || !range) return null;
    try {
      if (!article.contains(range.startContainer) || !article.contains(range.endContainer)) return null;
    } catch (err) {
      return null;
    }
    const s = boundaryToOffset(range.startContainer, range.startOffset, false);
    const e = boundaryToOffset(range.endContainer, range.endOffset, true);
    if (s == null || e == null || e <= s) return null;
    return { startOffset: s, endOffset: e };
  }

  function selectionRectOf(range) {
    try {
      const r = range.getBoundingClientRect();
      if (r && (r.width || r.height)) return r;
      const rects = range.getClientRects();
      if (rects && rects.length) return rects[rects.length - 1];
    } catch (err) {
      /* 忽略 */
    }
    return null;
  }

  function checkSelection() {
    hideOverlapHint();
    if (!panelEl.hidden || !chooserEl.hidden || isAiSheetOpen()) {
      hideBubble();
      return;
    }
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
      hideBubble();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      hideBubble();
      state.pendingSelection = null;
      state.pendingRange = null;
      return;
    }
    let range = sel.getRangeAt(0);
    const mapped = mapRangeToAxis(range);
    if (!mapped) {
      hideBubble();
      state.pendingSelection = null;
      state.pendingRange = null;
      return;
    }
    const normalized = Core.normalizeSelection(state.axis, mapped.startOffset, mapped.endOffset);
    if (!normalized) {
      hideBubble();
      state.pendingSelection = null;
      state.pendingRange = null;
      return;
    }
    let selection = normalized;
    let rect = selectionRectOf(range);
    const overlaps = Core.overlappingAnchors(state.anchors, normalized.startOffset, normalized.endOffset);
    if (overlaps.length) {
      // 与花墨一致：选区与已有想法锚点重叠时，吸附到已有锚点范围并给出提示
      const anchor = pickOverlapAnchor(overlaps, normalized.startOffset, normalized.endOffset);
      const alreadySame = anchor
        && normalized.startOffset === anchor.startOffset
        && normalized.endOffset === anchor.endOffset;
      if (anchor && !alreadySame) {
        const snapRange = buildRangeForOffsets(anchor.startOffset, anchor.endOffset);
        if (snapRange && setBrowserSelection(snapRange)) {
          range = snapRange;
          const snapNormalized = Core.normalizeSelection(state.axis, anchor.startOffset, anchor.endOffset);
          if (snapNormalized) selection = snapNormalized;
          rect = selectionRectOf(range) || rect;
        }
      }
      showOverlapHint();
    }
    if (!rect) {
      hideBubble();
      return;
    }
    if (selection.length > MAX_ANCHOR_TEXT) {
      hideOverlapHint();
      state.pendingSelection = null;
      state.pendingRange = null;
      showBubble(T.bubbleTooLong, true, rect);
      return;
    }
    const payload = Core.makeAnchorPayload(state.axis.text, selection.startOffset, selection.endOffset);
    if (!payload) {
      hideBubble();
      return;
    }
    state.pendingSelection = payload;
    state.pendingRange = range.cloneRange();
    showBubble(T.bubble, false, rect);
  }

  let selectionTimer = 0;
  function scheduleSelectionCheck(delay) {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(() => {
      selectionTimer = 0;
      checkSelection();
    }, delay == null ? 180 : delay);
  }
  document.addEventListener('selectionchange', () => scheduleSelectionCheck(180));
  document.addEventListener('mouseup', () => scheduleSelectionCheck(0));
  document.addEventListener('touchend', () => scheduleSelectionCheck(60));

  bubbleEl.addEventListener('mousedown', (e) => e.preventDefault());
  bubbleEl.addEventListener('click', (e) => {
    e.preventDefault();
    if (bubbleEl.disabled) return;
    const selection = state.pendingSelection;
    const range = state.pendingRange;
    if (!selection) return;
    hideBubble();
    hideOverlapHint();
    const overlaps = Core.overlappingAnchors(state.anchors, selection.startOffset, selection.endOffset);
    if (overlaps.length) {
      // 选区已吸附到已有锚点：复用该锚点追加想法，引用与提交目标保持同一范围
      const anchor = pickOverlapAnchor(overlaps, selection.startOffset, selection.endOffset) || overlaps[0];
      openAnchorPanel([anchor.id], range ? { type: 'range', range } : null);
    } else {
      openNewPanel(selection, range);
    }
  });

  /* ---------- 提交 ---------- */

  async function handleSubmit(event) {
    event.preventDefault();
    if (state.submitting) return;

    const content = String(contentInput.value || '').trim();
    const authorName = String(nameInput.value || '').trim();
    const authorEmail = String(emailInput.value || '').trim();
    const authorUrl = String(urlInput.value || '').trim();
    const subject = String(subjectInput.value || '');

    if (!content) return showMsg(T.errContentEmpty, true);
    if (content.length > MAX_IDEA_LENGTH) return showMsg(T.errContentLong(content.length), true);
    if (!authorName) return showMsg(T.errNameEmpty, true);
    if (authorName.length > 50) return showMsg(T.errNameLong, true);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorEmail) || authorEmail.length > 190) {
      return showMsg(T.errEmail, true);
    }
    if (authorUrl) {
      if (authorUrl.length > 200) return showMsg(T.errUrl, true);
      try {
        const u = new URL(authorUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
      } catch (err) {
        return showMsg(T.errUrl, true);
      }
    }

    // 回复态优先按被回复想法所属锚点提交（后端要求同锚点）
    let anchor = null;
    let replyTargetAnchor = null;
    if (state.replyTarget) {
      replyTargetAnchor = state.anchors.find((a) => String(a.id) === String(state.replyTarget.anchorId)) || null;
      if (!replyTargetAnchor) return showMsg(T.errSubmit, true);
    }
    if (replyTargetAnchor && state.axis) {
      anchor = Core.makeAnchorPayload(state.axis.text, replyTargetAnchor.startOffset, replyTargetAnchor.endOffset);
    } else if (state.mode === 'anchor' && state.primaryAnchor && state.axis) {
      anchor = Core.makeAnchorPayload(state.axis.text, state.primaryAnchor.startOffset, state.primaryAnchor.endOffset);
    } else if (state.mode === 'new' && state.pendingSelection && state.axis) {
      anchor = Core.makeAnchorPayload(state.axis.text, state.pendingSelection.startOffset, state.pendingSelection.endOffset);
    }
    if (!anchor) return showMsg(T.errSubmit, true);

    state.submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = T.submitting;
    showMsg('', false);

    try {
      // 站长凭证在提交时现读：刚用书签写入 token 的话，不用先刷新页面
      const ownerToken = lsGet(LS_OWNER_TOKEN);
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (ownerToken) headers['X-Comment-Token'] = ownerToken;

      const payload = {
        postKey,
        postTitle,
        lang,
        anchor,
        content,
        authorName,
        authorEmail,
        authorUrl,
        subject,
      };
      if (state.replyTarget) payload.replyToId = state.replyTarget.id;
      const res = await fetch(`${apiBase}/ideas`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showMsg((data && data.message) || T.errSubmit, true);
        return;
      }
      // 成功后只清正文、保留身份；不做伪渲染，待审内容等审核通过后刷新才出现
      persistField(nameInput, LS_NAME);
      persistField(emailInput, LS_EMAIL);
      persistField(urlInput, LS_URL);
      contentInput.value = '';
      updateLen();
      setReplyTarget(null);
      // 站长凭证命中时后端直接落 approved：关面板重拉列表，显示服务端算好的真实锚点
      const approved = !!data && data.status === 'approved';
      if (approved) {
        closePanel();
        await loadIdeas();
      } else {
        showMsg(T.submitted, false);
      }
    } catch (err) {
      console.warn('[mb-ideas] 提交失败', err);
      showMsg(T.errNetwork, true);
    } finally {
      state.submitting = false;
      submitBtn.disabled = false;
      submitBtn.textContent = T.submit;
    }
  }
  form.addEventListener('submit', handleSubmit);

  /* ---------- 全局事件 ---------- */

  function isAiSheetOpen() {
    const sheet = document.querySelector('.ai-anno-sheet');
    return !!(sheet && !sheet.hidden);
  }

  /** 用 AI 批注自己的关闭按钮收起它，保留其内部状态清理 */
  function closeAiSheetIfOpen() {
    const sheet = document.querySelector('.ai-anno-sheet');
    if (!sheet || sheet.hidden) return;
    const btn = sheet.querySelector('.ai-anno-sheet-close');
    if (btn) btn.click();
  }

  // 当前存在非折叠的文本选区（用户正在划词）时，不把点击当成打开面板
  function hasActiveTextSelection() {
    const sel = window.getSelection ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    return !!(range && !range.collapsed && String(sel.toString() || '').trim());
  }

  // 捕获阶段处理标记点击：阻止冒泡到 AI 批注的 document 点击处理器。
  // 与 AI 批注之间「点新目标直接切换」：先收起现有叠层，再打开本次点击的目标，
  // 不再让第一次点击只消费在关闭上。
  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (ui.contains(target)) return;

    // 在已有批注划线内拖选文本后松手会触发 click：保留选区，不打开详情面板
    if (
      hasActiveTextSelection()
      && (article.contains(target) || target.closest('[data-anno-target]'))
    ) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }

    const mark = target.closest('.mb-idea-mark, .mb-idea-avatars');
    if (mark && article.contains(mark)) {
      e.preventDefault();
      e.stopPropagation();
      hideBubble();
      closeAiSheetIfOpen();
      handleMarkClick(mark);
      return;
    }

    // 点击 AI 批注入口：文章内由统一「划词评论」面板接管；
    // 文章外（如非文章页 / 其他批注区块）仍放行给 AI 批注自己的处理器
    const aiTrigger = target.closest('[data-anno-target]');
    if (aiTrigger) {
      if (article.contains(aiTrigger)) {
        e.preventDefault();
        e.stopPropagation();
        hideBubble();
        closeAiSheetIfOpen();
        openAiComments(target);
        return;
      }
      closePanel();
      hideChooser();
      hideBubble();
      return;
    }

    // 点击页面空白关闭自己的浮层；AI 面板由它自己的 document 处理器关闭
    closePanel();
    hideChooser();
    hideBubble();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' || e.key === 'Esc') {
      if (!chooserEl.hidden) {
        e.preventDefault();
        hideChooser();
        return;
      }
      if (!panelEl.hidden) {
        e.preventDefault();
        closePanel();
        return;
      }
      if (!bubbleEl.hidden) {
        e.preventDefault();
        hideBubble();
      }
      return;
    }
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      const target = e.target;
      if (!(target instanceof Element) || ui.contains(target)) return;
      const mark = target.closest('.mb-idea-mark, .mb-idea-avatars');
      if (mark && article.contains(mark)) {
        e.preventDefault();
        e.stopPropagation();
        hideBubble();
        closeAiSheetIfOpen();
        handleMarkClick(mark);
        return;
      }
      const aiTrigger = target.closest('[data-anno-target]');
      if (aiTrigger && article.contains(aiTrigger)) {
        e.preventDefault();
        e.stopPropagation();
        hideBubble();
        closeAiSheetIfOpen();
        openAiComments(aiTrigger);
      }
    }
  }, true);

  /* ---------- 启动 ---------- */

  bindPreviewEvents();
  state.axis = buildDomAxis();
  loadIdeas();
})(typeof globalThis !== 'undefined' ? globalThis : this);
