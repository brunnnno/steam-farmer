'use strict';
const { parseDocument } = require('htmlparser2');
const { selectAll, selectOne } = require('css-select');
const { textContent, getAttributeValue, hasAttrib } = require('domutils');

function cloneNode(node) {
  if (!node || typeof node !== 'object') return node;
  const copy = { ...node, children: Array.isArray(node.children) ? node.children.map(cloneNode) : [] };
  if (copy.children) for (const child of copy.children) child.parent = copy;
  return copy;
}

function wrap(nodes, document) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  const api = {
    length: list.length,
    toArray: () => list.slice(),
    each(fn) { list.forEach((el, i) => fn(i, el)); return api; },
    find(selector) {
      const found = [];
      for (const el of list) found.push(...selectAll(selector, el.children || []));
      return wrap(found, document);
    },
    first() { return wrap(list.slice(0, 1), document); },
    text() { return list.map(el => textContent(el)).join(''); },
    attr(name) { return list[0] ? getAttributeValue(list[0], name) : undefined; },
    hasClass(name) {
      return list.some(el => String(getAttributeValue(el, 'class') || '').split(/\s+/).includes(name));
    },
    clone() { return wrap(list.map(cloneNode), document); },
    remove() {
      for (const el of list) {
        const parent = el.parent;
        if (parent && Array.isArray(parent.children)) parent.children = parent.children.filter(child => child !== el);
      }
      return api;
    }
  };
  return api;
}

function load(html) {
  const document = parseDocument(String(html || ''), { decodeEntities: true });
  const $ = selector => {
    if (!selector) return wrap([], document);
    if (typeof selector !== 'string') return wrap([selector], document);
    return wrap(selectAll(selector, document.children || []), document);
  };
  $.text = () => textContent(document);
  $.root = document;
  return $;
}

module.exports = { load, selectOne, hasAttrib };
