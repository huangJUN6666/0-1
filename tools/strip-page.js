/* 给 A 版生成一份「去注释」的页面。
 *
 * A 版是对外的，源码里的设计说明、策略口径、作者标记都不该跟着出去。
 * 用 terser 做这件事：它按语法树重写，只丢注释、不动语义，比正则删注释安全得多
 * （正则分不清字符串里的 // 和注释）。
 *
 *   node tools/strip-page.js                       → build/a-page.html
 *   node tools/strip-page.js <输出路径>
 */
const fs = require('fs');
const path = require('path');
const { minify } = require('terser');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'index.html');
const OUT = path.resolve(ROOT, process.argv[2] || 'build/a-page.html');

(async () => {
  let html = fs.readFileSync(SRC, 'utf8');

  /* 1) 内联脚本：交给 terser 去注释。compress/mangle 都关掉 ——
   *    只求「读不到说明」，不追求体积，免得压缩引入奇怪的问题。 */
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/g;
  const jobs = [];
  let m;
  while ((m = re.exec(html))) {
    const attr = m[1] || '';
    if (/\bsrc\s*=/.test(attr)) continue;
    if (/type\s*=\s*"(module|application\/json|text\/template)/.test(attr)) continue;
    if (!m[2].trim()) continue;
    jobs.push({ full: m[0], attr: attr, code: m[2] });
  }
  for (const j of jobs) {
    let r = null;
    try {
      r = await minify(j.code, { compress: false, mangle: false, format: { comments: false } });
    } catch (e) {
      console.error('terser 处理失败：' + e.message);
      process.exit(1);
    }
    if (!r || !r.code) {
      console.error('terser 没返回代码');
      process.exit(1);
    }
    /* 用函数替换，避免代码里的 $& 被当成替换模式 */
    html = html.replace(j.full, () => '<script' + j.attr + '>' + r.code + '</script>');
  }

  /* 2) HTML 注释 */
  html = html.replace(/<!--[\s\S]*?-->/g, '');
  /* 2b) CSS 注释：<style> 里那些版式说明同样是「设计文档」，一并删掉。
   *     CSS 的注释符号不会出现在字符串里，规则删不会误伤。 */
  html = html.replace(/<style([^>]*)>([\s\S]*?)<\/style>/g,
    (m, attr, css) => '<style' + attr + '>' + css.replace(/\/\*[\s\S]*?\*\//g, '') + '</style>');
  /* 3) 作者标记 */
  html = html.replace(/<meta\s+name="author"[^>]*>\s*/gi, '')
    .replace(/<meta\s+name="contact"[^>]*>\s*/gi, '');

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, html);
  const kb = (html.length / 1024).toFixed(0);
  const before = fs.statSync(SRC).size;
  console.log('已生成 ' + path.relative(ROOT, OUT) + '  ' + kb + ' KB'
    + '（源 ' + (before / 1024).toFixed(0) + ' KB）');
})().catch(e => { console.error(e); process.exit(1); });
