// 博客评论前端（mbcomments）
// - 只依赖原生 DOM/fetch，无框架
// - 评论正文按纯文本渲染（textContent + 自动识别 http(s) 链接），不做 HTML 注入
// - 首次进入视口才请求接口；姓名/邮箱/网址存 localStorage
(function () {
  'use strict';

  const root = document.getElementById('mbc');
  if (!root) return;

  const postKey = String(root.dataset.postKey || '').trim();
  const postTitle = String(root.dataset.postTitle || '').trim();
  const apiBase = String(root.dataset.apiBase || 'https://mousebomb.org/api').replace(/\/+$/, '');
  const cssHref = String(root.dataset.css || '');
  const isEn = String(root.dataset.lang || 'zh-CN').toLowerCase().startsWith('en');

  // 样式走 JS 注入，避免在 body 里塞 <link>
  if (cssHref && !document.querySelector('link[data-mbc-css]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = cssHref;
    link.setAttribute('data-mbc-css', '1');
    document.head.appendChild(link);
  }

  const T = isEn
    ? {
        loading: 'Loading comments…',
        loadFailed: 'Failed to load comments. Please refresh and try again.',
        count: (n) => `${n} ${n === 1 ? 'comment' : 'comments'}`,
        none: 'No comments yet. Be the first to share your thoughts.',
        reply: 'Reply',
        replyingTo: (name) => `Replying to ${name}`,
        cancel: 'Cancel',
        name: 'Name',
        email: 'Email',
        website: 'Website (optional)',
        content: 'Write a comment…',
        hint: 'Your email will not be published.',
        submit: 'Post comment',
        submitting: 'Posting…',
        submitted: 'Posted ✓',
        nameRequired: 'Please enter your name.',
        emailRequired: 'Please enter a valid email address.',
        contentRequired: 'Please write something.',
        postFailed: 'Failed to post. Please try again.',
        network: 'Network error. Please try again.',
        pending: 'Comment submitted. It will appear after review.',
        posted: 'Posted.',
        ownerHint: 'Posting as the site owner — no review needed.',
        admin: 'Author',
        websiteLabel: 'website',
        prev: 'Prev',
        next: 'Next',
        pagerLabel: 'Comment pages',
      }
    : {
        loading: '评论加载中…',
        loadFailed: '评论加载失败，请刷新重试。',
        count: (n) => `${n} 条评论`,
        none: '还没有评论，来说两句吧。',
        reply: '回复',
        replyingTo: (name) => `回复 ${name}`,
        cancel: '取消',
        name: '昵称',
        email: '邮箱',
        website: '网站（选填）',
        content: '写下你的想法…',
        hint: '邮箱不会公开。',
        submit: '发表评论',
        submitting: '提交中…',
        submitted: '已提交 ✓',
        nameRequired: '请填写昵称。',
        emailRequired: '请填写有效的邮箱。',
        contentRequired: '请写点内容。',
        postFailed: '发表失败，请重试。',
        network: '网络异常，请重试。',
        pending: '评论已提交，审核通过后显示。',
        posted: '已发表。',
        ownerHint: '以站长身份发表，评论直接通过审核。',
        admin: '站长',
        websiteLabel: '网站',
        prev: '上一页',
        next: '下一页',
        pagerLabel: '评论分页',
      };

  const LS_NAME = 'mbc:name';
  const LS_EMAIL = 'mbc:email';
  const LS_URL = 'mbc:url';
  // 站长凭证：由书签在 flashj.cn 上手动写入 localStorage（与统计的 mb-no-pv 同为书签法）。
  // 后端只认请求头 X-Comment-Token，不认昵称/邮箱；未写入时一切按普通访客处理。
  const LS_OWNER_TOKEN = 'mb-owner-token';

  // 每页楼数（顶层楼，不是条数）。回复永远跟随所在楼，不跨页。
  const PAGE_SIZE = 20;

  const state = {
    loading: false,
    submitting: false,
    parentId: null,
    total: 0,
    page: 1, // 当前页
    pageCount: 1, // 总页数（rootTotal / PAGE_SIZE 向上取整）
    seq: 0, // 请求序号：快速连点页码时只认最后一次响应
  };

  /** 小工具：创建元素 */
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  /** 读取 localStorage，失败时返回空串（隐私模式） */
  function lsGet(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch {
      return '';
    }
  }

  function lsSet(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  }

  // ---------- 骨架 ----------
  root.textContent = '';

  const summary = el('div', 'mbc-summary', T.loading);
  summary.setAttribute('aria-live', 'polite');
  const list = el('ol', 'mbc-list');
  const empty = el('div', 'mbc-empty', T.none);
  empty.hidden = true;
  // 页码条：默认不进 DOM。只有总页数 > 1 时才插到列表后面，
  // 保证「一页装得下」时页面结构与分页改动前完全一致。
  const pager = document.createElement('nav');
  pager.className = 'mbc-pager';
  pager.setAttribute('aria-label', T.pagerLabel);

  const form = document.createElement('form');
  form.className = 'mbc-form';
  form.setAttribute('novalidate', 'novalidate');
  form.innerHTML = `
    <div class="mbc-reply-bar" hidden>
      <span class="mbc-reply-text"></span>
      <button type="button" class="mbc-reply-cancel"></button>
    </div>
    <div class="mbc-fields">
      <div class="mbc-name-row">
        <span class="mbc-avatar mbc-avatar--preview" aria-hidden="true"></span>
        <input class="mbc-input" name="authorName" type="text" maxlength="50" required>
      </div>
      <input class="mbc-input" name="authorEmail" type="email" maxlength="190" required>
      <input class="mbc-input" name="authorUrl" type="url" maxlength="200">
    </div>
    <textarea class="mbc-textarea" name="content" maxlength="2000" required></textarea>
    <input class="mbc-hp" name="subject" type="text" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="mbc-actions">
      <span class="mbc-hint"></span>
      <button class="mbc-submit" type="submit"></button>
    </div>
    <div class="mbc-msg" role="status" aria-live="polite"></div>
  `;

  // 静态文案（不涉及用户输入）
  const nameInput = form.elements.namedItem('authorName');
  const emailInput = form.elements.namedItem('authorEmail');
  const urlInput = form.elements.namedItem('authorUrl');
  const contentInput = form.elements.namedItem('content');
  const previewAvatar = form.querySelector('.mbc-avatar--preview');
  const submitBtn = form.querySelector('.mbc-submit');
  const msgBox = form.querySelector('.mbc-msg');
  const replyBar = form.querySelector('.mbc-reply-bar');
  const replyText = form.querySelector('.mbc-reply-text');
  const replyCancel = form.querySelector('.mbc-reply-cancel');
  const hint = form.querySelector('.mbc-hint');

  nameInput.placeholder = T.name;
  emailInput.placeholder = T.email;
  urlInput.placeholder = T.website;
  contentInput.placeholder = T.content;
  submitBtn.textContent = T.submit;
  // 带站长凭证时把提示换成「免审核」，避免自己以为没生效
  hint.textContent = lsGet(LS_OWNER_TOKEN) ? T.ownerHint : T.hint;
  replyCancel.textContent = T.cancel;
  replyBar.hidden = true;

  // 回填身份
  nameInput.value = lsGet(LS_NAME);
  emailInput.value = lsGet(LS_EMAIL);
  urlInput.value = lsGet(LS_URL);

  // ---------- 身份信息本地留存 ----------
  // 边填边存（不等提交成功）：下次进来直接带出，不用重填昵称/邮箱/网址。
  // input 走防抖，change（失焦/回车）与 pagehide（关页）立即落盘，避免半截输入把已存的值冲掉太久。
  const PERSIST_DELAY = 400;
  const identityFields = [
    [nameInput, LS_NAME],
    [emailInput, LS_EMAIL],
    [urlInput, LS_URL],
  ];
  const persistTimers = new WeakMap();

  function persistField(input, key) {
    clearTimeout(persistTimers.get(input));
    persistTimers.delete(input);
    lsSet(key, String(input.value || '').trim());
  }

  for (const [input, key] of identityFields) {
    input.addEventListener('input', () => {
      clearTimeout(persistTimers.get(input));
      persistTimers.set(input, setTimeout(() => persistField(input, key), PERSIST_DELAY));
    });
    input.addEventListener('change', () => persistField(input, key));
  }

  window.addEventListener('pagehide', () => {
    for (const [input, key] of identityFields) persistField(input, key);
  });

  // ---------- 邮箱头像预览 ----------
  // 邮箱失焦后向后端换取头像 URL（与评论列表同一套算法）；
  // 用邮箱做缓存、用请求序号防竞态，失败/空邮箱/不合法时退回默认占位（默认头像图标）。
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

  root.appendChild(summary);
  root.appendChild(list);
  root.appendChild(empty);
  // 表单原位锚点：回复时表单被搬进目标评论，取消后靠这个锚点搬回底部
  const formHome = document.createComment('mbc-form-home');
  root.appendChild(formHome);
  root.appendChild(form);

  // ---------- 交互 ----------
  /** 把表单搬回底部原位（评论列表重建前也必须先搬走，否则会被一起清掉） */
  function detachForm() {
    if (form.parentNode === formHome.parentNode) return;
    formHome.parentNode.insertBefore(form, formHome.nextSibling);
    form.classList.remove('mbc-form--inline');
  }

  function clearReply() {
    state.parentId = null;
    replyBar.hidden = true;
    replyText.textContent = '';
    detachForm();
  }

  /** 点「回复」：表单直接搬进目标评论正文下方，让原评论和表单同屏 */
  function startReply(comment, mainEl) {
    state.parentId = comment.id;
    replyBar.hidden = false;
    replyText.textContent = T.replyingTo(comment.authorName);
    mainEl.appendChild(form);
    form.classList.add('mbc-form--inline');
    // nearest 只滚最小距离，既保证表单可见，又不会把原评论顶出视口
    form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    contentInput.focus({ preventScroll: true });
  }

  replyCancel.addEventListener('click', clearReply);

  function showMsg(text, isError) {
    msgBox.textContent = text;
    msgBox.classList.toggle('mbc-msg--err', !!isError);
    msgBox.classList.toggle('mbc-msg--ok', !isError);
  }

  // 提交成功后的「已提交」驻留：按钮 3 秒内保持明显的不可点击态，之后恢复以便继续发言。
  // 用独立的 holdTimer 表示状态，避免提交请求的 finally 立刻把按钮还原回去。
  const SUBMIT_HOLD_MS = 3000;
  let holdTimer = null;

  function holdSubmitted() {
    clearTimeout(holdTimer);
    submitBtn.disabled = true;
    submitBtn.textContent = T.submitted;
    submitBtn.classList.add('mbc-submit--ok');
    holdTimer = setTimeout(() => {
      holdTimer = null;
      submitBtn.classList.remove('mbc-submit--ok');
      submitBtn.disabled = false;
      submitBtn.textContent = T.submit;
    }, SUBMIT_HOLD_MS);
  }

  // ---------- 渲染 ----------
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
    } catch {
      return d.toISOString().slice(0, 16).replace('T', ' ');
    }
  }

  /** 把纯文本里的 http(s) URL 变成链接，其余保持文本节点 */
  function appendLinkified(parent, text) {
    const re = /(https?:\/\/[^\s<>"']+)/g;
    let last = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));

      let url = m[0];
      const trailing = url.match(/[),.;:!?，。；：！？）】]+$/);
      const tail = trailing ? trailing[0] : '';
      if (tail) url = url.slice(0, -tail.length);

      const a = document.createElement('a');
      a.href = url;
      a.textContent = url;
      a.target = '_blank';
      a.rel = 'nofollow ugc noopener';
      parent.appendChild(a);
      if (tail) parent.appendChild(document.createTextNode(tail));

      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function renderItem(comment) {
    const item = el('li', 'mbc-item');
    item.dataset.id = String(comment.id);

    const avatar = el('span', 'mbc-avatar');
    const initial = Array.from(String(comment.authorName || '?'))[0] || '?';
    avatar.dataset.initial = initial.toUpperCase();
    if (comment.avatar && /^https?:\/\//i.test(comment.avatar)) {
      const img = document.createElement('img');
      img.src = comment.avatar;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('error', () => img.remove(), { once: true });
      avatar.appendChild(img);
    }

    const main = el('div', 'mbc-main');
    const head = el('div', 'mbc-head');
    const name = el('span', 'mbc-name', comment.authorName || '');
    head.appendChild(name);

    if (comment.isAdmin) {
      head.appendChild(el('span', 'mbc-badge', T.admin));
    }

    if (comment.authorUrl && /^https?:\/\//i.test(comment.authorUrl)) {
      const site = document.createElement('a');
      site.className = 'mbc-site';
      site.href = comment.authorUrl;
      site.textContent = T.websiteLabel;
      site.target = '_blank';
      site.rel = 'nofollow ugc noopener';
      head.appendChild(site);
    }

    const time = el('time', 'mbc-time', formatDate(comment.createdAt));
    time.dateTime = comment.createdAt || '';
    head.appendChild(time);

    const reply = el('button', 'mbc-reply', T.reply);
    reply.type = 'button';
    reply.addEventListener('click', () => startReply(comment, main));
    head.appendChild(reply);

    const content = el('div', 'mbc-content');
    appendLinkified(content, String(comment.content || ''));

    main.appendChild(head);
    main.appendChild(content);
    item.appendChild(avatar);
    item.appendChild(main);
    return { item, main };
  }

  function renderTree(comments, total) {
    const map = new Map();
    for (const c of comments) map.set(c.id, { ...c, children: [] });

    const roots = [];
    for (const c of comments) {
      const node = map.get(c.id);
      const parent = c.parentId != null ? map.get(c.parentId) : null;
      if (parent) parent.children.push(node);
      else roots.push(node);
    }

    // 排序：顶层按「最新活动」倒序（有新回复的楼会顶上来）；楼内回复按时间正序
    const ts = (value) => {
      const t = Date.parse(value || '');
      return Number.isNaN(t) ? 0 : t;
    };
    const oldest = (a, b) => ts(a.createdAt) - ts(b.createdAt) || a.id - b.id;
    const latestAt = (node) => {
      let max = ts(node.createdAt);
      for (const child of node.children) max = Math.max(max, latestAt(child));
      return max;
    };
    for (const node of map.values()) node.children.sort(oldest);
    roots.sort((a, b) => latestAt(b) - latestAt(a) || b.id - a.id);

    // 列表整块重建：表单若还嵌在某条评论里会被一起清掉，先搬回底部
    detachForm();
    list.textContent = '';
    const renderInto = (parentEl, nodes, depth) => {
      for (const node of nodes) {
        const { item, main } = renderItem(node);
        parentEl.appendChild(item);
        if (node.children.length && depth < 20) {
          const kids = el('ol', 'mbc-children');
          // 超过 3 层后不再继续缩进，避免手机上正文被挤成一条
          if (depth >= 3) kids.classList.add('mbc-children--flat');
          renderInto(kids, node.children, depth + 1);
          main.appendChild(kids);
        }
      }
    };
    renderInto(list, roots, 0);

    state.total = Number.isFinite(Number(total)) ? Number(total) : comments.length;
    summary.textContent = comments.length ? T.count(state.total) : '';
    empty.hidden = comments.length > 0;
  }

  // ---------- 分页 ----------
  /** 生成页码序列：页数少时全列，多时固定首尾、中间用省略号折叠 */
  function pageSequence(current, count) {
    if (count <= 7) return Array.from({ length: count }, (_, i) => i + 1);

    const keep = new Set([1, count, current, current - 1, current + 1]);
    // 靠近两端时多铺几格，避免出现「1 … 2 3 4」这种只剩一个省略号的怪样子
    if (current <= 4) [2, 3, 4, 5].forEach((n) => keep.add(n));
    if (current >= count - 3) [count - 4, count - 3, count - 2, count - 1].forEach((n) => keep.add(n));

    const out = [];
    let prev = 0;
    for (const n of [...keep].sort((a, b) => a - b)) {
      if (n < 1 || n > count) continue;
      if (prev && n - prev > 1) out.push(null); // null = 省略号
      out.push(n);
      prev = n;
    }
    return out;
  }

  /** 切页后回到评论区顶部：否则点完页码人还停在列表底部，看不到新内容 */
  function scrollToList() {
    root.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /**
   * 同步页码条。
   * count <= 1 时把页码条移出 DOM——一页装得下的时候，页面结构与分页改动前保持一致。
   */
  function renderPager(count, current) {
    if (count <= 1) {
      pager.textContent = '';
      if (pager.parentNode) pager.remove();
      return;
    }
    if (!pager.parentNode) list.parentNode.insertBefore(pager, list.nextSibling);

    pager.textContent = '';
    const addButton = (label, page, opts) => {
      const { arrow = false, disabled = false, isCurrent = false } = opts || {};
      const btn = el('button', 'mbc-page', label);
      btn.type = 'button';
      if (arrow) btn.classList.add('mbc-page--arrow');
      if (isCurrent) {
        btn.classList.add('mbc-page--current');
        btn.setAttribute('aria-current', 'page');
      }
      btn.disabled = disabled;
      // 当前页与相邻页的可点性由 disabled/isCurrent 控制，点当前页不重复请求
      if (!disabled && !isCurrent) btn.addEventListener('click', () => goPage(page));
      pager.appendChild(btn);
    };

    addButton(T.prev, current - 1, { arrow: true, disabled: current <= 1 });
    for (const n of pageSequence(current, count)) {
      if (n === null) pager.appendChild(el('span', 'mbc-page-gap', '…'));
      else addButton(String(n), n, { isCurrent: n === current });
    }
    addButton(T.next, current + 1, { arrow: true, disabled: current >= count });
  }

  /** 切页：先清掉上一页遗留的「正在回复」状态，再请求新页 */
  function goPage(page) {
    if (state.loading || page < 1 || page > state.pageCount) return;
    clearReply();
    load(page, { scrollToTop: true });
  }

  // ---------- 请求 ----------
  /**
   * 拉取指定页。
   * - 分页模式下服务端只返回该页的楼及其全部子孙，组树逻辑与全量模式一致
   * - 响应缺 rootTotal 说明后端还没支持分页：退化成一次全量渲染，且不显示页码条
   * - quiet=true：站长提交后的静默重拉，保留当前列表、不闪「加载中」
   */
  async function load(page, opts) {
    const { quiet = false, scrollToTop = false } = opts || {};
    if (state.loading) return;
    state.loading = true;
    const seq = ++state.seq;
    if (!quiet) summary.textContent = T.loading;
    pager.classList.add('mbc-pager--busy');

    try {
      const url =
        `${apiBase}/comments?postKey=${encodeURIComponent(postKey)}` +
        `&page=${page}&pageSize=${PAGE_SIZE}`;
      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw new Error((data && data.message) || 'load failed');
      // 请求序号兜底：只有最后一次发起的请求才有资格写界面
      if (seq !== state.seq) return;

      const comments = Array.isArray(data.comments) ? data.comments : [];
      const rootTotal = Number(data.rootTotal);

      if (!Number.isFinite(rootTotal)) {
        // 旧后端：没有分页字段，按改动前的形态全量渲染
        state.page = 1;
        state.pageCount = 1;
        renderTree(comments, data.total);
        renderPager(0, 1);
        return;
      }

      state.pageCount = Math.max(1, Math.ceil(rootTotal / PAGE_SIZE));
      state.page = Math.min(Math.max(1, Number(data.page) || page), state.pageCount);
      renderTree(comments, data.total);
      renderPager(state.pageCount, state.page);

      if (scrollToTop) scrollToList();
    } catch (err) {
      if (seq === state.seq) {
        summary.textContent = T.loadFailed;
        empty.hidden = true;
      }
      console.error('[mbcomments]', err);
    } finally {
      if (seq === state.seq) {
        state.loading = false;
        pager.classList.remove('mbc-pager--busy');
      }
    }
  }

  async function submit(event) {
    event.preventDefault();
    // holdTimer 期间按钮处于「已提交」驻留态，回车提交也要挡住
    if (state.submitting || holdTimer) return;

    const authorName = String(nameInput.value || '').trim();
    const authorEmail = String(emailInput.value || '').trim();
    const authorUrl = String(urlInput.value || '').trim();
    const content = String(contentInput.value || '').trim();
    const subject = String(form.elements.namedItem('subject').value || '');

    if (!authorName) return showMsg(T.nameRequired, true);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(authorEmail)) return showMsg(T.emailRequired, true);
    if (!content) return showMsg(T.contentRequired, true);
    if (authorUrl) {
      try {
        const u = new URL(authorUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
      } catch {
        return showMsg(T.postFailed, true);
      }
    }

    state.submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = T.submitting;
    showMsg('', false);

    let succeeded = false;
    try {
      // 站长凭证在提交时现读：刚用书签写入 token 的话，不用先刷新页面
      const ownerToken = lsGet(LS_OWNER_TOKEN);
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (ownerToken) headers['X-Comment-Token'] = ownerToken;

      const res = await fetch(`${apiBase}/comments`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          postKey,
          postTitle,
          parentId: state.parentId,
          authorName,
          authorEmail,
          authorUrl,
          content,
          subject,
          // 评论来源语言：后端据此选择通知邮件文案与链接前缀（中英站共用 postKey，无法反推）
          lang: isEn ? 'en' : 'zh',
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        showMsg((data && data.message) || T.postFailed, true);
        return;
      }

      // 成功后保留身份信息，只清正文与回复状态
      lsSet(LS_NAME, authorName);
      lsSet(LS_EMAIL, authorEmail);
      lsSet(LS_URL, authorUrl);
      contentInput.value = '';
      // 内联提交后表单会搬回底部，提示信息也跟着到了底部，滚过去让用户看到结果。
      // 站长免审核的情形例外：新回复就出现在原评论下方，列表重拉后原地可见。
      const wasInline = form.classList.contains('mbc-form--inline');
      clearReply();

      // 站长凭证命中时后端直接落 approved（isAdmin 也已写入）；
      // 本地不拼假数据（头像/时间是服务端算的），静默重拉一次列表读回真实字段。
      const approved = !!data && data.status === 'approved';
      showMsg(approved ? T.posted : T.pending, false);
      if (approved) {
        // 新评论按「最新活动」排序必然落在第 1 页，直接跳过去让站长看到自己那条
        load(1, { quiet: true, scrollToTop: true });
      } else if (wasInline) {
        form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      succeeded = true;
    } catch (err) {
      console.error('[mbcomments]', err);
      showMsg(T.network, true);
    } finally {
      state.submitting = false;
      if (succeeded) {
        // 交给驻留态接管按钮，3 秒后自行恢复
        holdSubmitted();
      } else {
        submitBtn.disabled = false;
        submitBtn.textContent = T.submit;
      }
    }
  }

  form.addEventListener('submit', submit);

  // ---------- 懒加载 ----------
  // 首次进入视口附近才请求评论。图多的页面里懒加载图片会把文档撑高，
  // 平滑滚动到页脚时评论区可能被推离视口，单靠 IntersectionObserver 会漏触发；
  // 这里补两个主动入口：「参与讨论」点击立即加载，以及滚动/锚点跳转时兜底检查。
  let loadStarted = false;
  let io = null;
  function ensureLoaded() {
    if (loadStarted) return;
    loadStarted = true;
    if (io) io.disconnect();
    refreshPreviewAvatar(); // 回填的本地邮箱进入评论区时顺带加载头像
    load(1);
  }

  // 评论区与视口相交（或相距 margin 内）就触发加载
  function isNearViewport(margin) {
    const rect = root.getBoundingClientRect();
    return rect.top < window.innerHeight + margin && rect.bottom > -margin;
  }

  let nearCheckRaf = 0;
  function scheduleNearCheck() {
    if (loadStarted || nearCheckRaf) return;
    nearCheckRaf = requestAnimationFrame(() => {
      nearCheckRaf = 0;
      if (isNearViewport(300)) ensureLoaded();
    });
  }

  if ('IntersectionObserver' in window) {
    io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) ensureLoaded();
      },
      { rootMargin: '300px 0px' },
    );
    io.observe(root);
  } else {
    ensureLoaded();
  }

  window.addEventListener('scroll', scheduleNearCheck, { passive: true });
  window.addEventListener('hashchange', scheduleNearCheck);

  // ---------- 「参与讨论」跳转 ----------
  // 主题的 util.scrollComment 按点击瞬间的文档高度算目标坐标；图多的页面在滚动期间
  // 懒加载图片陆续撑开高度，评论区会被推走，最终既看不到评论区也触发不了懒加载。
  // 捕获阶段接管按钮点击：立即加载评论，并逐帧按评论区当前位置逼近。
  let jumpRaf = 0;

  function cancelJump() {
    if (jumpRaf) {
      cancelAnimationFrame(jumpRaf);
      jumpRaf = 0;
    }
  }

  function jumpToComments() {
    cancelJump();
    ensureLoaded();
    const target = document.getElementById('comments') || root;
    const startTime = performance.now();
    function step(now) {
      const targetY = Math.max(0, target.getBoundingClientRect().top + window.scrollY - 32);
      const diff = targetY - window.scrollY;
      const maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      // 已滚到文档底部仍够不到目标（评论区比视口短）时也算到位，避免空转
      const atBottom = window.scrollY >= maxY - 1 && diff > 0;
      // 到达目标，或布局持续变化追了 2.5 秒仍没完，就停下并钳到最终位置
      if (Math.abs(diff) <= 1.5 || atBottom || now - startTime > 2500) {
        window.scrollTo({ top: targetY, behavior: 'instant' });
        jumpRaf = 0;
        return;
      }
      // 指数逼近：布局每变一次，下一帧都会朝新位置继续收敛
      window.scrollTo({ top: window.scrollY + diff * 0.18, behavior: 'instant' });
      jumpRaf = requestAnimationFrame(step);
    }
    jumpRaf = requestAnimationFrame(step);
  }

  // 用户任何主动滚动/操作都立刻交还控制权，别把人拽回来
  window.addEventListener('wheel', cancelJump, { passive: true });
  window.addEventListener('touchstart', cancelJump, { passive: true });
  window.addEventListener('pointerdown', cancelJump, { passive: true });
  window.addEventListener('keydown', cancelJump, { passive: true });

  // 主题右栏按钮是内联 onclick="util.scrollComment()"，捕获阶段拦截即可阻止它
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      const trigger = target && target.closest ? target.closest('[onclick*="scrollComment"]') : null;
      if (!trigger) return;
      event.preventDefault();
      event.stopPropagation();
      jumpToComments();
    },
    true,
  );
})();
