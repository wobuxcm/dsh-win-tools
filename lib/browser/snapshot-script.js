/**
 * Shared page-side DOM + Shadow DOM + same-origin iframe semantic snapshot builder.
 *
 * Executed inside the target tab by BOTH:
 *  - Channel A (Chrome MV3 extension via CDP `Runtime.evaluate`)
 *  - Channel B (Persistent Playwright session via `page.evaluate`)
 *
 * Privacy guarantee (Muse-style):
 *  - Never reads or returns values from `input[type=password]`, credit card, CVV,
 *    or sensitive credential inputs; replaces them with `[REDACTED]` in-page so
 *    sensitive text never even leaves the browser tab.
 *
 * @module dsh-win-tools/lib/browser/snapshot-script
 */

/**
 * Self-contained JS function source string that returns `{ url, title, scroll, elements, textPreview }`.
 * Stores live element handles in `window.__dshRefs` keyed by `@b1..@bN` for zero-DOM-mutation lookup.
 */
export function buildSnapshotExpression({ maxItems = 80, includeText = true, maxTextChars = 1600 } = {}) {
  const safeMax = Math.max(10, Math.min(300, Number(maxItems || 80)))
  const safeText = Math.max(0, Math.min(10000, Number(maxTextChars || 1600)))
  const wantText = Boolean(includeText)

  return `(() => {
    const MAX_ITEMS = ${safeMax};
    const WANT_TEXT = ${wantText};
    const MAX_TEXT = ${safeText};
    const SENSITIVE_RE = /(password|passwd|pwd|passcode|pin|cvv|cvc|card.?number|credit.?card|cc-number|cc-csc|ssn|secret|api.?key|private.?key|token|otp|验证码|密码|口令|银行卡|安全码)/i;

    const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION', 'LABEL']);
    const INTERACTIVE_ROLES = new Set([
      'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
      'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox',
      'menuitemradio', 'slider', 'spinbutton', 'treeitem',
    ]);

    const refMap = Object.create(null);
    const elements = [];
    let seq = 0;

    function isVisible(el, rect, style) {
      if (!rect || rect.width < 2 || rect.height < 2) return false;
      if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) return false;
      if (rect.bottom < -200 || rect.top > window.innerHeight + 600) return false;
      return true;
    }

    function isSensitive(el) {
      const t = String(el.type || '').toLowerCase();
      if (t === 'password') return true;
      const ac = String(el.getAttribute && el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('password') || ac.startsWith('cc-')) return true;
      const desc = [el.name, el.id, el.placeholder, el.getAttribute && el.getAttribute('aria-label')].filter(Boolean).join(' ');
      return SENSITIVE_RE.test(desc);
    }

    function computeRole(el) {
      const explicit = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName;
      if (tag === 'A' && el.hasAttribute('href')) return 'link';
      if (tag === 'BUTTON') return 'button';
      if (tag === 'TEXTAREA') return 'textbox';
      if (tag === 'SELECT') return 'combobox';
      if (tag === 'INPUT') {
        const t = String(el.type || 'text').toLowerCase();
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
        if (t === 'range') return 'slider';
        if (t === 'search') return 'searchbox';
        if (t === 'password') return 'password';
        return 'textbox';
      }
      if (el.isContentEditable) return 'textbox';
      return tag.toLowerCase();
    }

    function accessibleName(el) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria && aria.trim()) return aria.trim().slice(0, 120);
      const labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
      if (labelledBy) {
        const txt = labelledBy.split(/\\s+/).map((id) => {
          const n = document.getElementById(id);
          return n ? (n.innerText || n.textContent || '').trim() : '';
        }).filter(Boolean).join(' ');
        if (txt) return txt.slice(0, 120);
      }
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
        if (el.labels && el.labels.length > 0) {
          const lt = Array.from(el.labels).map((l) => (l.innerText || l.textContent || '').trim()).filter(Boolean).join(' ');
          if (lt) return lt.slice(0, 120);
        }
        if (el.placeholder) return String(el.placeholder).trim().slice(0, 120);
        if (el.title) return String(el.title).trim().slice(0, 120);
        if (el.name) return String(el.name).trim().slice(0, 120);
      }
      const title = el.getAttribute && el.getAttribute('title');
      const alt = el.getAttribute && el.getAttribute('alt');
      const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      return (text || alt || title || '').slice(0, 120);
    }

    function isInteractive(el, style) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'hidden') return false;
      if (INTERACTIVE_TAGS.has(tag)) {
        if (tag === 'A' && !el.hasAttribute('href') && !el.onclick && style.cursor !== 'pointer') return false;
        return true;
      }
      const role = (el.getAttribute('role') || '').trim().toLowerCase();
      if (INTERACTIVE_ROLES.has(role)) return true;
      if (el.isContentEditable) return true;
      const tabIdx = el.getAttribute('tabindex');
      if (tabIdx !== null && tabIdx !== '-1') return true;
      if (typeof el.onclick === 'function' || el.hasAttribute('onclick')) return true;
      if (style.cursor === 'pointer' && el.childElementCount <= 3) {
        const txt = (el.innerText || '').trim();
        if (txt.length > 0 && txt.length <= 80) return true;
      }
      return false;
    }

    function walk(root, offsetX, offsetY, depth) {
      if (!root || elements.length >= MAX_ITEMS || depth > 18) return;
      const children = root.children || [];
      for (let i = 0; i < children.length && elements.length < MAX_ITEMS; i += 1) {
        const el = children[i];
        if (!el || el.nodeType !== 1) continue;
        if (el.id === '__dsh_muse_overlay__' || (el.getAttribute && el.getAttribute('data-dsh-overlay') === '1')) continue;
        const tag = el.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') continue;

        const style = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (isInteractive(el, style) && isVisible(el, rect, style)) {
          seq += 1;
          const ref = '@b' + seq;
          refMap[ref] = { el, offsetX, offsetY };
          const sensitive = isSensitive(el);
          const role = computeRole(el);
          const inVp = rect.bottom >= 0 && rect.top <= window.innerHeight && rect.right >= 0 && rect.left <= window.innerWidth;
          const item = {
            ref,
            role,
            name: accessibleName(el),
            rect: [Math.round(rect.left + offsetX), Math.round(rect.top + offsetY), Math.round(rect.width), Math.round(rect.height)],
            center: [Math.round(rect.left + offsetX + rect.width / 2), Math.round(rect.top + offsetY + rect.height / 2)],
            ...(inVp ? {} : { offscreen: true }),
          };
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
            item.inputType = tag === 'INPUT' ? String(el.type || 'text').toLowerCase() : tag.toLowerCase();
            if (sensitive) {
              item.value = el.value ? '[REDACTED]' : '';
              item.sensitive = true;
            } else if (tag === 'SELECT') {
              item.value = el.options && el.selectedIndex >= 0 ? (el.options[el.selectedIndex].text || el.value) : el.value;
              item.options = Array.from(el.options || []).slice(0, 20).map((o) => ({ value: o.value, text: (o.text || '').trim().slice(0, 60) }));
            } else {
              item.value = String(el.value || '').slice(0, 120);
            }
            if (el.placeholder) item.placeholder = String(el.placeholder).slice(0, 80);
            if (item.inputType === 'checkbox' || item.inputType === 'radio') item.checked = Boolean(el.checked);
          }
          if (tag === 'A' && el.href) item.href = String(el.href).slice(0, 200);
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
          const expanded = el.getAttribute('aria-expanded');
          if (expanded === 'true' || expanded === 'false') item.expanded = expanded === 'true';
          elements.push(item);
        }

        if (el.shadowRoot) {
          walk(el.shadowRoot, offsetX, offsetY, depth + 1);
        }
        if (tag === 'IFRAME') {
          try {
            const doc = el.contentDocument;
            if (doc && doc.body) {
              walk(doc.body, offsetX + rect.left, offsetY + rect.top, depth + 1);
            }
          } catch {}
        } else {
          walk(el, offsetX, offsetY, depth + 1);
        }
      }
    }

    if (document.body) walk(document.body, 0, 0, 0);
    // Prioritize visible in-viewport controls so the model reads key elements first
    elements.sort((a, b) => Number(Boolean(a.offscreen)) - Number(Boolean(b.offscreen)));
    window.__dshRefs = refMap;

    let textPreview = '';
    if (WANT_TEXT && MAX_TEXT > 0 && document.body) {
      textPreview = (document.body.innerText || '').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, MAX_TEXT);
    }

    return {
      url: location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      scroll: {
        x: Math.round(window.scrollX),
        y: Math.round(window.scrollY),
        maxX: Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth)),
        maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - window.innerHeight)),
      },
      count: elements.length,
      elements,
      ...(WANT_TEXT ? { textPreview } : {}),
    };
  })()`
}

/**
 * In-page expression to locate a previously snapshotted `@bRef` (scrolling it into view
 * and returning its live viewport center + metadata for CDP/Playwright trusted input).
 */
export function buildResolveRefExpression(ref) {
  return `(() => {
    const entry = window.__dshRefs && window.__dshRefs[${JSON.stringify(String(ref))}];
    if (!entry || !entry.el || !entry.el.isConnected) {
      return { ok: false, code: 'STALE_REF', message: 'element ref no longer attached; call pc_browser_snapshot again' };
    }
    const el = entry.el;
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); } catch {}
    const r = el.getBoundingClientRect();
    const ox = Number(entry.offsetX || 0);
    const oy = Number(entry.offsetY || 0);
    const tag = el.tagName.toLowerCase();
    const label = (el.getAttribute && el.getAttribute('aria-label'))
      || (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
      || el.placeholder || el.name || '';
    return {
      ok: true,
      tag,
      type: String(el.type || '').toLowerCase(),
      label,
      x: Math.round(r.left + ox + r.width / 2),
      y: Math.round(r.top + oy + r.height / 2),
      rect: [Math.round(r.left + ox), Math.round(r.top + oy), Math.round(r.width), Math.round(r.height)],
    };
  })()`
}

/**
 * In-page expression to select an option on a `<select>` element by value or text.
 */
export function buildSelectOptionExpression(ref, value) {
  return `(() => {
    const entry = window.__dshRefs && window.__dshRefs[${JSON.stringify(String(ref))}];
    if (!entry || !entry.el || !entry.el.isConnected) return { ok: false, code: 'STALE_REF' };
    const el = entry.el;
    if (el.tagName !== 'SELECT') return { ok: false, code: 'NOT_SELECT', message: 'target element is not a <select>' };
    const target = ${JSON.stringify(String(value ?? ''))};
    const opts = Array.from(el.options || []);
    const match = opts.find((o) => o.value === target) || opts.find((o) => (o.text || '').trim().toLowerCase() === target.toLowerCase()) || opts.find((o) => (o.text || '').toLowerCase().includes(target.toLowerCase()));
    if (!match) return { ok: false, code: 'OPTION_NOT_FOUND', message: 'no option matches ' + target };
    el.value = match.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, value: match.value, text: (match.text || '').trim() };
  })()`
}
