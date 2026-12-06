/**
 * 注释瘦身：把顶格的超长块注释压成一行标题，原文归档到 docs/notes.md
 * ---------------------------------------------------------------
 * 只处理「从第 0 列开始」的块注释（顶格的都是章节说明，不会误伤代码里的字符串）。
 * 归档文件按出现顺序排列，保留完整原文，需要细节时去那里查。
 *
 * 用法：node tools/slim-comments.js [--dry]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'index.html');
const NOTES = path.join(ROOT, 'docs', 'notes.md');
const MIN_LINES = 4;
const DRY = process.argv.includes('--dry');

const raw = fs.readFileSync(FILE, 'utf8');
const eol = raw.includes('\r\n') ? '\r\n' : '\n';
const lines = raw.split(/\r?\n/);

const blocks = [];
let i = 0;
while (i < lines.length) {
  if (/^\/\*/.test(lines[i]) && !/\*\//.test(lines[i])) {
    let j = i;
    while (j < lines.length && !/\*\//.test(lines[j])) j++;
    if (j < lines.length && j - i + 1 >= MIN_LINES) {
      blocks.push({ start: i, end: j, text: lines.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
  }
  i++;
}

if (!blocks.length) {
  console.log('没有需要压缩的注释块');
  process.exit(0);
}

/* 归档 */
const notes = [];
notes.push('# 0-1 · 代码注释归档');
notes.push('');
notes.push('> 由 `tools/slim-comments.js` 自动生成。源码里这些段落已压成一行标题，');
notes.push('> 完整说明留在这里，改代码前先翻一翻。');
notes.push('');
blocks.forEach((b, n) => {
  const first = b.text[0].replace(/^\/\*\s*/, '').replace(/\s*\*\/$/, '').replace(/[-=*]{3,}/g, '').trim();
  notes.push('## ' + (n + 1) + '. ' + (first || '（无标题）'));
  notes.push('');
  notes.push('原 index.html 第 ' + (b.start + 1) + '~' + (b.end + 1) + ' 行');
  notes.push('');
  notes.push('```');
  notes.push(b.text.join('\n').replace(/\s+$/, ''));
  notes.push('```');
  notes.push('');
});

/* 逐块替换成一行 */
const out = [];
let cursor = 0;
blocks.forEach(b => {
  out.push(...lines.slice(cursor, b.start));
  let head = b.text[0].replace(/\s*$/, '');
  head = head.replace(/\/\*\s*/, '/* ').replace(/\s*$/, '');
  if (!/\*\/$/.test(head)) head += ' */';
  out.push(head);
  cursor = b.end + 1;
});
out.push(...lines.slice(cursor));

const removed = lines.length - out.length;
if (!DRY) {
  fs.mkdirSync(path.dirname(NOTES), { recursive: true });
  fs.writeFileSync(NOTES, notes.join('\n'), 'utf8');
  fs.writeFileSync(FILE, out.join(eol), 'utf8');
}
console.log((DRY ? '[预览] ' : '') + '压缩 ' + blocks.length + ' 块注释，删掉 ' + removed + ' 行，归档到 docs/notes.md');
