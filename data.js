/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
/**
 * 0-1 · 数据接入层
 * ---------------------------------------------------------------
 * 统一把不同行情源的数据，标准化成前端使用的字段结构：
 *   code / name / price / chg / turnover / volRatio / mainInflow
 *   pe / floatCap / ma20Dev / rsi / high20 / chg60 / sector
 *
 * 数据源：
 *   sina   - 新浪财经全市场实时快照（免密钥，字段最全，默认）
 *   fuyao  - 同花顺扶摇（需要 API Key，官方口径；名称/PE/市值用新浪补）
 *   tdx    - 通达信 TdxQuant（原生 TCP，需要本机 Python）
 *   tickflow - TickFlow（按代码取数）
 *   em     - 东方财富公开行情（本机网络常被 TLS 指纹拦，作备用）
 *   ts     - Tushare Pro（需要 token）
 *   custom - 任意自定义 HTTP 接口（返回 JSON 数组）
 */
(function (global) {
  'use strict';

  const LS_CFG = 'alpha.datasource';
  const LS_PROXY = 'alpha.proxy';

  /* ============ 网络参数（由设置页写入） ============ */
  const NET = {
    timeout: 20,      // 普通请求超时（秒）
    batch: 45,        // 批量/重请求超时（秒）
    retry: 1,         // 失败重试次数
    gzip: true,       // 响应压缩
    cache: 60         // 结果缓存时长（秒），0 = 关闭
  };

  /* 短线精灵轮询时需要绕过缓存，否则每轮拿到的都是同一份快照 */
  let FORCE_FRESH = false;

  function setNet(o) {
    if (!o) return;
    if (o.timeout != null) NET.timeout = clamp(Number(o.timeout) || 20, 3, 180);
    if (o.batch != null) NET.batch = clamp(Number(o.batch) || 45, 5, 300);
    if (o.retry != null) NET.retry = clamp(Number(o.retry) || 0, 0, 5);
    if (o.gzip != null) NET.gzip = !!o.gzip;
    if (o.cache != null) NET.cache = clamp(Number(o.cache) || 0, 0, 3600);
  }

  function getNet() { return Object.assign({}, NET); }

  /* ============ 结果缓存 ============ */
  const CACHE = new Map();

  function cacheGet(key) {
    const c = CACHE.get(key);
    if (!c) return null;
    if (Date.now() - c.t > NET.cache * 1000) { CACHE.delete(key); return null; }
    return c.v;
  }

  function cacheSet(key, v) {
    if (CACHE.size > 120) CACHE.delete(CACHE.keys().next().value);
    CACHE.set(key, { t: Date.now(), v: v });
  }

  function clearCache() { CACHE.clear(); }

  /* ============ 基础工具 ============ */
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function num(v, def) {
    if (v === null || v === undefined || v === '-' || v === '' || v === '--') {
      return def === undefined ? null : def;
    }
    const n = Number(v);
    return isNaN(n) ? (def === undefined ? null : def) : n;
  }

  function pick(o, keys) {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
    }
    return null;
  }

  /* 板块名 / 行业名兜底。
   * 有的源（通达信、部分自定义接口）给的是 GBK 字节被按 UTF-8 解出来的残串：
   * 中文变成一堆 U+FFFD（界面上就是「◇◇◇」）、夹杂着 ó / Ã 这类拉丁字母。
   * 这种串进了分组、板块筛选、短线精灵的版块统计全是脏数据，不如当它没有 ——
   * 入口处丢掉，下游统一按「没有板块」显示「—」。 */
  function cleanChip(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (/[\uFFFD\uE000-\uF8FF]/.test(s)) return '';
    /* C0–FF 的拉丁补充字符不会出现在中文行业名里，出现就是解码错的痕迹 */
    if (/[\u00C0-\u00FF]/.test(s)) return '';
    if (/[\u0000-\u001F]/.test(s)) return '';
    return s;
  }

  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 100000;
  }

  function fmtDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return '' + y + m + day;
  }

  /* 扶摇的竞价 / 龙虎榜接口要 YYYY-MM-DD，页面内部统一用 YYYYMMDD。
   * 这里统一收口，别让调用方各自拼格式。 */
  function fmtDash(d) {
    const t = d instanceof Date ? d : new Date();
    return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0')
      + '-' + String(t.getDate()).padStart(2, '0');
  }
  function toDash(v) {
    if (v instanceof Date) return fmtDash(v);
    const s = String(v == null ? '' : v).replace(/\D/g, '');
    if (s.length === 8) return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8);
    return fmtDash(new Date());
  }

  /* 页面以 file:// 打开时，必须指向本地代理 */
  function apiRoot() {
    if (location.protocol === 'file:') {
      return localStorage.getItem(LS_PROXY) || 'http://127.0.0.1:5173';
    }
    return '';
  }

  /* 统一请求入口：超时 / 重试 / 压缩 / 缓存 都在这里生效 */
  async function getJSON(url, opts, ms) {
    const method = ((opts && opts.method) || 'GET').toUpperCase();
    const body = opts && opts.body;
    const key = method + ' ' + url + ' ' + (body || '');
    const useCache = !FORCE_FRESH && NET.cache > 0 && method === 'GET';

    if (useCache) {
      const hit = cacheGet(key);
      if (hit) return hit;
    }

    const timeoutMs = ms || NET.timeout * 1000;
    const tries = Math.max(1, Math.round(NET.retry) + 1);
    let lastErr = null;

    for (let i = 0; i < tries; i++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        let finalUrl = url;
        if (NET.gzip && finalUrl.indexOf('/api/') >= 0 && finalUrl.indexOf('gz=1') < 0) {
          finalUrl += (finalUrl.indexOf('?') >= 0 ? '&' : '?') + 'gz=1';
        }
        const res = await fetch(finalUrl, Object.assign({ signal: ctrl.signal }, opts || {}));
        if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText);
        const data = await res.json();
        if (useCache) cacheSet(key, data);
        return data;
      } catch (e) {
        if (e.name === 'AbortError') {
          lastErr = new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒），可在 设置 → 网络设置 里调大');
        } else if (e instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(e.message || ''))) {
          /* 浏览器只在「连不上」时抛这个：本机服务没了，或者地址不对 */
          lastErr = new Error('连不上本机服务（' + (location.origin || '127.0.0.1') + '）——'
            + '0-1 的后台已经退出了，关掉这个窗口重新双击 0-1 图标即可');
        } else {
          lastErr = e;
        }
        if (i < tries - 1) await new Promise(r => setTimeout(r, 350 * (i + 1)));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  /* ============ 标准化 ============ */
  function normalize(raw) {
    const o = Object.assign({}, raw);

    o.code = String(o.code || '').padStart(6, '0').slice(-6);
    o.name = o.name || o.code;
    o.price = num(o.price, 0);
    /* 盘前没有涨跌幅，保持 null 一路传下去，别在数据层就填成 0 */
    o.chg = o.preOpen ? null : num(o.chg, 0);
    o.turnover = num(o.turnover, 0);
    o.est = {};
    /* 量比 / 主力净流入：不是每家都给。缺了就打 est 标记，
     * 界面据此显示「—」而不是假的 0，条件里也会标「(估)」 */
    if (o.volRatio === undefined || o.volRatio === null) { o.volRatio = 1; o.est.volRatio = true; }
    else { o.volRatio = num(o.volRatio, 1); }
    if (o.mainInflow === undefined || o.mainInflow === null) { o.mainInflow = 0; o.est.mainInflow = true; }
    else { o.mainInflow = num(o.mainInflow, 0); }
    /* PE / PB 要区分三种情况，不能一律 num(x, 0)：
     *   有值         → 用它（**负值也要留**：A 股亏损股的 PE 就是负数）
     *   给了 0       → 次新股/未披露，PE 算不出来（不是亏损）
     *   完全没这个字段 → 才是真缺数据，留 null
     * 以前这里 num(o.pe, 0) 把「没给」和「给了 0」压成同一个 0，
     * 亏损股和真缺数据的票在估值因子那里被同一句话打发掉了。 */
    o.pe = (o.pe === undefined || o.pe === null || o.pe === '') ? null : num(o.pe, null);
    o.pb = (o.pb === undefined || o.pb === null || o.pb === '') ? null : num(o.pb, null);
    if (o.pe === null) o.est.pe = true;
    if (o.pb === null) o.est.pb = true;
    o.floatCap = num(o.floatCap, 0);
    o.chg60 = num(o.chg60, null);
    o.sector = cleanChip(o.sector) || '—';

    /* 数据源未提供的字段，用可解释的近似值补位，并打上"估算"标记 */
    if (o.ma20Dev === undefined || o.ma20Dev === null) {
      o.ma20Dev = o.chg60 !== null ? +(o.chg60 / 3).toFixed(2) : +(o.chg * 1.5).toFixed(2);
      o.est.ma20Dev = true;
    } else {
      o.ma20Dev = +Number(o.ma20Dev).toFixed(2);
    }

    if (o.rsi === undefined || o.rsi === null) {
      o.rsi = Math.round(clamp(50 + o.chg * 3 + (o.turnover - 1) * 2, 5, 95));
      o.est.rsi = true;
    } else {
      o.rsi = Math.round(Number(o.rsi));
    }

    if (o.high20 === undefined || o.high20 === null) {
      const byLong = o.chg60 !== null && o.chg60 > 8;
      const byToday = o.chg > 3 && o.volRatio > 1.5;
      o.high20 = (byLong || byToday) ? 1 : 0;
      o.est.high20 = true;
    } else {
      o.high20 = Number(o.high20) ? 1 : 0;
    }

    o.seed = hash(o.code + o.name);
    return o;
  }

  /* ============ 新浪（全市场实时快照，无需 Key） ============
   * Market_Center.getHQNodeData 是新浪行情中心自己在用的接口，node=hs_a 即沪深 A 股全市场。
   * 返回字段比别家全：名称 / 现价 / 涨跌幅 / 成交量额 / 换手率 / PE / PB / 总市值 / 流通市值。
   * 不给：量比、行业、主力净流入 —— 这三个在界面上会明确标成「该源不提供」，不猜。
   */
  const SINA_PATH = '/quotes_service/api/json_v2.php/Market_Center.getHQNodeData';

  async function fetchSina(cfg) {
    const per = 100;                       // 新浪单页上限就是 100
    const want = Math.max(200, Number(cfg.limit) || 6000);
    const maxPage = Math.min(80, Math.ceil(want / per));   // 沪深 A 股约 5500 只，80 页封顶

    const pageUrl = page => apiRoot() + '/api/sina?p='
      + encodeURIComponent(SINA_PATH + '?page=' + page + '&num=' + per + '&sort=symbol&asc=1&node=hs_a');

    /* 第一页先单独确认能不能用：失败就直接报错，别假装有数据 */
    let pages = {};
    if (want >= 3000) {
      /* 整包快照：服务端已经并发把这 56 页拉齐了，这里只发 1 个请求。
       * 以前是浏览器端 12 并发逐页拉，实测 3.4 秒；整包之后首屏基本不用等网络。 */
      const pack = await getJSON(apiRoot() + '/api/snap', null, NET.batch * 1000);
      if (!pack || !Array.isArray(pack.rows) || !pack.rows.length) {
        throw new Error('快照接口无数据（代理未启动，或新浪限流）');
      }
      pages = { 1: pack.rows };
    } else {
      const first = await getJSON(pageUrl(1), null, NET.batch * 1000);
      if (!Array.isArray(first)) throw new Error('新浪行情返回格式不对（可能被限流）');
      pages = { 1: first };
      /* 少量标的（自选 / 单板块）才走分页：剩下的并发拉，一批 12 个。
       * 再往上容易触发新浪限流（整页返回空），12 是实测比较稳的上限。 */
      const rest = [];
      for (let p = 2; p <= maxPage; p++) rest.push(p);
      const CONC = 12;
      for (let i = 0; i < rest.length; i += CONC) {
        const batch = rest.slice(i, i + CONC);
        const rs = await Promise.all(batch.map(p =>
          getJSON(pageUrl(p), null, NET.batch * 1000).catch(() => null)
        ));
        rs.forEach((rows, k) => { if (Array.isArray(rows)) pages[batch[k]] = rows; });
        /* 这一批里有不满页的，说明已经到底了，后面的不用再拉 */
        if (rs.some(rows => Array.isArray(rows) && rows.length < per)) break;
      }
    }

    const out = [];
    const seen = {};
    let traded = 0;      /* 有真实成交价的只数：整批都是 0 说明还在盘前 */
    Object.keys(pages).map(Number).sort((a, b) => a - b).forEach(p => {
      pages[p].forEach(r => {
        const code = String(r.code || r.symbol || '').replace(/\D/g, '').slice(-6);
        if (!code || seen[code]) return;
        seen[code] = 1;
        /* 盘前（09:15 之前）和集合竞价还没撮合的票，新浪的 trade 是 0，
         * changepercent / amount / turnoverratio 也一并是 0。
         * 以前这里把 trade<=0 的行整片丢掉 —— 于是盘前打开软件时，
         * 名称对照表（靠这份快照建的）建不起来，扶摇那边就补不到名称，
         * 界面上「只有代码没有股票名字」；盘前补收盘数据也只能补到寥寥几只。
         * 现在整行保留：价格退回昨收（settlement），涨跌幅留空由界面显示「—」。 */
        const trade = num(r.trade);
        const settle = num(r.settlement);
        const hasTrade = trade > 0;
        const px = hasTrade ? trade : (settle > 0 ? settle : 0);
        if (!(px > 0)) return;
        if (hasTrade) traded++;
        out.push(normalize({
          code: code,
          name: r.name,
          price: px,
          chg: hasTrade ? num(r.changepercent) : null,
          preOpen: !hasTrade,
          turnover: num(r.turnoverratio),
          pe: num(r.per),
          /* 市净率。新浪快照一直有这个字段（安徽凤凰 pb=1.335），
           * 以前没解析，导致估值因子想按 PB 破净修正时拿不到数、逻辑空转。 */
          pb: num(r.pb),
          /* 开高低和成交量：盘前用它们还原上一交易日的完整一天 */
          open: num(r.open),
          high: num(r.high),
          low: num(r.low),
          /* 新浪这个接口的 volume 是「股」，日K 缓存里是「手」，不换算量比会差 100 倍 */
          volume: num(r.volume) !== null ? Math.round(num(r.volume) / 100) : null,
          prevClose: num(r.settlement),
          tick: String(r.ticktime || ''),
          /* 新浪 nmc / mktcap 单位是万元，统一成「亿元」 */
          floatCap: num(r.nmc) !== null ? +(num(r.nmc) / 1e4).toFixed(2) : null,
          totalCap: num(r.mktcap) !== null ? +(num(r.mktcap) / 1e4).toFixed(2) : null,
          amount: num(r.amount) !== null ? +(num(r.amount) / 1e8).toFixed(2) : null,
          sector: ''
        }));
      });
    });

    const alive = out.filter(x => x.code && x.price > 0);
    if (!alive.length) throw new Error('新浪行情返回空列表（可能被限流，稍后重试）');
    /* 界面是拿 rows[0].preOpen 判断「整盘是不是还没开盘」的。
     * 真有成交（traded>0）就说明已开盘，把首行这个标记抹掉 ——
     * 否则首行恰好是停牌股时，整张表会被当成盘前，涨跌幅全变「—」。 */
    if (traded > 0 && alive[0].preOpen) alive[0] = Object.assign({}, alive[0], { preOpen: false });
    return alive;
  }

  /* 代码 → 名称 / PE / 市值 的对照表，给「扶摇」这种不返回名称的源补字段用。
   * 拉一次全市场要翻 56 页（3~8 秒），所以内存缓存 10 分钟 + 落一份当天有效的
   * localStorage 缓存，第二天第一次打开才重新拉。 */
  const LS_NAME = 'alpha.namemap';
  /* 缓存结构版本。升版本 = 老缓存自动判定为「过期」，只拿它的名称，
   * 行情字段（换手 / PE / PB / 市值）重新拉一遍。
   *   v2：数组从 4 位扩到 5 位，补上 PB。
   * 不升版本的话，当天已经写进 localStorage 的旧表会一直缺 PB，
   * 得等第二天才自愈 —— 而破净修正是估值因子的一部分，不能空转一天。 */
  const NAME_SCHEMA = 2;
  let NAME_MAP = { at: 0, map: null };

  function nameMapSave(map) {
    try {
      const slim = {};
      Object.keys(map).forEach(k => {
        const r = map[k];
        /* [名称, 换手, PE, 流通市值, PB]
         * PE 必须是**带符号**的：A 股亏损股的 PE 是负数（实测全市场 1460 只），
         * 早先这里存下去之后上层用 `>0` 判断有效性，负 PE 全被当成「没数据」，
         * 于是 26% 的票在估值因子上拿中性分。原样存，别在这层做取舍。
         * PB 是后加的（第 5 位），老缓存没有这一位，读的时候要能容忍 undefined。 */
        slim[k] = [r.name, r.turnover, r.pe, r.floatCap, r.pb];
      });
      /* 盘前那份快照里换手 / PE 全是 0，这种表只存名称、不标「今天」，
       * 免得白天一直拿 0 当真实换手用。 */
      const anyTurn = Object.keys(map).some(k => (map[k].turnover > 0));
      localStorage.setItem(LS_NAME, JSON.stringify({
        day: anyTurn ? new Date().toISOString().slice(0, 10) : '',
        v: NAME_SCHEMA,
        map: slim
      }));
    } catch (e) { /* 存不下就算了，不影响本次 */ }
  }

  /* 名称是可以跨天用的，换手 / PE / 市值不行（那是当天的快照值）。
   * 以前整份缓存按「今天」作废 —— 第二天早上新浪还没成交（盘前 trade=0），
   * 建不出新表，就落得「只有代码没有股票名字」。现在过期也照用，只取名称。
   *
   * 但「过期只取名称」这条曾经把整个评分体系坑了：扶摇主源不给换手率/流通市值，
   * 全靠这张表补；只要缓存不是今天的，turnover / floatCap 就一律 null，
   * 于是封单质量、换手健康度、板块跟风这三块全部判不出来，
   * 三连板的龙头也只能拿 SS。现在返回 stale 标记，让上层知道「名字能用、行情不能用」。 */
  function nameMapLoad() {
    try {
      const c = JSON.parse(localStorage.getItem(LS_NAME) || 'null');
      if (!c || !c.map) return null;
      /* 结构版本不符：整份只当「名称表」用，行情字段一概不认，逼上层重拉 */
      const schemaOk = Number(c.v || 0) === NAME_SCHEMA;
      const fresh = schemaOk && c.day === new Date().toISOString().slice(0, 10);
      const map = {};
      Object.keys(c.map).forEach(k => {
        const v = c.map[k] || [];
        map[k] = {
          code: k, name: v[0],
          turnover: fresh ? v[1] : null,
          /* PE / PB 原样返回（含负值）：负 PE 是「亏损」，是有效信息。
           * 老缓存没有第 5 位 PB，这里是 undefined，上层按 null 处理。 */
          pe: fresh ? (v[2] === undefined ? null : v[2]) : null,
          floatCap: fresh ? v[3] : null,
          pb: fresh ? (v[4] === undefined ? null : v[4]) : null
        };
      });
      if (!(Object.keys(map).length > 1000)) return null;
      map.__stale = !fresh;
      map.__day = c.day || '';
      return map;
    } catch (e) { return null; }
  }

  async function sinaNameMap(cfg) {
    if (NAME_MAP.map && Date.now() - NAME_MAP.at < 10 * 60 * 1000) return NAME_MAP.map;
    const cached = nameMapLoad();
    /* 缓存是今天的：直接信它（名称 + 行情都齐）
     * 缓存是旧的：名称先拿来兜底用，但必须再拉一次当天的真行情 ——
     * 不补的话 turnaround/floatCap 整列是空的，评分里的换手和封单质量都算不出来。
     * 整包快照走 /api/snap，服务端一次并好，1 秒左右，成本可以接受。 */
    if (cached && !cached.__stale) {
      NAME_MAP = { at: Date.now(), map: cached };
      return cached;
    }
    try {
      const rows = await fetchSina({ limit: 6000 });
      const map = {};
      rows.forEach(r => { map[r.code] = r; });
      NAME_MAP = { at: Date.now(), map: map };
      nameMapSave(map);
      return map;
    } catch (e) {
      /* 当天行情拉不到：退回旧表，至少名字还在，行情字段坦白地空着 */
      if (cached) { NAME_MAP = { at: Date.now(), map: cached }; return cached; }
      throw e;
    }
  }

  /* ============ 东方财富 ============
   * 全市场 + 行业分类（f100）一次拿全 —— 行业只有这家给得最省事，
   * 所以它在组合模式里排第一顺位。单页最多 100 条，按 total 翻页、并发 8 路。
   * 东财对 TLS 指纹敏感，本机网络可能直接连不上；连不上就让调用方退回下一家，
   * 这里不吞错误，扔出去让人知道为什么没用上。 */
  const EM_FIELDS = 'f2,f3,f6,f8,f9,f10,f12,f14,f21,f24,f62,f100';

  function emPage(pn, fields, timeoutMs) {
    const fsParam = 'm:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23';
    const q = '/api/qt/clist/get?pn=' + pn + '&pz=100&po=1&np=1&fltt=2&invt=2&fid=f6'
      + '&fs=' + encodeURIComponent(fsParam) + '&fields=' + (fields || EM_FIELDS);
    return getJSON(apiRoot() + '/api/em?p=' + encodeURIComponent(q), null, timeoutMs || NET.batch * 1000);
  }
  function emRows(j) {
    const d = j && j.data;
    if (!d || !d.diff) return [];
    return Array.isArray(d.diff) ? d.diff : Object.keys(d.diff).map(k => d.diff[k]);
  }

  async function fetchEastmoney(cfg, opt) {
    const o = opt || {};
    const timeout = o.timeout || NET.batch * 1000;
    const want = Math.min(6000, Math.max(100, Number(cfg.limit) || 6000));

    const first = await emPage(1, o.fields, timeout);
    const rows = emRows(first);
    if (!rows.length) throw new Error('东财接口无数据（代理没起，或接口已变更）');

    const total = Number((first.data && first.data.total) || 0);
    const pages = Math.min(60, Math.max(1, Math.ceil(Math.min(want, total || want) / 100)));

    const seen = {};
    const all = [];
    const take = arr => arr.forEach(x => {
      const c = String(x.f12 || '').replace(/\D/g, '').slice(-6);
      if (c && !seen[c]) { seen[c] = 1; all.push(x); }
    });
    take(rows);

    const rest = [];
    for (let pn = 2; pn <= pages; pn++) rest.push(pn);
    /* 东财被风控时不是「全挂」而是「首页偶尔通、后面全断」：
     * 首页能回 100 只，于是 pages 算出几十页，然后每页都 socket hang up，
     * 一轮白打十几次请求，还把限流越撞越久。连着一批颗粒无收就提前收手。 */
    let emptyStreak = 0;
    for (let i = 0; i < rest.length; i += 8) {
      const batch = rest.slice(i, i + 8);
      const rs = await Promise.all(batch.map(pn => emPage(pn, o.fields, timeout).catch(() => null)));
      let got = 0;
      rs.forEach(j => { const rows2 = emRows(j); if (rows2.length) got += rows2.length; take(rows2); });
      if (!got) { if (++emptyStreak >= 2) break; } else emptyStreak = 0;
    }

    /* 只要行业：给「主源没行业」时补洞用，省一次全字段解析 */
    if (o.sectorOnly) {
      const map = {};
      all.forEach(x => {
        const c = String(x.f12 || '').replace(/\D/g, '').slice(-6);
        const s = cleanChip(x.f100);
        if (c && s) map[c] = s;
      });
      return map;
    }

    return all.map(x => normalize({
      code: x.f12,
      name: x.f14,
      price: num(x.f2),
      chg: num(x.f3),
      turnover: num(x.f8),
      volRatio: num(x.f10),
      mainInflow: num(x.f62) !== null ? num(x.f62) / 1e8 : null,
      pe: num(x.f9),
      floatCap: num(x.f21) !== null ? num(x.f21) / 1e8 : null,
      chg60: num(x.f24),
      sector: x.f100
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* ============ Tushare Pro ============ */
  async function tsCall(api, params, fields, token) {
    const json = await getJSON(apiRoot() + '/api/tushare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_name: api, token: token, params: params, fields: fields })
    }, NET.batch * 1000);

    if (!json || json.code !== 0) {
      const msg = (json && json.msg) || '未知错误';
      throw new Error('Tushare: ' + msg);
    }
    const d = json.data;
    if (!d || !d.items || !d.items.length) return [];

    return d.items.map(row => {
      const o = {};
      d.fields.forEach((f, i) => { o[f] = row[i]; });
      return o;
    });
  }

  async function tsLatestTradeDate(token) {
    const today = new Date();
    const end = fmtDate(today);
    const start = fmtDate(new Date(today.getTime() - 20 * 864e5));
    try {
      const rows = await tsCall('trade_cal',
        { exchange: 'SSE', start_date: start, end_date: end },
        'cal_date,is_open', token);
      const open = rows.filter(r => Number(r.is_open) === 1)
        .map(r => String(r.cal_date)).sort();
      if (open.length) return open[open.length - 1];
    } catch (e) { /* 日历接口不可用时退回当天 */ }
    return end;
  }

  async function fetchTushare(cfg) {
    if (!cfg.token) throw new Error('请先填写 Tushare Token');
    const date = await tsLatestTradeDate(cfg.token);

    const daily = await tsCall('daily',
      { trade_date: date }, 'ts_code,close,pct_chg,amount', cfg.token);
    if (!daily.length) throw new Error('该交易日（' + date + '）无行情，可能尚未收盘或非交易日');

    const [basic, flow] = await Promise.all([
      tsCall('daily_basic', { trade_date: date },
        'ts_code,turnover_rate,volume_ratio,pe_ttm,circ_mv', cfg.token).catch(() => []),
      tsCall('moneyflow', { trade_date: date },
        'ts_code,net_mf_amount', cfg.token).catch(() => [])
    ]);

    const map = new Map();
    daily.forEach(r => {
      map.set(r.ts_code, {
        code: r.ts_code,
        price: num(r.close),
        chg: num(r.pct_chg),
        amount: num(r.amount, 0)
      });
    });

    basic.forEach(r => {
      const o = map.get(r.ts_code);
      if (!o) return;
      o.turnover = num(r.turnover_rate);
      o.volRatio = num(r.volume_ratio);
      o.pe = num(r.pe_ttm);
      const mv = num(r.circ_mv);
      o.floatCap = mv !== null ? mv / 1e4 : null;   // 万元 -> 亿元
    });

    flow.forEach(r => {
      const o = map.get(r.ts_code);
      if (!o) return;
      const v = num(r.net_mf_amount);
      o.mainInflow = v !== null ? v / 1e4 : null;   // 万元 -> 亿元
    });

    const rows = Array.from(map.values())
      .sort((a, b) => (b.amount || 0) - (a.amount || 0))
      .slice(0, Number(cfg.limit) || 500);

    return rows.map(o => normalize(o)).filter(x => x.price > 0);
  }

  /* ============ 同花顺 iFinD ============ */
  function toThsCode(c) {
    const s = String(c || '').trim().toUpperCase();
    if (/^\d{6}\.(SH|SZ|BJ)$/.test(s)) return s;
    const d = s.replace(/\D/g, '');
    if (!d) return '';
    const p = d.padStart(6, '0').slice(-6);
    if (/^(6|9)/.test(p)) return p + '.SH';
    if (/^(4|8)/.test(p)) return p + '.BJ';
    return p + '.SZ';
  }

  async function thsPost(host, path, opts) {
    return await getJSON(apiRoot() + '/api/ths', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        host: host || 'ft.10jqka.com.cn',
        path: path,
        method: 'POST',
        accessToken: opts.accessToken || '',
        refreshToken: opts.refreshToken || '',
        payload: opts.payload || {}
      })
    }, 30000);
  }

  async function thsGetToken(cfg) {
    if (cfg.thsToken) return cfg.thsToken;              // 直接填了 access_token
    if (!cfg.refreshToken) throw new Error('请填写 refresh_token');

    const j = await thsPost(cfg.host, '/api/v1/get_access_token', {
      refreshToken: cfg.refreshToken,
      payload: { refresh_token: cfg.refreshToken }
    });

    const t = (j && j.data && (j.data.access_token || j.data.accessToken))
      || (j && j.access_token);
    if (!t) {
      const msg = (j && (j.errmsg || j.error || j.message)) || JSON.stringify(j).slice(0, 140);
      throw new Error('换取 access_token 失败：' + msg);
    }
    return t;
  }

  function thsVal(tab, keys) {
    for (let i = 0; i < keys.length; i++) {
      const v = tab[keys[i]];
      if (v === undefined || v === null) continue;
      const raw = Array.isArray(v) ? v[0] : v;
      const n = num(raw);
      if (n !== null) return n;
    }
    return null;
  }

  function thsStr(tab, keys) {
    for (let i = 0; i < keys.length; i++) {
      const v = tab[keys[i]];
      if (v === undefined || v === null) continue;
      const raw = Array.isArray(v) ? v[0] : v;
      if (raw !== '' && raw !== null && raw !== undefined) return String(raw);
    }
    return '';
  }

  async function fetchTHS(cfg) {
    const token = await thsGetToken(cfg);

    const list = String(cfg.codes || '').split(/[,\s，、;]+/).filter(Boolean);
    const codes = list.map(toThsCode).filter(Boolean).slice(0, 400);
    if (!codes.length) throw new Error('股票池为空，请填入 6 位股票代码');

    const j = await thsPost(cfg.host, '/api/v1/real_time_quotation', {
      accessToken: token,
      payload: {
        codes: codes.join(','),
        indicators: 'latest,changeRatio,volume,amount,turnoverRatio,pe_ttm,stockName'
      }
    });

    if (j.errorcode !== undefined && Number(j.errorcode) !== 0) {
      throw new Error('同花顺返回 ' + j.errorcode + '：' + (j.errmsg || ''));
    }

    const tables = j.tables || (j.data && j.data.tables) || [];
    if (!tables.length) {
      throw new Error('未返回行情表，请确认股票代码有效（' + (j.errmsg || 'empty tables') + '）');
    }

    return tables.map(t => {
      const tab = t.table || t.data || {};
      const code = String(t.thscode || t.code || '').slice(0, 6);
      return normalize({
        code: code,
        name: thsStr(tab, ['stockName', 'name', 'secu_name', 'ths_stock_short_name_stock']) || code,
        price: thsVal(tab, ['latest', 'close', 'price']),
        chg: thsVal(tab, ['changeRatio', 'pct_chg', 'chg']),
        turnover: thsVal(tab, ['turnoverRatio', 'turnover_rate']),
        volRatio: thsVal(tab, ['volRatio', 'volume_ratio']),
        mainInflow: thsVal(tab, ['mainNetInflow', 'net_mf_amount']),
        pe: thsVal(tab, ['pe_ttm', 'pe']),
        floatCap: thsVal(tab, ['floatMarketValue', 'float_mv', 'mv']),
        chg60: thsVal(tab, ['changeRatio60', 'chg60'])
      });
    }).filter(x => x.code && x.price > 0);
  }

  /* ============ 自定义接口 ============ */
  async function fetchCustom(cfg) {
    const c = cfg.custom || {};
    if (!c.url) throw new Error('请填写自定义接口地址');

    const json = await getJSON(apiRoot() + '/api/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: c.url,
        method: c.method || 'GET',
        headers: c.headers || {},
        body: c.body || null
      })
    }, 20000);

    let arr = json;
    if (c.path) {
      c.path.split('.').forEach(k => { if (arr && typeof arr === 'object') arr = arr[k]; });
    }
    if (!Array.isArray(arr)) {
      arr = json.data || json.list || json.result || json.items || json.rows;
    }
    if (!Array.isArray(arr)) {
      throw new Error('返回内容里没找到数组，请在「数据路径」里指定，例如 data.list');
    }

    return arr.map(x => normalize({
      code: String(pick(x, ['code', 'symbol', 'ts_code', 'stock_code', '代码']) || '').slice(0, 6),
      name: pick(x, ['name', 'stock_name', '名称']),
      price: num(pick(x, ['price', 'close', 'last', '现价', '最新价'])),
      chg: num(pick(x, ['chg', 'pct_chg', 'change_pct', '涨跌幅'])),
      turnover: num(pick(x, ['turnover', 'turnover_rate', '换手率'])),
      volRatio: num(pick(x, ['volRatio', 'volume_ratio', 'vol_ratio', '量比'])),
      mainInflow: num(pick(x, ['mainInflow', 'net_mf_amount', 'main_net', '主力净流入'])),
      pe: num(pick(x, ['pe', 'pe_ttm', '市盈率'])),
      floatCap: num(pick(x, ['floatCap', 'circ_mv', '流通市值'])),
      chg60: num(pick(x, ['chg60', 'pct_chg_60', '60日涨跌幅'])),
      sector: pick(x, ['sector', 'industry', '行业'])
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* ============ 同花顺扶摇 fuyao（官方，地址内置） ============
   * 文档：https://fuyao.aicubes.cn/docs
   * 鉴权：请求头 X-api-key
   * 信封：{ code, message, request_id, data: { timestamp, item: [] } }，code=0 表示成功
   * 错误码：2001 Key 缺失或无效；2003 Key 无权访问该 capability
   *
   * 因为地址是官方固定的，界面上不再让用户填 base url，只填 Key。
   */
  const FUYAO_BASE = 'https://fuyao.aicubes.cn';

  const FY_PATH = {
    snapshot:  '/api/a-share/prices/snapshot',
    index:     '/api/a-share-index/prices/snapshot',
    daily:     '/api/a-share/prices/historical',
    calendar:  '/api/a-share/calendar/trading-days',
    auction:   '/api/a-share/auction/short-term-benchmark',
    dragon:    '/api/a-share/special-data/dragon-tiger-list',
    valuation: '/api/a-share/valuations/snapshot'
  };

  const FY_ERR = {
    2001: 'API Key 缺失或无效，请到「设置 → 数据源 → fuyao」重新粘贴 Key',
    2003: 'Key 无效或已被吊销。多半是复制时漏了字符或带上了空格，用输入框右边的「粘贴」按钮整串贴一次；还不行就到扶摇后台重新签发'
  };

  function fyErrText(code, msg) {
    const t = FY_ERR[code] || msg || '未知错误';
    return 'fuyao ' + code + '：' + t;
  }

  /* 统一请求：Key 只在服务端拼进 X-api-key，不经过浏览器可见的 URL */
  async function fyCall(cfg, path, params, timeoutSec) {
    const p = (cfg && cfg.providers && cfg.providers.fuyao) || {};
    const key = p.key || '';
    if (!key) throw new Error('还没填 fuyao 的 API Key（设置 → 数据源 → fuyao）');

    const qs = Object.keys(params || {})
      .filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '')
      .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
      .join('&');

    const json = await getJSON(apiRoot() + '/api/fuyao', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base: p.url || FUYAO_BASE, path: path, query: qs, key: key })
    }, (timeoutSec || NET.batch) * 1000);

    if (!json || typeof json !== 'object') throw new Error('fuyao 返回的不是 JSON');
    if (json.code !== undefined && Number(json.code) !== 0) {
      throw new Error(fyErrText(Number(json.code), json.message));
    }
    return json.data || {};
  }

  /* data 里装数组的字段各家写法不一，统一捞出来 */
  function fyList(d) {
    if (!d) return [];
    if (Array.isArray(d)) return d;
    const keys = ['item', 'items', 'list', 'rows', 'records', 'result', 'data'];
    for (let i = 0; i < keys.length; i++) {
      if (Array.isArray(d[keys[i]])) return d[keys[i]];
    }
    return [];
  }

  /* 元 / 万元 / 亿元 统一成「亿元」：≥1e7 当元，其余按已是亿元处理 */
  function toYi(v) {
    const n = num(v);
    if (n === null) return null;
    return Math.abs(n) >= 1e7 ? +(n / 1e8).toFixed(2) : +n.toFixed(2);
  }

  /* 涨跌幅：优先直接给的百分比字段，其次用 现价/昨收 算。
   * 扶摇真实字段名是 price_change_ratio_pct（百分比）和 prev_price（昨收），
   * 两个都不在常见写法里，漏了就会整表涨跌幅变 0。 */
  function fyChg(o, price, preClose) {
    const direct = num(pick(o, ['pct_chg', 'change_pct', 'changeRatio', 'chg_pct',
      'pct_change', 'change_ratio', 'chg', 'pctChg', 'rise_fall_rate',
      'price_change_ratio_pct', 'price_change_ratio', 'priceChangeRatio']));
    if (direct !== null) return +direct.toFixed(2);
    if (price && preClose) return +((price - preClose) / preClose * 100).toFixed(2);
    return 0;
  }

  /* 一条快照 -> 标准结构 */
  function fyRow(o) {
    const rawCode = String(pick(o, ['thscode', 'ticker', 'code', 'symbol', 'stock_code', 'sec_code']) || '');
    const code = rawCode.replace(/\.(SH|SZ|BJ)$/i, '').slice(-6);
    const last = num(pick(o, ['last', 'latest', 'last_price', 'close', 'price', 'now', 'last_px']));
    const preClose = num(pick(o, ['pre_close', 'preClose', 'prev_close', 'last_close',
      'preclose', 'prev_price', 'prevPrice', 'yesterday_close']));
    /* 盘前（09:15 集合竞价之前）扶摇只给昨收，last_price 整列是 null。
     * 这时候不能报错把整张表判死，也不能拿昨收冒充现价 ——
     * 价格用昨收，涨跌幅留空（null），由界面显示「—」。 */
    const preOpen = last === null && preClose !== null;
    const price = last !== null ? last : preClose;

    return normalize({
      code: code,
      name: pick(o, ['name', 'sec_name', 'stock_name', 'ths_stock_short_name', 'short_name']) || code,
      price: price,
      preOpen: preOpen,
      chg: preOpen ? null : fyChg(o, price, preClose),
      /* 注意：扶摇的 turnover 是成交额（元），不是换手率。
       * 换手率它不给，留空让名称对照表按代码补；补不到就显示「—」。 */
      turnover: num(pick(o, ['turnover_rate', 'turnoverRatio', 'turn_rate', 'hsl'])),
      amount: num(pick(o, ['turnover', 'amount', 'turnover_value'])) !== null
        ? +(num(pick(o, ['turnover', 'amount', 'turnover_value'])) / 1e8).toFixed(2) : null,
      volRatio: num(pick(o, ['volume_ratio', 'vol_ratio', 'volumeRatio', 'vr', 'lb'])),
      mainInflow: num(pick(o, ['mainInflow', 'net_mf_amount', 'main_net_inflow'])),
      pe: num(pick(o, ['pe_ttm', 'pe', 'pe_ratio', 'pettm'])),
      /* 扶摇不给成交量（快照里根本没这个字段），但给了成交额。
       * 量比要的是「今天成交了多少手」，用 成交额 ÷ 现价 ÷ 100 反推。
       * 跟真实手数差在「均价 vs 现价」之间，通常 1% 以内 —— 量比是个倍数，
       * 这点误差不影响判断。空着不填反而是错的：量比会算不出来。 */
      volume: (function () {
        const amt = num(pick(o, ['turnover', 'amount', 'turnover_value']));
        return (amt > 0 && price > 0) ? Math.round(amt / price / 100) : null;
      })(),
      floatCap: toYi(pick(o, ['circ_mv', 'circulating_market_value', 'float_mv',
        'float_market_value', 'circ_market_value'])),
      chg60: num(pick(o, ['chg60', 'pct_chg_60', 'change_ratio_60'])),
      sector: pick(o, ['industry', 'industry_name', 'sw_industry', 'ths_industry',
        'sector', 'belong_industry'])
    });
  }

  /* 全 A 快照：一次拿全市场（官方口径 5500+ 只），不再按样本上限截断 */
  async function fetchFuyao(cfg) {
    const pageSize = 5000;
    let offset = 0;
    let all = [];
    let total = null;

    for (let page = 0; page < 5; page++) {
      const d = await fyCall(cfg, FY_PATH.snapshot, { limit: pageSize, offset: offset }, NET.batch);
      const rows = fyList(d);
      total = num(pick(d, ['total', 'count', 'total_count', 'totalCount']));
      all = all.concat(rows);
      if (rows.length < pageSize) break;
      offset += pageSize;
      if (total !== null && all.length >= total) break;
    }

    if (!all.length) {
      throw new Error('fuyao 快照返回空列表（可能非交易日，或该 Key 未开通行情权限）');
    }

    const out = all.map(fyRow).filter(x => x.code && x.price > 0);
    if (!out.length) {
      const k = Object.keys(all[0] || {}).slice(0, 12).join(', ');
      throw new Error('快照字段对不上，认不出价格字段。原始字段：' + k);
    }
    /* 扶摇快照只有价格/涨幅/成交额，没有名称、PE、市值。
     * 用新浪的对照表按代码补齐，补不到就保留代码当名称（不编造）。
     *
     * ⚠️ 这里曾经写成 `if (!x.pe && s.pe > 0) x.pe = s.pe`，条件看着很合理，
     * 实际把全部亏损股废掉了：新浪的 per 对亏损股给的是**负值**
     * （实测 1460 只，万科A −8.9、*ST 一片负），`s.pe > 0` 把它们全滤掉，
     * x.pe 保持 null，normalize 再补成 null，估值因子就把这 26% 的票
     * 一律说成「PE 无值（数据源未提供）」—— 明明数据源给了。
     * 判空只判 null / undefined，符号一律放行。 */
    try {
      const map = await sinaNameMap(cfg);
      out.forEach(x => {
        const s = map[x.code];
        if (!s) return;
        if (!x.name || x.name === x.code) { if (s.name) x.name = s.name; }
        if (!x.turnover && s.turnover > 0) x.turnover = s.turnover;
        /* PE：负值（亏损）也是真值，只有 null 才算没给 */
        if ((x.pe === null || x.pe === undefined) && s.pe !== null && s.pe !== undefined && s.pe !== '') {
          x.pe = num(s.pe, null);
          if (x.est) x.est.pe = false;
        }
        /* PB 同理。破净股 PB < 1，是估值因子里有用的修正项 */
        if ((x.pb === null || x.pb === undefined) && s.pb !== null && s.pb !== undefined && s.pb !== '') {
          x.pb = num(s.pb, null);
          if (x.est) x.est.pb = false;
        }
        if (!x.floatCap && s.floatCap > 0) x.floatCap = s.floatCap;
      });
    } catch (e) { /* 补不到不影响主流程 */ }
    return out;
  }

  /* ---------- 交易日历 ---------- */
  async function fyCalendar(cfg) {
    const d = await fyCall(cfg, FY_PATH.calendar, {}, NET.timeout);
    const rows = fyList(d);
    return rows.map(r => {
      if (typeof r === 'string') return r.replace(/\D/g, '');
      return String(pick(r, ['date', 'trade_date', 'cal_date', 'trading_day']) || '').replace(/\D/g, '');
    }).filter(Boolean);
  }

  /* ---------- 短线风向标（竞价筛选，每日 5~6 只） ---------- */
  async function fyAuction(cfg, date) {
    const d = await fyCall(cfg, FY_PATH.auction, { date: toDash(date) }, NET.batch);
    const rows = fyList(d);
    return rows.map(o => ({
      code: String(pick(o, ['thscode', 'ticker', 'code']) || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(-6),
      thscode: String(pick(o, ['thscode', 'ticker']) || ''),
      name: String(pick(o, ['name', 'sec_name', 'stock_name']) || ''),
      auctionPct: num(pick(o, ['auction_pct', 'auctionPct', 'auction_change_pct', 'pct_chg']), 0),
      tags: (function (t) {
        if (!t) return [];
        if (Array.isArray(t)) return t.map(String);
        return String(t).split(/[,，、;|\s]+/).filter(Boolean);
      })(pick(o, ['tags', 'tag', 'labels'])),
      raw: o
    })).filter(x => x.code && x.name);
  }

  /* ---------- 龙虎榜 ---------- */
  async function fyDragon(cfg, date, boardType) {
    const d = await fyCall(cfg, FY_PATH.dragon, {
      board_type: boardType || 'all',
      date: toDash(date)
    }, NET.batch);

    const rows = fyList(d);
    return rows.map(o => {
      const price = num(pick(o, ['close', 'last', 'price', 'last_price']));
      return {
        code: String(pick(o, ['thscode', 'ticker', 'code', 'stock_code']) || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(-6),
        thscode: String(pick(o, ['thscode', 'ticker']) || ''),
        name: String(pick(o, ['name', 'sec_name', 'stock_name']) || ''),
        price: price,
        chg: num(pick(o, ['pct_chg', 'change_pct', 'changeRatio', 'chg', 'pct_change']), 0),
        reason: String(pick(o, ['reason', 'board_reason', 'explain', 'reason_desc',
          'abnormal_type', '上榜原因', 'list_reason']) || '—'),
        netBuy: num(pick(o, ['net_buy', 'net_amount', 'net_buy_amount', 'buy_net',
          'net_inflow', 'lhb_net_buy'])),
        buy: num(pick(o, ['buy_amount', 'total_buy', 'buy_amt'])),
        sell: num(pick(o, ['sell_amount', 'total_sell', 'sell_amt'])),
        turnover: num(pick(o, ['turnover_rate', 'turnover', 'turn_rate'])),
        date: String(pick(o, ['date', 'trade_date', 'list_date']) || date || ''),
        raw: o
      };
    }).filter(x => x.code || x.name);
  }

  /* ---------- 估值快照（必须传 thscodes） ---------- */
  async function fyValuation(cfg, codes) {
    const list = (Array.isArray(codes) ? codes : String(codes || '').split(/[,\s，、]+/))
      .map(toThsCode).filter(Boolean);
    if (!list.length) throw new Error('估值接口必须传 thscodes，例如 600519.SH');
    const d = await fyCall(cfg, FY_PATH.valuation, { thscodes: list.join(',') }, NET.timeout);
    return fyList(d);
  }

  /* ---------- 指数快照 ---------- */
  async function fyIndex(cfg) {
    const d = await fyCall(cfg, FY_PATH.index, {}, NET.timeout);
    return fyList(d);
  }

  /* ---------- 原始返回（设置页「看原始字段」用） ---------- */
  async function fyRaw(cfg, path, params) {
    return await fyCall(cfg, path || FY_PATH.snapshot, params || { limit: 1, offset: 0 }, NET.timeout);
  }

  /* ============ 通达信 TdxQuant（原生 TCP，地址在 DLL 里） ============
   * 它没有 HTTP 接口地址：服务器地址硬编码在 libTdxAiData.dll，
   * 认证靠把 token 写进包内 TdxAiData.ini 的 [Token] 节。
   * 浏览器/Node 调不了 DLL，所以走本机 Python 桥（/api/tdx）。
   * 只适合盯池子（自选/指定代码），不适合全市场扫描。
   */
  async function fetchTdx(cfg) {
    const p = (cfg.providers && cfg.providers.tdx) || {};
    if (!p.key) throw new Error('TdxQuant 还没填 API Key');

    const codes = String(cfg.codes || '')
      .split(/[,\s，、;]+/).filter(Boolean)
      .map(toThsCode).filter(Boolean).slice(0, 80);
    const list = codes.length ? codes : ['600519.SH', '000001.SZ', '300750.SZ'];

    const j = await getJSON(apiRoot() + '/api/tdx', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: p.key, codes: list })
    }, NET.batch * 1000);

    if (!j || j.ok === false) {
      const stage = j && j.stage;
      const map = {
        python: '本机没找到 Python，TdxQuant 必须由 Python 调 DLL',
        import: '这个 Python 里没装 tdxaidata，先执行 pip install tdxaidata',
        token: '写 token 进 TdxAiData.ini 失败（多半是没写权限）',
        call: '调 DLL 失败（Key 无效、积分不足或非交易时段）'
      };
      throw new Error('TdxQuant：' + (map[stage] || '未知错误') + (j && j.error ? '（' + j.error + '）' : ''));
    }

    const rows = Array.isArray(j.data) ? j.data : [];
    const out = rows.map(o => {
      const r = normalize({
        code: String(o.code || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(-6),
        name: o.name || o.code,
        price: num(o.price, 0),
        chg: num(o.chg, 0),
        turnover: num(o.turnover, 0),
        pe: num(o.pe, 0),
        floatCap: num(o.floatCap, 0),
        sector: o.sector || '通达信',
        /* 下面这些是 tdx 独有的，标准化时原样带过去 */
        preClose: num(o.preClose, 0),
        open: num(o.open, 0),
        high: num(o.high, 0),
        low: num(o.low, 0),
        volume: num(o.volume, 0),        // 手
        /* 通达信给的是万元，统一换成「亿」，跟扶摇/新浪口径一致，
         * 否则成交额 KPI 会差 1 万倍 */
        amount: +(num(o.amount, 0) / 1e4).toFixed(2),
        avg: num(o.avg, 0),
        chg3: num(o.chg3, 0),
        speed: num(o.speed, 0),
        inner: num(o.inner, 0),
        outer: num(o.outer, 0),
        depth: o.depth || null,
        quoteAt: o.time || ''
      });
      /* 量比 DLL 不给，用现量/均量粗估一个；主力净流入用 外盘-内盘 折算。
       * 两者都打估算标记，界面上会写「估」。
       */
      const px = r.price || 1;
      r.mainInflow = +(((r.outer - r.inner) * 100 * px) / 1e8).toFixed(2);
      r.est.mainInflow = true;
      r.est.volRatio = true;
      return r;
    }).filter(x => x.code && x.price > 0);

    if (!out.length) {
      const k = Object.keys(rows[0] || {}).slice(0, 10).join(', ');
      throw new Error('TdxQuant 返回了数据但认不出价格字段（原始字段：' + (k || '空') + '）');
    }
    return out;
  }

  /* ============ TickFlow ============
   * 付费档：https://api.tickflow.org（x-api-key: tk_...）
   * 免费档：https://free-api.tickflow.org（免 Key，只有标的静态信息）
   *
   * 关键点：TickFlow 的 HTTP 接口是「按代码取」，没有全市场列表接口 ——
   * /v1/instruments、/v1/quotes 都必须带 symbols=600519.SH 这种参数。
   * 所以它跟 TdxQuant 一样只适合盯池子，不适合全市场扫描。
   */
  function tfRow(o) {
    const e = o.ext || {};
    const pct = num(e.change_pct, null);
    return normalize({
      code: String(o.code || o.symbol || '').replace(/\.(SH|SZ|BJ)$/i, '').slice(-6),
      name: e.name || o.name || String(o.symbol || ''),
      price: num(o.last_price, 0),
      chg: pct === null ? 0 : +(pct * 100).toFixed(2),        // 上游是小数，×100 转百分数
      turnover: +((num(e.turnover_rate, 0)) * 100).toFixed(2),
      preClose: num(o.prev_close, 0),
      open: num(o.open, 0),
      high: num(o.high, 0),
      low: num(o.low, 0),
      amount: num(o.amount, 0) / 1e4,                          // 元 → 万元（跟 tdx 口径一致）
      volume: num(o.volume, 0) / 100,                          // 股 → 手
      chg3: num(e.amplitude, 0) * 100,
      quoteAt: o.timestamp ? new Date(o.timestamp).toTimeString().slice(0, 5).replace(':', '') : '',
      sector: ''
    });
  }

  async function fetchTickflow(cfg) {
    const p = (cfg.providers && cfg.providers.tickflow) || {};
    const base = p.url || 'https://api.tickflow.org';
    const codes = String(cfg.codes || '').split(/[,\s，、;]+/).filter(Boolean)
      .map(toThsCode).filter(Boolean).slice(0, 300);

    if (!codes.length) {
      throw new Error('TickFlow 是按代码取数，没有全市场快照。先在「自选 / 代码」里填几只，例如 600519.SH');
    }

    const headers = { 'Accept': 'application/json' };
    if (p.key) {
      headers['x-api-key'] = p.key;
      headers['Authorization'] = 'Bearer ' + p.key;
    }

    const host = p.key ? base : 'https://free-api.tickflow.org';
    const path = p.key ? '/v1/quotes' : '/v1/instruments';
    const out = [];
    const errs = [];

    /* /v1/quotes 一次最多 5 只 —— 实测第 6 只就 400：
     *   {"code":"TOO_MANY_SYMBOLS","message":"标的数量超限: 6 (最大: 5)"}
     * 原来这里按 50 只切，第一批整批被拒，前端拿到空数组，
     * 于是把「批量超限」误判成「Key 不是付费档」—— 用户填的明明是对的 Key。
     * 现在按 5 只切，并且把每批的真实失败原因留下来，不再瞎猜。 */
    const CHUNK = 5;
    for (let i = 0; i < codes.length; i += CHUNK) {
      const chunk = codes.slice(i, i + CHUNK);
      const url = host + path + '?symbols=' + encodeURIComponent(chunk.join(','));
      let j = null;
      try {
        j = await getJSON(apiRoot() + '/api/custom', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: url, method: 'GET', headers: headers, body: null })
        }, 25000);
      } catch (e) {
        errs.push(e.message || '请求失败');
        continue;
      }
      const arr = Array.isArray(j) ? j : (j && (j.data || j.items || j.quotes || j.list)) || [];
      if (!arr.length) {
        errs.push((j && (j.message || j.error || j.code)) || '返回里没有数据');
        continue;
      }
      arr.forEach(o => out.push(tfRow(o)));
    }

    if (!out.length) {
      const why = String(errs[0] || '');
      if (/TOO_MANY_SYMBOLS|标的数量超限/.test(why)) {
        throw new Error('TickFlow 单次取数上限比 5 只还小（' + why + '）');
      }
      if (/401|403|unauthor|invalid[\s\S]*key|api[\s\S]*key/i.test(why)) {
        throw new Error('TickFlow 不认这个 Key（' + why + '）：确认没粘错、没过期');
      }
      if (/429|rate|频繁/i.test(why)) {
        throw new Error('TickFlow 限流了（' + why + '）：等一会儿再试，或减少自选数量');
      }
      throw new Error(p.key
        ? 'TickFlow 没返回行情：' + (why || '返回为空')
        : 'TickFlow 免费档只给标的静态信息（没有价格）：填上 Key 才能取实时快照');
    }
    /* 部分批次失败不拦着：能补多少补多少，比整块报错有用 */
    if (errs.length) {
      try { console.warn('[TickFlow] ' + errs.length + ' 批没取到：' + errs.slice(0, 3).join(' / ')); } catch (e) {}
    }
    return out;
  }

  /* 旧版「拉列表」路径，保留给自定义适配器排查用 */
  async function fetchProvider(cfg, id) {
    const p = (cfg.providers && cfg.providers[id]) || {};
    const base = p.url || 'https://api.tickflow.org';
    const useFree = !p.key;

    const headers = { 'Accept': 'application/json' };
    if (!useFree) {
      headers['Authorization'] = 'Bearer ' + p.key;
      headers['x-api-key'] = p.key;
    }

    const target = (useFree ? 'https://free-api.tickflow.org' : base) + (p.path || '/v1/instruments?limit=500');

    const json = await getJSON(apiRoot() + '/api/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: target, method: 'GET', headers: headers, body: null })
    }, 25000);

    let arr = json;
    if (!Array.isArray(arr)) {
      arr = json && (json.data || json.items || json.list || json.result || json.rows);
    }
    if (!Array.isArray(arr)) {
      throw new Error('TickFlow 返回里没有数组（' + (json && (json.message || json.error) || '结构不认识') + '）');
    }

    const out = arr.map(x => normalize({
      code: String(pick(x, ['code','symbol','ts_code','stock_code','sec_code','代码']) || '').slice(0, 6),
      name: pick(x, ['name','stock_name','sec_name','名称']),
      price: num(pick(x, ['price','close','last','last_px','现价','最新价'])),
      chg: num(pick(x, ['chg','pct_chg','change_pct','chg_pct','涨跌幅'])),
      turnover: num(pick(x, ['turnover','turnover_rate','turnoverRatio','换手率'])),
      volRatio: num(pick(x, ['volRatio','volume_ratio','vol_ratio','量比'])),
      mainInflow: num(pick(x, ['mainInflow','net_mf_amount','main_net','主力净流入'])),
      pe: num(pick(x, ['pe','pe_ttm','市盈率'])),
      floatCap: toYi(pick(x, ['floatCap','circ_mv','float_mv','流通市值'])),
      chg60: num(pick(x, ['chg60','pct_chg_60','60日涨跌幅'])),
      sector: pick(x, ['sector','industry','板块','行业'])
    })).filter(x => x.code && x.name && x.price > 0);

    if (!out.length) {
      throw new Error(useFree
        ? 'TickFlow Free 档只有标的列表和单股日 K，没有实时快照；实时行情请启用扶摇'
        : 'TickFlow 付费档也没返回可用的行情字段，请对照官方文档核对返回结构');
    }
    return out;
  }

  /* ============ 消息面：新闻搜索 + 7x24 快讯 ============
   * 「为什么涨」这类问题不能只靠模型瞎猜，先把真实标题喂给它。
   * 两家都免 Key：东财站内新闻搜索按时间倒序，新浪财经 7x24 快讯流。
   * 同花顺的「投资日历」没有公开接口（要登录客户端），所以不做。
   */
  /* 绕过内存缓存跑一次（「刷新」按钮用）：FORCE_FRESH 只在这次调用期间为真 */
  async function withFresh(fn) {
    FORCE_FRESH = true;
    try { return await fn(); }
    finally { FORCE_FRESH = false; }
  }

  async function emNews(kw, n, page, fresh) {
    const q = String(kw || '').trim();
    if (!q) return [];
    const url = apiRoot() + '/api/news?kw=' + encodeURIComponent(q)
      + '&n=' + (Math.max(1, Math.min(60, Number(n) || 8)))
      + '&page=' + (Math.max(1, Math.min(5, Number(page) || 1)));
    const j = fresh ? await withFresh(() => getJSON(url, null, 15000)) : await getJSON(url, null, 15000);
    if (!j || !j.ok) throw new Error((j && j.error) || '新闻搜索失败');
    return (j.items || []).map(x => Object.assign({ kw: q }, x));
  }

  async function flashNews() {
    const j = await getJSON(apiRoot() + '/api/flash', null, 15000);
    if (!j || !j.ok) throw new Error((j && j.error) || '快讯拉取失败');
    return j.items || [];
  }

  /* 个股所属板块（东财 F10）：一只票一次请求，免 Key。
   * 服务端已把「沪股通 / 融资融券 / 中报预增」这类交易属性、财报事件滤掉，
   * 返回的 boards 从行业排到概念，直接拿去搜新闻。 */
  async function emBoards(code, fresh) {
    const c = String(code || '').replace(/\D/g, '').slice(-6);
    if (c.length !== 6) return { code: '', name: '', boards: [] };
    const url = apiRoot() + '/api/embk?code=' + c;
    const j = fresh ? await withFresh(() => getJSON(url, null, 15000)) : await getJSON(url, null, 15000);
    if (!j || !j.ok) throw new Error((j && j.error) || '板块查询失败');
    return { code: j.code, name: j.name || '', boards: j.boards || [] };
  }

  /* ============ 板块榜 / 板块成分股 / 涨跌幅榜 ============
   * 「涨跌复盘」页的数据底座，全部走免 Key 的新浪接口：
   *   /api/sinaboard   行业（49 个）或概念（170+ 个）板块汇总，服务端已把 GBK 转成 JSON
   *   /api/sina        板块成分股 / 全市场涨跌幅榜（node 换掉即可）
   * 板块列表每行自带领涨股，点开板块再拉成分股，一次只拉 100 只，很快。
   */
  async function sinaBoards(kind) {
    const k = kind === 'concept' ? 'concept' : 'industry';
    const j = await getJSON(apiRoot() + '/api/sinaboard?kind=' + k, null, 20000);
    if (!j || !j.ok) throw new Error((j && j.error) || '板块接口返回异常');
    /* 必须标出来：新浪这份是静态快照，几分钟才刷一次，盘中明显滞后。
     * 以前不带 src，界面上就和实时榜长得一样，数字对不上也没人知道为什么。 */
    return { kind: j.kind, src: '新浪·快照', at: j.at, rows: j.boards || [], stale: true };
  }

  /* 成分股：sort=changepercent + asc=0 就是按涨幅从高到低，天然是「板块内领涨排行」 */
  async function sinaBoardStocks(node, cnt) {
    const p = SINA_PATH + '?page=1&num=' + Math.min(100, Math.max(10, Number(cnt) || 100))
      + '&sort=changepercent&asc=0&node=' + encodeURIComponent(node) + '&symbol=&_s_r_a=page';
    const rows = await getJSON(apiRoot() + '/api/sina?p=' + encodeURIComponent(p), null, 20000);
    if (!Array.isArray(rows)) throw new Error('板块成分股返回格式不对（可能被限流）');
    return rows.map(r => normalize({
      code: String(r.code || r.symbol || '').replace(/\D/g, '').slice(-6),
      name: r.name,
      price: num(r.trade),
      chg: num(r.changepercent),
      turnover: num(r.turnoverratio),
      pe: num(r.per),
      amount: num(r.amount) !== null ? +(num(r.amount) / 1e8).toFixed(2) : null,
      floatCap: num(r.nmc) !== null ? +(num(r.nmc) / 1e4).toFixed(2) : null,
      sector: ''
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* 涨跌幅榜：asc=0 涨幅榜，asc=1 跌幅榜；node=hs_a 是全市场 */
  async function sinaMovers(asc, cnt) {
    const n = Math.min(100, Math.max(10, Number(cnt) || 40));
    const p = SINA_PATH + '?page=1&num=' + n + '&sort=changepercent&asc=' + (asc ? 1 : 0)
      + '&node=hs_a&symbol=&_s_r_a=page';
    const rows = await getJSON(apiRoot() + '/api/sina?p=' + encodeURIComponent(p), null, 20000);
    if (!Array.isArray(rows)) throw new Error('涨跌幅榜返回格式不对（可能被限流）');
    return rows.map(r => normalize({
      code: String(r.code || r.symbol || '').replace(/\D/g, '').slice(-6),
      name: r.name,
      price: num(r.trade),
      chg: num(r.changepercent),
      turnover: num(r.turnoverratio),
      pe: num(r.per),
      amount: num(r.amount) !== null ? +(num(r.amount) / 1e8).toFixed(2) : null,
      floatCap: num(r.nmc) !== null ? +(num(r.nmc) / 1e4).toFixed(2) : null,
      sector: ''
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* ============ 板块榜：同花顺（行业） + 东财（概念） ============
   * 新浪那套 newSinaHy / newFLJK 是几分钟才刷一次的静态页，盘中明显滞后，
   * 行业也只有 49 个一级。现在改成：
   *   行业 → 同花顺 q.10jqka.com.cn（和 App「板块统计」同一套分类和算法，实时）
   *   概念 → 东财 push2 clist（同花顺没开放概念榜单，东财同样实时）
   * 两边都拉不到才退回新浪，至少还有一张榜可看。
   */
  async function thsBoards() {
    const j = await getJSON(apiRoot() + '/api/thsboard', null, 20000);
    if (!j || !j.ok) throw new Error((j && j.error) || '同花顺板块接口返回异常');
    return { kind: 'industry', src: j.src || '同花顺', at: j.at, rows: j.boards || [], stale: !!j.stale };
  }

  async function thsBoardStocks(code, cnt) {
    const j = await getJSON(apiRoot() + '/api/thsstocks?code=' + encodeURIComponent(code), null, 20000);
    if (!j || !j.ok) throw new Error((j && j.error) || '同花顺板块成分股返回异常');
    const n = Math.min(100, Math.max(10, Number(cnt) || 100));
    return (j.rows || []).slice(0, n).map(r => normalize({
      code: r.code,
      name: r.name,
      price: num(r.price),
      chg: num(r.chg),
      turnover: num(r.turnover),
      amount: num(r.amount),
      floatCap: num(r.floatCap),
      sector: ''
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* 东财概念板块：clist 一次 100 条，500+ 个概念要翻 6 页，并发拉完 */
  async function emBoardList(fsParam, kind, src, opt) {
    const fs = encodeURIComponent(fsParam);
    const fields = 'f3,f6,f12,f14,f104,f105,f128,f136,f140';
    const pull = pn => getJSON(apiRoot() + '/api/em?p=' + encodeURIComponent(
      '/api/qt/clist/get?pn=' + pn + '&pz=100&po=1&np=1&fltt=2&invt=2&fid=f3'
      + '&fs=' + fs + '&fields=' + fields), null, 15000);
    const first = await pull(1);
    const d = first && first.data;
    if (!d || !d.diff) throw new Error('东财板块接口无数据');
    const pages = Math.min(6, Math.ceil((Number(d.total) || 0) / 100));
    let arr = d.diff.slice();
    if (pages > 1) {
      const rest = await Promise.all(Array.from({ length: pages - 1 },
        (_, i) => pull(i + 2).catch(() => null)));
      rest.forEach(o => {
        const dd = o && o.data;
        if (dd && dd.diff) arr = arr.concat(dd.diff);
      });
    }
    const o = opt || {};
    const rows = arr.map(x => {
      const chg = Number(x.f3);
      const name = String(x.f14 || '').trim();
      const node = String(x.f12 || '');
      if (!name || !node || !isFinite(chg)) return null;
      if (o.keep && !o.keep(node, name)) return null;
      return {
        node: node,
        name: name,
        n: (Number(x.f104) || 0) + (Number(x.f105) || 0),
        chg: +chg.toFixed(2),
        amount: Number(x.f6) || 0,
        up: Number(x.f104) || 0,
        down: Number(x.f105) || 0,
        lead: {
          code: String(x.f140 || ''),
          name: String(x.f128 || ''),
          chg: Number(x.f136) || 0
        }
      };
    }).filter(Boolean);
    rows.sort((a, b) => b.chg - a.chg);
    return { kind: kind, src: src, at: Date.now(), rows: rows };
  }

  /* 概念里混着一堆「昨日连板 / 融资融券 / 破净」这类交易属性标签，
   * 它们不是产业主线，留在涨幅榜里只会挤掉真正的题材。 */
  const EM_NOISE = /(昨日|连板|打板|首板|涨停|跌停|破净|融资融券|沪股通|深股通|MSCI|标普|富时|转债|预增|预减|重仓|基金|QFII|社保|举牌|增持|减持|回购|股权激励|壳资源|ST板块|低价股|高价股|百元股)/;

  function emConceptBoards() {
    return emBoardList('m:90+t:3', 'concept', '东财', {
      keep: (node, name) => !EM_NOISE.test(name)
    });
  }

  /* 东财一级行业：代码 BK04xx/BK05xx 这一段是申万口径的一级行业（36 个），
   * 同花顺被限流时用它顶上，仍然是实时数据，只是分类粗一点。 */
  function emIndustryBoards() {
    return emBoardList('m:90+t:2', 'industry', '东财·一级行业', {
      keep: node => node < 'BK0600'
    });
  }

  /* 东财板块成分股：node 是 BKxxxx */
  async function emBoardStocks(node, cnt) {
    const n = Math.min(100, Math.max(10, Number(cnt) || 100));
    const q = '/api/qt/clist/get?pn=1&pz=' + n
      + '&po=1&np=1&fltt=2&invt=2&fid=f3&fs=' + encodeURIComponent('b:' + node)
      + '&fields=f2,f3,f5,f6,f8,f12,f14,f21';
    const j = await getJSON(apiRoot() + '/api/em?p=' + encodeURIComponent(q), null, 20000);
    const d = j && j.data;
    if (!d || !d.diff) throw new Error('东财板块成分股返回异常');
    const arr = Array.isArray(d.diff) ? d.diff : Object.keys(d.diff).map(k => d.diff[k]);
    return arr.map(r => normalize({
      code: String(r.f12 || '').replace(/\D/g, '').slice(-6),
      name: r.f14,
      price: num(r.f2),
      chg: num(r.f3),
      turnover: num(r.f8),
      amount: num(r.f6) !== null ? +(num(r.f6) / 1e8).toFixed(2) : null,
      floatCap: num(r.f21) !== null ? +(num(r.f21) / 1e8).toFixed(2) : null,
      sector: ''
    })).filter(x => x.code && x.name && x.price > 0);
  }

  /* 对外只暴露这两个：按 kind / node 前缀自己挑数据源，页面不用关心走的是谁 */
  /* 同花顺地域板块：/api/board?kind=dy 一次给全 31 个。
   * 字段和行业榜不是一套（lead 是名字字符串、没有板块代码），这里统一成前端那一套。
   * 没有 node 就没法点开成分股 —— 抽屉会说明「这个分类不提供」，不硬凑。 */
  async function thsRegionBoards() {
    const j = await getJSON(apiRoot() + '/api/board?kind=dy', null, 20000);
    if (!j || !j.ok) throw new Error((j && j.error) || '同花顺地域板块返回异常');
    const rows = (j.rows || []).map(o => ({
      node: '',
      name: String(o.name || '').trim(),
      n: (Number(o.up) || 0) + (Number(o.down) || 0),
      chg: Number(o.chg) || 0,
      /* /api/board 的成交额单位是「亿元」（同花顺页面原样），前端按「元」算，这里换算 */
      amount: (Number(o.amount) || 0) * 1e8,
      up: o.up == null ? undefined : Number(o.up),
      down: o.down == null ? undefined : Number(o.down),
      lead: { code: '', name: String(o.lead || ''), chg: Number(o.leadChg) || 0 }
    })).filter(o => o.name);
    rows.sort((a, b) => b.chg - a.chg);
    return { kind: 'region', src: j.src || '同花顺', at: j.at || Date.now(), rows: rows, stale: !!j.stale };
  }

  async function boards(kind) {
    if (kind === 'region') return await thsRegionBoards();
    if (kind === 'concept') {
      try { return await emConceptBoards(); }
      catch (e) { return await sinaBoards('concept'); }
    }
    try { return await thsBoards(); }
    catch (e) {
      /* 同花顺限流 / 挂了：先用东财一级行业顶着（同样是实时），最后才退回新浪 */
      try { return await emIndustryBoards(); }
      catch (e2) { return await sinaBoards('industry'); }
    }
  }

  async function boardStocks(node, cnt) {
    const s = String(node || '');
    if (/^\d{6}$/.test(s)) {
      try { return await thsBoardStocks(s, cnt); }
      catch (e) { return []; }
    }
    if (/^BK\d{4}$/.test(s)) return emBoardStocks(s, cnt);
    return sinaBoardStocks(node, cnt);
  }

  /* ============ 涨停板池（连板梯队） ============
   * 东财 push2ex 的三个池：涨停 / 炸板 / 跌停。
   * 全市场口径，不需要 Key，也不依赖当前选的数据源 —— 连板梯队
   * 靠的就是「今天谁封住了、封到第几板」，快照里没有这个信息。
   */
  const ZT_KIND = {
    zt: { api: 'getTopicZTPool', sort: 'lbc:desc' },   // 涨停池，按连板数降序
    zb: { api: 'getTopicZBPool', sort: 'fbt:asc' },    // 炸板池
    dt: { api: 'getTopicDTPool', sort: 'zdp:asc' }     // 跌停池
  };

  function ztRow(o) {
    const t = o.zttj || {};
    return {
      code: String(o.c || '').slice(-6),
      name: String(o.n || '').replace(/\s+/g, ''),
      price: num(o.p, 0) / 1000,              // 上游是「元×1000」，除以 1000 还原
      chg: +num(o.zdp, 0).toFixed(2),
      boards: num(o.lbc, 1) || 1,             // 连板数
      days: num(o.days, num(t.days, 0)),      // 跌停池是「连续跌停天数」，涨停池取 zttj.days
      ct: num(t.ct, 0),                       // M 板
      sector: String(o.hybk || ''),
      amount: num(o.amount, 0),               // 成交额 元
      floatCap: num(o.ltsz, 0) / 1e8,         // 流通市值 亿
      turnover: +num(o.hs, 0).toFixed(2),
      fund: num(o.fund, 0),                   // 封单额 元
      fbt: String(o.fbt || '').padStart(6, '0'),
      lbt: String(o.lbt || '').padStart(6, '0'),
      zbc: num(o.zbc, 0),                     // 炸板次数
      ztp: num(o.ztp, 0) / 1000,              // 炸板池才有：涨停价
      zf: +num(o.zf, 0).toFixed(2),           // 振幅
      pe: num(o.pe, 0),
      m: num(o.m, 0)                          // 0 深市 1 沪市
    };
  }

  async function ztPool(kind, date) {
    const k = ZT_KIND[kind] || ZT_KIND.zt;
    const d = String(date || fmtDate(new Date())).replace(/\D/g, '');
    const inner = '/' + k.api + '?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt'
      + '&Pageindex=0&pagesize=300&sort=' + k.sort + '&date=' + d;
    const j = await getJSON('/api/emzt?p=' + encodeURIComponent(inner), null, 20000);
    if (!j || (j.rc !== 0 && j.rc !== undefined && j.data === null)) {
      throw new Error('东财涨停池返回异常（rc=' + (j && j.rc) + '），换一天试试');
    }
    const pool = (j.data && j.data.pool) || [];
    return {
      date: d,
      /* qdate 恒等于「当前最新交易日」，跟请求哪天无关，别拿它当数据日期。
       * 留着只做诊断用。 */
      qdate: (j.data && j.data.qdate) ? String(j.data.qdate) : '',
      total: (j.data && j.data.tc) || pool.length,
      /* 接口实际给了几行（过滤前）。rows 会丢掉没名字的行，
       * 拿 rows.length 跟 total 比会误判「被截断」，所以另留一个原样计数。 */
      raw: pool.length,
      rows: pool.map(ztRow).filter(x => x.code && x.name)
    };
  }

  /* ============ 近 N 个交易日的涨停历史 ============
   * 「最近 4 天里涨停过」这种条件，快照里没有 —— 快照只描述今天。
   * 东财涨停池支持按日期回查（date=YYYYMMDD），所以把最近 N 个交易日的
   * 池子拉下来取并集，就得到每只票的涨停轨迹。
   *
   * 难点是「交易日」：接口对周末 / 节假日 / 今天还没开盘，都会把上一个
   * 交易日的数据原样再给一遍，只字不提。所以用「代码集合签名」去重 ——
   * 连续拿到完全一样的池子，就是同一天被重复返回，日期取更旧的那个。
   *
   * 返回：
   *   dates   ['20261030', '20261029', …]   从近到远，dates[0] = 最新
   *   hits    { '600519': [0, 2] }           涨停发生在第几个交易日（0 = 最新）
   *   boards  { '600519': 3 }                最新那天的连板数（只对当天涨停的票有）
   *   info    { '600519': {...} }            最近一次涨停那天的原始记录（名称/行业）
   */
  /* ---------- 交易日历 ----------
   * 上证指数的日K本身就是一份干净的交易日清单：节假日根本没有那根。
   * 拿它当准绳，就不用再靠「代码集合一样不一样」去猜哪天是不是交易日 ——
   * 猜错一次，后面每个池子的索引整体错一位：某一天被重复算成两天，
   * 那一天的票全都「在更新的日子里出现过」，于是 A+D（距最近涨停 3 天）
   * 永远是空的，A+E 里顶着的其实是 A+D 该有的票。
   * 指数日K 里没有当天那根（盘中不落库），所以今天要单独补。 */
  let CAL = { at: 0, list: [] };
  async function tradeCal() {
    if (CAL.list.length && Date.now() - CAL.at < 30 * 60 * 1000) return CAL.list;
    try {
      const j = await getJSON('/api/idx?days=60', null, 20000);
      const bars = (j && j.data && j.data.sh) || [];
      const list = bars
        .map(b => String((b && b[0]) || '').replace(/\D/g, ''))
        .filter(s => s.length === 8)
        .sort();
      if (list.length > 5) { CAL = { at: Date.now(), list }; return list; }
    } catch (e) { /* 拿不到就走下面的兜底 */ }
    return CAL.list;
  }
  /* 今天是不是「已经能出涨停池」的交易日：周一到周五，且过了集合竞价 */
  function todayLive() {
    const d = new Date();
    const w = d.getDay();
    if (w === 0 || w === 6) return false;
    return d.getHours() * 60 + d.getMinutes() >= 9 * 60 + 25;
  }

  const ZT_HIST_CACHE = new Map();          /* key: 结束日 + 天数 */
  async function ztHist(nDays, endDate) {
    const want = Math.max(1, Math.min(10, nDays || 4));
    const end = String(endDate || fmtDate(new Date())).replace(/\D/g, '');
    const key = end + ':' + want;
    if (ZT_HIST_CACHE.has(key)) return ZT_HIST_CACHE.get(key);

    const uniq = [];        /* [{ d, rows, sig }] 按日期降序 */

    function absorb(list) {
      for (const x of list) {
        if (!x) continue;
        /* 第一个吸收进来的就是「最新交易日」那一份。
         * 周末和节假日去请求，接口不会报错，而是把最新交易日的数据原样再回一遍 ——
         * 代码集合和 idx0 一模一样。这种如果不丢，dates 里就会多出一个假交易日。 */
        if (uniq.length && x.sig === uniq[0].sig) continue;
        const last = uniq[uniq.length - 1];
        if (last && last.sig === x.sig) { last.d = x.d; continue; }  /* 连着两天一样，合并 */
        uniq.push(x);
      }
    }

    const fetchDay = d => ztPool('zt', d)
      .then(p => (p && p.rows.length
        ? { d, rows: p.rows, sig: p.rows.map(r => r.code).sort().join(',') }
        : null))
      .catch(() => null);

    /* 首选：按交易日历逐日取，不再猜 */
    const cal = await tradeCal();
    if (cal.length) {
      const today = fmtDate(new Date());
      let cands = cal.filter(d => d <= end);
      if (end === today && !cands.includes(today) && todayLive()) cands.push(today);
      cands = cands.slice(-want);
      const got = await Promise.all(cands.map(fetchDay));
      absorb(got.reverse());                 /* absorb 要按日期降序 */
    }

    /* 兜底：日历拿不到（指数接口被墙 / 没网）时，退回原来的自然日 + 内容去重 */
    if (uniq.length < Math.min(want, 3)) {
      uniq.length = 0;
      let cursor = new Date(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6, 8));
      for (let round = 0; round < 4 && uniq.length < want; round++) {
        const batch = [];
        for (let i = 0; i < 8; i++) {
          batch.push(fmtDate(cursor));
          cursor.setDate(cursor.getDate() - 1);
        }
        absorb(await Promise.all(batch.map(fetchDay)));
      }
    }

    /* 幽灵交易日：这一天的票全都在更新日期的池子里出现过 —— 那就不是独立的一天，
     * 是接口对非交易日 / 还没开盘的「原样重发」（重发的内容可能比最新那天少几只，
     * 签名对不上，前面的去重就漏了）。留着它，它后面的索引全部后移一位，
     * 于是「距最近涨停 3 天」那一池永远是空的。这里按「有没有新票」再筛一遍。 */
    const seen = new Set(), kept = [];
    uniq.forEach((day, i) => {
      const fresh = day.rows.filter(r => !seen.has(r.code)).length;
      day.rows.forEach(r => seen.add(r.code));
      if (i > 0 && !fresh) return;
      kept.push(day);
    });

    const dates = [], hits = {}, boards = {}, info = {};
    kept.slice(0, want).forEach((day, idx) => {
      dates.push(day.d);
      day.rows.forEach(r => {
        if (!hits[r.code]) hits[r.code] = [];
        hits[r.code].push(idx);
        if (idx === 0) boards[r.code] = r.boards || 1;   /* 最新那天的连板数 */
        if (!info[r.code]) info[r.code] = r;             /* 名称 / 行业取最近一次 */
      });
    });

    /* src：这份交易日序列是怎么来的（cal = 指数日历，guess = 自然日 + 内容去重）。
     * 只做诊断用，界面上不显示 —— 池子整体错位时，先看这一个字段就知道该怀疑谁。 */
    const out = { dates, hits, boards, info, ok: dates.length > 0, src: cal.length ? 'cal' : 'guess' };
    if (out.ok) ZT_HIST_CACHE.set(key, out);
    return out;
  }

  /* 历史日 K：按代码批量取，服务端负责缓存
   * 返回 { '600519': [[日期,开,收,高,低,量], ...], ... }
   * 失败不抛错，只是该代码对应空数组 —— 回测时跳过即可
   */
  async function kline(codes, days, period) {
    const list = (codes || []).map(c => String(c).replace(/\D/g, '').slice(-6)).filter(Boolean);
    const uniq = Array.from(new Set(list));
    if (!uniq.length) return {};
    const per = period === 'month' || period === 'week' ? period : 'day';
    const out = {};
    const BATCH = 80;                        // 一次最多 80 只，服务端再按 4 并发拉
    for (let i = 0; i < uniq.length; i += BATCH) {
      const part = uniq.slice(i, i + BATCH);
      const j = await getJSON('/api/kline?codes=' + part.join(',') + '&days=' + (days || 260)
        + '&period=' + per, null, 120000);
      if (j && j.data) Object.assign(out, j.data);
      else part.forEach(c => { out[c] = []; });
    }
    return out;
  }

  /* 5 日均量：量比的底座。返回 { '600519': [前5日成交量之和, 最后一天成交量] }
   * 单位「手」，来自本地日 K 缓存，不走外部接口，几百毫秒。
   */
  let VOL5_CACHE = null;
  async function vol5() {
    if (VOL5_CACHE && Date.now() - VOL5_CACHE.at < 10 * 60 * 1000) return VOL5_CACHE;
    const j = await getJSON('/api/vol5', null, 20000);
    if (!j || !j.data) return { at: 0, map: {} };
    VOL5_CACHE = { at: Date.now(), map: j.data, n: j.n || 0 };
    return VOL5_CACHE;
  }

  /* ============ 组合模式：五家一起用，按字段互补 ============
   * 各家给的字段不一样，组合起来取长补短：
   *   扶摇     —— 全市场快照（现价 / 涨跌幅 / 成交额），负责「扫」
   *   东财     —— 全市场快照 + 行业分类（f100），行业只它给
   *   新浪     —— 免 Key 兜底，换手率 / PE / 流通市值口径最全
   *   同花顺   —— 换手 / 量比 / 主力净流入（按代码补，覆盖主源）
   *   TdxQuant —— 行业 / 五档盘口 / 内外盘（原生 TCP，一次最多 80 只）
   *   TickFlow —— 涨停价 / 跌停价 / 总股本 / 流通股本（免 Key 静态接口）
   *   腾讯     —— 公示涨跌停价 / 量比 / 内外盘 / 封单 / 五档（免 Key 批量 180 只）
   * 后五家都是「按代码查」，覆盖不了 5000 只，所以只补「关注列表」：
   * 自选 + 策略池 + 当前筛选结果的头部，最多 80 只。补不到就保持原样，绝不编造。
   */
  let COMBO_STAT = null;
  function comboStat() { return COMBO_STAT; }

  /* TickFlow 免费档：只要标的静态信息（没有价格，但有涨跌停价和股本） */
  async function tfStatic(cfg, codes) {
    const p = (cfg.providers && cfg.providers.tickflow) || {};
    const host = p.key ? (p.url || 'https://api.tickflow.org') : 'https://free-api.tickflow.org';
    const headers = { 'Accept': 'application/json' };
    if (p.key) {
      headers['x-api-key'] = p.key;
      headers['Authorization'] = 'Bearer ' + p.key;
    }
    const out = [];
    for (let i = 0; i < codes.length; i += 50) {
      const chunk = codes.slice(i, i + 50).map(toThsCode).filter(Boolean);
      if (!chunk.length) continue;
      const url = host + '/v1/instruments?symbols=' + encodeURIComponent(chunk.join(','));
      const j = await getJSON(apiRoot() + '/api/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url, method: 'GET', headers: headers, body: null })
      }, 20000);
      const arr = Array.isArray(j) ? j : (j && (j.data || j.items || j.list)) || [];
      arr.forEach(o => {
        const ext = o.ext || {};
        const code = String(o.code || o.symbol || '').replace(/\D/g, '').slice(-6);
        if (!code) return;
        out.push({
          code: code,
          limitUp: num(ext.limit_up),
          limitDown: num(ext.limit_down),
          floatShares: num(ext.float_shares),
          totalShares: num(ext.total_shares)
        });
      });
    }
    return out;
  }

  /* ---------- 腾讯行情（qt.gtimg.cn，免 Key）----------
   * 它是一次请求批量取，代码必须带 sh/sz/bj 前缀，所以先写一个转换。
   * 北交所腾讯也用 bj 前缀（老接口是 sz，现在 bj 通）。
   */
  function toTxCode(c) {
    const d = String(c || '').replace(/\D/g, '').slice(-6);
    if (!d || d.length !== 6) return '';
    /* 顺序有讲究：920xxx 是北交所新代码，但以 9 开头。
     * 以前先判 /^(6|9)/ 就 return 'sh'，把 356 只北交所票全发成 sh920000，
     * 上游一律查不到 —— 表现是这 356 只资金流永远是「估算 0 / 缺数据」。
     * 所以北交所的判断必须排在沪市前面。 */
    if (/^(4|8|92)/.test(d)) return 'bj' + d;   /* 北交所：43/83/87/920 */
    if (/^(6|9)/.test(d)) return 'sh' + d;      /* 沪市：60/68/900(B股) */
    return 'sz' + d;                             /* 深市：00/30/200(B股) */
  }

  /* 腾讯批量上限实测 180 只一次全回（拼 200 个也只回 180），
   * 每批 180，关注列表 80 只一批就够。 */
  const TX_BATCH = 180;

  /* 腾讯在组合模式里负责的字段 —— 全是别家给不了的「盘口真值」：
   *   limitUp / limitDown 证券自身公示的涨跌停价（不用按板块规则推）
   *   volRatio            量比（新浪/扶摇主源都不给，这是唯一的非估算来源）
   *   outer / inner       外盘 / 内盘（主动买 / 主动卖手数）
   *   sealAmt / sealVol   买一价 × 买一量 = 封单金额（涨停时就是封单）
   *   five                完整五档（比 Tdx 免装 Python 就能拿到）
   * 补不到就返回空数组，绝不编造。
   */
  async function fetchTencent(cfg, codes) {
    const out = [];
    const list = codes.map(toTxCode).filter(Boolean);
    if (!list.length) return out;
    for (let i = 0; i < list.length; i += TX_BATCH) {
      const chunk = list.slice(i, i + TX_BATCH);
      const j = await getJSON(apiRoot() + '/api/tx?codes=' + encodeURIComponent(chunk.join(',')),
        null, 12000);
      const rows = (j && Array.isArray(j.rows)) ? j.rows : [];
      rows.forEach(r => {
        if (!r || !r.code) return;
        out.push(r);
      });
      /* 这一批没回满就不往下问了（多半后面也都是空的），省一轮等待 */
      if (rows.length < chunk.length * 0.3) break;
    }
    return out;
  }

  /* ---------- 个股资金流（新浪 MoneyFlow，免 Key）----------
   * 「资金流向」这个因子以前常年标「缺数据」：东财整台机器连不上、同花顺 401、
   * 腾讯 ff_ 端点全是 404、扶摇不给、Tdx 那个 mainInflow 是拿内外盘估的。
   * 只有新浪这个 MoneyFlow.ssi_ssfx_flzjtj 是真值，而且一次能带 800 个代码。
   *
   * 它是**全市场**级别的（不像腾讯只补关注列表 80 只），所以放在主源之后
   * 单独跑一轮，把整市场都填上 —— 评级要看资金流，只有前 80 只有数是不够的。
   * 5579 只 / 400 一批 = 14 批，串行约 2 秒。
   */
  const FF_BATCH = 400;
  async function fetchMoneyFlow(cfg, codes) {
    const out = [];
    const list = codes.map(toTxCode).filter(Boolean);
    if (!list.length) return out;
    for (let i = 0; i < list.length; i += FF_BATCH) {
      const chunk = list.slice(i, i + FF_BATCH);
      let j;
      try {
        j = await getJSON(apiRoot() + '/api/ff?codes=' + encodeURIComponent(chunk.join(',')),
          null, 15000);
      } catch (e) {
        /* 一批挂了不放弃后面的（可能只是这一批撞上了限流） */
        continue;
      }
      const rows = (j && Array.isArray(j.rows)) ? j.rows : [];
      rows.forEach(r => { if (r && r.code) out.push(r); });
    }
    return out;
  }

  /* ============ 「谁挂了就先别理它」 ============
   * 组合模式一轮要问四五家。任何一家在网络上被掐（东财的 push2 就常年被掐：
   * TLS 握手能成，请求发出去之后对端 missing close_notify，一个字节都不回），
   * 都让整轮刷新白等一次超时。改之前实测最惨一轮 **65 秒**：
   *   东财行情 9s + 东财行业 9s + TdxQuant 十几秒 + TickFlow 20s，全串着等。
   * 现在每家记一个「歇到什么时候」，挂一次十分钟内不再问，期间直接跳过；
   * 等它自己好了，下一轮自然会把它捡回来。
   */
  const DOWN = Object.create(null);
  const DOWN_MS = 10 * 60 * 1000;
  function isDown(id) { return Date.now() < (DOWN[id] || 0); }
  function markDown(id, msg, stat, label) {
    DOWN[id] = Date.now() + DOWN_MS;
    if (stat) stat.err.push((label || id) + '：' + String(msg || '').slice(0, 90));
  }
  /* 给任何一个 Promise 套一只表：到点就当它没结果，绝不让它拖住整轮。
   * 超时不立刻判死刑 —— 有的源只是这轮慢，下一轮可能就正常了。
   * 连超两次才熔断十分钟。 */
  const STRIKE = Object.create(null);
  function withTimeout(p, ms, id, stat, label) {
    return new Promise(resolve => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        if (id) {
          STRIKE[id] = (STRIKE[id] || 0) + 1;
          if (STRIKE[id] >= 2) markDown(id, '连续 ' + STRIKE[id] + ' 次超过 ' + (ms / 1000) + ' 秒', stat, label);
        }
        resolve(null);
      }, ms);
      Promise.resolve(p).then(v => {
        if (done) return;
        done = true; clearTimeout(t);
        if (id) STRIKE[id] = 0;
        resolve(v);
      }).catch(() => {
        if (done) return;
        done = true; clearTimeout(t);
        resolve(null);
      });
    });
  }

  /* 并行竞速：几家一起发，谁先给出合格结果就用谁。
   * 串行问的坏处是「前面那家挂掉 = 白等一个超时」，
   * 后面那家再快也白搭 —— 手机上就是几十秒的白屏。 */
  function raceFirst(list, accept, budget, stat) {
    return new Promise(resolve => {
      let left = list.length, settled = false;
      const finish = v => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      const timer = setTimeout(() => {
        list.forEach(t => { if (!t.done) markDown(t.id, Math.round(budget / 1000) + ' 秒没回来', stat, t.label); });
        finish(null);
      }, budget);
      list.forEach(t => {
        Promise.resolve().then(t.run).then(rows => {
          t.done = true; left--;
          if (settled) return;
          if (rows && accept(rows)) { finish({ id: t.id, rows: rows }); return; }
          markDown(t.id, '只回来 ' + (rows ? rows.length : 0) + ' 只', stat, t.label);
          if (left === 0) finish(null);
        }).catch(e => {
          t.done = true; left--;
          if (settled) return;
          markDown(t.id, (e && e.message) || e, stat, t.label);
          if (left === 0) finish(null);
        });
      });
    });
  }

  /* 全市场行业表（代码 → 二级行业）。东财 f100 被掐之后的替代通道。
   * 服务端 12 小时才重拉一次，这里再压 30 分钟，避免每次刷新都拖 150KB。 */
  let SECTOR_MAP = null, SECTOR_AT = 0;
  async function fetchSectorMap() {
    if (SECTOR_MAP && Date.now() - SECTOR_AT < 30 * 60 * 1000) return SECTOR_MAP;
    const j = await getJSON(apiRoot() + '/api/sector', null, 25000);
    if (j && j.ok && j.map && Object.keys(j.map).length) {
      SECTOR_MAP = j.map;
      SECTOR_AT = Date.now();
      return SECTOR_MAP;
    }
    return null;
  }

  /* ============ 组合模式 ============
   * 主源（扫全市场）优先级：同花顺 · 扶摇 → 东财 → 新浪
   *   扶摇是同花顺官方全市场快照，最快（2.7 秒/5578 只），按用户要求排第一；
   *   东财字段最全（带行业分类），但它被网络掐的时候一次要白等 9 秒；
   *   新浪免 Key，永远垫底当保险。
   * 这三家**并行发**，谁先给出合格的全市场快照就用谁 —— 谁快谁上，
   * 而不是「按优先级一个一个问」。
   * 细节（按代码补，只补关注列表 80 只）优先级：同花顺 → TdxQuant → TickFlow
   *   同花顺 ths 字段最贴近盘口（量比 / 主力净流入），有 token 就先用它；
   *   TdxQuant 补行业 / 五档 / 内外盘；TickFlow 补涨跌停价与股本。
   * 任何一家失败都不影响别的 —— 谁有就谁上，缺的字段留空，不编造。
   */
  async function loadMulti(cfg) {
    const p = cfg.providers || {};
    const has = id => !!(p[id] && p[id].key);
    const hasThs = !!(cfg.thsToken || cfg.refreshToken);

    const stat = { main: '', focus: 0, em: 0, ths: 0, tdx: 0, tf: 0, tx: 0, ff: 0, err: [], ms: {} };
    const T0 = Date.now();
    const mark = k => { stat.ms[k] = Date.now() - T0; };

    /* ---- 1) 主源：并行竞速 ---- */
    const racers = [];
    if (has('fuyao') && !isDown('fuyao')) {
      racers.push({ id: 'fuyao', label: '扶摇', run: () => fetchFuyao(cfg) });
    }
    if (!isDown('em')) {
      racers.push({ id: 'em', label: '东财', run: () => fetchEastmoney(cfg, { timeout: 6000 }) });
    }
    let base = null, main = '';
    if (racers.length) {
      const won = await raceFirst(racers, rows => rows && rows.length >= 800, 6500, stat);
      if (won) { base = won.rows; main = won.id; }
    }
    mark('main');
    /* 两家都不给（或都在熔断期）→ 新浪免 Key 兜底，最后一道保险 */
    if (!base || base.length < 100) {
      try { base = await fetchSina(cfg); main = 'sina'; }
      catch (e) { stat.err.push('新浪：' + String((e && e.message) || e).slice(0, 90)); }
    }
    if (!base || !base.length) throw new Error('组合模式：主源都没有返回数据');

    const byCode = {};
    base.forEach(r => { byCode[r.code] = r; });

    /* 关注列表：调用方给的优先（自选 + 策略池），没有就取前 80 只 */
    const focus = (Array.isArray(cfg.comboFocus) ? cfg.comboFocus : [])
      .map(c => String(c).replace(/\D/g, '').slice(-6))
      .filter(c => byCode[c]);
    const targets = (focus.length ? focus : base.slice(0, 80).map(r => r.code)).slice(0, 80);
    stat.main = main;
    stat.focus = targets.length;
    mark('focus');

    /* ---- 2) 行业补全：扶摇 / 新浪 都不带行业 ----
     * 以前走东财 f100（fetchEastmoney sectorOnly），但东财的 qt 接口对一部分宽带 IP
     * 是直接断连的，而且一次要翻十几页 —— 每页都被掐，一轮下来白打十几次请求，
     * 还把限流越撞越久。改成问本机服务要整张表：/api/sector 用的是东财另一条
     * 没被掐的通道（datacenter-web 的板块成分报表），12 小时缓存，一次拿全。 */
    const missSec = base.filter(r => !r.sector || r.sector === '—').length;
    if (missSec > base.length * 0.3) {
      try {
        const map = await fetchSectorMap();
        if (map) {
          let n = 0;
          Object.keys(map).forEach(c => {
            const d = byCode[c];
            if (d && (!d.sector || d.sector === '—')) { d.sector = map[c]; n++; }
          });
          stat.em = n;
        }
      } catch (e) {
        stat.err.push('行业表：' + String((e && e.message) || e).slice(0, 60));
      }
      mark('sector');
    }

    /* ---- 3) 按代码补细节：三家并行，各自最多几秒 ---- */
    const jobs = [];

    if (hasThs && targets.length && !isDown('ths')) {
      jobs.push(withTimeout((async () => {
        const t = await fetchTHS(Object.assign({}, cfg, { codes: targets.join(' ') }));
        t.forEach(r => {
          const d = byCode[r.code];
          if (!d) return;
          /* 价格类字段优先用同花顺的口径。chg 可以是负数，不能按 >0 过滤；
           * 0 也是有效值（平盘），只看 null / NaN。 */
          if (num(r.price) > 0) d.price = num(r.price);
          if (r.chg !== null && r.chg !== undefined && isFinite(Number(r.chg))) d.chg = num(r.chg);
          if (num(r.turnover) > 0) d.turnover = num(r.turnover);
          if (num(r.volRatio) > 0) { d.volRatio = num(r.volRatio); d.est.volRatio = false; }
          /* PE：负值是亏损，有效；只有 null 才算没给。
           * 以前写 `if (num(r.pe) > 0)`，同花顺给的负 PE 一律被丢。 */
          if (num(r.pe) !== null && (d.pe === null || d.pe === undefined)) {
            d.pe = num(r.pe);
            if (d.est) d.est.pe = false;
          }
          if (r.name && (!d.name || d.name === d.code)) d.name = r.name;
          d.ext = Object.assign({}, d.ext, { ths: true });
          stat.ths++;
        });
      })().catch(e => { markDown('ths', (e && e.message) || e, stat, '同花顺'); }), 1200, 'ths', stat, '同花顺'));
    }

    if (has('tdx') && targets.length && !isDown('tdx')) {
      jobs.push(withTimeout((async () => {
        const t = await fetchTdx({ providers: p, codes: targets.join(',') });
        t.forEach(r => {
          const d = byCode[r.code];
          if (!d) return;
          /* 行业名进来前先过一遍 cleanChip：万一子进程输出还是坏编码，
           * 也不能拿一串方块去盖掉主源本来就对的行业 */
          const sec = cleanChip(r.sector);
          if (sec && sec !== '通达信' && (!d.sector || d.sector === '—')) d.sector = sec;
          /* PE 负值（亏损）有效，`r.pe && ...` 会把负 PE 判成假值丢掉 */
          if (num(r.pe) !== null && (d.pe === null || d.pe === undefined)) {
            d.pe = num(r.pe);
            if (d.est) d.est.pe = false;
          }
          if (r.floatCap && !d.floatCap) d.floatCap = r.floatCap;
          if (r.turnover && !d.turnover) d.turnover = r.turnover;
          d.depth = r.depth || null;
          d.inner = r.inner;
          d.outer = r.outer;
          if (r.mainInflow !== undefined) { d.mainInflow = r.mainInflow; d.est.mainInflow = true; }
          d.ext = Object.assign({}, d.ext, { tdx: true });
          stat.tdx++;
        });
      })().catch(e => { markDown('tdx', (e && e.message) || e, stat, 'TdxQuant'); }), 1200, 'tdx', stat, 'TdxQuant'));
    }

    if (targets.length && !isDown('tf')) {
      jobs.push(withTimeout((async () => {
        const t = await tfStatic(cfg, targets);
        t.forEach(o => {
          const d = byCode[o.code];
          if (!d) return;
          if (o.limitUp) d.limitUp = o.limitUp;
          if (o.limitDown) d.limitDown = o.limitDown;
          if (o.floatShares) d.floatShares = o.floatShares;
          if (o.totalShares) d.totalShares = o.totalShares;
          d.ext = Object.assign({}, d.ext, { tf: true });
          stat.tf++;
        });
      })().catch(e => { markDown('tf', (e && e.message) || e, stat, 'TickFlow'); }), 700, 'tf', stat, 'TickFlow'));
    }

    /* 腾讯：免 Key，一次请求批量取 180 只，是最快的一家。
     * 它补的字段跟上面三家**不重叠**，是「盘口真值」那一档：
     *   涨跌停价 —— 交易所公示价，不用按板块规则反推（ST 5%、创业板 20% 那些
     *               规则在 boardLimitPct 里是推的，一旦遇到新规则就会错）
     *   量比     —— 新浪 / 扶摇 / 东财快照都不给，全市场唯一非估算来源
     *   内外盘   —— 主动买 / 主动卖，比 Tdx 免装 Python 就到手
     *   封单金额 —— 买一价 × 买一量，涨停时就是封单，是「挂在那儿的真单」
     *   五档     —— Tdx 装不上 Python 时的替补
     * 覆盖策略：这几个字段别的源要么没有、要么是估的，所以腾讯到了就顶上；
     * 只有五档让给 Tdx（Tdx 的五档带逐笔来源，更细）。 */
    if (targets.length && !isDown('tx')) {
      jobs.push(withTimeout((async () => {
        const t = await fetchTencent(cfg, targets);
        t.forEach(r => {
          const d = byCode[r.code];
          if (!d) return;
          d.est = d.est || {};

          /* 1) 涨跌停价：公示值无条件覆盖（它比按板块规则推的准） */
          if (num(r.limitUp) > 0) d.limitUp = num(r.limitUp);
          if (num(r.limitDown) > 0) d.limitDown = num(r.limitDown);

          /* 2) 量比：腾讯是真实量比，补上就把「估」标记清掉。
           *    同花顺在组合里也会补这一项 —— 谁先到用谁，两者都是真值，
           *    差个零点几不影响评级，但绝不能让它继续挂在 est 里。 */
          if (num(r.volRatio) > 0) { d.volRatio = num(r.volRatio); d.est.volRatio = false; }

          /* 3) 内外盘 + 封单：腾讯/东财这一档的真值 */
          if (num(r.outer) !== null) d.outer = num(r.outer);
          if (num(r.inner) !== null) d.inner = num(r.inner);
          if (num(r.sealAmt) > 0) { d.sealAmt = num(r.sealAmt); d.sealVol = num(r.sealVol, 0); }
          if (num(r.ioRatio) > 0) d.ioRatio = num(r.ioRatio);

          /* 4) 五档：只在 Tdx 没给的时候贴上（Tdx 的更细）。
           *    腾讯给的是 {bp,bv,ap,av} 结构，界面上要的是 [[价, 量], …]。 */
          if (!d.depth && Array.isArray(r.five) && r.five.length) {
            const buy = [], sell = [];
            r.five.forEach(x => {
              if (num(x.bp) > 0 && num(x.bv) > 0) buy.push([num(x.bp), num(x.bv)]);
              if (num(x.ap) > 0 && num(x.av) > 0) sell.push([num(x.ap), num(x.av)]);
            });
            if (buy.length || sell.length) d.depth = { buy: buy, sell: sell };
          }

          /* 5) 其余基础字段：只补空，不抢主源的口径（价 / 涨幅一律不动） */
          if (!(num(d.open) > 0) && num(r.open) > 0) d.open = num(r.open);
          if (!(num(d.high) > 0) && num(r.high) > 0) d.high = num(r.high);
          if (!(num(d.low) > 0) && num(r.low) > 0) d.low = num(r.low);
          if (!(num(d.preClose) > 0) && num(r.preClose) > 0) d.preClose = num(r.preClose);
          /* 腾讯的 PE 也允许负值（亏损），只判 null */
          if ((d.pe === null || d.pe === undefined) && num(r.pe) !== null) {
            d.pe = num(r.pe);
            if (d.est) d.est.pe = false;
          }
          if (!(num(d.floatCap) > 0) && num(r.floatCap) > 0) d.floatCap = num(r.floatCap);

          d.ext = Object.assign({}, d.ext, { tx: true });
          stat.tx++;
        });
      })().catch(e => { markDown('tx', (e && e.message) || e, stat, '腾讯'); }), 1500, 'tx', stat, '腾讯'));
    }

    if (jobs.length) await Promise.all(jobs);
    mark('jobs');

    /* ---- 4) 资金流：全市场补一遍（新浪 MoneyFlow）----
     * 这一路跟上面「按代码补 80 只」不同 —— 它是**全市场**的，
     * 因为「资金流向」因子占 10 分权重，只给前 80 只有数等于另外 5500 只
     * 全都拿中性分，那这个因子就白算了。
     * 放最后、串行跑：它是今天最后一块拼图，慢两秒也比 et 全空好。
     * 拿不到就不填，界面照旧标「缺数据」—— 绝不拿内外盘去估。 */
    if (!isDown('ff') && base.length) {
      await withTimeout((async () => {
        const t = await fetchMoneyFlow(cfg, base.map(r => r.code));
        let n = 0;
        t.forEach(r => {
          const d = byCode[r.code];
          if (!d) return;
          d.est = d.est || {};
          /* net 可能是 0（真平盘）也可能是负（流出），都是有效值 ——
           * 只看 null 判断缺不缺，不能按 >0 滤 */
          if (r.net !== null && r.net !== undefined) {
            d.mainInflow = r.net;
            d.est.mainInflow = false;       /* 真值，摘掉「估」标记 */
            n++;
          }
          if (r.netPct !== null && r.netPct !== undefined) d.mainInflowPct = r.netPct;
          /* 散户净额（亿）= 中单 + 小单。主力进、散户出 = 筹码向机构集中，
           * 是最强的看多形态；主力出、散户进 = 机构派发。单看主力净额看不出来。 */
          if (r.retail !== null && r.retail !== undefined) d.retailFlow = r.retail;
          /* 全口径净额（含散户）—— 只留作展示/校验，不参与评分 */
          if (r.netAll !== null && r.netAll !== undefined) d.mainInflowAll = r.netAll;
          /* 当日成交额（亿）—— 用来判断净占比可不可信：
           * 一只成交 800 万的票，主力进出 300 万就是 37%，占比吓人但没意义。
           * 因子层拿这个数给占比项打折，不在这里提前砍掉（砍掉就变成缺数据了）。 */
          if (r.amt !== null && r.amt !== undefined) d.mainAmount = r.amt;
          if (r.r0 !== null) d.flowSuper = r.r0;     /* 超大单净额 */
          if (r.r1 !== null) d.flowBig   = r.r1;     /* 大单净额 */
          if (r.floatSharesWan > 0 && !(num(d.floatShares) > 0))
            d.floatShares = r.floatSharesWan * 1e4; /* 万股 → 股 */
          d.ext = Object.assign({}, d.ext, { ff: true });
        });
        stat.ff = n;
      })().catch(e => { markDown('ff', (e && e.message) || e, stat, '资金流'); }), 9000, 'ff', stat, '资金流');
    }
    mark('ff');

    COMBO_STAT = stat;
    return base;
  }

  /* ============ 对外接口 ============ */
  async function load(cfg) {
    cfg = cfg || getConfig();
    if (!cfg.type) {
      throw new Error('还没有配置数据源：右上角「设置 → 数据源」填一个 API Key，或手动启用免 Key 的新浪源');
    }
    switch (cfg.type) {
      case 'multi':  return loadMulti(cfg);
      case 'sina':   return fetchSina(cfg);
      case 'em':     return fetchEastmoney(cfg);
      case 'ts':     return fetchTushare(cfg);
      case 'ths':    return fetchTHS(cfg);
      case 'custom': return fetchCustom(cfg);
      case 'fuyao':  return fetchFuyao(cfg);
      case 'tdx':    return fetchTdx(cfg);
      case 'tickflow': return fetchTickflow(cfg);
      /* 腾讯没有全市场列表（排行那条被 WAF 挡死了，试了五种 sort_type 全是
       * 「参数错误」）。它只能按代码批量取，所以单独选它当主源没意义 ——
       * 直接转组合模式，让它跟其它六家一起互补。 */
      case 'tx':     return loadMulti(Object.assign({}, cfg, { type: 'multi' }));
      default:       throw new Error('未知的数据源类型: ' + cfg.type);
    }
  }

  /* 绕过缓存加载（短线精灵逐轮扫描用） */
  async function loadFresh(cfg) {
    FORCE_FRESH = true;
    try { return await load(cfg); }
    finally { FORCE_FRESH = false; }
  }

  /* 默认自选池：覆盖主流行业龙头，可在界面里随意替换 */
  const DEFAULT_CODES = [
    ['600519','000858','300750','002594','601899','600036','000001','601318','600030','300059'],
    ['002415','600276','601012','002371','603501','688981','300308','601138','002230','300124'],
    ['002049','601888','600887','000725','600900','601088','601166','600028','601857','600585'],
    ['000333','000651','002304','600690','601398','601288','601988','601939','600016','600000'],
    ['601601','601628','600309','603259','300760','688111','688036','002714','300274','601127']
  ].map(row => row.join(' ')).join('\n');

  /* 内置 Key：同花顺 · 扶摇（主源）、TickFlow（补涨跌停价 / 股本）、TdxQuant（桌面端补
   * 行业 / 五档，手机端没有 Python 桥用不了）。
   * 放在这里当默认值，是为了让装好的 APK「开箱就是同花顺优先」——
   * 原来必须先去设置里粘一遍 Key，手机上多半就顺手落回新浪了。
   * 优先级：localStorage 里存过的 > data/secrets.json > 这里的默认值。
   * 想换 Key 在「设置 → 数据源」里直接改，会写进 localStorage 覆盖这里。 */
  const SEED_KEYS = {
    fuyao:    { url: 'https://fuyao.aicubes.cn', key: 'sk-fuyao-NpQK8LpwtVemCWp9KIYKnaz-IE1WMMoI' },
    tickflow: { url: '', key: 'tk_ee883cfb6f2a45c39487d159d19adcc0' },
    tdx:      { url: '', key: 'TDX-67a6b07da17067356852e0db87e4369f' }
  };

  function getConfig() {
    const def = {
      /* 没有 type 就不出数据，绝不拿内置假数据顶上；
       * 但有 Key 的源会被 autoPickSource 自动接成「组合」 */
      type: '',
      limit: 6000,
      providers: {
        tickflow: { url: SEED_KEYS.tickflow.url, key: SEED_KEYS.tickflow.key },
        fuyao:    { url: SEED_KEYS.fuyao.url,    key: SEED_KEYS.fuyao.key },
        tdx:      { url: SEED_KEYS.tdx.url,      key: SEED_KEYS.tdx.key }
      },
      token: '',
      refreshToken: '',
      thsToken: '',
      host: 'ft.10jqka.com.cn',
      codes: DEFAULT_CODES,
      custom: { url: '', method: 'GET', headers: {}, path: '' }
    };
    try {
      const saved = JSON.parse(localStorage.getItem(LS_CFG) || 'null');
      /* 注意：判断「有没有存过配置」不能看 saved.type——type 为空字符串是 falsy，
       * 会把整份配置（连同 providers 里的 Key）一起丢掉 */
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        /* 老版本默认是内置演示数据，现在没有这个源了 → 退回「未配置」，
         * 让用户自己选一个真实源，而不是替他挑一个。顺手写回 localStorage */
        if (saved.type === 'demo') {
          saved.type = '';
          saved.limit = 6000;
          try { localStorage.setItem(LS_CFG, JSON.stringify(saved)); } catch (e) {}
        }
        return Object.assign(def, saved);
      }
    } catch (e) {}
    return def;
  }

  function saveConfig(cfg) {
    localStorage.setItem(LS_CFG, JSON.stringify(cfg));
  }

  const SOURCE_META = {
    multi:    { name: '组合 · 七家互补（主源 + 按代码补）', short: 'MIX' },
    sina:     { name: '新浪财经',   short: 'SINA' },
    tickflow: { name: 'TickFlow',   short: 'TF' },
    fuyao:    { name: '同花顺 · 扶摇', short: 'FY' },
    tdx:      { name: 'TdxQuant',   short: 'TDX' },
    tx:       { name: '腾讯行情',   short: 'TX' },
    em:     { name: '东方财富',     short: 'EM' },
    ths:    { name: '同花顺 iFinD', short: 'THS' },
    ts:     { name: 'Tushare',      short: 'TS' },
    custom: { name: '自定义接口',   short: 'API' }
  };

  global.AlphaData = {
    load: load,
    loadFresh: loadFresh,
    comboStat: comboStat,
    normalize: normalize,
    getConfig: getConfig,
    saveConfig: saveConfig,
    apiRoot: apiRoot,
    setProxy: function (v) { localStorage.setItem(LS_PROXY, v); },
    getProxy: function () { return localStorage.getItem(LS_PROXY) || 'http://127.0.0.1:5173'; },
    setNet: setNet,
    getNet: getNet,
    clearCache: clearCache,
    meta: SOURCE_META,

    /* 代码 → 名称：纯读本地缓存，同步返回（没有就是 {}）。
     * 界面拿它给「只有代码没有名字」的行情 / 旧历史记录兜底，
     * 不受「只有今天有效」的限制 —— 名称本身不会隔天就变。 */
    names: function () {
      const out = {};
      try {
        const c = JSON.parse(localStorage.getItem(LS_NAME) || 'null');
        if (c && c.map) Object.keys(c.map).forEach(k => {
          const nm = (c.map[k] || [])[0];
          if (nm && nm !== k) out[k] = nm;
        });
      } catch (e) { /* 缓存坏了就当没有 */ }
      return out;
    },

    /* 涨停 / 炸板 / 跌停池（连板梯队用，全市场口径，不依赖数据源） */
    ztPool: ztPool,
    ztHist: ztHist,

    /* 板块榜 / 板块成分股 / 涨跌幅榜（涨跌复盘页用）
     * boards / boardStocks 会自动挑源：行业走同花顺、概念走东财，失败退回新浪 */
    boards: boards,
    boardStocks: boardStocks,
    movers: sinaMovers,

    /* 消息面：东财新闻搜索 / 新浪 7x24 快讯（「为什么涨」用） */
    news: emNews,
    flash: flashNews,
    boardsOf: emBoards,

    /* 历史日 K（回测 / 因子分析用）
     * 每根：[日期, 开, 收, 高, 低, 成交量(手)]
     * 走本地服务 /api/kline，服务端按代码缓存到 data/kline/，当天有效
     */
    kline: kline,
    vol5: vol5,

    /* 扶摇专项能力（短线名单 / 日历 / 估值 / 指数 / 原始字段） */
    fuyao: {
      base: FUYAO_BASE,
      paths: FY_PATH,
      auction: fyAuction,
      dragon: fyDragon,
      calendar: fyCalendar,
      valuation: fyValuation,
      index: fyIndex,
      raw: fyRaw
    }
  };

})(window);
