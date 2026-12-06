#!/usr/bin/env node
/**
 * 把根目录的网页同步进 iOS 工程。
 *
 * 跟安卓那边 build.gradle.kts 的 preBuild 一个道理：改完 index.html 直接打包，
 * 跑的还是上一版页面 —— 这种坑最难查。所以构建前强制同步一次，不做增量判断。
 *
 *   node ios/scripts/sync-assets.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const DEST = path.resolve(__dirname, '..', 'Sources', 'Alpha', 'Resources');
const WWW = path.join(DEST, 'www');

function cp(src, dest) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name === '.DS_Store') continue;
      cp(path.join(src, name), path.join(dest, name));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

fs.mkdirSync(WWW, { recursive: true });

const files = ['index.html', 'data.js'];
let total = 0;
for (const f of files) {
  const src = path.join(ROOT, f);
  if (!fs.existsSync(src)) {
    console.error('缺少 ' + f);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(WWW, f));
  total += fs.statSync(src).size;
  console.log('  www/' + f + '  ' + (fs.statSync(src).size / 1024).toFixed(0) + ' KB');
}

const media = path.join(ROOT, 'media');
if (fs.existsSync(media)) {
  cp(media, path.join(WWW, 'media'));
  console.log('  www/media/');
}

/* 首启配置：打开就能用 —— 板块、自选、指标，以及各家 Key 一起打进包里。
 *
 * 三个来源，按优先级取：
 *   1. FUYAO_KEY / TDX_KEY / DEEPSEEK_KEY 环境变量（CI 上用 GitHub Secrets 注入，
 *      这样仓库里不放明文，编出来的包照样带 Key）
 *   2. android/app/src/main/assets/preset-*.json（本机开发那份，含真 Key）
 *   3. ci/preset-*.json（脱敏副本，Key 全空）
 *
 * 加 --scrub 强制用第 3 条，只在要把工程公开出去时用。
 *
 *   node ios/scripts/sync-assets.js           内置 Key（默认）
 *   node ios/scripts/sync-assets.js --scrub   不带 Key
 */
const SCRUB = process.argv.includes('--scrub');
const NAMES = ['preset-store.json', 'preset-secrets.json'];
const RAW_DIR = path.join(ROOT, 'android/app/src/main/assets');
const CI_DIR = path.join(ROOT, 'ci');

const ENV = {
  fuyao: process.env.FUYAO_KEY || '',
  tdx: process.env.TDX_KEY || '',
  deepseek: process.env.DEEPSEEK_KEY || ''
};

/* AI 的 Key 默认不进包。DeepSeek 按量计费，打进分发包等于把额度一起送出去。
 * 想要「打开就能问 AI」，构建时给个 DEEPSEEK_KEY 环境变量即可。 */
const KEEP_AI_KEY = !!ENV.deepseek;

/* alpha.datasource 和 alpha.settings 里装的是「被转义的 JSON 字符串」，
 * 改里面的字段得先解开、改完再装回去 */
function patchInner(str, fn) {
  try { return JSON.stringify(fn(JSON.parse(str))); }
  catch (e) { return str; }
}

function applyEnvKeys(name, obj) {
  if (name === 'preset-store.json') {
    if (ENV.fuyao || ENV.tdx) {
      obj['alpha.datasource'] = patchInner(obj['alpha.datasource'] || '{}', (d) => {
        d.providers = d.providers || {};
        for (const id of ['fuyao', 'tdx']) {
          if (!ENV[id]) continue;
          d.providers[id] = Object.assign({ url: '', key: '' }, d.providers[id] || {}, { key: ENV[id] });
        }
        return d;
      });
    }
    if (ENV.deepseek) {
      obj['alpha.settings'] = patchInner(obj['alpha.settings'] || '{}', (s) => {
        s.ai = s.ai || {};
        s.ai.key = ENV.deepseek;
        return s;
      });
    } else if (!KEEP_AI_KEY) {
      /* 地址、模型留着（用户填个 Key 立刻能用），Key 本身抹掉 */
      obj['alpha.settings'] = patchInner(obj['alpha.settings'] || '{}', (s) => {
        if (s.ai) s.ai.key = '';
        return s;
      });
    }
  } else {
    if (ENV.fuyao) obj.fuyaoKey = ENV.fuyao;
    if (ENV.tdx) obj.tdxKey = ENV.tdx;
    if (ENV.deepseek) obj.aiKey = ENV.deepseek;
    else if (!KEEP_AI_KEY) delete obj.aiKey;
  }
  return obj;
}

/* 数一下这份配置里到底带了几个 Key —— 只报长度和前 6 位，不打全文 */
function countKeys(store, secrets) {
  const out = [];
  try {
    const d = JSON.parse(store['alpha.datasource'] || '{}');
    for (const id of ['fuyao', 'tdx', 'tickflow']) {
      const k = (d.providers && d.providers[id] && d.providers[id].key) || '';
      if (k) out.push(id + ' ' + k.slice(0, 6) + '… (' + k.length + ')');
    }
  } catch (e) { /* 解析不了就当没有 */ }
  for (const [field, label] of [['fuyaoKey', 'fuyao'], ['tdxKey', 'tdx'], ['aiKey', 'ai']]) {
    const k = secrets[field] || '';
    if (k && !out.some((x) => x.startsWith(label + ' '))) out.push(label + ' ' + k.slice(0, 6) + '… (' + k.length + ')');
  }
  return out;
}

const written = {};
for (const name of NAMES) {
  let src = null;
  let tag = '';
  const raw = path.join(RAW_DIR, name);
  const scrubbed = path.join(CI_DIR, name);
  if (!SCRUB && fs.existsSync(raw)) {
    src = raw;
    tag = '本机配置';
  } else if (fs.existsSync(scrubbed)) {
    src = scrubbed;
    tag = '脱敏';
  }
  if (!src) {
    console.error('  缺 ' + (SCRUB ? scrubbed : raw));
    continue;
  }
  const destFile = path.join(DEST, name);
  /* 目标里已经是一份带 Key 的，就别拿脱敏版盖掉。
   * CI 上 workflow 带 env 跑一次、xcodebuild 的 preBuild 又不带 env 跑一次，
   * 不做这个判断，第二次会把刚注入的 Key 冲成空串。 */
  if (tag === '脱敏' && !SCRUB && fs.existsSync(destFile)) {
    const cur = fs.readFileSync(destFile, 'utf8');
    if (/sk-[A-Za-z0-9_-]{12,}|TDX-[0-9a-f]{12,}/.test(cur)) {
      written[name] = JSON.parse(cur);
      console.log('  ' + name + '  (保留已有的 Key，不覆盖)');
      continue;
    }
  }
  const obj = applyEnvKeys(name, JSON.parse(fs.readFileSync(src, 'utf8')));
  fs.writeFileSync(destFile, JSON.stringify(obj, null, 1), 'utf8');
  written[name] = obj;
  console.log('  ' + name + '  (' + tag + ')');
}

/* 兜一道：--scrub 模式下如果还能扫出 Key 形状的串，直接让构建失败 */
if (SCRUB) {
  const leak = [];
  for (const name of NAMES) {
    const f = path.join(DEST, name);
    if (!fs.existsSync(f)) continue;
    const hit = fs.readFileSync(f, 'utf8').match(/sk-[A-Za-z0-9_-]{12,}|TDX-[0-9a-f]{12,}/g);
    if (hit) leak.push(name + ': ' + [...new Set(hit)].join(', '));
  }
  if (leak.length) {
    console.error('脱敏失败，包里仍有 Key：\n  ' + leak.join('\n  '));
    process.exit(1);
  }
}

/* 反过来也补一遍：真 Key 大多躺在 secrets 里，datasource 那边是空的。
 * 前端两处都会读，但首启顺序不保证，干脆两边都填上。 */
try {
  const st = written['preset-store.json'];
  const sc = written['preset-secrets.json'];
  if (st && sc) {
    let touched = false;
    st['alpha.datasource'] = patchInner(st['alpha.datasource'] || '{}', (d) => {
      d.providers = d.providers || {};
      for (const id of ['fuyao', 'tdx', 'tickflow']) {
        const k = sc[id + 'Key'];
        if (!k) continue;
        const cur = d.providers[id] || {};
        if (!cur.key) {
          d.providers[id] = Object.assign({ url: '', key: '' }, cur, { key: k });
          touched = true;
        }
      }
      /* 有 Key 就直接进组合模式。默认值是 sina，虽然有 Key 也不会自动升，
       * 装完还得手动点一次 —— 违背「打开就能用」。 */
      if (d.providers.fuyao.key || d.providers.tdx.key || d.providers.tickflow.key) {
        if (d.type !== 'multi') { d.type = 'multi'; touched = true; }
      }
      return d;
    });
    if (touched) {
      fs.writeFileSync(path.join(DEST, 'preset-store.json'), JSON.stringify(st, null, 1), 'utf8');
    }
  }
} catch (e) { /* 结构对不上就跳过 */ }

/* 历史数据原样进包，一条不删。
 * alpha.history 是「哪天选出哪几只 + 次日涨幅」，删了「回看」就只剩当天那一期；
 * alpha.b2store 是 B+2 存档，删了复盘页开头是空的；
 * alpha.namemap 是名称字典，留着首屏不用等新浪对照表回来。
 * 三样加起来 280 KB，换「装上就有历史」很值。 */
try {
  const st = written['preset-store.json'];
  if (st) {
    const days = key => {
      try {
        const o = JSON.parse(st[key] || '{}');
        return Array.isArray(o) ? o.length : (Array.isArray(o.list) ? o.list.length : 0);
      } catch (e) { return 0; }
    };
    console.log('  历史 ' + days('alpha.history') + ' 天 · B+2 '
      + days('alpha.b2store') + ' 条');
  }
} catch (e) { /* 跳过 */ }

/* settings 里的 AI Key 顺手往 secrets 补一份：
 * 前端读 /api/secrets 拿 aiKey（设置页顶部的密钥状态走这条），
 * 也读 alpha.settings.ai.key（AI 请求真正用它）。两处都填才不会一边显示未配置。 */
try {
  const st = written['preset-store.json'];
  const sc = written['preset-secrets.json'];
  if (st && sc && !sc.aiKey) {
    const s = JSON.parse(st['alpha.settings'] || '{}');
    if (s.ai && s.ai.key) {
      sc.aiKey = s.ai.key;
      if (s.ai.base) sc.aiBase = s.ai.base;
      if (s.ai.model) sc.aiModel = s.ai.model;
      fs.writeFileSync(path.join(DEST, 'preset-secrets.json'), JSON.stringify(sc, null, 1), 'utf8');
    }
  }
} catch (e) { /* 结构对不上就跳过，不影响主流程 */ }

/* 配置指纹。Store 启动时拿它和本机 store.json 里的比，不一样就把新增的补进去。
 *
 * 为什么需要：seed() 只在 store.json 不存在时才铺 preset，装过一次之后就再也不看包里的
 * 配置了。于是「新包里多带了 3 天历史」这种事情，老装机永远看不到。
 * 指纹按内容算，改了 preset 就自动变，不用记着手工升版本号。 */
try {
  const st = written['preset-store.json'];
  if (st) {
    /* 算法版本也进指纹：换了合并规则就得让老装机再跑一次，
       否则本地那份「同一天但内容不一样」的旧记录会一直留着。 */
    const body = JSON.stringify(st) + '|merge2';
    st._presetVer = require('crypto').createHash('md5').update(body).digest('hex').slice(0, 12);
    fs.writeFileSync(path.join(DEST, 'preset-store.json'), JSON.stringify(st, null, 1), 'utf8');
    console.log('  配置指纹 ' + st._presetVer);
  }
} catch (e) { /* 指纹算不出来就退回「只有首装才生效」，不影响能跑 */ }

const keys = countKeys(written['preset-store.json'] || {}, written['preset-secrets.json'] || {});
console.log('内置 Key：' + (keys.length ? keys.join(' · ') : '（无）'));

/* CI 上如果 Secrets 没配好，编出来的包打开就是「未配置」，白等一次构建。
 * 这里直接判死，让红叉出现在第一步，而不是装机之后。 */
if (!SCRUB && process.env.GITHUB_ACTIONS === 'true' && keys.length === 0) {
  console.error('构建机上没有任何 Key。请到仓库 Settings → Secrets and variables → Actions');
  console.error('添加 FUYAO_KEY / TDX_KEY / DEEPSEEK_KEY 三个 Secret 后重跑。');
  process.exit(1);
}

console.log('同步完成 → ios/Sources/Alpha/Resources (www ' + (total / 1024).toFixed(0) + ' KB)');
