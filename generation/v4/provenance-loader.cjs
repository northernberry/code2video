// Webpack pre-loader: injects `data-c2v-src="<relPath>:<line>"` onto DOM/SVG JSX elements
// at build time with ZERO coder cooperation and ZERO line-number shifts.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parse: babelParse } = require('@babel/parser');

const DOM_SVG_INTRINSIC_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'section', 'header', 'footer', 'main', 'article', 'aside', 'nav',
  'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'figure', 'figcaption', 'label', 'code', 'pre', 'strong', 'em', 'small', 'sup', 'sub',
  'b', 'i', 'u', 'mark', 'kbd', 'blockquote',
  'canvas', 'img', 'svg', 'g', 'path', 'rect', 'circle', 'ellipse',
  'line', 'polyline', 'polygon', 'text', 'tspan', 'foreignObject',
]);

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'extra') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      for (const item of val) walkAst(item, visitor);
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

module.exports = function provenanceLoader(source) {
  if (!source || typeof source !== 'string' || !source.includes('<')) return source;
  const opts = typeof this.getOptions === 'function' ? this.getOptions() : {};
  const rawRoot = opts.projectDir || process.cwd();
  const rootDir = fs.existsSync(rawRoot) ? fs.realpathSync(rawRoot) : rawRoot;
  const resPath = fs.existsSync(this.resourcePath) ? fs.realpathSync(this.resourcePath) : this.resourcePath;
  const relPath = path.relative(rootDir, resPath).split(path.sep).join('/');

  let ast;
  try {
    ast = babelParse(source, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript'],
      errorRecovery: true,
    });
  } catch {
    return source;
  }

  const insertions = [];
  walkAst(ast, (node) => {
    if (node.type !== 'JSXOpeningElement') return;
    if (node.name?.type !== 'JSXIdentifier') return;
    if (!DOM_SVG_INTRINSIC_TAGS.has(node.name.name)) return;
    if (!Number.isInteger(node.name.end) || !node.loc?.start?.line) return;
    const hasSrc = (node.attributes || []).some(
      a => a.type === 'JSXAttribute' && a.name && a.name.type === 'JSXIdentifier' && a.name.name === 'data-c2v-src'
    );
    if (hasSrc) return;
    const safeLoc = `${relPath}:${node.loc.start.line}`.replace(/"/g, "'");
    insertions.push({ offset: node.name.end, text: ` data-c2v-src="${safeLoc}"` });
  });

  if (!insertions.length) return source;
  insertions.sort((a, b) => b.offset - a.offset);
  let out = source;
  for (const ins of insertions) {
    out = out.slice(0, ins.offset) + ins.text + out.slice(ins.offset);
  }
  return out;
};
