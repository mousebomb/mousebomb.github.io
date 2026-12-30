(() => {
  'use strict';

  // 文章 AI 成分标签的 hover 判据气泡：
  // 把气泡从文章横幅内挪到 body 下，避免被 banner 的 overflow:hidden /
  // clip-path 裁掉；fixed 定位按标签实际坐标计算，空间不足时向上翻转。
  function init() {
    const labels = document.querySelectorAll('.ai-label');
    if (!labels.length) return;

    const items = [];
    labels.forEach((label) => {
      const tip = label.querySelector('.ai-label-tip');
      if (!tip) return;
      document.body.appendChild(tip);
      items.push({ label, tip });
    });
    if (!items.length) return;

    let current = null;
    const hide = () => {
      if (!current) return;
      current.tip.classList.remove('is-visible');
      current = null;
    };

    const place = (item) => {
      const rect = item.label.getBoundingClientRect();
      const tipRect = item.tip.getBoundingClientRect();
      const gap = 6;
      const margin = 8;

      // 默认与标签右对齐，并夹在视口左右边界内
      let left = rect.right - tipRect.width;
      left = Math.max(margin, Math.min(left, window.innerWidth - tipRect.width - margin));

      // 默认在标签下方，下方放不下再翻到上方
      let top = rect.bottom + gap;
      if (top + tipRect.height > window.innerHeight - margin) {
        const above = rect.top - tipRect.height - gap;
        if (above >= margin) top = above;
      }

      item.tip.style.left = Math.round(left) + 'px';
      item.tip.style.top = Math.round(top) + 'px';
    };

    const show = (item) => {
      if (current && current !== item) current.tip.classList.remove('is-visible');
      current = item;
      // 先定位再加显示类，避免气泡在旧坐标处闪现
      place(item);
      item.tip.classList.add('is-visible');
    };

    items.forEach((item) => {
      item.label.addEventListener('mouseenter', () => show(item));
      item.label.addEventListener('mouseleave', hide);
      item.label.addEventListener('focus', () => show(item));
      item.label.addEventListener('blur', hide);
    });

    // 滚动 / 缩放时标签坐标已变，直接收起（比跟随重算更稳）
    window.addEventListener('scroll', hide, { passive: true });
    window.addEventListener('resize', hide);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
