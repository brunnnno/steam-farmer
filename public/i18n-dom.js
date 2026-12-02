'use strict';
// Traductor del DOM: pasa cada pantalla a un solo idioma usando el diccionario de frases (SF_PHRASES).
// - Traduce texto, placeholder, title y aria-label por coincidencia exacta de la frase.
// - Funciona en ambos sentidos (ES→EN y EN→ES), así no hace falta recordar el texto original.
// - Un MutationObserver traduce también lo que app.js dibuja después (tarjetas, modales, avisos).
// - Respeta [data-i18n] (lo maneja el sistema existente), [data-no-translate], code, textarea e inputs.
(function () {
  const pairs = Array.isArray(window.SF_PHRASES) ? window.SF_PHRASES : [];
  const norm = s => String(s).replace(/\s+/g, ' ').trim();
  const toEs = new Map(), toEn = new Map();
  for (const [en, es] of pairs) {
    if (!en || !es) continue;
    toEs.set(norm(en), es);
    toEn.set(norm(es), en);
  }
  // Plantillas: "{n}" coincide con números y "{t}" con cualquier texto; se reemplazan en el mismo orden.
  const esc = str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const compile = tpl => new RegExp('^' + esc(norm(tpl)).replace(/\\\{n\\\}/g, '([\\d.,]+)').replace(/\\\{t\\\}/g, '(.+?)') + '$');
  const fill = (tpl, values) => { let i = 0; return tpl.replace(/\{[nt]\}/g, () => values[i++] ?? ''); };
  const patternsEs = [], patternsEn = [];
  for (const [en, es] of Array.isArray(window.SF_PATTERNS) ? window.SF_PATTERNS : []) {
    if (!en || !es || en === es) continue;
    patternsEs.push([compile(en), es]);
    patternsEn.push([compile(es), en]);
  }
  const ATTRS = ['placeholder', 'title', 'aria-label'];
  const SKIP = 'script,style,code,pre,textarea,[data-i18n],[data-no-translate],[contenteditable="true"]';
  let lang = 'en', observer = null, applying = false;

  function translated(raw) {
    if (typeof raw !== 'string' || raw.length > 400) return null;
    const key = norm(raw);
    if (!key) return null;
    let hit = (lang === 'es' ? toEs : toEn).get(key);
    if (!hit && key.length <= 200 && /\d|·|:/.test(key)) {
      for (const [re, tpl] of lang === 'es' ? patternsEs : patternsEn) {
        const m = key.match(re);
        if (m) { hit = fill(tpl, m.slice(1)); break; }
      }
    }
    if (!hit || hit === key) return null;
    return raw.match(/^\s*/)[0] + hit + raw.match(/\s*$/)[0];
  }
  function translateElementAttrs(el) {
    for (const name of ATTRS) {
      if (!el.hasAttribute(name)) continue;
      const next = translated(el.getAttribute(name));
      if (next !== null) el.setAttribute(name, next);
    }
  }
  function translateTree(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      const parent = root.parentElement;
      if (!parent || parent.closest(SKIP)) return;
      const next = translated(root.nodeValue);
      if (next !== null) root.nodeValue = next;
      return;
    }
    if (root.nodeType !== 1 || root.closest(SKIP)) return;
    translateElementAttrs(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: node => (node.nodeType === 1 && node.matches(SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
    });
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === 1) { translateElementAttrs(node); continue; }
      const next = translated(node.nodeValue);
      if (next !== null) node.nodeValue = next;
    }
  }
  function observe() {
    if (observer || typeof MutationObserver === 'undefined') return;
    observer = new MutationObserver(records => {
      if (applying) return;
      applying = true;
      try {
        for (const r of records) {
          if (r.type === 'attributes') { translateElementAttrs(r.target); continue; }
          if (r.type === 'characterData') { translateTree(r.target); continue; }
          for (const added of r.addedNodes) translateTree(added);
        }
      } finally { applying = false; }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }
  function apply(nextLang) {
    lang = nextLang === 'es' ? 'es' : 'en';
    document.documentElement.lang = lang;
    applying = true;
    try { translateTree(document.body); } finally { applying = false; }
    observe();
  }
  window.SFI18n = { apply, translate: text => translated(text) ?? text, get lang() { return lang; }, size: toEs.size };
})();
