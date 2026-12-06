
/* ================= utils ================= */
const $ = s => document.querySelector(s);
const clamp = (v,a,b) => Math.max(a, Math.min(b, v));
/* 写 localStorage 统一走这里：配额满 / 隐私模式禁写都会抛异常，
 * 直接调用会让调用方（存设置、存自选、存快照）在中途断掉。 */
function lsSet(k, v){
  try{ localStorage.setItem(k, v); return true; }
  catch(e){
    try{ toast('本地存储写入失败，可能是空间已满'); }catch(e2){}
    return false;
  }
}
/* ================= 字段定义 ================= */
const FIELDS = {
  chg:       {label:'涨跌幅',      unit:'%',  type:'num'},
  rs:        {label:'强于大盘',    unit:'%',  type:'num'},
  secPct:    {label:'行业排名',    unit:'%',  type:'num'},
  turnover:  {label:'换手率',      unit:'%',  type:'num'},
  volRatio:  {label:'量比',        unit:'',   type:'num'},
  mainInflow:{label:'主力净流入',  unit:'亿', type:'num'},
  ma20Dev:   {label:'20日乖离',    unit:'%',  type:'num'},
  rsi:       {label:'RSI(6)',      unit:'',   type:'num'},
  pe:        {label:'市盈率TTM',   unit:'',   type:'num'},
  floatCap:  {label:'流通市值',    unit:'亿', type:'num'},
  high20:    {label:'创20日新高',  unit:'',   type:'bool'},
  score:     {label:'综合评分',    unit:'',   type:'num'},
  /* 下面三个来自「最近 10 个交易日涨停池」，不是快照字段。
   * ztLast：距最近一次涨停几个交易日（0=今天涨停，1=昨天涨停且今天没封，99=10 天内没涨停） */
  ztLast:    {label:'距最近涨停',  unit:'日', type:'num'},
  ztDays:    {label:'近4日涨停',   unit:'次', type:'num'},
  ztBoard:   {label:'连板数',      unit:'板', type:'num'}
};
const FACTORS = [
  {k:'trend',     name:'趋势强度', color:'#4d8dff', desc:'均线乖离 · 涨幅 · 新高'},
  {k:'volume',    name:'量能放大', color:'#37c2c9', desc:'量比 · 成交活跃度'},
  {k:'capital',   name:'资金流向', color:'#d9a441', desc:'主力净流入规模'},
  {k:'value',     name:'估值安全', color:'#0fb87f', desc:'市盈率倒数映射'},
  {k:'sentiment', name:'市场情绪', color:'#9b7bff', desc:'换手 · RSI 位置'}
];

/* ================= 行情数据（由数据源异步加载） ================= */
let UNIVERSE = [];

/* ================= state ================= */
const state = {
  conds:[],
  logic:'AND',
  weights:{trend:30, volume:20, capital:25, value:15, sentiment:10},
  selected:null,
  sort:{key:'score', dir:-1},
  kw:'',
  results:[],
  estFields: new Set(),
  missFields: new Set(),   /* 整列都没有的字段（源不支持），区别于「估」 */
  loading: false,
  preOpen: false,          /* 盘前：只有昨收，没有涨跌幅 */
  stgMode: 'visual',       /* visual = 可视化条件 / expr = 策略表达式 */
  expr: '',
  sourceCfg: {type:''},
  loadedAt: null,
  tradeDate: '',
  latency: null,
  resMode: 'pool'          /* 固定分池：五个策略横向滑动（list 模式已移除，字段留着兼容老存档） */
};

/* ================= 评分参数 ================= */
const TUNE = {
  base: 50,
  trend: { ma: 2.6, chg: 1.4, chgOnly: 3.0, high20: 6 },
  volume: { base: 34, k: 38 },
  capital: { k: 3.1 },
  value: { base: 100, k: 0.85, miss: 40, peMax: 300 },
  senti: { base: 38, turn: 4.2, rsiEst: 0.2, rsi: 0.4, rsiMid: 50 },
  range: { min: 5, max: 99 }
};

/* 缺数据一律给中性分，不给满分；亏损股（PE<0）估值不给高分 */
function factorsOf(s){
  const est = s.est || {};
  const miss = {};
  const B = TUNE.base, T = TUNE.trend;

  const hasMa = !est.ma20Dev && s.ma20Dev !== null && s.ma20Dev !== undefined;
  const trend = hasMa
    ? B + s.ma20Dev * T.ma + s.chg * T.chg + (s.high20 ? T.high20 : 0)
    : B + s.chg * T.chgOnly + (s.high20 ? T.high20 : 0);

  const vr = Number(s.volRatio);
  const volume = (vr > 0 && !Number.isNaN(vr)) ? TUNE.volume.base + (vr - 1) * TUNE.volume.k : B;
  if (!(vr > 0)) miss.volume = true;

  const flow = Number(s.mainInflow);
  const hasFlow = !Number.isNaN(flow) && s.mainInflow !== null && s.mainInflow !== undefined && !est.mainInflow;
  const capital = hasFlow ? B + flow * TUNE.capital.k : B;
  if (!hasFlow) miss.capital = true;

  const pe = Number(s.pe);
  const hasPe = pe > 0 && pe < TUNE.value.peMax && !Number.isNaN(pe);
  const value = hasPe ? TUNE.value.base - pe * TUNE.value.k : TUNE.value.miss;
  if (!hasPe) miss.value = true;

  const rsi = Number(s.rsi);
  const rsiW = est.rsi ? TUNE.senti.rsiEst : TUNE.senti.rsi;
  const rsiV = Number.isNaN(rsi) ? TUNE.senti.rsiMid : rsi;
  const sentiment = TUNE.senti.base + s.turnover * TUNE.senti.turn
    + (rsiV - TUNE.senti.rsiMid) * rsiW;

  const lo = TUNE.range.min, hi = TUNE.range.max;
  return {
    trend: clamp(trend, lo, hi),
    volume: clamp(volume, lo, hi),
    capital: clamp(capital, lo, hi),
    value: clamp(value, lo, hi),
    sentiment: clamp(sentiment, lo, hi),
    miss: miss
  };
}
function computeScores(){
  const w = state.weights, sum = FACTORS.reduce((a,f)=>a+w[f.k],0) || 1;

  /* 先算两个「相对」指标 —— 策略里最有用的一类条件：
   *   rs      强于大盘：本只涨幅 − 全样本涨幅中位数
   *   secPct  行业排名：在同行业里按涨幅排，0=最弱 100=最强
   * 这两个不依赖额外接口，任何数据源都能算。
   */
  if(UNIVERSE.length){
    const chgs = UNIVERSE.map(s=>s.chg).filter(v=>typeof v === 'number' && !isNaN(v)).sort((a,b)=>a-b);
    const med = chgs.length ? chgs[Math.floor(chgs.length/2)] : 0;
    const bySec = new Map();
    UNIVERSE.forEach(s=>{
      const k = s.sector || '—';
      if(!bySec.has(k)) bySec.set(k, []);
      bySec.get(k).push(s);
    });
    bySec.forEach(arr=>{
      if(arr.length < 2){ arr.forEach(s=>{ s.secPct = 50; }); return; }
      const sorted = arr.slice().sort((a,b)=>a.chg-b.chg);
      sorted.forEach((s,i)=>{ s.secPct = Math.round(i/(sorted.length-1)*100); });
    });
    UNIVERSE.forEach(s=>{ s.rs = +(s.chg - med).toFixed(2); });
  }

  UNIVERSE.forEach(s=>{
    const f = factorsOf(s);
    s.miss = f.miss;              // 哪些因子缺数据，详情页要写清楚
    delete f.miss;
    s.factors = f;
    let v = 0;
    FACTORS.forEach(k=>{ v += s.factors[k.k] * w[k.k]; });
    s.score = Math.round(v/sum*10)/10;
    /* 每个因子的贡献分（= 因子分 × 权重占比），详情页做归因用 */
    s.contrib = {};
    FACTORS.forEach(k=>{ s.contrib[k.k] = +(s.factors[k.k] * w[k.k] / sum).toFixed(1); });
  });
}
/* ===== DSL:BEGIN ===== */
/* ================= 策略表达式引擎（DSL） ================= */
const STG_DSL = (function(){
  /* ---------- 字段白名单 ---------- */
  const EXTRA_FIELDS = {
    price:    { label:'现价',     unit:'元', type:'num' },
    open:     { label:'今开',     unit:'元', type:'num' },
    high:     { label:'最高',     unit:'元', type:'num' },
    low:      { label:'最低',     unit:'元', type:'num' },
    preClose: { label:'昨收',     unit:'元', type:'num' },
    amount:   { label:'成交额',   unit:'亿', type:'num' },
    volume:   { label:'成交量',   unit:'手', type:'num' },
    chg60:    { label:'60日涨幅', unit:'%',  type:'num' },
    /* 这三个来自「近 N 个交易日涨停池」，不是快照字段。
     * 没拉过的时候是 null → 条件恒不成立，不会把全市场当成「没涨停过」。 */
    ztDays:   { label:'近4日涨停', unit:'次', type:'num' },
    ztLast:   { label:'距最近涨停', unit:'日', type:'num' },
    ztBoard:  { label:'连板数',    unit:'板', type:'num' }
  };
  function fieldMeta(){
    const m = {};
    Object.keys(FIELDS || {}).forEach(k=>{ m[k] = FIELDS[k]; });
    Object.keys(EXTRA_FIELDS).forEach(k=>{ m[k] = EXTRA_FIELDS[k]; });
    return m;
  }

  /* ---------- 函数白名单 ----------
   * n:[最少,最多] 个参数；cross: 需要全市场横截面；field: 参数必须是字段名 */
  const FNS = {
    abs:     { n:[1,1], d:'绝对值',                          sig:'abs(x)' },
    min:     { n:[2,9], d:'取最小值',                        sig:'min(a, b, …)' },
    max:     { n:[2,9], d:'取最大值',                        sig:'max(a, b, …)' },
    round:   { n:[1,2], d:'四舍五入，第二个参数是小数位',      sig:'round(x[, n])' },
    sign:    { n:[1,1], d:'正负号：1 / 0 / -1',              sig:'sign(x)' },
    clamp:   { n:[3,3], d:'夹到 [lo, hi] 区间',              sig:'clamp(x, lo, hi)' },
    between: { n:[3,3], d:'落在区间内 → 1，否则 0',           sig:'between(x, lo, hi)' },
    if:      { n:[3,3], d:'条件成立取 A，否则取 B',           sig:'if(cond, A, B)' },
    pct:     { n:[1,1], d:'全市场分位 0~100（100 = 最强）',    sig:'pct(x)', cross:true },
    rank:    { n:[1,1], d:'全市场排名，1 = 最大',             sig:'rank(x)', cross:true },
    z:       { n:[1,1], d:'全市场标准分（标准差倍数）',        sig:'z(x)', cross:true },
    est:     { n:[1,1], d:'字段是估算值 → 1（数据源没给）',    sig:'est(field)', field:true },
    has:     { n:[1,1], d:'字段有数据 → 1',                   sig:'has(field)', field:true },
    ztIn:    { n:[1,1], d:'近 n 个交易日涨停次数（n ≤ 10）',    sig:'ztIn(n)', zt:true }
  };

  /* ---------- 词法 ---------- */
  const OPS = ['>=','<=','==','!=','&&','||','>','<','+','-','*','/','%','!','(',')',','];

  function lex(src){
    const out = [];
    let i = 0;
    while(i < src.length){
      const c = src[i];
      if(c === ' ' || c === '\t' || c === '\r' || c === '\n'){ i++; continue; }
      if((c >= '0' && c <= '9') || (c === '.' && /[0-9]/.test(src[i+1] || ''))){
        let j = i;
        while(j < src.length && /[0-9.]/.test(src[j])) j++;
        const raw = src.slice(i, j);
        if((raw.match(/\./g) || []).length > 1) return { ok:false, err:{ msg:'数字格式不对：' + raw, pos:i } };
        out.push({ t:'num', v:parseFloat(raw), pos:i });
        i = j; continue;
      }
      if(/[A-Za-z_\u4e00-\u9fa5]/.test(c)){
        let j = i;
        while(j < src.length && /[A-Za-z0-9_\u4e00-\u9fa5]/.test(src[j])) j++;
        const w = src.slice(i, j), lw = w.toLowerCase();
        if(lw === 'and')      out.push({ t:'op', v:'&&', pos:i });
        else if(lw === 'or')  out.push({ t:'op', v:'||', pos:i });
        else if(lw === 'not') out.push({ t:'op', v:'!',  pos:i });
        else if(lw === 'true')  out.push({ t:'num', v:1, pos:i });
        else if(lw === 'false') out.push({ t:'num', v:0, pos:i });
        else out.push({ t:'id', v:w, pos:i });
        i = j; continue;
      }
      let hit = null;
      for(let k = 0; k < OPS.length; k++){ if(src.startsWith(OPS[k], i)){ hit = OPS[k]; break; } }
      if(!hit) return { ok:false, err:{ msg:'不认识的字符「' + c + '」', pos:i } };
      out.push({ t:'op', v:hit, pos:i });
      i += hit.length;
    }
    out.push({ t:'eof', v:'', pos:src.length });
    return { ok:true, toks:out };
  }

  /* ---------- 语法（递归下降） ---------- */
  function parse(src){
    const L = lex(src || '');
    if(!L.ok) return L;
    const toks = L.toks;
    let p = 0, uid = 0;

    const isOp = v => toks[p].t === 'op' && toks[p].v === v;
    const next = () => toks[p++];
    const mk = o => { o.id = ++uid; return o; };
    function PErr(msg, pos){ const e = new Error(msg); e.pos = pos; throw e; }

    function parseOr(){
      let a = parseAnd();
      while(isOp('||')){ next(); a = mk({ t:'bin', op:'||', a, b:parseAnd() }); }
      return a;
    }
    function parseAnd(){
      let a = parseCmp();
      while(isOp('&&')){ next(); a = mk({ t:'bin', op:'&&', a, b:parseCmp() }); }
      return a;
    }
    function parseCmp(){
      let a = parseAdd();
      while(toks[p].t === 'op' && ['>','<','>=','<=','==','!='].indexOf(toks[p].v) >= 0){
        const op = next().v;
        a = mk({ t:'bin', op, a, b:parseAdd() });
      }
      return a;
    }
    function parseAdd(){
      let a = parseMul();
      while(isOp('+') || isOp('-')){
        const op = next().v;
        a = mk({ t:'bin', op, a, b:parseMul() });
      }
      return a;
    }
    function parseMul(){
      let a = parseUnary();
      while(isOp('*') || isOp('/') || isOp('%')){
        const op = next().v;
        a = mk({ t:'bin', op, a, b:parseUnary() });
      }
      return a;
    }
    function parseUnary(){
      if(isOp('-')){ next(); return mk({ t:'un', op:'-', a:parseUnary() }); }
      if(isOp('+')){ next(); return parseUnary(); }
      if(isOp('!')){ next(); return mk({ t:'un', op:'!', a:parseUnary() }); }
      return parsePrimary();
    }
    function parsePrimary(){
      const t = toks[p];
      if(t.t === 'num'){ next(); return mk({ t:'num', v:t.v }); }
      if(t.t === 'id'){
        next();
        if(isOp('(')){
          next();
          const args = [];
          if(!isOp(')')){
            args.push(parseOr());
            while(isOp(',')){ next(); args.push(parseOr()); }
          }
          if(!isOp(')')) PErr('函数 ' + t.v + '() 少一个右括号', toks[p].pos);
          next();
          return mk({ t:'call', fn:t.v, args, pos:t.pos });
        }
        return mk({ t:'field', k:t.v, pos:t.pos });
      }
      if(isOp('(')){
        next();
        const e = parseOr();
        if(!isOp(')')) PErr('少一个右括号', toks[p].pos);
        next();
        return e;
      }
      if(t.t === 'eof') PErr('表达式没写完', t.pos);
      PErr('这里不该出现「' + t.v + '」', t.pos);
    }

    try{
      if(toks.length <= 1) return { ok:true, ast:null, fields:[], fns:[], cross:false };
      const ast = parseOr();
      if(toks[p].t !== 'eof') PErr('多余的「' + toks[p].v + '」', toks[p].pos);
      const v = validate(ast);
      if(!v.ok) return v;
      return { ok:true, ast, fields:v.fields, fns:v.fns, cross:v.cross };
    }catch(e){
      return { ok:false, err:{ msg:e.message, pos:(e.pos || 0) } };
    }
  }

  /* ---------- 校验：未知字段 / 参数个数 / 嵌套横截面 ---------- */
  /* 编辑距离：只用来在报错时给一个「你是不是想写 X」的提示 */
  function dist(a, b){
    const m = a.length, n = b.length;
    if(!m) return n;
    if(!n) return m;
    let prev = [];
    for(let j = 0; j <= n; j++) prev[j] = j;
    for(let i = 1; i <= m; i++){
      const cur = [i];
      for(let j = 1; j <= n; j++){
        cur[j] = Math.min(prev[j] + 1, cur[j-1] + 1, prev[j-1] + (a[i-1] === b[j-1] ? 0 : 1));
      }
      prev = cur;
    }
    return prev[n];
  }
  function suggest(k, list){
    const kl = String(k).toLowerCase();
    let best = null, bestD = 1e9;
    list.forEach(x=>{
      const d = dist(kl, String(x).toLowerCase());
      if(d < bestD){ bestD = d; best = x; }
    });
    /* 差太多就别乱猜，免得提示得更糊涂 */
    return (best && bestD <= Math.max(2, Math.floor(kl.length / 3))) ? '，你是不是想写 ' + best + '？' : '';
  }

  function validate(root){
    const meta = fieldMeta();
    const fields = [], fns = [];
    let cross = false, bad = null;

    function walk(n, inCross){
      if(bad || !n) return;
      if(n.t === 'field'){
        if(!meta[n.k]){
          bad = { msg:'未知字段「' + n.k + '」' + suggest(n.k, Object.keys(meta)), pos:n.pos };
          return;
        }
        if(fields.indexOf(n.k) < 0) fields.push(n.k);
        return;
      }
      if(n.t === 'call'){
        const f = FNS[n.fn];
        if(!f){
          bad = { msg:'未知函数「' + n.fn + '()」' + suggest(n.fn, Object.keys(FNS)), pos:n.pos };
          return;
        }
        if(fns.indexOf(n.fn) < 0) fns.push(n.fn);
        if(n.args.length < f.n[0] || n.args.length > f.n[1]){
          bad = { msg:n.fn + '() 需要 ' + (f.n[0] === f.n[1] ? f.n[0] : f.n[0] + '~' + f.n[1])
                  + ' 个参数，你写了 ' + n.args.length + ' 个', pos:n.pos };
          return;
        }
        if(f.field){
          if(!n.args[0] || n.args[0].t !== 'field'){
            bad = { msg:n.fn + '() 的参数必须是字段名，例如 ' + n.fn + '(ma20Dev)', pos:n.pos };
            return;
          }
          walk(n.args[0], inCross);
          return;
        }
        if(f.cross){
          if(inCross){ bad = { msg:'pct / rank / z 不能嵌套使用', pos:n.pos }; return; }
          cross = true;
          n.args.forEach(a=>walk(a, true));
          return;
        }
        n.args.forEach(a=>walk(a, inCross));
        return;
      }
      if(n.t === 'bin'){ walk(n.a, inCross); walk(n.b, inCross); return; }
      if(n.t === 'un'){ walk(n.a, inCross); return; }
    }

    walk(root, false);
    return bad ? { ok:false, err:bad } : { ok:true, fields, fns, cross };
  }

  /* ---------- 求值 ---------- */
  function fv(s, k){
    const v = s[k];
    if(v === undefined || v === null || v === '') return null;
    const n = Number(v);
    return Number.isNaN(n) ? null : n;
  }
  function truthy(v){ return v !== null && v !== undefined && v !== 0 && v !== false; }

  function crossArr(node, ctx){
    if(!ctx || !ctx.universe) return null;
    if(ctx.cache.has(node.id)) return ctx.cache.get(node.id);
    if(ctx.busy.has(node.id)) return null;          /* 防递归 */
    ctx.busy.add(node.id);
    const arr = [], list = ctx.universe;
    for(let i = 0; i < list.length; i++){
      const v = evalNode(node, list[i], ctx);
      if(typeof v === 'number' && !Number.isNaN(v)) arr.push(v);
    }
    ctx.busy.delete(node.id);
    arr.sort((a, b)=>a - b);
    ctx.cache.set(node.id, arr);
    return arr;
  }

  function evalBin(n, s, ctx){
    const op = n.op;
    if(op === '&&') return (truthy(evalNode(n.a, s, ctx)) && truthy(evalNode(n.b, s, ctx))) ? 1 : 0;
    if(op === '||') return (truthy(evalNode(n.a, s, ctx)) || truthy(evalNode(n.b, s, ctx))) ? 1 : 0;

    const a = evalNode(n.a, s, ctx), b = evalNode(n.b, s, ctx);
    if(op === '+' ) return (a === null || b === null) ? null : a + b;
    if(op === '-' ) return (a === null || b === null) ? null : a - b;
    if(op === '*' ) return (a === null || b === null) ? null : a * b;
    if(op === '/' ) return (a === null || b === null || b === 0) ? null : a / b;
    if(op === '%' ) return (a === null || b === null || b === 0) ? null : a % b;

    /* 比较：任一边缺数据一律判「不成立」，不让 null 变成 0 混进来 */
    if(a === null || b === null) return 0;
    if(op === '>' ) return a >  b ? 1 : 0;
    if(op === '<' ) return a <  b ? 1 : 0;
    if(op === '>=') return a >= b ? 1 : 0;
    if(op === '<=') return a <= b ? 1 : 0;
    if(op === '==') return a === b ? 1 : 0;
    if(op === '!=') return a !== b ? 1 : 0;
    return null;
  }

  function evalCall(n, s, ctx){
    const fn = n.fn;
    if(fn === 'est') return (s.est && s.est[n.args[0].k]) ? 1 : 0;
    if(fn === 'has') return fv(s, n.args[0].k) === null ? 0 : 1;

    /* 近 n 个交易日涨停次数。s.ztHit 是「涨停发生在第几个交易日」的数组，
     * 0 = 最新那个交易日。没拉过历史 → 返回 null，让条件不成立，
     * 而不是当成「0 次」把整张表筛空还显示得理直气壮。 */
    if(fn === 'ztIn'){
      const n0 = evalNode(n.args[0], s, ctx);
      if(n0 === null || n0 < 1) return null;
      if(!s.ztHit) return null;
      let c = 0;
      for(let i = 0; i < s.ztHit.length; i++){ if(s.ztHit[i] < n0) c++; }
      return c;
    }

    if(fn === 'pct' || fn === 'rank' || fn === 'z'){
      const v = evalNode(n.args[0], s, ctx);
      if(v === null) return null;
      const arr = crossArr(n.args[0], ctx);
      if(!arr || !arr.length) return null;
      if(fn === 'pct'){
        let lo = 0, hi = arr.length;
        while(lo < hi){ const m = (lo + hi) >> 1; if(arr[m] <= v) lo = m + 1; else hi = m; }
        return +(lo / arr.length * 100).toFixed(1);
      }
      if(fn === 'rank'){
        /* 排名 = 比我大的有几个 + 1。并列时同名次（并列都算最靠前的名次） */
        let lo = 0, hi = arr.length;
        while(lo < hi){ const m = (lo + hi) >> 1; if(arr[m] <= v) lo = m + 1; else hi = m; }
        return arr.length - lo + 1;
      }
      let sum = 0;
      for(let i = 0; i < arr.length; i++) sum += arr[i];
      const mean = sum / arr.length;
      let ss = 0;
      for(let i = 0; i < arr.length; i++) ss += (arr[i] - mean) * (arr[i] - mean);
      const sd = Math.sqrt(ss / arr.length) || 1;
      return +((v - mean) / sd).toFixed(2);
    }

    const args = n.args.map(a=>evalNode(a, s, ctx));
    switch(fn){
      case 'abs':   return args[0] === null ? null : Math.abs(args[0]);
      case 'min':   return args.some(x=>x === null) ? null : Math.min.apply(null, args);
      case 'max':   return args.some(x=>x === null) ? null : Math.max.apply(null, args);
      case 'round': return args[0] === null ? null
                    : (args.length > 1 ? +args[0].toFixed(Math.max(0, Math.min(6, args[1]))) : Math.round(args[0]));
      case 'sign':  return args[0] === null ? null : Math.sign(args[0]);
      case 'clamp': return args[0] === null ? null : Math.max(args[1], Math.min(args[2], args[0]));
      case 'between':
        return (args[0] !== null && args[1] !== null && args[2] !== null
                && args[0] >= args[1] && args[0] <= args[2]) ? 1 : 0;
      case 'if':    return truthy(args[0]) ? args[1] : args[2];
    }
    return null;
  }

  function evalNode(n, s, ctx){
    if(!n) return 1;
    if(n.t === 'num')   return n.v;
    if(n.t === 'field') return fv(s, n.k);
    if(n.t === 'bin')   return evalBin(n, s, ctx);
    if(n.t === 'call')  return evalCall(n, s, ctx);
    if(n.t === 'un'){
      const a = evalNode(n.a, s, ctx);
      if(n.op === '!') return truthy(a) ? 0 : 1;
      return a === null ? null : -a;
    }
    return null;
  }

  function evalAst(ast, s, ctx){ return truthy(evalNode(ast, s, ctx)); }

  /* ---------- 反解成人话 ---------- */
  function explain(n){
    const meta = fieldMeta();
    const fl = k => (meta[k] && meta[k].label) || k;
    const opTxt = { '>':'>', '<':'<', '>=':'≥', '<=':'≤', '==':'=', '!=':'≠', '&&':' 且 ', '||':' 或 ' };
    if(!n) return '全部标的';
    if(n.t === 'num')   return String(n.v);
    if(n.t === 'field') return fl(n.k);
    if(n.t === 'un')    return (n.op === '!' ? '非(' : '-') + explain(n.a) + (n.op === '!' ? ')' : '');
    if(n.t === 'bin'){
      if(n.op === '&&' || n.op === '||') return '(' + explain(n.a) + opTxt[n.op] + explain(n.b) + ')';
      return explain(n.a) + ' ' + (opTxt[n.op] || n.op) + ' ' + explain(n.b);
    }
    if(n.t === 'call'){
      /* 这两个函数名直接念出来没人看得懂，翻成人话 */
      if(n.fn === 'ztIn' && n.args[0] && n.args[0].t === 'num') return '近' + n.args[0].v + '日涨停次数';
      if(n.fn === 'pct')  return '全市场分位(' + explain(n.args[0]) + ')';
      if(n.fn === 'rank') return '全市场排名(' + explain(n.args[0]) + ')';
      return n.fn + '(' + n.args.map(explain).join(', ') + ')';
    }
    return '?';
  }

  /* ---------- 可视化条件 ⇄ 表达式 ---------- */
  function fromConds(conds, logic){
    if(!conds || !conds.length) return '';
    const one = c => c.f + ' ' + (c.op || '>') + ' ' + (c.f === 'high20' ? (Number(c.v) ? 1 : 0) : c.v);
    const parts = conds.map(one);
    if(parts.length === 1) return parts[0];
    return parts.join(logic === 'OR' ? ' || ' : ' && ');
  }
  function toConds(ast){
    if(!ast) return { ok:true, conds:[], logic:'AND' };
    const CMP = { '>':'>', '<':'<', '>=':'>=', '<=':'<=' };
    let logic = null;
    const out = [];
    function walk(n){
      if(n && n.t === 'bin' && (n.op === '&&' || n.op === '||')){
        const l = n.op === '&&' ? 'AND' : 'OR';
        if(logic && logic !== l) return false;
        logic = l;
        return walk(n.a) && walk(n.b);
      }
      if(n && n.t === 'bin' && CMP[n.op] && n.a.t === 'field' && n.b.t === 'num'){
        out.push({ f:n.a.k, op:CMP[n.op], v:n.b.v });
        return true;
      }
      return false;
    }
    return walk(ast) ? { ok:true, conds:out, logic:logic || 'AND' } : { ok:false };
  }

  /* ---------- 位置 → 行/列 ---------- */
  function lineCol(src, pos){
    const head = String(src || '').slice(0, pos);
    const lines = head.split('\n');
    return { line: lines.length, col: lines[lines.length - 1].length + 1 };
  }

  return {
    parse, validate, evalNode, evalAst, explain,
    fromConds, toConds, lineCol,
    fields: fieldMeta, fns: FNS
  };
})();
/* ===== DSL:END ===== */

function testCond(s, c){
  const raw = s[c.f];
  /* 缺数据不参与比较：老版本 Number(null)=0，会让「PE<20」把没市盈率的票也放进来 */
  if(raw === null || raw === undefined || raw === '') return false;
  const a = c.f==='high20' ? (raw?1:0) : Number(raw);
  const b = c.f==='high20' ? (c.v?1:0) : Number(c.v);
  if(Number.isNaN(a) || Number.isNaN(b)) return false;
  switch(c.op){
    case '>':  return a > b;
    case '<':  return a < b;
    case '>=': return a >= b;
    case '<=': return a <= b;
    default:   return a === b;
  }
}
function matches(s){
  if(state.stgMode === 'expr'){
    if(!STG_EXPR || !STG_EXPR.ok) return false;   /* 表达式有错 → 一只都不给，别假装通过 */
    if(!STG_EXPR.ast) return true;                /* 空表达式 = 不筛 */
    return STG_DSL.evalAst(STG_EXPR.ast, s, dslCtx());
  }
  if(!state.conds.length) return true;
  return state.logic==='AND'
    ? state.conds.every(c=>testCond(s,c))
    : state.conds.some(c=>testCond(s,c));
}
function gradeOf(score){
  if(score>=85) return {cls:'score-s', txt:'S'};
  if(score>=75) return {cls:'score-a', txt:'A'};
  if(score>=65) return {cls:'score-b', txt:'B'};
  return {cls:'score-c', txt:'C'};
}

/* ================= 图表 ================= */
/* 走势图一律用真实日 K（走 /api/kline，腾讯前复权，服务端按天缓存）。
 * 以前这里是用代码哈希现编一条曲线，看着像行情其实是假的，已经删掉。
 * 拿不到就画一条虚线占位，绝不编数字。 */
const KC = { map: new Map(), tried: new Set() };
function kOf(code){ return KC.map.get(code) || null; }

async function ensureK(codes, done){
  const need = (codes || []).filter(c=>c && !KC.map.has(c) && !KC.tried.has(c));
  if(!need.length) return;
  need.forEach(c=>KC.tried.add(c));
  try{
    const d = await AlphaData.kline(need, 90);
    Object.keys(d || {}).forEach(c=>{
      const bars = d[c];
      if(Array.isArray(bars) && bars.length >= 5) KC.map.set(c, bars);
    });
  }catch(e){ /* 拿不到就保持占位 */ }
  if(done) done();
}

function sparkSVG(s){
  const W=76, H=24, pad=2;
  const bars = kOf(s.code);
  if(!bars || bars.length < 5){
    return '<svg width="'+W+'" height="'+H+'" viewBox="0 0 '+W+' '+H+'">'
      + '<line x1="'+pad+'" y1="'+(H/2)+'" x2="'+(W-pad)+'" y2="'+(H/2)+'"'
      + ' stroke="'+cssv('--grid','rgba(255,255,255,.13)')+'" stroke-width="1" stroke-dasharray="3 3"/></svg>';
  }
  const pts = bars.slice(-30).map(b=>b[2]);
  const min = Math.min(...pts), max = Math.max(...pts), rng = (max-min)||1;
  const d = pts.map((v,i)=>{
    const x = pad + i*(W-pad*2)/(pts.length-1);
    const y = pad + (1-(v-min)/rng)*(H-pad*2);
    return x.toFixed(1)+','+y.toFixed(1);
  }).join(' ');
  const col = pts[pts.length-1] >= pts[0] ? upColor() : downColor();
  const id = 'sp'+s.code;
  return '<svg width="'+W+'" height="'+H+'" viewBox="0 0 '+W+' '+H+'">'
    + '<defs><linearGradient id="'+id+'" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0%" stop-color="'+col+'" stop-opacity=".26"/>'
    + '<stop offset="100%" stop-color="'+col+'" stop-opacity="0"/>'
    + '</linearGradient></defs>'
    + '<polygon points="'+pad+','+(H-pad)+' '+d+' '+(W-pad)+','+(H-pad)+'" fill="url(#'+id+')"/>'
    + '<polyline points="'+d+'" fill="none" stroke="'+col+'" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/>'
    + '</svg>';
}
function klineSVG(s, W0, H0){
  const W = W0 || 320, H = H0 || 132;
  const pl = 2, pr = W > 200 ? 46 : 34, pt = 8, pb = 18;
  const bars = kOf(s.code);
  if(!bars || bars.length < 10){
    return '<div class="kline-ph" style="height:'+H+'px">正在取真实日 K…</div>';
  }
  const use = bars.slice(-44);
  const n = use.length;
  const cs = use.map(b=>({o:b[1], c:b[2], h:b[3], l:b[4]}));
  const max = Math.max(...cs.map(c=>c.h));
  const min = Math.min(...cs.map(c=>c.l));
  const pw = W-pl-pr, ph = H-pt-pb;
  const Y = v => pt + (max-v)/((max-min)||1)*ph;
  const bw = pw/n;
  let out = '';

  for(let i=0;i<=2;i++){
    const v = min + (max-min)*i/2;
    const y = Y(v);
    out += '<line x1="'+pl+'" y1="'+y.toFixed(1)+'" x2="'+(pl+pw)+'" y2="'+y.toFixed(1)+'" stroke="'+cssv('--grid','rgba(255,255,255,.06)')+'" stroke-dasharray="2 4"/>';
    out += '<text x="'+(W-3)+'" y="'+(y+3).toFixed(1)+'" fill="'+cssv('--axis','#5b6880')+'" font-size="9.5" text-anchor="end" font-family="monospace">'+v.toFixed(2)+'</text>';
  }

  cs.forEach((c,i)=>{
    const x = pl + i*bw + bw/2;
    const up = c.c >= c.o;
    const col = up ? upColor() : downColor();
    const yO = Y(c.o), yC = Y(c.c);
    out += '<line x1="'+x.toFixed(1)+'" y1="'+Y(c.h).toFixed(1)+'" x2="'+x.toFixed(1)+'" y2="'+Y(c.l).toFixed(1)+'" stroke="'+col+'" stroke-width="1"/>';
    out += '<rect x="'+(x-bw*0.32).toFixed(1)+'" y="'+Math.min(yO,yC).toFixed(1)+'" width="'+(bw*0.64).toFixed(1)+'" height="'+Math.max(1,Math.abs(yC-yO)).toFixed(1)+'" fill="'+col+'"/>';
  });

  let ma = '';
  for(let i=4;i<n;i++){
    const avg = (cs[i].c+cs[i-1].c+cs[i-2].c+cs[i-3].c+cs[i-4].c)/5;
    const x = pl + i*bw + bw/2, y = Y(avg);
    ma += (i===4 ? 'M' : 'L') + x.toFixed(1) + ' ' + y.toFixed(1) + ' ';
  }
  out += '<path d="'+ma+'" fill="none" stroke="#d9a441" stroke-width="1.1" stroke-opacity=".85" stroke-linejoin="round"/>';

  const yl = Y(s.price);
  out += '<line x1="'+pl+'" y1="'+yl.toFixed(1)+'" x2="'+(pl+pw)+'" y2="'+yl.toFixed(1)+'" stroke="'+(s.chg>=0?upColor():downColor())+'" stroke-width=".8" stroke-dasharray="3 3" stroke-opacity=".6"/>';
  out += '<rect x="'+(pl+pw+1)+'" y="'+(yl-7).toFixed(1)+'" width="42" height="14" rx="3" fill="'+(s.chg>=0?upColor():downColor())+'"/>';
  out += '<text x="'+(pl+pw+22)+'" y="'+(yl+3.5).toFixed(1)+'" fill="#fff" font-size="10" text-anchor="middle" font-family="monospace">'+s.price.toFixed(2)+'</text>';

  return '<svg class="kline" viewBox="0 0 '+W+' '+H+'">'+out+'</svg>';
}
function ringSVG(score){
  const r = 44, c = 2*Math.PI*r;
  const off = c*(1-score/100);
  return '<svg viewBox="0 0 110 110" class="ring">'
    + '<defs><linearGradient id="rg" x1="0" y1="0" x2="1" y2="1">'
    + '<stop offset="0%" stop-color="#5b93ff"/><stop offset="55%" stop-color="#9b7bff"/><stop offset="100%" stop-color="#d9a441"/>'
    + '</linearGradient></defs>'
    + '<circle cx="55" cy="55" r="'+r+'" fill="none" stroke="'+cssv('--grid','rgba(255,255,255,.06)')+'" stroke-width="8"/>'
    + '<circle cx="55" cy="55" r="'+r+'" fill="none" stroke="url(#rg)" stroke-width="8" stroke-linecap="round"'
    + ' stroke-dasharray="'+c.toFixed(1)+'" stroke-dashoffset="'+off.toFixed(1)+'" transform="rotate(-90 55 55)"'
    + ' style="transition:stroke-dashoffset .6s cubic-bezier(.4,0,.2,1)"/>'
    + '<text x="55" y="58" class="ring-txt">'+score.toFixed(0)+'</text>'
    + '<text x="55" y="72" class="ring-sub">SCORE</text>'
    + '</svg>';
}

/* ================= 渲染 ================= */
function fmtVal(f, v){
  const d = FIELDS[f];
  if(d && d.type==='bool') return v ? '是' : '否';
  const num = Number(v);
  const s = Number.isInteger(num) ? String(num) : num.toFixed(2);
  return s + (d ? d.unit : '');
}
function signed(v, digits){
  const n = Number(v);
  return (n>0?'+':'') + n.toFixed(digits===undefined?2:digits);
}

/* 这个字段这只票有没有真值。est 标记为真 = 数据源没给、我们也没算出来，
 * 界面一律显示「—」，不显示补位的常数。 */
function hasVR(s){ return !!(s && !(s.est && s.est.volRatio)); }
function hasFlow(s){ return !!(s && !(s.est && s.est.mainInflow)); }

/* 条件去重：字段 + 运算符 + 值完全一样的两条，留一条就够 */
function dedupeConds(list){
  const seen = new Set(), out = [];
  (list || []).forEach(c=>{
    if(!c || !c.f) return;
    const k = c.f + '|' + c.op + '|' + c.v;
    if(seen.has(k)) return;
    seen.add(k);
    out.push(c);
  });
  return out;
}

function renderConds(){
  if(typeof cfSync === 'function') cfSync();
  const box = $('#condList');
  if(!state.conds.length){
    box.innerHTML = '<div class="hint">暂无筛选条件，当前展示全市场样本。点击下方按钮把你的一条经验变成规则。</div>';
    return;
  }
  box.innerHTML = state.conds.map((c,i)=>{
    const d = FIELDS[c.f];
    const fieldOpts = Object.keys(FIELDS).map(k=>{
      const tag = state.missFields.has(k) ? ' (源不支持)'
                : state.estFields.has(k) ? ' (估)' : '';
      return '<option value="'+k+'"'+(k===c.f?' selected':'')+'>'+FIELDS[k].label+tag+'</option>';
    }).join('');
    const opOpts = (d && d.type==='bool')
      ? ['='].map(o=>'<option value="'+o+'">等于</option>').join('')
      : [['>','大于'],['<','小于'],['>=','≥'],['<=','≤'],['=','等于']].map(o=>
          '<option value="'+o[0]+'"'+(o[0]===c.op?' selected':'')+'>'+o[1]+'</option>').join('');
    const valInput = (d && d.type==='bool')
      ? '<select class="sel cond-val"><option value="1"'+(c.v?' selected':'')+'>是</option><option value="0"'+(c.v?'':' selected')+'>否</option></select>'
      : '<input class="inp cond-val num" type="number" step="0.1" value="'+c.v+'">';
    const miss = state.missFields.has(c.f);
    const missTip = miss
      ? '当前数据源不提供「'+((d && d.label) || c.f)+'」，这条条件会把所有标的筛掉'
      : '';
    return '<div class="cond'+(miss?' unsupported':'')+'" data-i="'+i+'"'+(miss?' title="'+missTip+'"':'')+'>'
      + '<select class="sel cond-field">'+fieldOpts+'</select>'
      + '<select class="sel cond-op">'+opOpts+'</select>'
      + valInput
      + '<button class="del" title="删除">×</button></div>';
  }).join('');
}

/* ================= 策略模式：可视化 ⇄ 表达式 ================= */
let STG_EXPR = { ok:true, ast:null, fields:[], cross:false };
let DSL_CTX = null;

/* pct/rank/z 要拿全市场做分母。行情换一批，缓存整体作废。 */
function dslCtx(){
  if(!DSL_CTX || DSL_CTX.universe !== UNIVERSE){
    DSL_CTX = { universe: UNIVERSE, cache: new Map(), busy: new Set() };
  }
  return DSL_CTX;
}

/* 策略池里的策略可能是表达式写的，也可能是可视化条件。统一在这里判。 */
function poolMatcher(p){
  if(p && p.mode === 'expr' && p.expr){
    const r = STG_DSL.parse(p.expr);
    if(!r.ok || !r.ast) return function(){ return false; };
    return function(s){ return STG_DSL.evalAst(r.ast, s, dslCtx()); };
  }
  const conds = (p && p.conds) || [], logic = (p && p.logic) || 'AND';
  return function(s){ return evalConds(s, conds, logic); };
}

function renderGutter(){
  const ta = $('#exInput'), g = $('#exGutter');
  if(!ta || !g) return;
  const n = (ta.value.match(/\n/g) || []).length + 1;
  let out = '';
  for(let i = 1; i <= n; i++) out += i + (i < n ? '\n' : '');
  g.textContent = out;
  /* 行数多了就长高，最多 8 行左右；行号槽跟着走 */
  ta.style.height = 'auto';
  ta.style.height = Math.min(210, Math.max(66, ta.scrollHeight)) + 'px';
}

/* ================= 涨停历史（近 N 日涨停） ================= */
let ZT_HIST = null;        /* { dates, hits, boards } */
let ZT_HIST_BUSY = false;

function ztFieldsUsed(){
  if(state.stgMode === 'expr'){
    if(!STG_EXPR || !STG_EXPR.ok) return false;
    const F = ['ztDays', 'ztLast', 'ztBoard'];
    if((STG_EXPR.fields || []).some(k=>F.indexOf(k) >= 0)) return true;
    return (STG_EXPR.fns || []).indexOf('ztIn') >= 0;
  }
  return (state.conds || []).some(c=>['ztDays', 'ztLast', 'ztBoard'].indexOf(c.f) >= 0);
}

function applyZtHist(h){
  ZT_HIST = h;
  const hits = h.hits || {}, boards = h.boards || {};
  UNIVERSE.forEach(s=>{
    const arr = hits[s.code];
    s.ztHit   = arr || [];
    /* ztDays 固定看最近 4 个交易日：写 ztDays >= 1 就是「4 天内涨停过」 */
    s.ztDays  = arr ? arr.filter(i=>i < 4).length : 0;
    s.ztLast  = arr ? Math.min.apply(null, arr) : 99;
    s.ztBoard = boards[s.code] || 0;
  });
}

async function ensureZtHist(){
  if(ZT_HIST_BUSY || !UNIVERSE.length) return;
  if(ZT_HIST && ZT_HIST.ok) return;
  if(!state.sourceCfg || !state.sourceCfg.type) return;   /* 没配数据源就不拉 */
  ZT_HIST_BUSY = true;
  try{
    const h = await AlphaData.ztHist(10, state.tradeDate || '');
    if(h && h.ok){
      applyZtHist(h);
      refresh();
    }
  }catch(e){
    console.warn('[alpha] 涨停历史拉取失败', e);
  }finally{
    ZT_HIST_BUSY = false;
    renderExprStatus();
  }
}

/* 换了数据源 / 换了交易日 → 之前的涨停轨迹作废 */
function resetZtHist(){ ZT_HIST = null; }

/* 顶部一行：当前策略到底在筛什么，人话版 */
function renderStgNow(){
  const el = $('#stgNow');
  if(!el) return;
  if(state.resMode === 'pool'){
    /* 分池视图不摆说明文字：每个池子的列头就写着策略号，重复一遍反而占地方。
     * 整块藏掉（而不是留空字符串），免得顶栏留一条空白。 */
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  let txt;
  if(state.stgMode === 'expr'){
    if(!STG_EXPR.ok) txt = '表达式有语法错误，暂时不筛';
    else if(!STG_EXPR.ast) txt = '空表达式 · 不筛选';
    else txt = STG_DSL.explain(STG_EXPR.ast);
  }else{
    if(!state.conds.length) txt = '无条件 · 展示全部样本';
    else txt = state.conds.map(c=>{
      const d = FIELDS[c.f];
      /* 这里拼的是纯文本，最后统一过 esc()，别再手动写 &gt; 会双重转义 */
      const op = { '>':'>', '<':'<', '>=':'≥', '<=':'≤', '=':'=' }[c.op] || c.op;
      return (d ? d.label : c.f) + ' ' + op + ' ' + fmtVal(c.f, c.v);
    }).join(state.logic === 'OR' ? ' 或 ' : ' 且 ');
  }
  el.innerHTML = '<b>当前策略</b> ' + esc(txt) + '<i class="stg-hint">右键任意一行 → 加入自选</i>';
}

function renderExprStatus(){
  const el = $('#exStatus'), ed = document.querySelector('.ex-editor');
  if(!el) return;
  const src = state.expr || '';
  if(!STG_EXPR.ok){
    const lc = STG_DSL.lineCol(src, STG_EXPR.err.pos);
    el.className = 'ex-status bad';
    el.innerHTML = '<i class="dot"></i>第 ' + lc.line + ' 行第 ' + lc.col + ' 列：' + esc(STG_EXPR.err.msg);
    if(ed) ed.classList.add('bad');
    return;
  }
  if(ed) ed.classList.remove('bad');
  if(!STG_EXPR.ast){
    el.className = 'ex-status';
    el.innerHTML = '<i class="dot"></i>表达式为空 —— 不筛选，展示全部样本';
    return;
  }
  const fields = STG_EXPR.fields || [];
  /* 用到涨停历史但还没拉回来：先说清楚在等什么，别让人对着「命中 0 只」发呆 */
  const ztUsed = fields.some(k=>['ztDays', 'ztLast', 'ztBoard'].indexOf(k) >= 0)
              || (STG_EXPR.fns || []).indexOf('ztIn') >= 0;
  if(ztUsed && !(ZT_HIST && ZT_HIST.ok)){
    el.className = 'ex-status wait';
    el.innerHTML = '<i class="dot"></i>' + (ZT_HIST_BUSY
      ? '正在回查最近 10 个交易日的涨停池…'
      : '这条要用涨停历史，还没拉到数据');
    return;
  }
  const miss = fields.filter(k=>state.missFields.has(k));
  const est  = fields.filter(k=>state.estFields.has(k) && miss.indexOf(k) < 0);
  el.className = 'ex-status ok';
  el.innerHTML = '<i class="dot"></i>语法正确 · 命中 <em>' + (state.matched || []).length + '</em> / '
    + UNIVERSE.length + ' 只'
    + (fields.length ? ' · 用到 ' + fields.map(k=>'<span class="ex-chip">'+k+'</span>').join('') : '')
    + (miss.length ? ' <span class="ex-chip warn">' + miss.join('、') + ' 当前源不支持</span>' : '')
    + (est.length ? ' <span class="ex-chip">' + est.join('、') + ' 为估算值</span>' : '');
}

/* 编译并生效。表达式一改，横截面缓存必须重算。 */
function applyExpr(src, doRefresh){
  state.expr = String(src == null ? '' : src);
  /* 回写输入框：从速查面板套用、从可视化生成、程序里调用都要让框里和实际
   * 生效的表达式一致，不然框里写着 A、筛的却是 B */
  const ta = $('#exInput');
  if(ta && ta.value !== state.expr) ta.value = state.expr;
  STG_EXPR = STG_DSL.parse(state.expr);
  DSL_CTX = null;
  renderGutter();
  renderStgNow();
  if(doRefresh !== false) refresh();
  renderExprStatus();
}

function setStgMode(m){
  /* 表达式编辑器已经从界面上撤掉，统一按可视化条件走；
   * 老策略里 mode 是 expr 的，会退回到它同时存下来的 conds（引擎本身没删） */
  state.stgMode = 'visual';
  document.querySelectorAll('.stab').forEach(b=>{
    b.classList.toggle('on', b.dataset.stgmode === state.stgMode);
  });
  const pc = $('#paneCond'), pe = $('#paneExpr');
  /* 分池模式下条件行整体不显示，别被这里又打开 */
  if(pc) pc.hidden = (state.resMode === 'pool') || (state.stgMode !== 'visual');
  if(pe) pe.hidden = state.stgMode !== 'expr';
  if(state.stgMode === 'expr'){
    /* 第一次切过来时，把可视化条件翻译成表达式当起点，不用从空白页开始 */
    if(!state.expr && state.conds.length) state.expr = STG_DSL.fromConds(state.conds, state.logic);
    const ta = $('#exInput');
    if(ta) ta.value = state.expr;
    applyExpr(state.expr);
  }else{
    renderConds();
    refresh();
  }
  saveStrategyState();
}

function insertAtCursor(el, text){
  if(!el) return;
  const a = el.selectionStart || 0, b = el.selectionEnd || 0;
  const v = el.value;
  el.value = v.slice(0, a) + text + v.slice(b);
  el.selectionStart = el.selectionEnd = a + text.length;
  el.focus();
}

function cheatHtml(){
  const meta = STG_DSL.fields();
  const items = Object.keys(meta).map(k=>{
    const m = meta[k];
    const tip = k + ' · ' + (m.label || '') + (m.unit ? '（' + m.unit + '）' : '');
    return '<div class="cc" data-ins="' + k + '" title="' + esc(tip) + '"><b>' + k + '</b><i>'
      + esc(m.label || '') + (m.unit ? ' · ' + m.unit : '') + '</i></div>';
  }).join('');
  const fns = Object.keys(STG_DSL.fns).map(k=>{
    const f = STG_DSL.fns[k];
    return '<div class="cc" data-ins="' + esc(f.sig) + '" title="' + esc(f.d) + '"><b>' + esc(f.sig)
      + '</b><i>' + esc(f.d) + '</i></div>';
  }).join('');
  const snips = SNIPPETS.map((x,i)=>
    '<div class="cc snip" data-snip="' + i + '" title="' + esc(x.e) + '"><b>' + esc(x.n)
      + '</b><i>' + esc(x.e) + '</i></div>'
  ).join('');
  /* 范例放最前面：多数人点开速查是想找「怎么写」，不是查函数表 */
  return '<div class="cc-h">常用写法 · 点一下直接套用</div>' + snips
       + '<div class="cc-h">字段 · 点一下插到光标处</div>' + items
       + '<div class="cc-h">函数</div>' + fns;
}

/* 现成的策略写法：既是范例，也是「策略代码怎么写」的答案 */
const SNIPPETS = [
  { n:'A+B', e:'ztLast == 1' },
  { n:'A+C', e:'ztLast == 2' },
  { n:'A+D', e:'ztLast == 3' },
  { n:'放量突破',   e:'chg > 3 && volRatio > 2 && high20' },
  { n:'近4日涨停过', e:'ztDays >= 1' },
  { n:'4日内涨停2次+', e:'ztIn(4) >= 2' },
  { n:'今日涨停·2板以上', e:'ztBoard >= 2' },
  { n:'近4日涨停过且今天还在涨', e:'ztDays >= 1 && chg > 0' },
  { n:'缩量回踩',   e:'chg > -3 && chg < 1 && turnover < 3 && ma20Dev > 0' },
  { n:'全市场前 10% 涨幅', e:'pct(chg) > 90 && chg > 0' },
  { n:'逆势红盘',   e:'chg > 0 && rs > 1' },
  { n:'行业前列',   e:'secPct >= 80 && chg > 2' },
  { n:'小盘活跃',   e:'floatCap < 100 && turnover > 5 && chg > 0' },
  { n:'低估值稳健', e:'pe > 0 && pe < 30 && floatCap > 500 && chg > -2' },
  { n:'超跌反弹',   e:'chg < -5 && rsi < 35 && pct(turnover) > 60' },
  { n:'龙头首板',   e:'chg > 9.5 && turnover > 5 && floatCap < 300' },
  { n:'只要真实数据', e:'chg > 3 && !est(ma20Dev) && !est(rsi)' }
];

function renderWeights(){
  const sum = FACTORS.reduce((a,f)=>a+state.weights[f.k],0) || 1;
  $('#paneWeight').innerHTML = FACTORS.map(f=>{
    const w = state.weights[f.k];
    const pct = Math.round(w/sum*100);
    return '<div class="wrow">'
      + '<div class="wrow-top"><span class="wrow-name">'+f.name+'</span>'
      + '<span class="wrow-val">'+pct+'%</span></div>'
      + '<input type="range" min="0" max="50" step="1" value="'+w+'" data-k="'+f.k+'">'
      + '<div class="hint" style="margin-top:8px">'+f.desc+'</div>'
      + '</div>';
  }).join('')
  + '<div class="hint">权重决定综合评分的排序口径。比例会自动归一化，不需要凑满 100。</div>';
}

const COLS = [
  {k:'name',      t:'标的',      l:true, sort:'name'},
  {k:'price',     t:'现价',      sort:'price'},
  {k:'chg',       t:'涨跌幅',    sort:'chg'},
  {k:'score',     t:'评分',      sort:'score'},
  {k:'spark',     t:'近30日',    sort:null},
  {k:'turnover',  t:'换手',      sort:'turnover'},
  {k:'mainInflow',t:'主力净流入',sort:'mainInflow'},
  {k:'volRatio',  t:'量比',      sort:'volRatio'}
];
/* 整列都没有数据（比如扶摇不给量比）就把这一列收起来，
 * 比留一整列「—」干净；只有个别票缺才保留列并逐行标「—」。 */
function activeCols(){
  const r = state.results || [];
  /* missFields 是加载时按「整列都没有」算好的，命中 0 只时也能正确判断；
   * 兜底再按行检查一次，防止别处直接改了 results。 */
  const missing = k => (state.missFields && state.missFields.has(k))
    || (r.length > 0 && r.every(s => s.est && s.est[k]));
  return COLS.filter(c => !((c.k === 'volRatio' && missing('volRatio'))
                          || (c.k === 'mainInflow' && missing('mainInflow'))));
}

function renderHead(){
  $('#theadRow').innerHTML = activeCols().map(c=>{
    const sorted = state.sort.key===c.sort && c.sort;
    const ar = sorted ? (state.sort.dir===-1?'▼':'▲') : '';
    return '<th class="'+(c.l?'l ':'')+(sorted?'sorted':'')+'"'+(c.sort?' data-sort="'+c.sort+'"':'')+'>'
      + c.t + '<span class="ar">'+ar+'</span></th>';
  }).join('');
}
function renderStats(){
  const r = state.results;
  const avgScore = r.length ? r.reduce((a,s)=>a+s.score,0)/r.length : 0;
  const avgChg = r.length ? r.reduce((a,s)=>a+(s.chg||0),0)/r.length : 0;
  const anyChg = r.some(s=>s.chg !== null && s.chg !== undefined);
  const strong = r.filter(s=>s.score>=SET.scan.strong).length;
  const none = !r.length;
  const cls = (none || !anyChg) ? '' : (avgChg>=0 ? 'up' : 'down');
  const cards = [
    {k:'命中标的', v:r.length, s:'占样本池 '+(UNIVERSE.length ? (r.length/UNIVERSE.length*100).toFixed(1) : '0.0')+'%', c:''},
    {k:'平均评分', v:none ? '—' : avgScore.toFixed(1), s:none ? '没有命中标的' : ('评级 '+(avgScore>=85?'S':avgScore>=75?'A':avgScore>=65?'B':'C')), c:''},
    /* 0 只命中时别显示 0.00% —— 那看着像「今天平盘」 */
    {k:'平均涨跌', v:(none || !anyChg) ? '—' : pct(avgChg),
      s:none ? '没有命中标的' : (anyChg ? '等权组合当日表现' : '盘前没有涨跌幅'), c:cls},
    {k:'强信号', v:strong, s:'评分 ≥ '+SET.scan.strong+' 的标的', c:strong>0?'gold':''}
  ];
  $('#stats').innerHTML = cards.map(x=>'<div class="stat" title="'+x.k+'：'+x.s+'"><div class="stat-k">'+x.k+'</div>'
    + '<div class="stat-v '+x.c+'">'+x.v+'</div>'
    + '<div class="stat-s">'+x.s+'</div></div>').join('');
}
function renderTable(){
  const tb = $('#tbody');
  if(!state.results.length && state.stgMode === 'expr'){
    /* 表达式模式下，0 条的原因只有三种：语法错、源不支持某个字段、阈值太严 */
    const miss = (STG_EXPR.fields || []).filter(k=>state.missFields.has(k));
    const why = !STG_EXPR.ok
      ? '表达式有语法错误，先看上面那行红字'
      : (UNIVERSE.length
          ? '表达式没有筛出任何标的<br>把阈值放宽一点，或者换个字段试试'
          : '当前没有行情数据<br>先到「设置 → 数据源」配置一个可用的数据源');
    tb.innerHTML = '<tr><td colspan="'+activeCols().length+'"><div class="empty">' + why
      + (miss.length
          ? '<div style="margin-top:10px;color:#dcb96a;font-size:12px">表达式用到了「'
            + esc(miss.join('、')) + '」，当前数据源不提供这个字段，条件恒不成立</div>'
          : '')
      + '</div></td></tr>';
    return;
  }
  if(!state.results.length){
    /* 0 条最常见的真实原因：条件里用了当前数据源拿不到的字段（比如扶摇没有量比），
     * 那种字段会被填成中性值，于是所有标的都被筛掉。这里直接点名，别让人瞎猜。 */
    const miss = [];
    state.conds.forEach(c=>{
      if(state.estFields.has(c.f)){
        const lb = (FIELDS[c.f] && FIELDS[c.f].label) || c.f;
        if(miss.indexOf(lb) < 0) miss.push(lb);
      }
    });
    const missHtml = miss.length
      ? '<div style="margin-top:10px;color:#dcb96a;font-size:12px">'
        + '当前数据源不提供「' + esc(miss.join('、')) + '」，这几条条件把所有标的都排除了'
        + '<button id="dropMiss" style="margin-left:10px;border:1px solid rgba(216,163,58,.5);'
        + 'background:rgba(216,163,58,.14);color:#f0d19a;border-radius:6px;padding:3px 9px;'
        + 'font-size:11.5px;cursor:pointer">去掉这几条条件</button></div>'
      : '';
    tb.innerHTML = '<tr><td colspan="'+activeCols().length+'"><div class="empty">'
      + (UNIVERSE.length ? '没有标的通过当前条件组合<br>试着放宽某个阈值，或切换成「任一满足」'
                         : '当前没有行情数据<br>先到「设置 → 数据源」配置一个可用的数据源')
      + missHtml + '</div></td></tr>';
    if(miss.length){
      const btn = $('#dropMiss');
      if(btn) btn.addEventListener('click', ()=>{
        state.conds = state.conds.filter(c=>!state.estFields.has(c.f));
        saveStrategyState();
        renderConds();
        refresh();
        toast('已去掉数据源不提供的条件');
      });
    }
    return;
  }
  /* 全 A 快照 5500+ 只，一次全渲染会把 DOM 撑爆，先显示前 400 条 */
  const MAXROWS = 400;
  const shown = state.results.slice(0, MAXROWS);
  /* 该源不给的字段显示「—」，别拿 0 冒充 */
  const missFlow = state.estFields.has('mainInflow');
  const cols = activeCols();
  const showFlowCol = cols.some(c=>c.k === 'mainInflow');
  const showVRCol = cols.some(c=>c.k === 'volRatio');
  tb.innerHTML = shown.map(s=>{
    const g = gradeOf(s.score);
    const cls = s.chg>0 ? 'up' : s.chg<0 ? 'down' : 'flat';
    const tag = s.score>=SET.scan.strong ? '<span class="tag hot">强信号</span>' : '';
    return '<tr data-code="'+s.code+'" class="'+(state.selected===s.code?'on':'')+'">'
      + '<td class="l"><div class="name-cell"><b>'+esc(nameFix(s.code, s.name))+'</b><span>'+s.code+' · '+esc(secFix(s.sector))+'</span></div></td>'
      + '<td>'+px(s.price)+'</td>'
      + '<td class="'+cls+'">'+pct(s.chg)+'</td>'
      + '<td><span class="score-badge '+g.cls+'">'+s.score.toFixed(0)+' '+g.txt+'</span></td>'
      + '<td>'+sparkSVG(s)+'</td>'
      + '<td>'+(s.turnover > 0 ? s.turnover.toFixed(2)+'%' : '—')+'</td>'
      + (showFlowCol
          ? '<td class="'+(!missFlow ? (s.mainInflow>=0?'up':'down') : '')+'"'+(missFlow?' style="color:var(--txt-3)"':'')+'>'
            + (missFlow ? '—' : signed(s.mainInflow,2)+'亿')+'</td>'
          : '')
      + (showVRCol
          ? '<td'+(!hasVR(s)?' style="color:var(--txt-3)"':'')+'>'+(hasVR(s) ? Number(s.volRatio).toFixed(2) : '—')+'</td>'
          : '')
      + '</tr>';
  }).join('') + (state.results.length > MAXROWS
    ? '<tr><td colspan="'+cols.length+'" style="text-align:center;color:var(--txt-3);font-size:11.5px;padding:12px 0">'
      + '只渲染前 ' + MAXROWS + ' 条（共 ' + state.results.length + ' 条）· 用左侧条件或搜索框收窄范围</td></tr>'
    : '');

  /* 小走势图用真实日 K：只补前 40 行，一次批量拉，拿到后重画一遍 */
  ensureK(shown.slice(0, 40).map(x=>x.code), ()=>{
    if(VIEW === 'screen') renderTable();
  });
}
/* ================= 消息面：近 7 天的全网信息 ================= */
const NWS = {
  days: 7,
  ttl: 10 * 60 * 1000,      /* 同一只票 10 分钟内不重复打接口 */
  cache: {},                /* code → { at, items, boards, loading, err } */
  busy: {},
  tab: 'all',
  open: false,
  ai: {}                    /* code → { text, busy, err } */
};

const NWS_UP = ['大增','增长','净利增','同比增','涨停','新高','中标','签约','获批','批复','扩产',
  '投产','提价','涨价','上调','回购','增持','重组','注入','利好','超预期','放量','订单','合作',
  '突破','补贴','支持','试点','降准','降息','减税','松绑','核准','量产','加码','景气','回暖',
  '改善','扭亏','翻倍','鼓励','推动','促进','受益','抢筹','净流入','满产','扩能','中标','提额'];
const NWS_DOWN = ['下滑','下降','亏损','减持','质押','处罚','立案','调查','问询','退市','商誉',
  '减值','终止','失败','跌停','风险','警示','诉讼','停产','事故','延期','解禁','违规','下修',
  '预亏','承压','回落','走弱','低迷','缩水','爆雷','违约','爆仓','被查','计提','流失','退出'];
const NWS_POL = ['政策','规划','国常会','国务院','工信部','发改委','财政部','证监会','国资委',
  '部委','补贴','试点','意见','通知','方案','管控','配额','收储','批复','核准','减税','降准',
  '降息','专项','扶持','松绑','自贸','一带一路','十五五','十四五','纲要','条例','办法','规定'];

const NWS_TAB_NAME = { all:'全部', stock:'个股', sector:'板块', policy:'政策' };

function nwsTs(d){
  const s = String(d || '').trim();
  if(!s) return 0;
  const t = new Date(s.replace(/-/g, '/')).getTime();
  return isNaN(t) ? 0 : t;
}

/* 情绪打分：标题命中算 2 分，摘要命中算 1 分，正负相抵 */
function nwsSent(title, digest){
  const t = String(title || ''), g = String(digest || '');
  let sc = 0;
  NWS_UP.forEach(w=>{ if(t.indexOf(w) >= 0) sc += 2; else if(g.indexOf(w) >= 0) sc += 1; });
  NWS_DOWN.forEach(w=>{ if(t.indexOf(w) >= 0) sc -= 2; else if(g.indexOf(w) >= 0) sc -= 1; });
  return sc > 0 ? 'up' : sc < 0 ? 'down' : 'mid';
}

function nwsCur(){
  return UNIVERSE.find(x=>x.code===state.selected) || state.results[0] || null;
}

/* 拉一次：板块 → 三路新闻 → 合并去重 → 打标排序。结果进 NWS.cache，失败也缓存（避免反复重试） */
async function nwsFetch(s, force){
  const code = s && s.code;
  if(!code) return;
  const hit = NWS.cache[code];
  if(!force && hit && Date.now() - hit.at < NWS.ttl) return;
  if(NWS.busy[code]) return;
  NWS.busy[code] = true;
  NWS.cache[code] = { at: Date.now(), items: [], boards: [], loading: true, err: '' };
  NWS.tab = 'all';
  nwsPaint();

  try{
    /* 1) 所属板块：数据源基本都不给行业（只有 TdxQuant 补 80 只），这里单查东财 F10 */
    let boards = [];
    try{
      const b = await AlphaData.boardsOf(code, force);
      boards = b.boards || [];
    }catch(e){}
    if(!boards.length && s.sector && s.sector !== '—') boards = [s.sector];

    const nm = String(s.name || '').replace(/\s+/g, '');
    const kw = boards.slice(0, 3);

    /* 2) 三路并行：个股 2 页、每个板块关键词 1 页、板块 + 政策 1 页。
     * force（点「刷新」）时一路绕过内存缓存，否则刷出来的还是上一批。 */
    const jobs = [AlphaData.news(nm, 30, 1, force), AlphaData.news(nm, 30, 2, force)];
    kw.forEach(b => jobs.push(AlphaData.news(b, 20, 1, force)));
    if(kw.length) jobs.push(AlphaData.news(kw[0] + ' 政策', 20, 1, force));
    let failed = 0;
    const res = await Promise.all(jobs.map(p => p.catch(() => { failed++; return []; })));

    /* 3) 只留 7 天内、跟这只票或它的板块真沾边的 */
    const cutoff = Date.now() - NWS.days * 86400000 - 6 * 3600000;
    const seen = new Set();
    const items = [];
    res.forEach(list => {
      (list || []).forEach(x => {
        const t = String(x.title || '').trim();
        if(!t) return;
        const key = String(x.url || '') || t;
        if(seen.has(key)) return;
        const ts = nwsTs(x.date);
        if(!ts || ts < cutoff) return;
        const g = String(x.digest || '');
        const body = t + ' ' + g;
        const tags = [];
        if(body.indexOf(nm) >= 0 || body.indexOf(code) >= 0) tags.push('stock');
        if(kw.some(b => body.indexOf(b) >= 0)) tags.push('sector');
        if(tags.length && NWS_POL.some(w => t.indexOf(w) >= 0)) tags.push('policy');
        if(!tags.length) return;          /* 跟这只票和它的板块都不沾边，丢掉 */
        seen.add(key);
        items.push({ t, g, src: String(x.src || ''), url: String(x.url || ''),
                     date: String(x.date || ''), ts, tags, sent: nwsSent(t, g) });
      });
    });
    items.sort((a, b) => b.ts - a.ts);

    NWS.cache[code] = {
      at: Date.now(), items: items.slice(0, 60), boards,
      loading: false,
      /* 空结果分两种：真没稿子，和接口全挂了 —— 后者要说清楚，不然像功能坏了 */
      err: items.length ? '' : (failed >= jobs.length ? '新闻接口都没通，检查网络或本机服务' : 'empty')
    };
  }catch(e){
    NWS.cache[code] = { at: Date.now(), items: [], boards: [], loading: false,
                        err: (e && e.message) || '搜索失败' };
  }finally{
    NWS.busy[code] = false;
    nwsPaint();
  }
}

/* 只在缓存过期时才发起请求 —— renderDetail 每几秒跑一次，不能每次都打接口 */
function nwsEnsure(s){
  if(!s || !s.code) return;
  const c = NWS.cache[s.code];
  if(c && (c.loading || Date.now() - c.at < NWS.ttl)) return;
  nwsFetch(s);
}

function nwsCount(c){
  const n = { all: c.items.length, stock: 0, sector: 0, policy: 0, up: 0, down: 0, mid: 0 };
  c.items.forEach(x => {
    x.tags.forEach(t => { n[t] = (n[t] || 0) + 1; });
    n[x.sent] = (n[x.sent] || 0) + 1;
  });
  return n;
}

function nwsTime(d){
  const s = String(d || '');
  return s.length >= 10 ? s.slice(5, 10) : s;
}

function nwsInner(s){
  const c = NWS.cache[s.code];
  const head = '<div class="d-sec-h"><span>消息面</span><div class="nw-hr">'
    + '<i>近 ' + NWS.days + ' 天</i>'
    + '<button class="nw-btn" data-nw="refresh" title="重新搜一遍">刷新</button>'
    + '<button class="nw-btn' + (NWS.ai[s.code] && NWS.ai[s.code].busy ? ' on' : '')
    + '" data-nw="ai" title="用配置好的模型把标题读一遍">AI 汇总</button>'
    + '</div></div>';

  if(!c || c.loading){
    return head + '<div class="nw-load"><i class="nw-dot"></i>正在搜最近 ' + NWS.days
      + ' 天的个股 / 板块 / 政策消息…</div>';
  }

  const boardLine = c.boards && c.boards.length
    ? '<div class="nw-empty" style="padding:0 0 8px">搜索范围：<b>' + esc(nameFix(s.code, s.name)) + '</b> · '
      + c.boards.map(esc).join(' · ') + '</div>'
    : '';

  if(!c.items.length){
    return head + boardLine
      + '<div class="nw-empty">近 ' + NWS.days + ' 天没搜到这只票和它板块的消息。'
      + (c.err && c.err !== 'empty' ? '<br>接口返回：' + esc(c.err) : '')
      + '<br>可能这两天没有新稿，或者标题里没提名字 —— 点「刷新」再试一次。</div>';
  }

  const n = nwsCount(c);
  const sum = '<div class="nw-sum">'
    + '<span class="nw-c up">利好<b>' + n.up + '</b></span>'
    + '<span class="nw-c down">利空<b>' + n.down + '</b></span>'
    + '<span class="nw-c">中性<b>' + n.mid + '</b></span>'
    + '<span class="nw-at">' + new Date(c.at).toTimeString().slice(0, 5) + ' 更新 · 共 ' + n.all + ' 条</span>'
    + '</div>';

  const tabs = '<div class="nw-tabs">' + ['all','stock','sector','policy'].map(k =>
    '<button data-nwt="' + k + '"' + (NWS.tab === k ? ' class="on"' : '') + '>'
    + NWS_TAB_NAME[k] + ' ' + (n[k] || 0) + '</button>').join('') + '</div>';

  const list = NWS.tab === 'all' ? c.items : c.items.filter(x => x.tags.indexOf(NWS.tab) >= 0);
  const show = NWS.open ? list : list.slice(0, 4);
  const rows = show.map(x => {
    /* 分组标签只在「全部」里显示：已经切到某一组了，再标一遍是废话 */
    const grp = NWS.tab !== 'all' ? ''
      : x.tags.indexOf('policy') >= 0 ? '政策'
      : x.tags.indexOf('stock') >= 0 ? '个股' : '板块';
    return '<a class="nw-item" href="' + esc(x.url || '#') + '" target="_blank" rel="noopener"'
      + (x.url ? '' : ' onclick="return false"') + '>'
      + '<span class="nw-d">' + esc(nwsTime(x.date)) + '</span>'
      + '<span><span class="nw-t">' + esc(x.t) + '</span>'
      + '<span class="nw-m">' + (grp ? '<span class="nw-grp">' + grp + '</span>' : '')
      + (x.src ? '<span class="nw-s">' + esc(x.src) + '</span>' : '') + '</span></span>'
      + '<em class="nw-tag ' + x.sent + '">' + (x.sent === 'up' ? '利好' : x.sent === 'down' ? '利空' : '中性') + '</em>'
      + '</a>';
  }).join('');

  const more = list.length > 4
    ? '<div class="nw-more" data-nw="more">' + (NWS.open ? '收起' : '展开全部 ' + list.length + ' 条') + '</div>'
    : '';

  const ai = NWS.ai[s.code];
  const aiBox = (ai && (ai.text || ai.busy))
    ? '<div class="nw-ai">' + (ai.text ? esc(ai.text) : '模型正在读这些标题…') + '</div>'
    : '';

  return head + boardLine + sum + tabs + rows + more + aiBox;
}

function nwsPaint(){
  const box = $('#dNews');
  const s = nwsCur();
  if(!box || !s) return;
  box.innerHTML = nwsInner(s);
}

/* AI 汇总：把标题列表交给已配置的模型读一遍。没有 Key 就明说，不假装能算 */
async function nwsAi(){
  const s = nwsCur();
  const c = s && NWS.cache[s.code];
  if(!c || !c.items.length) return;
  const key = aiKeyOf(), base = SET.ai.base, model = SET.ai.model;
  if(!key || !base || !model){
    toast('还没配模型：到「设置 → AI」填一个 API Key 再来');
    return;
  }
  if(NWS.ai[s.code] && NWS.ai[s.code].busy) return;
  NWS.ai[s.code] = { text: '', busy: true };
  nwsPaint();

  const lines = c.items.slice(0, 30).map(x => {
    const grp = x.tags.indexOf('policy') >= 0 ? '政策'
      : x.tags.indexOf('stock') >= 0 ? '个股' : '板块';
    return nwsTime(x.date) + ' [' + grp + '] ' + x.t + (x.src ? '（' + x.src + '）' : '');
  }).join('\n');

  const prompt = '股票：' + s.name + '（' + s.code + '），所属板块：' + ((c.boards || []).join(' / ') || '未知')
    + '\n下面是它最近 ' + NWS.days + ' 天的公开新闻标题（已按日期倒序）：\n' + lines
    + '\n\n请只依据上面这些标题回答，不要补充标题里没有的事实：\n'
    + '1) 一句话结论：消息面偏暖 / 偏空 / 中性，并给一句理由\n'
    + '2) 个股：公司层面发生了什么（业绩、公告、订单、风险）\n'
    + '3) 板块：所属板块最近在涨什么逻辑\n'
    + '4) 政策：有没有直接相关的政策刺激；没有就写「无直接政策」\n'
    + '5) 风险：标题里出现的负面信号\n'
    + '禁止编造政策、会议、研报和数据；不确定就写「标题未提及」。总字数 260 字以内，不要用 Markdown 标题。';

  try{
    await nwsStream('你是 A 股消息面速读助手。只根据用户给的标题做归纳，不预测涨跌、不推荐买卖。',
      prompt, txt => {
        NWS.ai[s.code] = { text: txt, busy: true };
        /* 流还没读完就换了票 —— 只更新缓存，别把别人的框写花 */
        if(state.selected !== s.code) return;
        const box = $('#dNews .nw-ai');
        if(box) box.textContent = txt; else nwsPaint();
      });
    NWS.ai[s.code] = { text: NWS.ai[s.code].text || '（模型没有返回内容）', busy: false };
  }catch(e){
    NWS.ai[s.code] = { text: 'AI 汇总失败：' + ((e && e.message) || e), busy: false };
  }
  nwsPaint();
}

/* 流式读 /api/ai，边收边显示 */
async function nwsStream(sys, prompt, onDelta){
  const mode = SET.ai.mode || 'chat';
  const payload = (mode === 'responses')
    ? { model: SET.ai.model, instructions: sys, input: prompt, stream: true,
        max_output_tokens: 1200 }
    : { model: SET.ai.model, stream: true, temperature: 0.3,
        messages: [{ role:'system', content: sys }, { role:'user', content: prompt }] };
  const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKeyOf() };
  if(SET.ai.ua && SET.ai.uaText) headers['X-Client-UA'] = SET.ai.uaText;

  const res = await fetch(aiRoot() + '/api/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: aiEndpoint(SET.ai.base, mode), headers, body: payload, stream: true })
  });
  if(!res.body) throw new Error('没有响应体');

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', acc = '';
  while(true){
    const { done, value } = await reader.read();
    if(done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while((cut = buf.indexOf('\n\n')) >= 0){
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const line = block.split('\n').find(l => l.trim().startsWith('data:'));
      if(!line) continue;
      const data = line.slice(line.indexOf('data:') + 5).trim();
      if(!data || data === '[DONE]') continue;
      let j;
      try{ j = JSON.parse(data); }catch(e){ continue; }
      if(j.error) throw new Error(typeof j.error === 'string' ? j.error : (j.error.message || 'AI 返回错误'));
      const d = (j.choices && j.choices[0] && ((j.choices[0].delta || {}).content || (j.choices[0].message || {}).content))
             || (typeof j.delta === 'string' ? j.delta : '')
             || (typeof j.output_text === 'string' ? j.output_text : '');
      if(d){ acc += d; onDelta(acc); }
    }
  }
  return acc;
}

/* 右栏「玄学预测」：玄学榜算过之后，点哪只票就把它的卦和概率带过来。
 * 数据源是 XY.rows（当前这一期），榜收起来也还在 —— 所以主列表点到同一只票同样看得到。
 * 从没开过玄学、或这一期榜单里没有这只票，就不占位置。 */
function xyRowOf(code){
  let rows;
  /* XY 是脚本后段才建的常量，首屏渲染可能比它早一瞬 —— 这里不能硬取 */
  try{ rows = XY.rows; }catch(e){ return null; }
  if(!rows || !rows.length) return null;
  for(let i = 0; i < rows.length; i++){
    if(rows[i] && rows[i].s && rows[i].s.code === code) return { r: rows[i], i: i };
  }
  return null;
}
/* 右栏要单独给一只票起卦时，得先有「目标日」。
 * 正常流程是 xyRun 里铺 XY.dayList；从没打开过玄学面板时它是空的。 */
function xyEnsureDays(){
  if(XY.dayList && XY.dayList.length) return true;
  try{
    let at = xyNow();
    if(!xyTodayLive()){
      const d = xyLatestDate();
      if(d) at = new Date(d + 'T12:00:00');
    }
    XY.sz = xySiZhu(at);
    XY.dayList = xyDayList(at, XY.days || 3);
    return !!(XY.dayList && XY.dayList.length);
  }catch(e){ return false; }
}

function xyDetailSec(s){
  /* 回看那一刻的卦不往右栏带：右边这块始终是「当下这一期的结论」，
   * 混进历史卦象会让人拿旧卦看新价。 */
  try{ if(XY.hdate) return ''; }catch(e){ return ''; }
  const hit = xyRowOf(s.code);
  let r = null, rankHtml = '';
  if(hit){
    r = hit.r;
    rankHtml = '<b>' + (hit.i + 1) + '</b> / ' + (XY.rows || []).length;
  }else{
    /* 玄学榜没算过、或这一期榜里没这只票 —— 就单给它起一卦。
     * 机器人截图最容易撞上这个：群里只发了个代码，没人点过玄学面板，
     * 右栏整块没有玄学预测，看着像这功能不存在。 */
    if(!xyEnsureDays()) return '';
    try{
      const build = XY.sys === 'zhou' ? xyZhouRow : (XY.sys === 'mei' ? xyMeiRow : xyLiuRow);
      r = build(s);
    }catch(e){ return ''; }
    if(!r) return '';
    rankHtml = '<b>单算</b>';
  }
  const agg = r.agg || {};
  const up = agg.up || 0, zt = agg.zt || 0, grade = agg.grade || '中平';
  const known = ['上吉','吉','中平','小凶','大凶','凶'].indexOf(grade) >= 0;
  const gcls = known ? xyGCls(grade) : 'g0';
  /* 右栏这块原来只认卦法和数一。数二的行 sys='trend'，落进 else 会被写成
   * 「六爻 · 玄二」—— 明明是一张趋势表，右栏却说这是卦。所以两个模型都要点名。 */
  const sysName = r.sys === 'shu' ? '数一' : (r.sys === 'trend' ? '数二' : (XY_SYS_NAME[XY.sys] || '六爻'));
  const tplName = r.sys === 'shu' ? '动量回归'
    : (r.sys === 'trend' ? '趋势回归' : (XY.tpl === 'x1' ? '玄一' : '玄二'));
  const poolName = XY_POOL_NAME[XY.pool] || '';
  const rank = rankHtml;

  const guaHtml = r.guaText
    ? '<div class="xd-gua">' + esc(r.guaText).replace('→', '<i>→</i>') + '</div>'
    : '<div class="xd-gua">' + (r.sys === 'shu' ? '动量 M → R̂ → Φ'
        : (r.sys === 'trend' ? '斜率 → R̂ → Φ' : esc(sysName) + ' · 综合')) + '</div>';

  const daysHtml = (r.days || []).length > 1
    ? '<div class="xd-days">' + r.days.slice(0, 5).map((d, k) =>
        '<div class="xd-day' + (k === 0 ? ' d1' : '') + '">'
        + '<em>D' + (k + 1) + ' ' + esc(xyDateKey(d.day.date).slice(5)) + '</em>'
        + '<b class="' + xyPCls(d.up) + '">' + d.up + '%</b></div>').join('') + '</div>'
    : '';

  const bits = [];
  if(r.key) bits.push('用神 <b>' + esc(r.key) + '</b>');
  if(r.side) bits.push('世应 <b>' + esc(r.side) + '</b>');
  if(r.yq && r.yq.label) bits.push('应期 <b>' + esc(r.yq.label + ' · '
    + xyDateKey(r.yq.day.date).slice(5) + ' ' + r.yq.day.day.text + '日') + '</b>');
  bits.push('名次 <b>' + rank + '</b>');

  return '<div class="d-sec" id="dXy">'
    + '<div class="d-sec-h"><span>玄学预测</span><i>娱乐 · 不构成建议</i></div>'
    + '<div class="xd-top">' + guaHtml + '<span class="xy-grade ' + gcls + '">' + esc(grade) + '</span></div>'
    + '<div class="xd-p">'
      + '<div class="xd-cell"><em>上涨概率' + (agg.n > 1 ? '（' + agg.n + ' 日综合）' : '') + '</em>'
        + '<b class="' + xyPCls(up) + '">' + up + '%</b></div>'
      + (r.sys === 'shu' || r.sys === 'trend'
          /* 数一的 r.pred 是「收益率」，数二的 r.pred 是「下一期价」——
           * 数二要用 r.ret，拿 pred 乘 100 会印出一个 5000% 的期望。 */
          ? '<div class="xd-cell"><em>下一期期望</em><b>'
            + (function(){
                const v = r.sys === 'trend' ? r.ret : r.pred;
                return (v === null || v === undefined || !isFinite(v)) ? '—'
                  : (v >= 0 ? '+' : '') + (v * 100).toFixed(2) + '%';
              })() + '</b></div>'
          : '<div class="xd-cell"><em>涨停概率</em><b>' + (+zt).toFixed(1) + '%</b></div>')
    + '</div>'
    + daysHtml
    + '<div class="xd-meta">' + bits.join('　') + '</div>'
    + '<div class="xd-meta xd-cap">' + esc(sysName + ' · ' + tplName
        + (poolName ? ' · ' + poolName + ' 池' : '')) + '</div>'
    + '<button class="xd-go" data-xylook="' + esc(s.code) + '">'
      + (r.sys === 'shu' ? '看数一详情' : (r.sys === 'trend' ? '看数二详情' : '看排盘详情')) + '</button>'
    + '</div>';
}

/* 算完一期（或换池子 / 换卦法 / 改连算天数）之后，右栏那块「玄学预测」要跟着换一版。
 * 只在选中的票确实在新榜上时才重画 —— 否则白跑一遍整个详情面板（消息面、K 线都在里面）。 */
function xyDetailRefresh(){
  if(!state.selected) return;
  if(!xyRowOf(state.selected)) return;
  if($('#detail')) renderDetail();
}
function renderDetail(){
  const el = $('#detail');
  /* 顶部搜索：直接查 UNIVERSE（全市场），不受左侧筛选条件影响 ——
   * 池外票、成交额排几千名的票，都能从这里直接定位过去。 */
  const findBar = '<div class="det-find">'
    + '<input id="detKw" placeholder="搜索代码 / 名称，全市场" autocomplete="off" spellcheck="false"'
    + ' value="' + esc(state.detKw || '') + '"></div>';
  const s = UNIVERSE.find(x=>x.code===state.selected) || state.results[0];
  if(!s){
    el.innerHTML = findBar + '<div class="detail-empty">'
      + '<div class="de-ic">\u25ce</div>'
      + '<div class="de-t">还没有选中个股</div>'
      + '<div class="de-s">点左侧列表里的任意一行，这里会展开它的评分拆解</div>'
      + '</div>';
    return;
  }
  if(!state.selected) state.selected = s.code;

  const g = gradeOf(s.score);
  const cls = s.chg>0 ? 'up' : s.chg<0 ? 'down' : 'flat';

  const factorBars = FACTORS.map(f=>{
    const v = s.factors[f.k];
    const c = (s.contrib && s.contrib[f.k]) || 0;
    const miss = s.miss && s.miss[f.k];
    return '<div class="fbar'+(miss?' miss':'')+'">'
      + '<div class="fbar-top"><span>'+f.name+(miss?' <em class="fb-miss">缺数据</em>':'')+'</span>'
      + '<span><b>'+v.toFixed(0)+'</b><em class="fb-c">贡献 '+c.toFixed(1)+'</em></span></div>'
      + '<div class="fbar-track"><div class="fbar-fill" style="width:'+v+'%;background:'+f.color+'"></div></div></div>';
  }).join('');

  /* 白话归因：这只票为什么排在这个位置 */
  const sortedF = FACTORS.slice().sort((a,b)=>((s.contrib&&s.contrib[b.k])||0)-((s.contrib&&s.contrib[a.k])||0));
  const good = sortedF.filter(f=>!(s.miss && s.miss[f.k])).slice(0,2);
  const bad = sortedF.slice(-1)[0];
  const whyHtml = good.length
    ? '<div class="why-box"><b>为什么排这里</b>'
      + '主要靠 <b class="up">'+good.map(f=>f.name).join('</b> 和 <b class="up">')+'</b>'
      + '（合计贡献 '+good.reduce((a,f)=>a+((s.contrib&&s.contrib[f.k])||0),0).toFixed(1)+' 分）；'
      + (s.miss && s.miss[bad.k]
          ? '<b>'+bad.name+'</b> 这项数据源没给，按中性分算，不参与比较。'
          : '<b class="down">'+bad.name+'</b> 最弱（'+s.factors[bad.k].toFixed(0)+' 分）。')
      + '<i>分数只是排序工具，不等于涨跌预测。</i></div>'
    : '<div class="why-box"><b>为什么排这里</b>因子数据不完整，这只票的评分仅供参考。</div>';

  const condRows = state.conds.length ? state.conds.map(c=>{
    const d = FIELDS[c.f];
    const ok = testCond(s, c);
    return '<div class="chk-row"><div class="chk-i">'+(ok?'✓':'×')+'</div>'
      + '<div class="chk-t">'+d.label+' '+({'>':'&gt;','<':'&lt;','>=':'≥','<=':'≤','=':'='}[c.op])+' '+fmtVal(c.f,c.v)+'</div>'
      + '<div class="chk-v">'+fmtVal(c.f, s[c.f])+'</div></div>';
  }).join('') : '<div class="hint">尚未设置筛选条件</div>';

  const stop = s.price*0.93, target = s.price*1.15;
  const pos = s.score>=85 ? '3 成' : s.score>=75 ? '2 成' : s.score>=65 ? '1 成' : '观察';
  const rank = state.results.findIndex(x=>x.code===s.code)+1;

  const headHtml = '<div class="d-head">'
    + '<div class="d-name"><b>'+esc(nameFix(s.code, s.name))+'</b><span>'+s.code+'</span></div>'
    + '<div class="d-price"><b class="'+cls+'">'+px(s.price)+'</b>'
    + '<span class="d-chg '+cls+'">'+pct(s.chg)
    + ((s.chg === null || s.chg === undefined) ? '' : '  '+signed(s.price*s.chg/100))+'</span></div>'
    + '<div class="d-tags">'+(secFix(s.sector) ? '<span class="tag">'+esc(secFix(s.sector))+'</span>' : '')
    + (s.floatCap > 0 ? '<span class="tag">流通 '+s.floatCap.toFixed(0)+'亿</span>' : '')
    + (s.pe > 0 ? '<span class="tag">PE '+s.pe.toFixed(1)+'</span>' : '')
    + (s.high20?'<span class="tag hot">20日新高</span>':'')+'</div>'
    + '<button class="btn sm d-watch" data-watch="'+s.code+'">'+(isWatched(s.code)?'★ 已在自选':'☆ 加入自选')+'</button>'
    + '</div>';

  const scoreHtml = '<div class="d-sec"><div class="d-sec-h"><span>综合评分</span><i>因子加权</i></div>'
    + '<div class="score-box">'+ringSVG(s.score)
    + '<div class="grade"><b>'+g.txt+' 级</b>趋势 '+s.factors.trend.toFixed(0)
    + ' / 资金 '+s.factors.capital.toFixed(0)+'<br>在 '+state.results.length+' 只命中标的中<br>排名第 '+rank+'</div></div></div>';

  const planHtml = '<div class="d-sec"><div class="d-sec-h"><span>操作计划</span><i>经验规则</i></div>'
    + '<div class="plan">'
    + '<div class="plan-cell"><div class="plan-k">参考止损</div><div class="plan-v down">'+stop.toFixed(2)+'</div></div>'
    + '<div class="plan-cell"><div class="plan-k">第一目标</div><div class="plan-v up">'+target.toFixed(2)+'</div></div>'
    + '<div class="plan-cell"><div class="plan-k">建议仓位</div><div class="plan-v">'+pos+'</div></div>'
    + '<div class="plan-cell"><div class="plan-k">盈亏比</div><div class="plan-v">1 : 2.1</div></div>'
    + '</div></div>';

  const factorHtml = '<div class="d-sec"><div class="d-sec-h"><span>因子拆解</span><i>0 - 100</i></div>'
    + whyHtml + factorBars + '</div>';

  const klineHtml = '<div class="d-sec"><div class="d-sec-h"><span>近44日走势</span><i>MA5</i></div>'
    + klineSVG(s)
    + '<div class="legend"><span><i style="background:var(--up)"></i>涨</span>'
    + '<span><i style="background:var(--down)"></i>跌</span>'
    + '<span><i style="background:#d9a441"></i>MA5</span></div></div>';

  /* 详情 K 线也用真实日 K，没取到就先显示占位，取到后重画一次 */
  ensureK([s.code], ()=>{ if(state.selected === s.code) renderDetail(); });

  const condHtml = '<div class="d-sec"><div class="d-sec-h"><span>条件命中</span><i>'+state.conds.length+' 条</i></div>'
    + '<div class="chk">'+condRows+'</div></div>';

  /* 当日盘口：只有 TdxQuant 这类带完整快照的源才有 open/high/low/preClose */
  const qCell = (k, v)=>'<div class="q-cell"><div class="q-k">'+k+'</div><div class="q-v">'+v+'</div></div>';
  const quoteHtml = (s.open || s.preClose)
    ? '<div class="d-sec"><div class="d-sec-h"><span>当日盘口</span><i>'
      + (s.quoteAt && s.quoteAt.length >= 4 ? s.quoteAt.slice(0,2)+':'+s.quoteAt.slice(2,4) : '快照') + '</i></div>'
      + '<div class="q-grid">'
      + qCell('今开', (s.open||0).toFixed(2))
      + qCell('最高', '<span class="up">'+(s.high||0).toFixed(2)+'</span>')
      + qCell('最低', '<span class="down">'+(s.low||0).toFixed(2)+'</span>')
      + qCell('昨收', (s.preClose||0).toFixed(2))
      + qCell('成交额', s.amount ? (s.amount/10000).toFixed(2)+'亿' : '—')
      + qCell('换手', s.turnover ? s.turnover.toFixed(2)+'%' : '—')
      + '</div>'
      + ((s.outer || s.inner) ? '<div class="legend"><span>外盘 '+Math.round(s.outer)+' 手</span>'
        + '<span>内盘 '+Math.round(s.inner)+' 手</span>'
        + '<span>主力净流入为「外盘−内盘」折算，估算值</span></div>' : '')
      + '</div>'
    : '';

  /* 五档盘口：目前只有 TdxQuant 给得出 */
  let depthHtml = '';
  if(s.depth && s.depth.buy && s.depth.buy.length){
    const all = s.depth.buy.concat(s.depth.sell);
    const maxV = all.reduce((a,x)=>Math.max(a, Number(x[1])||0), 1) || 1;
    const row = (tag, p, v, side)=>{
      const w = Math.max(4, Math.min(100, (Number(v)||0) / maxV * 100));
      return '<div class="dp-row '+side+'"><i style="width:'+w.toFixed(1)+'%"></i>'
        + '<span class="dp-t">'+tag+'</span>'
        + '<span class="dp-p">'+(Number(p)||0).toFixed(2)+'</span>'
        + '<span class="dp-v">'+Math.round(Number(v)||0)+'</span></div>';
    };
    const sells = s.depth.sell.slice(0,5).map((x,i)=>({ p:x[0], v:x[1], n:i+1 })).reverse();
    const buys = s.depth.buy.slice(0,5).map((x,i)=>({ p:x[0], v:x[1], n:i+1 }));
    depthHtml = '<div class="d-sec"><div class="d-sec-h"><span>五档盘口</span><i>TdxQuant</i></div>'
      + '<div class="dp">'
      + '<div class="dp-col">' + sells.map(x=>row('卖'+x.n, x.p, x.v, 'sell')).join('') + '</div>'
      + '<div class="dp-col">' + buys.map(x=>row('买'+x.n, x.p, x.v, 'buy')).join('') + '</div>'
      + '</div><div class="legend"><span>卖盘绿 · 买盘红</span><span>量单位：手</span></div></div>';
  }

  /* 消息面：内容由 nwsInner 按缓存生成，第一次进来是「正在搜…」，拉完 nwsPaint 局部重绘 */
  const newsHtml = '<div class="d-sec" id="dNews">' + nwsInner(s) + '</div>';

  /* 玄学那块排在消息面后面：右栏是「消息面—评分—计划」这套老顺序，
   * 玄学是加菜，不能把每次都要看的消息面顶下去。 */
  el.innerHTML = findBar + headHtml + scoreHtml + planHtml + newsHtml + xyDetailSec(s) + quoteHtml + depthHtml + factorHtml + klineHtml + condHtml;

  /* 缓存过期才真的去打接口；renderDetail 每几秒跑一次，这里必须是幂等的 */
  nwsEnsure(s);
}

function sortResults(){
  const k = state.sort.key, dir = state.sort.dir;
  const src = (state.matched || state.results).slice();
  src.sort((a,b)=>{
    if(k==='name') return a.name.localeCompare(b.name,'zh')*dir;
    return (a[k]-b[k])*dir;
  });
  state.results = SET.scan.limit > 0 ? src.slice(0, SET.scan.limit) : src;
}
function refresh(){
  computeScores();
  const kw = state.kw.trim().toLowerCase();
  /* 搜索词是完整 6 位代码时不受筛选条件限制。
   * 原来必须先满足「A+B」这类条件才进 matched，于是池外票永远搜不出来 ——
   * 群里有人直接发个代码来查、自己想看一只不在池子里的票，都会扑空。 */
  const byCode = /^\d{6}$/.test(kw);
  state.matched = UNIVERSE.filter(s=>(byCode || matches(s))
    && (!kw || s.code.includes(kw) || s.name.toLowerCase().includes(kw)));
  state.results = state.matched.slice();
  sortResults();
  if(!state.selected || !state.results.some(s=>s.code===state.selected)){
    state.selected = state.results.length ? state.results[0].code : null;
  }
  renderHead();
  if(state.resMode === 'list'){ renderStats(); renderTable(); }
  else { renderStats(); renderPools(); }
  histAfterRefresh();               /* 记一期 + 顺手用日 K 结算上一期的次日表现 */
  renderDetail();
  if(VIEW === 'pool') renderPool();   /* 行情/条件一变，策略池的命中数要跟着变 */
  saveStrategyState();
  $('#resCount').textContent = state.results.length + (state.matched.length !== state.results.length ? ' / ' + state.matched.length : '');
  renderStgNow();
  if(state.stgMode === 'expr') renderExprStatus();
  /* 条件里用到涨停历史才去拉，拉完自己再 refresh 一次 */
  if(ztFieldsUsed() || state.resMode === 'pool') ensureZtHist();
  /* ⑤ B+2 要 5/10 日均线，只在分池视图下算，拉的是前 30 只的日K缓存 */
  if(state.resMode === 'pool') ensureB2();
  renderZtp();
}

/* ================= 玄学择时 · 六爻纳甲（娱乐功能） ================= */

/* ---------------- 1. 历法：节气 / 四柱 / 旬空 ---------------- */
const XY_GAN = ['甲','乙','丙','丁','戊','己','庚','辛','壬','癸'];
const XY_ZHI = ['子','丑','寅','卯','辰','巳','午','未','申','酉','戌','亥'];
const XY_ZHI_ELEM = {子:'水',丑:'土',寅:'木',卯:'木',辰:'土',巳:'火',午:'火',未:'土',申:'金',酉:'金',戌:'土',亥:'水'};
const XY_SHENG = {木:'火',火:'土',土:'金',金:'水',水:'木'};   /* 我生 */
const XY_KE    = {木:'土',火:'金',土:'水',金:'木',水:'火'};   /* 我克 */

/* a 对 b 的五行关系 */
function xyRel(a, b){
  if(a === b) return '同';
  if(XY_SHENG[a] === b) return '生';
  if(XY_KE[a] === b) return '克';
  if(XY_SHENG[b] === a) return '被生';
  return '被克';
}

/* 太阳视黄经（度）：Meeus 低精度公式，误差 < 0.01°，定节气足够 */
function xySunLon(jd){
  const T  = (jd - 2451545) / 36525;
  const L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
  const M  = (357.52911 + 35999.05029 * T - 0.0001537 * T * T) * Math.PI / 180;
  const C  = (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M)
           + (0.019993 - 0.000101 * T) * Math.sin(2 * M)
           + 0.000289 * Math.sin(3 * M);
  const lon = L0 + C;
  return ((lon % 360) + 360) % 360;
}
function xyJD(ms){ return ms / 86400000 + 2440587.5; }
function xyFromJD(jd){ return new Date((jd - 2440587.5) * 86400000); }

/* 十二「节」：换月看节不看气。zhi 是这个节之后所属的月支 */
const XY_JIE = [
  { n:'小寒', lon:285, m:1,  d:6, zhi:'丑' },
  { n:'立春', lon:315, m:2,  d:4, zhi:'寅' },
  { n:'惊蛰', lon:345, m:3,  d:6, zhi:'卯' },
  { n:'清明', lon:15,  m:4,  d:5, zhi:'辰' },
  { n:'立夏', lon:45,  m:5,  d:6, zhi:'巳' },
  { n:'芒种', lon:75,  m:6,  d:6, zhi:'午' },
  { n:'小暑', lon:105, m:7,  d:7, zhi:'未' },
  { n:'立秋', lon:135, m:8,  d:8, zhi:'申' },
  { n:'白露', lon:165, m:9,  d:8, zhi:'酉' },
  { n:'寒露', lon:195, m:10, d:8, zhi:'戌' },
  { n:'立冬', lon:225, m:11, d:7, zhi:'亥' },
  { n:'大雪', lon:255, m:12, d:7, zhi:'子' }
];
const XY_JIE_CACHE = {};
function xyJieTime(year, j){
  const k = year + ':' + j.n;
  if(XY_JIE_CACHE[k]) return XY_JIE_CACHE[k];
  /* 以公历近似日为初值，二分逼近到黄经正好等于目标值 */
  let lo = xyJD(new Date(year, j.m - 1, j.d).getTime()) - 6;
  let hi = lo + 12;
  const f = jd => {
    let d = xySunLon(jd) - j.lon;
    while(d > 180) d -= 360;
    while(d < -180) d += 360;
    return d;
  };
  for(let i = 0; i < 46; i++){
    const mid = (lo + hi) / 2;
    if(f(mid) < 0) lo = mid; else hi = mid;
  }
  const t = xyFromJD((lo + hi) / 2);
  XY_JIE_CACHE[k] = t;
  return t;
}

/* 儒略日序（只取到日，用当地日历日） */
function xyJDN(y, m, d){
  if(m <= 2){ y--; m += 12; }
  const A = Math.floor(y / 100), B = 2 - A + Math.floor(A / 4);
  return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + d + B - 1524;
}
/* 日柱：1900-01-31 之后都成立，基准 1949-10-01 = 甲子日 */
function xyDayIdx(date){
  const j = xyJDN(date.getFullYear(), date.getMonth() + 1, date.getDate());
  return ((j + 49) % 60 + 60) % 60;
}
/* 旬空：这一旬里轮不到的两个地支 */
function xyXunKong(dayIdx){
  const xun = Math.floor(dayIdx / 10) * 10;
  const used = {};
  for(let i = 0; i < 10; i++) used[(xun + i) % 12] = 1;
  const kong = [];
  for(let z = 0; z < 12; z++) if(!used[z]) kong.push(z);
  return kong;
}

/* 四柱：年柱以立春换年、月柱以节换月、日柱按儒略日、时柱五鼠遁 */
function xySiZhu(date){
  let y = date.getFullYear();
  if(date.getTime() < xyJieTime(y, XY_JIE[1]).getTime()) y -= 1;   /* XY_JIE[1] = 立春 */
  const yGan = ((y - 4) % 10 + 10) % 10;
  const yZhi = ((y - 4) % 12 + 12) % 12;

  const cands = [];
  for(const yy of [y - 1, y, y + 1]){
    for(const j of XY_JIE) cands.push({ j: j, at: xyJieTime(yy, j) });
  }
  cands.sort((a, b) => a.at - b.at);
  let jie = cands[0];
  for(let i = 0; i < cands.length; i++){
    if(cands[i].at.getTime() <= date.getTime()) jie = cands[i];
  }
  const mZhi = XY_ZHI.indexOf(jie.j.zhi);
  /* 五虎遁：甲己之年丙作首 —— 正月（寅月）天干 = (年干%5)*2+2 */
  const mGan = ((yGan % 5) * 2 + 2 + ((mZhi - 2 + 12) % 12)) % 10;

  const dIdx = xyDayIdx(date);

  /* 五鼠遁：甲己还加甲 —— 子时天干 = (日干%5)*2 */
  const hZhi = Math.floor(((date.getHours() + 1) % 24) / 2);
  const hGan = (((dIdx % 10) % 5) * 2 + hZhi) % 10;

  return {
    year:  { gan: yGan, zhi: yZhi, text: XY_GAN[yGan] + XY_ZHI[yZhi] },
    month: { gan: mGan, zhi: mZhi, text: XY_GAN[mGan] + XY_ZHI[mZhi] },
    day:   { gan: dIdx % 10, zhi: dIdx % 12, idx: dIdx, text: XY_GAN[dIdx % 10] + XY_ZHI[dIdx % 12] },
    hour:  { gan: hGan, zhi: hZhi, text: XY_GAN[hGan] + XY_ZHI[hZhi] },
    kong:  xyXunKong(dIdx),
    jie:   jie.j,
    jieAt: jie.at,
    at:    date
  };
}

/* ---------------- 2. 卦体：八卦 / 六十四卦 / 八宫 / 世应 ---------------- */
const XY_TRI = ['乾','兑','离','震','巽','坎','艮','坤'];
const XY_TRI_ELEM = {乾:'金',兑:'金',离:'火',震:'木',巽:'木',坎:'水',艮:'土',坤:'土'};
const XY_TRI_BITS = {
  乾:[1,1,1], 兑:[1,1,0], 离:[1,0,1], 震:[1,0,0],
  巽:[0,1,1], 坎:[0,1,0], 艮:[0,0,1], 坤:[0,0,0]
};
/* 三位爻值（初→三，阳=1）→ XY_TRI 下标 */
const XY_V2T = [7, 3, 5, 1, 6, 2, 4, 0];

/* 六十四卦名：[上卦][下卦]，下标按 XY_TRI 顺序 */
const XY_NAMES = [
  ['乾为天','天泽履','天火同人','天雷无妄','天风姤','天水讼','天山遁','天地否'],
  ['泽天夬','兑为泽','泽火革','泽雷随','泽风大过','泽水困','泽山咸','泽地萃'],
  ['火天大有','火泽睽','离为火','火雷噬嗑','火风鼎','火水未济','火山旅','火地晋'],
  ['雷天大壮','雷泽归妹','雷火丰','震为雷','雷风恒','雷水解','雷山小过','雷地豫'],
  ['风天小畜','风泽中孚','风火家人','风雷益','巽为风','风水涣','风山渐','风地观'],
  ['水天需','水泽节','水火既济','水雷屯','水风井','坎为水','水山蹇','水地比'],
  ['山天大畜','山泽损','山火贲','山雷颐','山风蛊','山水蒙','艮为山','山地剥'],
  ['地天泰','地泽临','地火明夷','地雷复','地风升','地水师','地山谦','坤为地']
];

/* 京房八宫卦序：本宫 → 一世 → 二世 → 三世 → 四世 → 五世 → 游魂 → 归魂 */
const XY_GONG_LIST = [
  { g:'乾', elem:'金', list:['乾为天','天风姤','天山遁','天地否','风地观','山地剥','火地晋','火天大有'] },
  { g:'坎', elem:'水', list:['坎为水','水泽节','水雷屯','水火既济','泽火革','雷火丰','地火明夷','地水师'] },
  { g:'艮', elem:'土', list:['艮为山','山火贲','山天大畜','山泽损','火泽睽','天泽履','风泽中孚','风山渐'] },
  { g:'震', elem:'木', list:['震为雷','雷地豫','雷水解','雷风恒','地风升','水风井','泽风大过','泽雷随'] },
  { g:'巽', elem:'木', list:['巽为风','风天小畜','风火家人','风雷益','天雷无妄','火雷噬嗑','山雷颐','山风蛊'] },
  { g:'离', elem:'火', list:['离为火','火山旅','火风鼎','火水未济','山水蒙','风水涣','天水讼','天火同人'] },
  { g:'坤', elem:'土', list:['坤为地','地雷复','地泽临','地天泰','雷天大壮','泽天夬','水天需','水地比'] },
  { g:'兑', elem:'金', list:['兑为泽','泽水困','泽地萃','泽山咸','水山蹇','地山谦','雷山小过','雷泽归妹'] }
];
/* 世爻位置：本宫六世、一二三四五世、游魂四世、归魂三世 */
const XY_SHI_POS = [6, 1, 2, 3, 4, 5, 4, 3];
/* 六冲卦：八纯卦 + 天雷无妄 + 雷天大壮 */
const XY_CHONG_GUA = {'乾为天':1,'兑为泽':1,'离为火':1,'震为雷':1,'巽为风':1,'坎为水':1,'艮为山':1,'坤为地':1,'天雷无妄':1,'雷天大壮':1};
/* 六合卦 */
const XY_HE_GUA = {'天地否':1,'地天泰':1,'山泽损':1,'泽山咸':1,'水泽节':1,'泽水困':1,'火山旅':1,'山火贲':1};

const XY_GUA = {};
(function buildGua(){
  const byName = {};
  for(let u = 0; u < 8; u++){
    for(let l = 0; l < 8; l++){
      const nm = XY_NAMES[u][l];
      byName[nm] = {
        name: nm,
        upper: XY_TRI[u],
        lower: XY_TRI[l],
        bits: XY_TRI_BITS[XY_TRI[l]].concat(XY_TRI_BITS[XY_TRI[u]])
      };
    }
  }
  XY_GONG_LIST.forEach(g => {
    g.list.forEach((nm, i) => {
      const o = byName[nm];
      if(!o) return;
      const shi = XY_SHI_POS[i];
      XY_GUA[nm] = Object.assign(o, {
        gong: g.g,
        gongElem: g.elem,
        shi: shi,
        ying: ((shi + 2) % 6) + 1,
        chong: !!XY_CHONG_GUA[nm],
        he: !!XY_HE_GUA[nm]
      });
    });
  });
})();

/* ---------------- 3. 纳甲 / 六亲 / 六神 / 伏神 ---------------- */
/* 京房纳甲：阳卦顺、阴卦逆，内卦三爻取本宫，外卦三爻取对宫 */
const XY_NAJIA = {
  乾: { in:['甲子','甲寅','甲辰'], out:['壬午','壬申','壬戌'] },
  坤: { in:['乙未','乙巳','乙卯'], out:['癸丑','癸亥','癸酉'] },
  震: { in:['庚子','庚寅','庚辰'], out:['庚午','庚申','庚戌'] },
  巽: { in:['辛丑','辛亥','辛酉'], out:['辛未','辛巳','辛卯'] },
  坎: { in:['戊寅','戊辰','戊午'], out:['戊申','戊戌','戊子'] },
  离: { in:['己卯','己丑','己亥'], out:['己酉','己未','己巳'] },
  艮: { in:['丙辰','丙午','丙申'], out:['丙戌','丙子','丙寅'] },
  兑: { in:['丁巳','丁卯','丁丑'], out:['丁亥','丁酉','丁未'] }
};

function xyNaJia(gua){
  const a = XY_NAJIA[gua.lower].in.concat(XY_NAJIA[gua.upper].out);
  return a.map(s => ({ gan: s[0], zhi: s[1], elem: XY_ZHI_ELEM[s[1]] }));
}

/* 六亲：以卦宫五行为「我」 */
function xyLiuQin(gongElem, elem){
  if(elem === gongElem) return '兄弟';
  if(XY_SHENG[gongElem] === elem) return '子孙';
  if(XY_KE[gongElem] === elem) return '妻财';
  if(XY_KE[elem] === gongElem) return '官鬼';
  return '父母';
}

/* 六神：甲乙起青龙、丙丁起朱雀、戊勾陈、己腾蛇、庚辛白虎、壬癸玄武 */
const XY_LIUSHEN = ['青龙','朱雀','勾陈','腾蛇','白虎','玄武'];
function xyLiuShenStart(dayGan){
  return [0,0,1,1,2,3,4,4,5,5][dayGan] || 0;
}

/* 本宫首卦（八纯卦）的六亲，用来找伏神 */
function xyPureLines(gong){
  const g = XY_GONG_LIST.filter(x => x.g === gong)[0];
  const o = XY_GUA[g.list[0]];
  return xyNaJia(o).map((n, i) => ({
    pos: i + 1, zhi: n.zhi, elem: n.elem,
    liuqin: xyLiuQin(g.elem, n.elem)
  }));
}

/* 装卦：六爻的干支、五行、六亲、六神、世应、旬空 */
function xyLines(gua, sz){
  const nj = xyNaJia(gua);
  const start = sz ? xyLiuShenStart(sz.day.gan) : 0;
  return nj.map((n, i) => ({
    pos: i + 1,
    gan: n.gan,
    zhi: n.zhi,
    elem: n.elem,
    yao: gua.bits[i],                       /* 1 阳 0 阴 */
    liuqin: xyLiuQin(gua.gongElem, n.elem),
    liushen: XY_LIUSHEN[(start + i) % 6],
    shi: gua.shi === i + 1,
    ying: gua.ying === i + 1,
    kong: sz ? sz.kong.indexOf(XY_ZHI.indexOf(n.zhi)) >= 0 : false
  }));
}

/* ---------------- 5. 交易日：目标恒为「下一个交易日」 ---------------- */
/* 周末固定休市；下面这张表放 A 股节假日（补一次管一年）。
 * 之所以要表：光按周一~周五推，国庆/春节会算错成交易日。 */
const XY_HOLIDAY = {
  '2026-01-01':1, '2026-01-02':1,
  '2026-02-16':1, '2026-02-17':1, '2026-02-18':1, '2026-02-19':1, '2026-02-20':1, '2026-02-23':1,
  '2026-04-06':1,
  '2026-05-01':1, '2026-05-04':1, '2026-05-05':1,
  '2026-06-19':1,
  '2026-09-25':1,
  '2026-10-01':1, '2026-10-02':1, '2026-10-05':1, '2026-10-06':1, '2026-10-07':1, '2026-10-08':1
};
function xyDateKey(d){
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function xyIsTradeDay(d){
  const w = d.getDay();
  if(w === 0 || w === 6) return false;
  return !XY_HOLIDAY[xyDateKey(d)];
}
function xyNextTradeDay(from, n){
  const d = new Date(from.getTime());
  d.setHours(0, 0, 0, 0);
  let left = (n == null ? 1 : n), guard = 0;
  while(left > 0 && guard++ < 500){
    d.setDate(d.getDate() + 1);
    if(xyIsTradeDay(d)) left--;
  }
  return d;
}
function xyPrevTradeDay(from, n){
  const d = new Date(from.getTime());
  d.setHours(0, 0, 0, 0);
  let left = (n == null ? 1 : n), guard = 0;
  while(left > 0 && guard++ < 500){
    d.setDate(d.getDate() - 1);
    if(xyIsTradeDay(d)) left--;
  }
  return d;
}
const XY_WEEK = ['日','一','二','三','四','五','六'];
function xyDayText(d){
  return xyDateKey(d) + '（周' + XY_WEEK[d.getDay()] + '）';
}

/* ---------------- 6. 排盘（机械层）：给定六爻，装出完整卦盘 ---------------- */
const XY_JIN = {'亥':'子','寅':'卯','巳':'午','申':'酉','丑':'辰','辰':'未','未':'戌','戌':'丑'};
const XY_TUI = {'子':'亥','卯':'寅','午':'巳','酉':'申','辰':'丑','未':'辰','戌':'未','丑':'戌'};
const XY_CHONG_ZHI = a => (a + 6) % 12;
/* 三合局：申子辰水、亥卯未木、寅午戌火、巳酉丑金。
 * 「半合」就是日辰/月建与用神同属一局 —— 六爻里算有暗助，不能当普通生克看。 */
const XY_SANHE = { 水:'申子辰', 木:'亥卯未', 火:'寅午戌', 金:'巳酉丑' };
function xyBanHe(a, b, elem){
  const g = XY_SANHE[elem];
  return !!g && a !== b && g.indexOf(a) >= 0 && g.indexOf(b) >= 0;
}
function xyClamp(v, a, b){ return Math.max(a, Math.min(b, v)); }
/* 打分项统一留一位小数：权重折算（0.35 / 0.45 这类）会算出 4.8999999999999995 这种长尾，
 * 详情页直接摊给用户看，不修就太难看。 */
function xyR1(v){ return Math.round((Number(v) || 0) * 10) / 10; }

/* 三枚铜钱：和 → 组合（6 三背、7 一背两字、8 两背一字、9 三字） */
function xyCoinsOf(sum){
  if(sum === 6) return [2, 2, 2];
  if(sum === 7) return [3, 2, 2];
  if(sum === 8) return [3, 3, 2];
  return [3, 3, 3];
}

/* 六爻值 → 卦。yao 顺序为初爻→上爻；coins 有就照实显示，没有就按和值还原 */
function xyCastFromYao(yao, coins){
  const isYang = v => (v === 7 || v === 9);
  const ben  = yao.map(v => isYang(v) ? 1 : 0);
  const bian = yao.map(v => v === 9 ? 0 : (v === 6 ? 1 : (isYang(v) ? 1 : 0)));
  const triIdx = bits => XY_V2T[bits[0] + bits[1] * 2 + bits[2] * 4];
  const nameOf = bits => XY_NAMES[triIdx([bits[3], bits[4], bits[5]])][triIdx([bits[0], bits[1], bits[2]])];
  return {
    yao: yao,
    trace: yao.map((v, i) => ({ sum: v, coins: (coins && coins[i]) || xyCoinsOf(v) })),
    ben: ben,
    bian: bian,
    benName: nameOf(ben),
    bianName: nameOf(bian),
    dong: yao.map((v, i) => (v === 6 || v === 9) ? i + 1 : 0).filter(Boolean)
  };
}

/* 确定性伪随机：同一个种子永远同一条随机序列，用来保证「同一天同一只票同一卦」 */
function xyHash(str){
  let h = 2166136261;
  const t = String(str || '');
  for(let i = 0; i < t.length; i++){ h ^= t.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function xyRand(seed){
  let a = seed >>> 0;
  return function(){
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/* 月建对用神的旺衰：旺相休囚死 */
function xyWangShuai(mElem, elem){
  const r = xyRel(mElem, elem);
  if(r === '同')   return { label:'旺', d: 8 };
  if(r === '生')   return { label:'相', d: 6 };
  if(r === '被生') return { label:'休', d: -2 };
  if(r === '被克') return { label:'囚', d: -4 };
  return { label:'死', d: -7 };
}

/* 装卦：给定六爻 + 四柱 + 目标日，产出完整盘面 */
function xyBuild(s, yao, sz, target, src, coins){
  const cast = xyCastFromYao(yao, coins);
  const ben  = XY_GUA[cast.benName];
  const bian = XY_GUA[cast.bianName];
  const lines = xyLines(ben, sz);
  const bianLines = xyLines(bian, sz);

  lines.forEach(l => {
    if(cast.dong.indexOf(l.pos) >= 0){
      l.moving = true;
      const b = bianLines[l.pos - 1];
      l.bianZhi = b.zhi;
      l.bianElem = b.elem;
      l.bianLiuQin = xyLiuQin(ben.gongElem, b.elem);
    }
  });

  /* 伏神：本卦缺哪个六亲，就从本宫首卦同一爻位借 */
  const present = {};
  lines.forEach(l => { present[l.liuqin] = 1; });
  const fu = {};
  if(Object.keys(present).length < 5){
    xyPureLines(ben.gong).forEach(p => {
      if(!present[p.liuqin] && !fu[p.pos]) fu[p.pos] = p;
    });
  }

  /* 月建 / 日辰的五行：用神取舍和旺衰都要用，先算出来 */
  const yueElem = XY_ZHI_ELEM[XY_ZHI[sz.month.zhi]];
  const riElem = XY_ZHI_ELEM[XY_ZHI[sz.day.zhi]];

  /* 用神：测财以妻财为用。
   * 《增删卜易》用神多现的取舍次序：动者 → 持世者 → 临日月者 → 旺相不空破者 → 首见。
   * 老版本只做到「动 → 持世 → 首见」，中间两层漏了，结果两只财爻里常常挑中
   * 月破日冲的那一只，把一只本来有气的票断成无财 —— 这是六爻跟另外两法对不上的主因。 */
  const cai = lines.filter(l => l.liuqin === '妻财');
  let yong, yongFu = false;
  if(cai.length){
    const ziOf = l => XY_ZHI.indexOf(l.zhi);
    const isPo = l => XY_CHONG_ZHI(sz.month.zhi) === ziOf(l) || XY_CHONG_ZHI(sz.day.zhi) === ziOf(l);
    const wangOf = l => xyWangShuai(yueElem, l.elem).d + xyWangShuai(riElem, l.elem).d;
    yong = cai.filter(l => l.moving)[0]
        || cai.filter(l => l.shi)[0]
        || cai.filter(l => ziOf(l) === sz.month.zhi || ziOf(l) === sz.day.zhi)[0]
        || cai.filter(l => !l.kong && !isPo(l)).sort((a, b) => wangOf(b) - wangOf(a))[0]
        || cai[0];
  } else {
    const p = xyPureLines(ben.gong).filter(x => x.liuqin === '妻财')[0];
    yong = { pos: p.pos, zhi: p.zhi, elem: p.elem, liuqin:'妻财', kong:false, fu:true };
    yongFu = true;
  }

  /* 本地旺衰表：详情页摊给用户看，方便对照 DeepSeek 的断语 */
  const yz = XY_ZHI.indexOf(yong.zhi);
  const F = [];
  const add = (k, v, d) => { F.push({ k: k, v: v, d: xyR1(d) }); };

  const ws = xyWangShuai(yueElem, yong.elem);
  const DW = XY_SELF_W.liuYong;                 /* 用神旺衰的收敛系数，见 XY_SELF_W */
  add('月建 ' + sz.month.text, '用神' + ws.label, Math.round(ws.d * DW * 10) / 10);

  /* 月破：用神地支被月建所冲。破则无力，纵有生扶也要打折。
   * 传统断法里月破与日破并列，老版本只判了日破（下面日辰那段），漏了月破。 */
  if(XY_CHONG_ZHI(sz.month.zhi) === yz) add('月建 ' + sz.month.text, '月破（冲用）', Math.round(-5 * DW * 10) / 10);

  /* 日辰就是「要断的那一天」—— 值、冲、六合、半合、生克，逐级判一次，不重复扣分。
   * （老版本这里判日辰、后面又判一次「应期」，同一件事扣两遍，把概率压得太低。） */
  const dayZhi = XY_ZHI[sz.day.zhi];
  const dd = v => Math.round(v * DW * 10) / 10;
  if(sz.day.zhi === yz) add('日辰 ' + sz.day.text, '日建临用', dd(6));
  else if(XY_CHONG_ZHI(sz.day.zhi) === yz) add('日辰 ' + sz.day.text, '日破（冲用）', dd(-6));
  else if((sz.day.zhi + yz) % 12 === 1) add('日辰 ' + sz.day.text, '日合', dd(4));
  else if(xyBanHe(dayZhi, XY_ZHI[yz], yong.elem)) add('日辰 ' + sz.day.text, '与用神半合' + yong.elem + '局', dd(5));
  else {
    const r = xyRel(riElem, yong.elem);
    if(r === '生') add('日辰 ' + sz.day.text, '生用', dd(6));
    else if(r === '同') add('日辰 ' + sz.day.text, '扶用', dd(4));
    else if(r === '克') add('日辰 ' + sz.day.text, '克用', dd(-6));
    else if(r === '被克') add('日辰 ' + sz.day.text, '受用神制', dd(2));
  }

  if(yong.kong) add('旬空', '用神落空', -8);
  if(yong.moving){
    add('用神发动', '财动', 4);
    if(yong.bianZhi){
      const rr = xyRel(yong.bianElem, yong.elem);
      if(rr === '生') add('变爻 ' + yong.bianZhi, '化回头生', 5);
      else if(rr === '克') add('变爻 ' + yong.bianZhi, '化回头克', -6);
      if(XY_JIN[yong.zhi] === yong.bianZhi) add('变爻 ' + yong.bianZhi, '化进神', 4);
      if(XY_TUI[yong.zhi] === yong.bianZhi) add('变爻 ' + yong.bianZhi, '化退神', -4);
    }
  }

  /* 动爻：忌神动是劫财，但「兄弟动化财」是先把筹码抢走再回流 —— 断成先争后聚，不能一刀切扣分 */
  const moving = q => lines.filter(l => l.moving && l.liuqin === q);
  moving('子孙').forEach(l => add('子孙发动', '原神生财', 5));
  moving('兄弟').forEach(l => {
    if(l.bianLiuQin === '妻财') add('兄弟动化财', '先争后聚', 2);
    else if(l.bianLiuQin === '子孙') add('兄弟动化子孙', '忌神化原神', 0);
    else add('兄弟发动', '忌神劫财', -7);
  });
  moving('父母').forEach(l => add('父母发动', '仇神耗身', -3));
  moving('官鬼').forEach(l => add('官鬼发动', '阻力/波动', -3));

  /* 安静但旺相的爻也要算：子孙旺就是买盘在，兄弟旺就是抛压在 */
  const isWang = elem => {
    let n = 0;
    if(xyWangShuai(yueElem, elem).d > 0) n++;
    const rr = xyRel(riElem, elem);
    if(rr === '生' || rr === '同') n++;
    return n >= 2;
  };
  if(!moving('子孙').length){
    const zs = lines.filter(l => l.liuqin === '子孙' && !l.kong && isWang(l.elem));
    if(zs.length) add('子孙旺相', '买盘在（' + zs[0].zhi + zs[0].elem + '）', 3);
  }
  if(!moving('兄弟').length){
    const xd = lines.filter(l => l.liuqin === '兄弟' && !l.kong && isWang(l.elem));
    if(xd.length) add('兄弟旺相', '抛压在（' + xd[0].zhi + xd[0].elem + '）', -3);
  }

  const shiLine = lines.filter(l => l.shi)[0];
  if(shiLine){
    if(shiLine.liuqin === '妻财') add('世爻 ' + shiLine.zhi, '财持世', 5);
    if(shiLine.kong) add('世爻 ' + shiLine.zhi, '世空', -3);
  }
  /* 财与世的关系 —— 六爻断财的核心判据，老版本整个漏了。
   * 《增删卜易》求财章：「财爻生世合世，财来就我；财爻克世，财不来；世克财，可求；
   * 世生财，我去就财，费力。」这一层正是梅花「体用生克」在六爻里的对应物：
   * 世即体、财即用，缺了它，两法就各说各话，一个只看财爻旺衰、一个只看体用方向。 */
  if(shiLine && !yongFu && shiLine.liuqin !== '妻财'){
    const cr = xyRel(yong.elem, shiLine.elem);          /* 财 对 世 */
    if(cr === '生')       add('财世', '财生世，财来就我', 8);
    else if(cr === '同')  add('财世', '财世比和，得财平顺', 5);
    else if(cr === '克')  add('财世', '财克世，财不来', -8);
    else if(xyRel(shiLine.elem, yong.elem) === '克') add('财世', '世克财，可求', 6);
    else                  add('财世', '世生财，我去就财，费力', -5);
  }
  /* 世应：世为求测者（我），应为所问之事与外部环境。
   * 应生世为外力来助，应克世为受制于外，世克应为我能制事，比和为同气相求。
   * 老版本只看了「财持世 / 世空」，世应这一层没判。 */
  const yingLine = lines.filter(l => l.ying)[0];
  if(shiLine && yingLine){
    const sr = xyRel(shiLine.elem, yingLine.elem);
    if(sr === '被生')      add('世应', '应生世，外力助我', 3);
    else if(sr === '同')   add('世应', '世应比和，同气相求', 1);
    else if(sr === '克')   add('世应', '世克应，我能制事', 2);
    else if(sr === '被克') add('世应', '应克世，受制于外', -3);
    else                   add('世应', '世生应，我耗于外', -2);
  }
  /* 六神修饰：只加在「用神」这一爻上，且权重压到 ±1.5 以内。
   * 六神是修饰不是判据 —— 青龙主喜、白虎主凶这类不能单独定吉凶，
   * 否则一只票的涨跌就由日干起了什么神决定，那是胡来。 */
  if(yong && yong.liuqin){
    const shenLine = lines.filter(l => l.pos === yong.pos)[0];
    if(shenLine){
      const SW = { 青龙: 1.5, 朱雀: 0, 勾陈: -0.5, 腾蛇: -1, 白虎: -1.5, 玄武: -1 };
      const d = SW[shenLine.liushen];
      if(d) add('六神', '用神临' + shenLine.liushen, d);
    }
  }
  /* 卦之冲合已并入「卦气」（见 xyGuaQi），此处不再重复扣分。
   * 玄一的卦气倍率是 0（回到 v2.7 之前「只看用神旺衰」的口径），这时干脆不生成这几项 ——
   * 否则因子表里会挂一排 +0.0 的空行，看着像算了却没算。 */
  if(XY_GUAQI_W.liu){
    const gq = xyGuaQi({ benName: cast.benName, bianName: cast.bianName }, sz);
    gq.factors.forEach(f => add(f.k, f.v, Math.round(f.d * XY_GUAQI_W.liu * 10) / 10));
  }

  /* 打分 → 概率：系数压得比原来缓一些，让结果集中在 40~70 这段，
   * 不至于一个 -6 就掉到 30% 以下（玄学本来就该是「倾向」而不是「断言」）。 */
  const score = F.reduce((a, f) => a + f.d, 0);
  const refUp = xyClamp(50 + score * xyTpl().pUp, 5, 96);
  const refZt = xyClamp(1.5 + Math.max(0, score) * xyTpl().pZt, 1, 40);

  return {
    s: s, cast: cast, ben: ben, bian: bian, lines: lines, fu: fu,
    yong: yong, yongFu: yongFu, src: src || 'local', target: target,
    factors: F, score: score,
    ref: { up: refUp, zt: refZt, ws: ws, yqHit: [] }
  };
}

/* ---------------- 7. 三套体系：周易 / 六爻 / 梅花，全部本地断卦 ---------------- */
const XY = {
  open: false,
  sys: 'liu',            /* zhou 周易 / liu 六爻 / mei 梅花 */
  tpl: 'x2',             /* x1 玄一（v2.7 之前的三法各断） / x2 玄二（卦气主轴，当前口径） */
  view: 'list',
  pool: 1,
  days: 3,               /* 往后连算几个交易日（面板上可选 1 / 3 / 5） */
  rows: [],
  all: 0,
  offset: 0,             /* 目标日窗口前后挪 */
  msg: '',
  at: null,              /* 起卦那一刻（整个面板生命周期内固定，跨日才刷新） */
  sz: null,              /* 起卦日的四柱（年月日取用；时柱只是顺带算出来的，不进断卦） */
  dayList: [],           /* 未来 N 个交易日 */
  target: null,
  sel: null,
  hdate: '',             /* 非空 = 正在回看这一天的测算（YYYY-MM-DD） */
  /* 单票模式：只算这一只，算完直接进详情页，不铺榜单。
   * 机器人那边「@我 002536 周易1」走的就是这条路 —— 群里问卦的人要的是
   * 这一只票的卦，不是它所在那一池的排名；而且池外票根本点不到榜单行。 */
  only: '',
  xyLast: 'liu',         /* 上次用的卦法 */
  shu: false,            /* 「数一」是否叠加在当前卦法上（可与六爻/梅花/周易同时点亮） */
  trend: false,          /* 「数二」同上 —— 与数一互斥：两套都是「第二段」，不能同时当第二段 */
  /* 异步轮次号：每开一次测算就 +1。拉日 K 是慢活，用户中途关掉模型 / 换池子 /
   * 换窗口都会再开一次，旧的那次回来时必须认得出自己已经过期 —— 否则它会把
   * 新结果覆盖成旧的一屏（表头是数二，行却是数一算的）。 */
  seq: 0,
  /* 回看分两种：
   *   false —— 那天打开过面板，整屏 HTML 原样存着，贴回来就是当时的样子；
   *   true  —— 那天没存（存档只在当天打开面板时才写），拿「策略历史」里那一期的
   *            池子重算一遍。卦只由「代码 + 目标日干支」决定，所以卦跟那天一样，
   *            但断法系数是当前版本的，表头必须标明是重算。 */
  replay: false
};

/* ---------------- 玄学测算存档 ----------------
 * 每天算出来的结果存一份，第二天还能翻回来对答案。
 * 存的是渲染好的那段 HTML —— 断卦字段太多，重建一遍容易跟当时看到的对不上；
 * 回看时只当静态表格用，点行不跳详情。
 */
/* 只留最近 10 个交易日的数据 —— 策略历史、玄学存档、数一记忆统一按这个来。
 * 按「日期」裁，不按「条数」：同一天可能有好几条（不同卦法 / 不同池子），
 * 按条数裁会出现「留了 10 条，其实只覆盖 2 天」。 */
const KEEP_DAYS = 10;
function trimByDays(list, n){
  const keep = n || KEEP_DAYS;
  if(!list || !list.length) return list || [];
  const days = [];
  list.forEach(x => { if(x && x.date && days.indexOf(x.date) < 0) days.push(x.date); });
  if(days.length <= keep) return list;
  days.sort();
  const set = {};
  days.slice(-keep).forEach(d => set[d] = 1);
  return list.filter(x => x && set[x.date]);
}

const LS_XYH = 'alpha.xyhist';
const XYH_MAX = KEEP_DAYS;          /* 只留 10 个交易日 */
const XYH = { list: [], loaded: false };
/* 回看时当前正展示的那份存档。renderXySz 要拿它的体系 / 池子 / 存档时刻写表头 */
let XYH_CUR = null;

function xyhLoad(){
  if(XYH.loaded) return;
  XYH.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_XYH) || 'null');
    XYH.list = (o && Array.isArray(o.list)) ? o.list.filter(x => x && x.date && x.html) : [];
  }catch(e){ XYH.list = []; }
}

function xyhPut(date, meta, html){
  xyhLoad();
  const rec = {
    date: date, sys: meta.sys, pool: meta.pool, span: meta.span,
    day0: meta.day0 || '', n: meta.n, html: html, at: Date.now()
  };
  /* 同一天同一套参数只留最新一份。day0 也要比 —— ◀ ▶ 挪过窗口之后
   * 断的是另一天，那不是同一期，不能互相覆盖。 */
  const same = x => x.date === date && x.sys === rec.sys && x.pool === rec.pool
    && x.span === rec.span && (x.day0 || '') === rec.day0;
  const i = XYH.list.findIndex(same);
  if(i >= 0) XYH.list[i] = rec; else XYH.list.push(rec);
  XYH.list.sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  XYH.list = trimByDays(XYH.list, XYH_MAX);
  /* localStorage 一般只给 5 MB，全市场那一池一次就几十 KB。
   * 超了就从最旧的开始丢 —— 宁可少存几天，也不要整条写不进去、连今天都没存档。 */
  let raw = JSON.stringify({ v: 1, list: XYH.list });
  while(raw.length > 1600000 && XYH.list.length > 1){
    XYH.list.shift();
    raw = JSON.stringify({ v: 1, list: XYH.list });
  }
  try{ lsSet(LS_XYH, raw); }catch(e){}
}

/* 把当前这一屏存下来。正在看历史时不要再存，否则会把旧的那期盖掉。
 * 数一不存整屏 HTML：它那一屏是「一小组数字」（α/β/σ + 每只票的 M / 概率），
 * 存 HTML 既占地方又不能重新排序，所以走 shusPut 那条轻量通道（见上方「记忆模型」）。 */
function xyhSnap(){
  if(XY.hdate || xyModelOn() || XY.view !== 'list' || !XY.rows.length) return;
  /* 全市场全量时一屏几千行，innerHTML 有好几 MB，塞进 localStorage
   * 会把配额直接撑爆（其他存档也跟着写不进去）。这种全量表也没人回看，
   * 只存池子级别的那几期 —— 那才是需要「明天翻回来对答案」的东西。 */
  if(XY.rows.length > 200) return;
  const body = $('#xyBody');
  if(!body || !body.innerHTML) return;
  xyhPut(xyDateKey(XY.at), {
    sys: XY.sys, pool: XY.pool, span: XY.days, n: XY.rows.length,
    day0: XY.dayList && XY.dayList[0] ? xyDateKey(XY.dayList[0].date) : ''
  }, body.innerHTML);
}

function xyhDates(){
  xyhLoad();
  const seen = {}, out = [];
  XYH.list.forEach(x => { if(!seen[x.date]){ seen[x.date] = 1; out.push(x.date); } });
  return out.sort((a, b) => a < b ? 1 : -1);     /* 新的在前 */
}

/* 回看时找这一天的存档：先按「同体系 + 同池子」，再退到「同体系任意池子」。
 * 找到之后把面板的池子和连算天数同步成存档里的那一套 ——
 * 否则顶栏写着 A+B、表却是 B+2 的，看着像算错了。
 * 同体系一份都没有就返回 null，让界面明说「这一天没存这个体系」，
 * 不要拿别的体系顶上 —— 那比空着更误导。 */
function xyhPick(date, sync){
  xyhLoad();
  const pool = XYH.list.filter(x => x.date === date);
  if(!pool.length) return null;
  /* 同一天可能存了好几份（◀ ▶ 挪过窗口），取最新存的那份 */
  const newest = arr => arr.sort((a, b) => (b.at || 0) - (a.at || 0))[0];
  const rec = newest(pool.filter(x => x.sys === XY.sys && x.pool === XY.pool))
           || newest(pool.filter(x => x.sys === XY.sys))
           || null;
  if(!rec) return null;
  /* 只有「刚翻到这一天、还在看存档」的时候才把池子 / 连算对齐成存档里的那套。
   * 用户一旦点了池子或连算天数，面板已经切成「按当期池子重算」，
   * 这时候再同步就是把人家刚点的选择改回去 —— 表现正是
   * 「点 3 天没反应，一下又跳回 1 天」。 */
  if(sync !== false){
    XY.pool = rec.pool;
    if(rec.span) XY.days = rec.span;
  }
  return rec;
}

const XY_SYS_NAME = { zhou: '周易', liu: '六爻', mei: '梅花', shu: '数一' };
const XY_POOL_NAME = { 0:'全市场', 1:'A+B', 2:'A+C', 3:'A+D', 4:'A+E', 5:'B+2' };

/* ---------------- 按「策略历史」里的那一期重算 ----------------
 * 玄学存档是「那天打开面板才写一份」（见 xyhSnap），所以更早的期数天然没有。
 * 但断卦不依赖任何行情快照：卦只由「代码 + 目标日干支 / 农历」决定，
 * 只要那一期的池子还在（策略历史里存着代码、名称、当日涨幅），就能原样重算出来。
 * 这样「昨天交互筛出来的票，玄学怎么断的」才看得见 —— 而不是一句「没有存档」。
 */
function xyReplayScope(p, pool){
  return ((p && p.pools && p.pools[pool]) || []).map(x => ({
    code: x.code, name: x.name, chg: x.chg, ztLast: pool
  }));
}
/* 回看重算时，池子胶囊上的数字要按那一期算，不能按今天算 */
function xyReplayCounts(){
  const c = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const p = histPeriodOf(XY.hdate);
  if(p) HIST_KEYS.forEach(k => { c[k] = (p.pools[k] || []).length; });
  return c;
}
/* 按某一天的池子重算一屏。返回 false 表示那一期没有可用的池子。
 * strict = true 表示「池子是用户自己点的」，那天这个池子空着就照实说空，
 * 不要偷偷换到别的池 —— 点了 A+E 却出来 A+B 的票，比空着更容易看错。 */
function xyReplayRun(date, strict){
  /* 数一 / 数二走的是另一条路（xyShuReplay / xyTrReplay）：它们的行是用日 K 拟合出来的，
   * 不是卦，不能拿卦法的重算流程去填。这里挡一道，防止误把卦行塞进数值表。 */
  if(xyModelOn()) return false;
  histLoad();
  const p = histPeriodOf(date);
  /* 单票模式不需要那一期的池子记录：卦只由「代码 + 那天干支」决定。
   * 往期没进池、或那期压根没存过，照样能按那天起卦。 */
  if(!p && !XY.only) return false;

  /* 进来时当前这个池子那天可能是空的（策略条件天天不同），先换到那天第一个有票的池 */
  let pool = XY.pool;
  let list = xyReplayScope(p, pool);
  /* 单票模式：卦只跟「代码 + 那天的干支」有关，跟它在不在那期池子里无关。
   * 所以直接从全市场锁那一只，不看池子 —— 否则「往期没进池」就再也算不出卦了。 */
  if(XY.only){
    const one = UNIVERSE.filter(s => s.code === XY.only);
    if(!one.length) return false;
    list = one;
  } else if(!list.length && !strict){
    const k = HIST_KEYS.filter(k => xyReplayScope(p, k).length)[0];
    if(!k) return false;
    pool = k;
    list = xyReplayScope(p, pool);
  }

  xyApplyTpl();          /* 断法系数先落地：重算用的是当前模板，表头会标注 */
  XY.replay = true;
  XY.hdate = date;
  XY.pool = pool;
  XY.view = 'list';
  XY.sel = null;
  XY.msg = '';
  /* 起卦日 = 那一期的日期；断卦日仍然是「起卦日之后的交易日」，与当天口径一致 */
  XY.at = new Date(date + 'T12:00:00');
  XY.sz = xySiZhu(XY.at);
  let base = XY.at;
  if(XY.offset > 0) base = xyNextTradeDay(XY.at, XY.offset);
  else if(XY.offset < 0) base = xyPrevTradeDay(XY.at, -XY.offset);
  XY.dayList = xyDayList(base, XY.days);
  XY.target = XY.dayList[0];

  XY.all = list.length;
  const build = XY.sys === 'zhou' ? xyZhouRow : (XY.sys === 'mei' ? xyMeiRow : xyLiuRow);
  XY.rows = list.map((s, i) => {
    const r = build(s);
    r.seq = i;
    return r;
  });
  XY.rows.sort((a, b) => (b.agg.score - a.agg.score) || (b.agg.up - a.agg.up) || (b.agg.zt - a.agg.zt));
  if(XY.only && XY.rows.length){
    XY.view = 'detail';
    XY.sel = XY.rows[0];
  }
  return true;
}

function xyNow(){
  /* 只用来定「今天是哪天」和「从哪天往后数交易日」。
   * 它不进任何取数公式 —— 三套体系的卦都只由「代码 + 目标日的干支 / 农历」决定，
   * 所以上午九点点开和下午三点点开，出来的盘一模一样。 */
  return new Date();
}

/* ---- 7.1 时间系统：未来 N 个交易日 ---- */
function xyMonthPillar(sz){
  return { zhi: sz.month.zhi, text: sz.month.text, elem: XY_ZHI_ELEM[XY_ZHI[sz.month.zhi]] };
}
function xyDayPillar(sz){
  return {
    zhi: sz.day.zhi, text: sz.day.text, gan: sz.day.gan,
    elem: XY_ZHI_ELEM[XY_ZHI[sz.day.zhi]]
  };
}
/* 地支序数：子1 丑2 … 亥12 —— 就是用户例子里的「目标日地支序数」 */
function xyZhiNo(zhiIdx){ return zhiIdx + 1; }
/* 月建序：寅1 卯2 … 丑12 */
function xyMonthNo(zhiIdx){ return ((zhiIdx - 2 + 12) % 12) + 1; }

/* ---- 7.1b 农历（朔望月）：梅花易数取数必须用农历月日 ---- */
function xyNewMoonJDE(k){
  const T = k / 1236.85;
  let jde = 2451550.09766 + 29.530588861 * k
    + 0.00015437 * T * T - 0.000000150 * T * T * T + 0.00000000073 * T * T * T * T;
  const E = 1 - 0.002516 * T - 0.0000074 * T * T;
  const rad = Math.PI / 180, s = x => Math.sin(x);
  const M  = (2.5534 + 29.10535670 * k - 0.0000014 * T * T - 0.00000011 * T * T * T) * rad;
  const Mp = (201.5643 + 385.81693528 * k + 0.0107582 * T * T
    + 0.00001238 * T * T * T - 0.000000058 * T * T * T * T) * rad;
  const F  = (160.7108 + 390.67050284 * k - 0.0016118 * T * T
    - 0.00000227 * T * T * T + 0.000000011 * T * T * T * T) * rad;
  const Om = (124.7746 - 1.56375588 * k + 0.0020672 * T * T + 0.00000215 * T * T * T) * rad;
  jde += -0.40720 * s(Mp) + 0.17241 * E * s(M) + 0.01608 * s(2 * Mp) + 0.01039 * s(2 * F)
    + 0.00739 * E * s(Mp - M) - 0.00514 * E * s(Mp + M) + 0.00208 * E * E * s(2 * M)
    - 0.00111 * s(Mp - 2 * F) - 0.00057 * s(Mp + 2 * F) + 0.00056 * E * s(2 * Mp + M)
    - 0.00042 * s(3 * Mp) + 0.00042 * E * s(M + 2 * F) + 0.00038 * E * s(M - 2 * F)
    - 0.00024 * E * s(2 * Mp - M) - 0.00017 * s(Om) - 0.00007 * s(Mp + 2 * M)
    + 0.00004 * s(2 * Mp - 2 * F) + 0.00004 * s(3 * M) + 0.00003 * s(Mp + M - 2 * F)
    + 0.00003 * s(2 * Mp + 2 * F) - 0.00003 * s(Mp + M + 2 * F) + 0.00003 * s(Mp - M + 2 * F)
    - 0.00002 * s(Mp - M - 2 * F) - 0.00002 * s(3 * Mp + M) + 0.00002 * s(4 * Mp);
  return jde;
}
/* 第 k 个朔所在的北京日（返回该日 0 点的 JD，北京时） */
function xyNewMoonDay(k){
  const jdBJ = xyNewMoonJDE(k) - 0.0008 + 8 / 24;   /* 力学时 → UT（ΔT≈69s）→ 北京时 */
  return Math.floor(jdBJ - 0.5) + 0.5;
}
/* 太阳视黄经到达 lon 的北京时刻（JD，北京时）；lon=270 即冬至 */
function xySunLonTime(year, lon){
  let lo = xyJD(new Date(year, 11, 15).getTime()) + 8 / 24 - 20;
  const hi = lo + 40;
  const f = jd => {
    let d = xySunLon(jd - 8 / 24) - lon;
    while(d > 180) d -= 360; while(d < -180) d += 360;
    return d;
  };
  let a = lo, b = hi, prev = f(lo);
  for(let t = lo + 0.5; t <= hi; t += 0.5){
    const cur = f(t);
    if(prev < 0 && cur >= 0){ a = t - 0.5; b = t; break; }
    prev = cur;
  }
  for(let i = 0; i < 60; i++){ const mid = (a + b) / 2; if(f(mid) < 0) a = mid; else b = mid; }
  return (a + b) / 2;
}
/* 这个农历月里有没有中气（中气 = 太阳黄经 30° 的整数倍） */
function xyHasZhongQi(k){
  const a = xyNewMoonDay(k), b = xyNewMoonDay(k + 1);
  let L0 = xySunLon(a - 8 / 24), L1 = xySunLon(b - 8 / 24);
  if(L1 < L0) L1 += 360;
  return Math.floor(L1 / 30) >= Math.ceil(L0 / 30);
}
function xyLunar(date){
  const jdBJ = xyJD(date.getTime()) + 8 / 24;
  let k = Math.round((jdBJ - 2451550.09766) / 29.530588861);
  while(xyNewMoonDay(k + 1) <= jdBJ) k++;
  while(xyNewMoonDay(k) > jdBJ) k--;
  const day = Math.floor(jdBJ - xyNewMoonDay(k)) + 1;
  /* 含冬至的月 = 十一月 */
  let wsK = -1, wsYear = 0;
  for(let i = 0; i <= 15 && wsK < 0; i++){
    const kk = k - i;
    const a = xyNewMoonDay(kk), b = xyNewMoonDay(kk + 1);
    const gyr = xyFromJD(a + 8 / 24).getUTCFullYear();
    for(const y of [gyr - 1, gyr, gyr + 1]){
      const ws = xySunLonTime(y, 270) + 8 / 24;
      if(ws >= a && ws < b){ wsK = kk; wsYear = y; break; }
    }
  }
  /* 下一个冬至月，两者之间的月数决定要不要闰 */
  let nextWsK = wsK + 12;
  for(let i = 10; i <= 16; i++){
    const kk = wsK + i;
    const a = xyNewMoonDay(kk), b = xyNewMoonDay(kk + 1);
    const gyr = xyFromJD(a + 8 / 24).getUTCFullYear();
    let hit = false;
    for(const y of [gyr - 1, gyr, gyr + 1]){
      const ws = xySunLonTime(y, 270) + 8 / 24;
      if(ws >= a && ws < b){ hit = true; break; }
    }
    if(hit){ nextWsK = kk; break; }
  }
  const n = nextWsK - wsK;
  let leapIdx = -1;
  if(n === 13){
    for(let i = 1; i < n; i++){ if(!xyHasZhongQi(wsK + i)){ leapIdx = i; break; } }
  }
  const idx = k - wsK;
  const eff = (leapIdx >= 0 && idx > leapIdx) ? idx - 1 : idx;
  const month = ((11 + eff - 1) % 12) + 1;
  const leap = leapIdx >= 0 && idx === leapIdx;
  /* 农历年：正月起算，十一月/十二月还属上一个农历年 */
  const lunarYear = wsYear + (month >= 11 ? 0 : 1);
  return { month: month, day: day, leap: leap, lunarYear: lunarYear };
}
const XY_MON_CN = ['', '正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '冬', '腊'];
const XY_D_CN = ['', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
function xyLunarText(lu){
  return (lu.leap ? '闰' : '') + XY_MON_CN[lu.month] + '月' + XY_D_CN[lu.day];
}
/* 农历年的年支序：子1 丑2 … 亥12（2026 丙午年 → 午 → 7） */
function xyLunarYearNo(lu){
  return (((lu.lunarYear - 4) % 60) % 12) + 1;
}

function xyDayList(from, n){
  const out = [];
  let d = new Date(from.getTime());
  d.setHours(0, 0, 0, 0);
  for(let i = 0; i < n; i++){
    d = xyNextTradeDay(d, 1);
    /* 取当日正午起四柱：日柱按儒略日算，正午最稳（不会在节气交接日把月建算错） */
    const at = new Date(d.getTime()); at.setHours(12, 0, 0, 0);
    const sz = xySiZhu(at);
    const lu = xyLunar(at);
    out.push({
      date: new Date(d.getTime()),
      sz: sz,
      month: xyMonthPillar(sz),
      day: xyDayPillar(sz),
      zhiNo: xyZhiNo(sz.day.zhi),
      monthNo: xyMonthNo(sz.month.zhi),
      lunar: lu,
      lunarText: xyLunarText(lu),
      lunarYearNo: xyLunarYearNo(lu),
      kong: sz.kong.slice(),
      text: xyDayText(d)
    });
  }
  return out;
}

/* ---- 7.2 起卦：以股票代码取数 ---- */
/* 一数起卦（邵雍《梅花易数·占法》）： */
function xyCodeNums(code){
  const v = Number(String(code || '').replace(/\D/g, '')) || 0;
  return {
    v: v,
    up: v % 8,                   /* 上卦：数除八之余 */
    q: Math.floor(v / 8),        /* 商数 */
    low: Math.floor(v / 8) % 8,  /* 下卦：商数再除八之余 */
    all: v % 6                   /* 动爻：数除六之余（再加目标日支序） */
  };
}
/* 起卦锚点：玄二逐日重起，玄一一卦断一期。 */
function xyCastZhiNo(day){
  if(xyTpl().cast === 'period'){
    const d0 = (XY.dayList && XY.dayList[0]) || null;
    if(d0) return d0.zhiNo;
  }
  return day.zhiNo;
}
function xyCodeGua(code, zhiNo){
  const n = xyCodeNums(code);
  const ui = ((n.up % 8) || 8) - 1;          /* 0 → 8 → 坤 */
  const li = ((n.low % 8) || 8) - 1;
  const dong = (((n.all + zhiNo) % 6) || 6);
  const benName = XY_NAMES[ui][li];
  const bits = XY_GUA[benName].bits.slice();
  const bb = bits.slice();
  bb[dong - 1] = bb[dong - 1] ? 0 : 1;
  const triIdx = b => XY_V2T[b[0] + b[1] * 2 + b[2] * 4];
  const bianName = XY_NAMES[triIdx([bb[3], bb[4], bb[5]])][triIdx([bb[0], bb[1], bb[2]])];
  return {
    nums: n, upper: XY_TRI[ui], lower: XY_TRI[li],
    benName: benName, bianName: bianName, dong: dong, bits: bits, bianBits: bb
  };
}
/* 代码取数没有铜钱：把「哪一爻动」翻成 6/7/8/9（9 老阳动、6 老阴动） */
function xyYaoOf(bits, dong){
  return bits.map((b, i) => {
    const on = (i + 1) === dong;
    return b ? (on ? 9 : 7) : (on ? 6 : 8);
  });
}
/* 爻题：阳爻称九、阴爻称六，自下往上 初/二/三/四/五/上 */
function xyYaoName(bits, pos){
  const yy = bits[pos - 1] ? '九' : '六';
  if(pos === 1) return '初' + yy;
  if(pos === 6) return '上' + yy;
  return yy + ['', '', '二', '三', '四', '五', ''][pos];
}

/* ---- 7.3 评分 → 概率 / 吉凶（三套体系共用出口） ---- */
/* 档位与系数都挂在模板上（见 XY_TPL）：玄一的分数跨度是 ±20 上下，玄二是 ±40 上下，
 * 同一套阈值套两套标度，玄二会全员上吉、玄一全员中平。所以这两项必须跟着模板走。 */
function xyGradeOf(score){
  const t = xyTpl().g;
  if(score >= t[0]) return '上吉';
  if(score >= t[1]) return '吉';
  if(score >  t[2]) return '中平';
  if(score >  t[3]) return '小凶';
  return '凶';
}
function xyProbOf(score, k){
  const c = (k == null ? 1 : k), t = xyTpl();
  return {
    up: Math.round(xyClamp(50 + score * t.pUp * c, 5, 96)),
    zt: Math.round(xyClamp(1.5 + Math.max(0, score) * t.pZt * c, 1, 40) * 10) / 10
  };
}
const XY_GRADE_TAIL = {
  上吉: '财旺得势，明日易走强',
  吉:   '偏强，回踩有承接',
  中平: '多空相抵，看盘面',
  小凶: '偏弱，反弹乏力',
  凶:   '财受制，明日易走弱'
};
/* 期内怎么合成一个数，两套模板不一样： */
const XY_AGG_W = [0.40, 0.25, 0.18, 0.11, 0.06];
function xyAgg(days){
  const n = days.length;
  if(!n) return { up: 50, zt: 1.5, score: 0, grade: '中平', n: 0 };
  const equal = xyTpl().agg === 'equal';
  let wsum = 0, up = 0, zt = 0, sc = 0;
  days.forEach((d, i) => {
    const w = equal ? 1 : (XY_AGG_W[i] != null ? XY_AGG_W[i] : XY_AGG_W[XY_AGG_W.length - 1]);
    wsum += w;
    up += d.up * w; zt += d.zt * w; sc += d.score * w;
  });
  up = Math.round(up / wsum);
  zt = Math.round(zt / wsum * 10) / 10;
  sc = sc / wsum;
  return { up: up, zt: zt, score: sc, grade: xyGradeOf(sc), n: n };
}

/* 应期：一卦断一期，期内哪一天「应」。 */
function xyYingQi(elem, zhi, days){
  const yz = zhi ? XY_ZHI.indexOf(zhi) : -1;
  let best = 0, at = -1, why = '';
  days.forEach((d, i) => {
    /* 注意层级：d 是「某一天的结果」，d.day 是那一天的日对象，d.day.day 才是干支本体。
     * 少取一层就会拿 undefined 去查五行表，结果永远不匹配、全判「无应」。 */
    const zhiIdx = d.day.day.zhi;
    const riElem = XY_ZHI_ELEM[XY_ZHI[zhiIdx]];
    let s = 0, w = '';
    if(yz >= 0 && zhiIdx === yz){ s = 5; w = '用神值日'; }
    else if(elem && riElem === elem){ s = 4; w = '日辰同气'; }
    else if(elem && xyRel(riElem, elem) === '生'){ s = 3; w = '日辰生扶'; }
    else if(yz >= 0 && XY_CHONG_ZHI(zhiIdx) === yz){ s = 2; w = '冲用而动'; }
    else if(yz >= 0 && (zhiIdx + yz) % 12 === 1){ s = 1; w = '日合'; }
    if(s > best){ best = s; at = i; why = w; }
  });
  return at < 0 ? null : { i: at, why: why, day: days[at].day, label: 'D' + (at + 1) };
}
/* 从打分项里挑最重的正负各两条，拼成一句能对上盘的断语。
 * 「卦气 / 卦德 / 之卦 / 卦体」是三法共用的结构底子，不参与断语取舍 ——
 * 它们量大又同质，一进来就把真正有信息量的取用项挤掉了（比如六爻会变成只念「卦宫旺」。 */
const XY_DUAN_SKIP = { 卦气: 1, 卦德: 1, 之卦: 1, 卦体: 1, 本卦卦辞: 1, 变卦卦辞: 1, 动爻爻辞: 1, 主卦: 1 };
function xyDuanOf(head, factors, grade){
  const f = factors.filter(x => !XY_DUAN_SKIP[x.k])
    .sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  const good = f.filter(x => x.d > 0).slice(0, 2).map(x => x.k + ' ' + x.v);
  const bad  = f.filter(x => x.d < 0).slice(0, 2).map(x => x.k + ' ' + x.v);
  let s = head;
  if(good.length) s += '，' + good.join('、');
  if(bad.length)  s += '；' + bad.join('、');
  return s + '。' + (XY_GRADE_TAIL[grade] || '');
}

/* ---- 7.35 卦气：三法共用的底子 ---- */
let XY_GUAQI_W = { zhou: 3.4, liu: 3.4, mei: 3.4 };
/* 各法「专属项」的收敛系数。 */
let XY_SELF_W = { liuYong: 0.35, meiTiYong: 0.35 };
/* 梅花动爻爻辞的权重。邵雍原书：「成卦之后，先看《周易》爻辞，以断吉凶。次看卦之体用。」
 * 爻辞是第一步，体用是第二步 —— 所以这一项不该压得比体用低太多。
 * 周易那边同一条爻辞按 ×2.0 计，两法读的是同一句话，权重差太远就会各说各话。 */
let XY_MEI_CI_W = 1.4;

/* ---- 玄学模板：两套断法并存，界面上可切 ---- */
const XY_TPL = {
  x1: {
    id: 'x1', name: '玄一',
    sub: '一卦断一期 · 原书口径',
    tip: '玄一（原书口径）：不加卦气，周易只看卦象、六爻只看用神旺衰、梅花只看体用；'
       + '卦与动爻锚定在所求之期的首日，期内不重起（一事一占），期内各日辰等权，另给应期。',
    guaQi: 0, self: 1, meiCi: 0.8,
    pUp: 0.8, pZt: 0.55, g: [22, 10, -9, -21],
    cast: 'period',   /* 一卦断一期：期内不重起 */
    agg: 'equal',     /* 期内各日辰等权 —— 应期可能落在任何一天，没理由让第一天说了算 */
    yq: 1             /* 输出应期 */
  },
  x2: {
    id: 'x2', name: '玄二',
    sub: '卦气主轴 · 三法互证',
    tip: '玄二（当前口径）：卦气（卦德 + 卦体 + 卦宫旺衰）当主轴，三法各按 3.4 倍吸收；'
       + '各法专属项压到三成半；逐日重起卦，按近重远轻加权。实测三法前 30 重合 23~25 只。',
    guaQi: 3.4, self: 0.35, meiCi: 1.4,
    pUp: 0.4, pZt: 0.275, g: [44, 20, -18, -42],
    cast: 'daily',    /* 逐日重起：动爻带目标日支序，三天三卦 */
    agg: 'recent',    /* 近重远轻 0.40 / 0.25 / 0.18 / 0.11 / 0.06 */
    yq: 0
  }
};
function xyTpl(){ return XY_TPL[XY.tpl] || XY_TPL.x2; }

/* 把当前模板的权重摊到那几个全局量上。 */
function xyApplyTpl(){
  const t = xyTpl();
  XY_GUAQI_W = { zhou: t.guaQi, liu: t.guaQi, mei: t.guaQi };
  XY_SELF_W = { liuYong: t.self, meiTiYong: t.self };
  XY_MEI_CI_W = t.meiCi;
}
function xyGuaQi(g, day){
  const ben = XY_GUA[g.benName], bian = XY_GUA[g.bianName];
  const zb = XY_ZHOU[g.benName] || { t: 0, x: '' };
  const zz = XY_ZHOU[g.bianName] || { t: 0, x: '' };
  const F = [];
  /* 这里的 add 只记原始分：卦气是「原料」，乘完 XY_GUAQI_W 交给各法时才入账。
   * 不要在这里预先缩放，否则各法再缩一次，卦气的倍率就变成两倍关系了。 */
  const add = (k, v, d) => F.push({ k: k, v: v, d: xyR1(d) });
  add('卦德', g.benName + '（' + zb.x + '）', zb.t);
  add('之卦', '之' + g.bianName + '（' + zz.x + '）', zz.t * 0.5);
  if(ben.chong)  add('卦体', '六冲，气散', -4);
  if(ben.he)     add('卦体', '六合，气聚', 4);
  if(bian.chong) add('卦体', '变出六冲，气难聚', -2);
  const ws = xyWangShuai(day.month.elem, ben.gongElem);
  add('卦气', '卦宫' + ben.gongElem + '于' + day.month.text + '月' + ws.label, ws.d * 0.8);
  const riElem = XY_ZHI_ELEM[XY_ZHI[day.day.zhi]];
  const wr = xyWangShuai(riElem, ben.gongElem);
  add('卦气', '卦宫' + ben.gongElem + '于' + day.day.text + '日' + wr.label, wr.d * 0.5);
  return { factors: F, score: F.reduce((a, f) => a + f.d, 0) };
}

/* ---- 7.4 六爻：逐日装卦断卦 ---- */
function xyLiuDay(s, day){
  /* 动爻锚点由模板决定：玄二逐日重起、玄一一卦断一期（见 xyCastZhiNo） */
  const g = xyCodeGua(s.code, xyCastZhiNo(day));
  const yao = xyYaoOf(g.bits, g.dong);
  /* 月建取当日所在月，日建取当日 —— 这正是「断未来某一天」的算法 */
  const pseudo = { month: day.month, day: day.day, kong: day.kong };
  const tgt = { date: day.date, day: day.day, text: day.text };
  const r = xyBuild(s, yao, pseudo, tgt, 'code', null);
  const pr = xyProbOf(r.score);
  const grade = xyGradeOf(r.score);
  const y = r.yong;
  const posTxt = ['初', '二', '三', '四', '五', '上'][y.pos - 1] + '爻';
  const head = '用神' + y.liuqin + ' ' + y.zhi + y.elem
    + (r.yongFu ? '（伏而不现）' : '（' + posTxt + (y.shi ? '持世' : '') + '）');
  return {
    day: day, gua: g, dong: g.dong,
    ben: r.ben, bian: r.bian, lines: r.lines, fu: r.fu, cast: r.cast,
    yong: r.yong, yongFu: r.yongFu, factors: r.factors, score: r.score,
    up: pr.up, zt: pr.zt, grade: grade,
    duan: xyDuanOf(head, r.factors, grade)
  };
}
function xyLiuRow(s){
  const days = XY.dayList.map(d => xyLiuDay(s, d));
  const d0 = days[0];
  return {
    s: s, sys: 'liu', days: days,
    head: d0.gua.upper + '上' + d0.gua.lower + '下',
    side: d0.ben.gong + '宫' + d0.ben.gongElem + ' 世' + d0.ben.shi + '应' + d0.ben.ying,
    guaText: d0.ben.name + '→' + d0.bian.name,
    key: d0.yong.liuqin + ' ' + d0.yong.zhi + d0.yong.elem,
    up: d0.up, zt: d0.zt, grade: d0.grade, duan: d0.duan,
    agg: xyAgg(days),
    /* 应期只有「一卦断一期」才有意义：单日就那一天，不立应期 */
    yq: (xyTpl().yq && days.length > 1) ? xyYingQi(d0.yong.elem, d0.yong.zhi, days) : null
  };
}

/* ---- 7.5 周易：六十四卦的象义与基调 ---- */
const XY_ZHOU = {
  '乾为天':   { t: 3,  x: '刚健中正，自强不息' },
  '天泽履':   { t: 1,  x: '履虎尾，谨慎则吉' },
  '天火同人': { t: 2,  x: '与人同心，利涉大川' },
  '天雷无妄': { t: 0,  x: '无妄而行，意外难料' },
  '天风姤':   { t: -1, x: '不期而遇，遇而不久' },
  '天水讼':   { t: -3, x: '争讼之象，不利涉险' },
  '天山遁':   { t: -1, x: '退避为宜，不宜进' },
  '天地否':   { t: -3, x: '上下不交，闭塞不通' },

  '泽天夬':   { t: 1,  x: '决而能和，去留有度' },
  '兑为泽':   { t: 1,  x: '和悦相说，亨而利贞' },
  '泽火革':   { t: 0,  x: '变革之际，信而后动' },
  '泽雷随':   { t: 1,  x: '顺时而随，元亨无咎' },
  '泽风大过': { t: -2, x: '栋桡之象，过甚则折' },
  '泽水困':   { t: -3, x: '困于险中，守正待时' },
  '泽山咸':   { t: 2,  x: '两情相感，亨而利贞' },
  '泽地萃':   { t: 1,  x: '聚而上行，利有攸往' },

  '火天大有': { t: 3,  x: '所有丰大，元亨' },
  '火泽睽':   { t: -2, x: '乖离不合，小事尚可' },
  '离为火':   { t: 1,  x: '附丽光明，利贞则亨' },
  '火雷噬嗑': { t: 0,  x: '咬合有阻，利用狱' },
  '火风鼎':   { t: 2,  x: '鼎新之象，元吉亨' },
  '火水未济': { t: -1, x: '事未成，慎终如始' },
  '火山旅':   { t: -1, x: '旅居无定，小亨' },
  '火地晋':   { t: 2,  x: '进而上行，光明渐进' },

  '雷天大壮': { t: 1,  x: '壮而守正，戒躁进' },
  '雷泽归妹': { t: -2, x: '归妹征凶，无攸利' },
  '雷火丰':   { t: 1,  x: '丰大宜中，日中则昃' },
  '震为雷':   { t: 0,  x: '震动惊惧，惊而后定' },
  '雷风恒':   { t: 1,  x: '恒久不变，亨而无咎' },
  '雷水解':   { t: 2,  x: '险难消解，利西南' },
  '雷山小过': { t: -1, x: '小有过越，可小事' },
  '雷地豫':   { t: 1,  x: '顺动而悦，利建侯' },

  '风天小畜': { t: 0,  x: '密云不雨，小有积蓄' },
  '风泽中孚': { t: 2,  x: '诚信在中，豚鱼亦吉' },
  '风火家人': { t: 1,  x: '内治有序，利女贞' },
  '风雷益':   { t: 3,  x: '损上益下，利涉大川' },
  '巽为风':   { t: 1,  x: '顺而入之，小亨' },
  '风水涣':   { t: 0,  x: '涣散之象，聚而后散' },
  '风山渐':   { t: 1,  x: '渐进有序，女归吉' },
  '风地观':   { t: 0,  x: '观望之象，盥而不荐' },

  '水天需':   { t: 0,  x: '需而待时，有孚光亨' },
  '水泽节':   { t: 1,  x: '节制有度，亨' },
  '水火既济': { t: 1,  x: '事已济，守成防变' },
  '水雷屯':   { t: -2, x: '初生艰难，勿用有攸往' },
  '水风井':   { t: 0,  x: '井养不穷，静守其位' },
  '坎为水':   { t: -3, x: '重险相叠，维心亨' },
  '水山蹇':   { t: -3, x: '蹇难之象，利西南' },
  '水地比':   { t: 1,  x: '亲比相辅，吉' },

  '山天大畜': { t: 1,  x: '蓄积待发，利贞' },
  '山泽损':   { t: 0,  x: '损下益上，有孚元吉' },
  '山火贲':   { t: 0,  x: '文饰之象，小利有攸往' },
  '山雷颐':   { t: 1,  x: '养正之象，贞吉' },
  '山风蛊':   { t: -2, x: '积弊待治，利涉大川' },
  '山水蒙':   { t: -1, x: '蒙昧待启，亨' },
  '艮为山':   { t: 0,  x: '止其所止，不获其身' },
  '山地剥':   { t: -3, x: '剥落之象，不利有攸往' },

  '地天泰':   { t: 3,  x: '上下交泰，小往大来' },
  '地泽临':   { t: 2,  x: '临下以德，元亨利贞' },
  '地火明夷': { t: -2, x: '明入地中，利艰贞' },
  '地雷复':   { t: 2,  x: '一阳来复，出入无疾' },
  '地风升':   { t: 2,  x: '柔升而上，元亨' },
  '地水师':   { t: 0,  x: '众动有律，丈人吉' },
  '地山谦':   { t: 2,  x: '谦而有终，亨' },
  '坤为地':   { t: 2,  x: '柔顺承载，利牝马之贞' }
};

/* ---- 7.5b 周易经传：六十四卦卦辞 + 三百八十四爻爻辞 ---- */
const XY_CI = {
  '乾为天': ['元亨利贞。','潜龙勿用。','见龙在田，利见大人。','君子终日乾乾，夕惕若厉，无咎。','或跃在渊，无咎。','飞龙在天，利见大人。','亢龙有悔。'],
  '天泽履': ['履虎尾，不咥人，亨。','素履往，无咎。','履道坦坦，幽人贞吉。','眇能视，跛能履，履虎尾，咥人凶。武人为于大君。','履虎尾，愬愬终吉。','夬履，贞厉。','视履考祥，其旋元吉。'],
  '天火同人': ['同人于野，亨。利涉大川，利君子贞。','同人于门，无咎。','同人于宗，吝。','伏戎于莽，升其高陵，三岁不兴。','乘其墉，弗克攻，吉。','同人先号咷而后笑，大师克相遇。','同人于郊，无悔。'],
  '天雷无妄': ['元亨利贞。其匪正有眚，不利有攸往。','无妄，往吉。','不耕获，不菑畬，则利有攸往。','无妄之灾，或系之牛，行人之得，邑人之灾。','可贞，无咎。','无妄之疾，勿药有喜。','无妄行，有眚，无攸利。'],
  '天风姤': ['女壮，勿用取女。','系于金柅，贞吉，有攸往见凶，羸豕孚蹢躅。','包有鱼，无咎，不利宾。','臀无肤，其行次且，厉，无大咎。','包无鱼，起凶。','以杞包瓜，含章，有陨自天。','姤其角，吝，无咎。'],
  '天水讼': ['有孚窒惕，中吉，终凶。利见大人，不利涉大川。','不永所事，小有言，终吉。','不克讼，归而逋，其邑人三百户，无眚。','食旧德，贞厉，终吉。或从王事，无成。','不克讼，复即命渝，安贞吉。','讼，元吉。','或锡之鞶带，终朝三褫之。'],
  '天山遁': ['亨，小利贞。','遁尾，厉，勿用有攸往。','执之用黄牛之革，莫之胜说。','系遁，有疾厉，畜臣妾吉。','好遁，君子吉，小人否。','嘉遁，贞吉。','肥遁，无不利。'],
  '天地否': ['否之匪人，不利君子贞，大往小来。','拔茅茹，以其汇，贞吉亨。','包承，小人吉，大人否亨。','包羞。','有命无咎，畴离祉。','休否，大人吉。其亡其亡，系于苞桑。','倾否，先否后喜。'],

  '泽天夬': ['扬于王庭，孚号有厉。告自邑，不利即戎，利有攸往。','壮于前趾，往不胜为咎。','惕号，莫夜有戎，勿恤。','壮于頄，有凶。君子夬夬独行，遇雨若濡，有愠无咎。','臀无肤，其行次且，牵羊悔亡，闻言不信。','苋陆夬夬，中行无咎。','无号，终有凶。'],
  '兑为泽': ['亨，利贞。','和兑，吉。','孚兑，吉，悔亡。','来兑，凶。','商兑未宁，介疾有喜。','孚于剥，有厉。','引兑。'],
  '泽火革': ['己日乃孚，元亨利贞，悔亡。','巩用黄牛之革。','己日乃革之，征吉，无咎。','征凶，贞厉，革言三就，有孚。','悔亡，有孚改命，吉。','大人虎变，未占有孚。','君子豹变，小人革面，征凶，居贞吉。'],
  '泽雷随': ['元亨利贞，无咎。','官有渝，贞吉，出门交有功。','系小子，失丈夫。','系丈夫，失小子，随有求得，利居贞。','随有获，贞凶。有孚在道，以明，何咎。','孚于嘉，吉。','拘系之，乃从维之，王用亨于西山。'],
  '泽风大过': ['栋桡，利有攸往，亨。','藉用白茅，无咎。','枯杨生稊，老夫得其女妻，无不利。','栋桡，凶。','栋隆，吉，有它吝。','枯杨生华，老妇得其士夫，无咎无誉。','过涉灭顶，凶，无咎。'],
  '泽水困': ['亨，贞，大人吉，无咎。有言不信。','臀困于株木，入于幽谷，三岁不觌。','困于酒食，朱绂方来，利用享祀，征凶，无咎。','困于石，据于蒺藜，入于其宫，不见其妻，凶。','来徐徐，困于金车，吝，有终。','劓刖，困于赤绂，乃徐有说，利用祭祀。','困于葛藟，于臲卼，曰动悔有悔，征吉。'],
  '泽山咸': ['亨，利贞，取女吉。','咸其拇。','咸其腓，凶，居吉。','咸其股，执其随，往吝。','贞吉悔亡，憧憧往来，朋从尔思。','咸其脢，无悔。','咸其辅颊舌。'],
  '泽地萃': ['亨。王假有庙，利见大人，亨，利贞。用大牲吉，利有攸往。','有孚不终，乃乱乃萃，若号，一握为笑，勿恤，往无咎。','引吉，无咎，孚乃利用禴。','萃如嗟如，无攸利，往无咎，小吝。','大吉，无咎。','萃有位，无咎。匪孚，元永贞，悔亡。','赍咨涕洟，无咎。'],

  '火天大有': ['元亨。','无交害，匪咎，艰则无咎。','大车以载，有攸往，无咎。','公用亨于天子，小人弗克。','匪其彭，无咎。','厥孚交如，威如，吉。','自天佑之，吉无不利。'],
  '火泽睽': ['小事吉。','悔亡，丧马勿逐，自复。见恶人，无咎。','遇主于巷，无咎。','见舆曳，其牛掣，其人天且劓，无初有终。','睽孤，遇元夫，交孚，厉无咎。','悔亡，厥宗噬肤，往何咎。','睽孤，见豕负涂，载鬼一车，先张之弧，后说之弧，匪寇婚媾，往遇雨则吉。'],
  '离为火': ['利贞，亨。畜牝牛，吉。','履错然，敬之无咎。','黄离，元吉。','日昃之离，不鼓缶而歌，则大耋之嗟，凶。','突如其来如，焚如，死如，弃如。','出涕沱若，戚嗟若，吉。','王用出征，有嘉折首，获匪其丑，无咎。'],
  '火雷噬嗑': ['亨。利用狱。','屦校灭趾，无咎。','噬肤灭鼻，无咎。','噬腊肉，遇毒，小吝，无咎。','噬干胏，得金矢，利艰贞，吉。','噬干肉，得黄金，贞厉，无咎。','何校灭耳，凶。'],
  '火风鼎': ['元吉亨。','鼎颠趾，利出否，得妾以其子，无咎。','鼎有实，我仇有疾，不我能即，吉。','鼎耳革，其行塞，雉膏不食，方雨亏悔，终吉。','鼎折足，覆公餗，其形渥，凶。','鼎黄耳金铉，利贞。','鼎玉铉，大吉，无不利。'],
  '火水未济': ['亨。小狐汔济，濡其尾，无攸利。','濡其尾，吝。','曳其轮，贞吉。','未济，征凶，利涉大川。','贞吉悔亡，震用伐鬼方，三年有赏于大国。','贞吉无悔，君子之光，有孚，吉。','有孚于饮酒，无咎，濡其首，有孚失是。'],
  '火山旅': ['小亨，旅贞吉。','旅琐琐，斯其所取灾。','旅即次，怀其资，得童仆贞。','旅焚其次，丧其童仆，贞厉。','旅于处，得其资斧，我心不快。','射雉一矢亡，终以誉命。','鸟焚其巢，旅人先笑后号咷，丧牛于易，凶。'],
  '火地晋': ['康侯用锡马蕃庶，昼日三接。','晋如摧如，贞吉。罔孚，裕无咎。','晋如愁如，贞吉。受兹介福，于其王母。','众允，悔亡。','晋如鼫鼠，贞厉。','悔亡，失得勿恤，往吉无不利。','晋其角，维用伐邑，厉吉无咎，贞吝。'],

  '雷天大壮': ['利贞。','壮于趾，征凶，有孚。','贞吉。','小人用壮，君子用罔，贞厉。羝羊触藩，羸其角。','贞吉悔亡，藩决不羸，壮于大舆之輹。','丧羊于易，无悔。','羝羊触藩，不能退，不能遂，无攸利，艰则吉。'],
  '雷泽归妹': ['征凶，无攸利。','归妹以娣，跛能履，征吉。','眇能视，利幽人之贞。','归妹以须，反归以娣。','归妹愆期，迟归有时。','帝乙归妹，其君之袂不如其娣之袂良，月几望，吉。','女承筐无实，士刲羊无血，无攸利。'],
  '雷火丰': ['亨，王假之，勿忧，宜日中。','遇其配主，虽旬无咎，往有尚。','丰其蔀，日中见斗，往得疑疾，有孚发若，吉。','丰其沛，日中见沫，折其右肱，无咎。','丰其蔀，日中见斗，遇其夷主，吉。','来章，有庆誉，吉。','丰其屋，蔀其家，窥其户，阒其无人，三岁不觌，凶。'],
  '震为雷': ['亨。震来虩虩，笑言哑哑。震惊百里，不丧匕鬯。','震来虩虩，后笑言哑哑，吉。','震来厉，亿丧贝，跻于九陵，勿逐，七日得。','震苏苏，震行无眚。','震遂泥。','震往来厉，亿无丧，有事。','震索索，视矍矍，征凶。震不于其躬，于其邻，无咎。婚媾有言。'],
  '雷风恒': ['亨，无咎，利贞，利有攸往。','浚恒，贞凶，无攸利。','悔亡。','不恒其德，或承之羞，贞吝。','田无禽。','恒其德，贞，妇人吉，夫子凶。','振恒，凶。'],
  '雷水解': ['利西南。无所往，其来复吉。有攸往，夙吉。','无咎。','田获三狐，得黄矢，贞吉。','负且乘，致寇至，贞吝。','解而拇，朋至斯孚。','君子维有解，吉，有孚于小人。','公用射隼于高墉之上，获之，无不利。'],
  '雷山小过': ['亨，利贞。可小事，不可大事。飞鸟遗之音，不宜上宜下，大吉。','飞鸟以凶。','过其祖，遇其妣，不及其君，遇其臣，无咎。','弗过防之，从或戕之，凶。','无咎，弗过遇之，往厉必戒，勿用永贞。','密云不雨，自我西郊，公弋取彼在穴。','弗遇过之，飞鸟离之，凶，是谓灾眚。'],
  '雷地豫': ['利建侯行师。','鸣豫，凶。','介于石，不终日，贞吉。','盱豫悔，迟有悔。','由豫，大有得，勿疑，朋盍簪。','贞疾，恒不死。','冥豫成，有渝无咎。'],

  '风天小畜': ['亨。密云不雨，自我西郊。','复自道，何其咎，吉。','牵复，吉。','舆说辐，夫妻反目。','有孚，血去惕出，无咎。','有孚挛如，富以其邻。','既雨既处，尚德载，妇贞厉，月几望，君子征凶。'],
  '风泽中孚': ['豚鱼吉，利涉大川，利贞。','虞吉，有它不燕。','鸣鹤在阴，其子和之，我有好爵，吾与尔靡之。','得敌，或鼓或罢，或泣或歌。','月几望，马匹亡，无咎。','有孚挛如，无咎。','翰音登于天，贞凶。'],
  '风火家人': ['利女贞。','闲有家，悔亡。','无攸遂，在中馈，贞吉。','家人嗃嗃，悔厉吉；妇子嘻嘻，终吝。','富家，大吉。','王假有家，勿恤，吉。','有孚威如，终吉。'],
  '风雷益': ['利有攸往，利涉大川。','利用为大作，元吉，无咎。','或益之十朋之龟，弗克违，永贞吉。王用享于帝，吉。','益之用凶事，无咎。有孚中行，告公用圭。','中行告公从，利用为依迁国。','有孚惠心，勿问元吉，有孚惠我德。','莫益之，或击之，立心勿恒，凶。'],
  '巽为风': ['小亨，利有攸往，利见大人。','进退，利武人之贞。','巽在床下，用史巫纷若，吉无咎。','频巽，吝。','悔亡，田获三品。','贞吉悔亡，无不利，无初有终，先庚三日，后庚三日，吉。','巽在床下，丧其资斧，贞凶。'],
  '风水涣': ['亨。王假有庙，利涉大川，利贞。','用拯马壮，吉。','涣奔其机，悔亡。','涣其躬，无悔。','涣其群，元吉。涣有丘，匪夷所思。','涣汗其大号，涣王居，无咎。','涣其血去逖出，无咎。'],
  '风山渐': ['女归吉，利贞。','鸿渐于干，小子厉，有言，无咎。','鸿渐于磐，饮食衎衎，吉。','鸿渐于陆，夫征不复，妇孕不育，凶，利御寇。','鸿渐于木，或得其桷，无咎。','鸿渐于陵，妇三岁不孕，终莫之胜，吉。','鸿渐于陆，其羽可用为仪，吉。'],
  '风地观': ['盥而不荐，有孚颙若。','童观，小人无咎，君子吝。','窥观，利女贞。','观我生，进退。','观国之光，利用宾于王。','观我生，君子无咎。','观其生，君子无咎。'],

  '水天需': ['有孚，光亨，贞吉。利涉大川。','需于郊，利用恒，无咎。','需于沙，小有言，终吉。','需于泥，致寇至。','需于血，出自穴。','需于酒食，贞吉。','入于穴，有不速之客三人来，敬之终吉。'],
  '水泽节': ['亨。苦节不可贞。','不出户庭，无咎。','不出门庭，凶。','不节若，则嗟若，无咎。','安节，亨。','甘节，吉，往有尚。','苦节，贞凶，悔亡。'],
  '水火既济': ['亨小，利贞。初吉终乱。','曳其轮，濡其尾，无咎。','妇丧其茀，勿逐，七日得。','高宗伐鬼方，三年克之，小人勿用。','繻有衣袽，终日戒。','东邻杀牛，不如西邻之禴祭，实受其福。','濡其首，厉。'],
  '水雷屯': ['元亨利贞，勿用有攸往，利建侯。','磐桓，利居贞，利建侯。','屯如邅如，乘马班如，匪寇婚媾，女子贞不字，十年乃字。','即鹿无虞，惟入于林中，君子几不如舍，往吝。','乘马班如，求婚媾，往吉，无不利。','屯其膏，小贞吉，大贞凶。','乘马班如，泣血涟如。'],
  '水风井': ['改邑不改井，无丧无得，往来井井。汔至亦未繘井，羸其瓶，凶。','井泥不食，旧井无禽。','井谷射鲋，瓮敝漏。','井渫不食，为我心恻，可用汲，王明并受其福。','井甃，无咎。','井冽寒泉，食。','井收勿幕，有孚元吉。'],
  '坎为水': ['习坎，有孚，维心亨，行有尚。','习坎，入于坎窞，凶。','坎有险，求小得。','来之坎坎，险且枕，入于坎窞，勿用。','樽酒簋贰，用缶，纳约自牖，终无咎。','坎不盈，祗既平，无咎。','系用徽纆，寘于丛棘，三岁不得，凶。'],
  '水山蹇': ['利西南，不利东北。利见大人，贞吉。','往蹇来誉。','王臣蹇蹇，匪躬之故。','往蹇来反。','往蹇来连。','大蹇朋来。','往蹇来硕，吉，利见大人。'],
  '水地比': ['吉。原筮元永贞，无咎。不宁方来，后夫凶。','有孚比之，无咎。有孚盈缶，终来有它，吉。','比之自内，贞吉。','比之匪人。','外比之，贞吉。','显比，王用三驱，失前禽，邑人不诫，吉。','比之无首，凶。'],

  '山天大畜': ['利贞。不家食吉，利涉大川。','有厉，利已。','舆说輹。','良马逐，利艰贞。曰闲舆卫，利有攸往。','童牛之牿，元吉。','豮豕之牙，吉。','何天之衢，亨。'],
  '山泽损': ['有孚，元吉，无咎，可贞，利有攸往。曷之用，二簋可用享。','已事遄往，无咎，酌损之。','利贞，征凶，弗损益之。','三人行则损一人，一人行则得其友。','损其疾，使遄有喜，无咎。','或益之十朋之龟，弗克违，元吉。','弗损益之，无咎，贞吉，利有攸往，得臣无家。'],
  '山火贲': ['亨。小利有攸往。','贲其趾，舍车而徒。','贲其须。','贲如濡如，永贞吉。','贲如皤如，白马翰如，匪寇婚媾。','贲于丘园，束帛戋戋，吝，终吉。','白贲，无咎。'],
  '山雷颐': ['贞吉。观颐，自求口实。','舍尔灵龟，观我朵颐，凶。','颠颐，拂经，于丘颐，征凶。','拂颐，贞凶，十年勿用，无攸利。','颠颐吉，虎视眈眈，其欲逐逐，无咎。','拂经，居贞吉，不可涉大川。','由颐，厉吉，利涉大川。'],
  '山风蛊': ['元亨，利涉大川。先甲三日，后甲三日。','干父之蛊，有子，考无咎，厉终吉。','干母之蛊，不可贞。','干父之蛊，小有悔，无大咎。','裕父之蛊，往见吝。','干父之蛊，用誉。','不事王侯，高尚其事。'],
  '山水蒙': ['亨。匪我求童蒙，童蒙求我。初筮告，再三渎，渎则不告。利贞。','发蒙，利用刑人，用说桎梏，以往吝。','包蒙吉，纳妇吉，子克家。','勿用取女，见金夫，不有躬，无攸利。','困蒙，吝。','童蒙，吉。','击蒙，不利为寇，利御寇。'],
  '艮为山': ['艮其背，不获其身，行其庭，不见其人，无咎。','艮其趾，无咎，利永贞。','艮其腓，不拯其随，其心不快。','艮其限，列其夤，厉薰心。','艮其身，无咎。','艮其辅，言有序，悔亡。','敦艮，吉。'],
  '山地剥': ['不利有攸往。','剥床以足，蔑贞凶。','剥床以辨，蔑贞凶。','剥之，无咎。','剥床以肤，凶。','贯鱼，以宫人宠，无不利。','硕果不食，君子得舆，小人剥庐。'],

  '地天泰': ['小往大来，吉亨。','拔茅茹，以其汇，征吉。','包荒，用冯河，不遐遗，朋亡，得尚于中行。','无平不陂，无往不复，艰贞无咎。勿恤其孚，于食有福。','翩翩不富，以其邻，不戒以孚。','帝乙归妹，以祉元吉。','城复于隍，勿用师，自邑告命，贞吝。'],
  '地泽临': ['元亨利贞。至于八月有凶。','咸临，贞吉。','咸临，吉无不利。','甘临，无攸利，既忧之，无咎。','至临，无咎。','知临，大君之宜，吉。','敦临，吉无咎。'],
  '地火明夷': ['利艰贞。','明夷于飞，垂其翼。君子于行，三日不食，有攸往，主人有言。','明夷，夷于左股，用拯马壮，吉。','明夷于南狩，得其大首，不可疾贞。','入于左腹，获明夷之心，于出门庭。','箕子之明夷，利贞。','不明晦，初登于天，后入于地。'],
  '地雷复': ['亨。出入无疾，朋来无咎。反复其道，七日来复，利有攸往。','不远复，无祗悔，元吉。','休复，吉。','频复，厉无咎。','中行独复。','敦复，无悔。','迷复，凶，有灾眚。用行师，终有大败，以其国君凶，至于十年不克征。'],
  '地风升': ['元亨，用见大人，勿恤，南征吉。','允升，大吉。','孚乃利用禴，无咎。','升虚邑。','王用亨于岐山，吉无咎。','贞吉，升阶。','冥升，利于不息之贞。'],
  '地水师': ['贞，丈人吉，无咎。','师出以律，否臧凶。','在师中吉，无咎，王三锡命。','师或舆尸，凶。','师左次，无咎。','田有禽，利执言，无咎。长子帅师，弟子舆尸，贞凶。','大君有命，开国承家，小人勿用。'],
  '地山谦': ['亨，君子有终。','谦谦君子，用涉大川，吉。','鸣谦，贞吉。','劳谦君子，有终吉。','无不利，撝谦。','不富以其邻，利用侵伐，无不利。','鸣谦，利用行师，征邑国。'],
  '坤为地': ['元亨，利牝马之贞。君子有攸往，先迷后得主，利。西南得朋，东北丧朋。安贞吉。','履霜，坚冰至。','直方大，不习无不利。','含章可贞，或从王事，无成有终。','括囊，无咎无誉。','黄裳，元吉。','龙战于野，其血玄黄。']
};
/* 断占之词 → 分值。长词在前，匹配过的字符会被抹掉，避免重复计分 */
const XY_CI_W = [
  ['无不利', 2], ['无攸利', -3], ['无咎', 2], ['无悔', 1.5], ['悔亡', 2],
  ['元吉', 5], ['大吉', 5], ['终吉', 2.5], ['贞吉', 3], ['吉', 3],
  ['不利', -2.5], ['利涉大川', 1.5], ['利有攸往', 1.5], ['利贞', 1], ['利', 0.8],
  ['亨', 2], ['灾眚', -3.5], ['灾', -3], ['眚', -3],
  ['厉', -2], ['吝', -2], ['悔', -1], ['凶', -4]
];
function xyCiScore(t){
  if(!t) return 0;
  let s = String(t), sum = 0;
  for(let i = 0; i < XY_CI_W.length; i++){
    const pat = XY_CI_W[i][0], w = XY_CI_W[i][1];
    let at;
    while((at = s.indexOf(pat)) >= 0){
      sum += w;
      s = s.slice(0, at) + '\u3000'.repeat(pat.length) + s.slice(at + pat.length);
    }
  }
  return sum;
}
/* 爻位义理：初难知、二多誉、三多凶、四多惧、五多功、上易知 */
const XY_YAO_POS = {
  1: { d: -1, why: '初爻难知，事在萌芽' },
  2: { d: 3,  why: '二爻得中，多誉' },
  3: { d: -3, why: '三爻多凶，进退两难' },
  4: { d: -2, why: '四爻多惧，近而难安' },
  5: { d: 4,  why: '五爻得中得尊，多功' },
  6: { d: -1, why: '上爻易知，亢则有悔' }
};
/* 得位：阳居初三五、阴居二四上；居中：二、五 */
function xyDeWei(bits, pos){
  const yang = !!bits[pos - 1];
  return (pos % 2 === 1) === yang;
}

function xyZhouDay(s, day){
  const g = xyCodeGua(s.code, xyCastZhiNo(day));
  const ben = XY_GUA[g.benName], bian = XY_GUA[g.bianName];
  const zb = XY_ZHOU[g.benName] || { t: 0, x: '象义未详' };
  const zz = XY_ZHOU[g.bianName] || { t: 0, x: '象义未详' };
  const cb = XY_CI[g.benName] || ['', '', '', '', '', '', ''];
  const cz = XY_CI[g.bianName] || [''];
  const pos = g.dong;
  const yaoCi = cb[pos] || '';
  const F = [];
  const add = (k, v, d) => F.push({ k: k, v: v, d: xyR1(d) });

  /* 经传派：卦辞定大局、爻辞定具体、变卦卦辞定去向 */
  add('本卦卦辞', cb[0] + '（' + zb.x + '）', xyCiScore(cb[0]) * 1.3);
  add('动爻爻辞', xyYaoName(g.bits, pos) + '：' + yaoCi, xyCiScore(yaoCi) * 2.0);
  add('变卦卦辞', g.bianName + '：' + cz[0], xyCiScore(cz[0]) * 0.85);

  /* 爻位义理：动爻落在哪一位，这一位的吉凶倾向 */
  const py = XY_YAO_POS[pos];
  add('爻位', py.why, py.d);
  add('得位', xyDeWei(g.bits, pos) ? '阳居阳位 / 阴居阴位' : '阳居阴位 / 阴居阳位',
    xyDeWei(g.bits, pos) ? 1.5 : -1.5);
  if(pos === 2 || pos === 5) add('居中', '处中位，刚柔得中', 1);

  /* 卦气：卦德 / 卦体 / 卦宫旺衰。周易老版本只看经传文字，完全不看时气，
   * 于是同一卦在周易里是「恒定吉凶」、在六爻梅花里却随月建日辰浮动 —— 三法必然对不上。
   * 汉易卦气说（孟喜十二消息、京房卦配月令）本就是周易象数的一层，补回来才算完整。 */
  /* 玄一的卦气倍率为 0，此时不生成这几项（见 XY_TPL 说明） */
  if(XY_GUAQI_W.zhou){
    const gq = xyGuaQi(g, day);
    gq.factors.forEach(f => add(f.k, f.v, Math.round(f.d * XY_GUAQI_W.zhou * 10) / 10));
  }

  const score = F.reduce((a, f) => a + f.d, 0);
  const pr = xyProbOf(score, 0.92);
  const grade = xyGradeOf(score);
  const head = g.benName + '（' + zb.x + '）动' + xyYaoName(g.bits, pos) + '，之' + g.bianName;
  return {
    day: day, gua: g, dong: g.dong,
    ben: ben, bian: bian, factors: F, score: score,
    ci: { ben: cb[0], yao: yaoCi, bian: cz[0], x: zb.x, zx: zz.x },
    up: pr.up, zt: pr.zt, grade: grade,
    duan: xyDuanOf(head, F.filter(f => f.k !== '本卦卦辞' && f.k !== '变卦卦辞' && f.k !== '动爻爻辞'), grade)
  };
}
function xyZhouRow(s){
  const days = XY.dayList.map(d => xyZhouDay(s, d));
  const d0 = days[0];
  return {
    s: s, sys: 'zhou', days: days,
    head: d0.gua.upper + '上' + d0.gua.lower + '下',
    side: '上' + d0.gua.upper + ' 下' + d0.gua.lower,
    guaText: d0.ben.name + '→' + d0.bian.name,
    key: xyYaoName(d0.gua.bits, d0.gua.dong) + '动',
    up: d0.up, zt: d0.zt, grade: d0.grade, duan: d0.duan,
    agg: xyAgg(days),
    /* 周易无「用神爻」，应期取卦宫五行得日辰生扶之日（汉易卦气说） */
    yq: (xyTpl().yq && days.length > 1) ? xyYingQi(d0.ben.gongElem, null, days) : null
  };
}

/* ---- 7.6 梅花易数：数字起卦（代码）+ 时局卦作外应 ---- */
const XY_MEI_REL = {
  '用生体': { d: 14,  txt: '用生体，外来助力' },
  '体克用': { d: 7,   txt: '体克用，我能制之' },
  '比和':   { d: 6,   txt: '体用比和，事顺' },
  '体生用': { d: -9,  txt: '体生用，泄气耗力' },
  '用克体': { d: -15, txt: '用克体，受制于人' }
};
/* 外应（时局卦）与主卦论生克：同一天里给所有票一个共同的大环境底色 */
const XY_MEI_WY = {
  '同':   { d: 6,  txt: '，与时局同气' },
  '生':   { d: 5,  txt: '，时局生用' },
  '被生': { d: -3, txt: '，用生时局，气泄' },
  '克':   { d: -7, txt: '，克时局逆势' },
  '被克': { d: -4, txt: '，时局克用，受制' }
};
function xyMeiRelName(tiElem, yongElem){
  const r = xyRel(yongElem, tiElem);
  if(r === '生') return '用生体';
  if(r === '同') return '比和';
  if(r === '克') return '用克体';
  if(xyRel(tiElem, yongElem) === '克') return '体克用';
  return '体生用';
}
/* 时局卦（外应）：农历年支 + 月 + 日 → 上卦；再加日支 → 下卦 / 动爻。 */
function xyShiJu(day){
  const yn = day.lunarYearNo;
  const mn = day.lunar.month;
  const dn = day.lunar.day;
  const zn = day.zhiNo;
  const base = yn + mn + dn;
  const tot = base + zn;
  const upI = ((base % 8) || 8) - 1;
  const lowI = ((tot % 8) || 8) - 1;
  const dong = ((tot % 6) || 6);
  const name = XY_NAMES[upI][lowI];
  const z = XY_ZHOU[name] || { t: 0, x: '' };
  const yongIsLower = dong <= 3;
  const upTri = XY_TRI[upI], lowTri = XY_TRI[lowI];
  return {
    yn: yn, mn: mn, dn: dn, zn: zn, base: base, tot: tot,
    upI: upI, lowI: lowI, dong: dong, name: name, tone: z.t, x: z.x,
    up: upTri, low: lowTri,
    upElem: XY_TRI_ELEM[upTri], lowElem: XY_TRI_ELEM[lowTri],
    yongIsLower: yongIsLower,
    yong: yongIsLower ? { tri: lowTri, elem: XY_TRI_ELEM[lowTri] } : { tri: upTri, elem: XY_TRI_ELEM[upTri] },
    ti:   yongIsLower ? { tri: upTri,  elem: XY_TRI_ELEM[upTri] }  : { tri: lowTri, elem: XY_TRI_ELEM[lowTri] }
  };
}
/* 主卦：代码数字起卦（与六爻 / 周易同源）；时局卦作外应 */
function xyMeiCast(s, day){
  const n = xyCodeNums(s.code);
  const ui = ((n.up % 8) || 8) - 1;            /* 上卦：数除八之余 */
  const li = ((n.low % 8) || 8) - 1;           /* 下卦：商数再除八之余 */
  const dong = ((n.all + xyCastZhiNo(day)) % 6) || 6; /* 动爻：数除六之余 + 日支序（玄一锚首日） */
  const benName = XY_NAMES[ui][li];
  const bits = XY_GUA[benName].bits.slice();
  const bb = bits.slice();
  bb[dong - 1] = bb[dong - 1] ? 0 : 1;
  const triIdx = b => XY_V2T[b[0] + b[1] * 2 + b[2] * 4];
  const bianName = XY_NAMES[triIdx([bb[3], bb[4], bb[5]])][triIdx([bb[0], bb[1], bb[2]])];
  /* 互卦：二三四为下互，三四五为上互。
   * 例外：乾为天 / 坤为地 六爻阴阳全同，互卦取出来还是它自己 —— 等于「过程」这一项没信息。
   * 邵雍原书遇此二卦，互卦改从变卦取（前提是动爻在 2~5 爻，否则变卦的互仍是本卦）。 */
  let huBits = [bits[1], bits[2], bits[3], bits[2], bits[3], bits[4]];
  let huFromBian = false;
  if(bits.every(b => b === bits[0])){
    huBits = [bb[1], bb[2], bb[3], bb[2], bb[3], bb[4]];
    huFromBian = true;
  }
  const huName = XY_NAMES[triIdx([huBits[3], huBits[4], huBits[5]])][triIdx([huBits[0], huBits[1], huBits[2]])];
  /* 体用：动爻在下卦（1-3）则下为用、上为体；反之亦然 */
  const yongIsLower = dong <= 3;
  const tiTri = yongIsLower ? XY_TRI[ui] : XY_TRI[li];
  const yongTri = yongIsLower ? XY_TRI[li] : XY_TRI[ui];
  /* 时局卦（外应）—— 与顶部显示共用 xyShiJu */
  const sui = xyShiJu(day);
  return {
    nums: n,
    yn: sui.yn, mn: sui.mn, dn: sui.dn, zn: sui.zn, base: sui.base, tot: sui.tot,
    upper: XY_TRI[ui], lower: XY_TRI[li],
    benName: benName, bianName: bianName, huName: huName, huFromBian: huFromBian,
    bits: bits, bianBits: bb, huBits: huBits, dong: dong,
    tiTri: tiTri, tiElem: XY_TRI_ELEM[tiTri],
    yongTri: yongTri, yongElem: XY_TRI_ELEM[yongTri],
    yongIsLower: yongIsLower,
    /* 外应 = 当天的时局卦 */
    wy: {
      up:  { tri: sui.up,  elem: sui.upElem,  no: sui.upI + 1 },
      low: { tri: sui.low, elem: sui.lowElem, no: sui.lowI + 1 },
      name: sui.name, tone: sui.tone, x: sui.x
    },
    wyDong: sui.dong,
    wyYong: sui.yong,
    wyTi: sui.ti
  };
}
function xyMeiDay(s, day){
  const g = xyMeiCast(s, day);
  const ben = XY_GUA[g.benName], bian = XY_GUA[g.bianName], hu = XY_GUA[g.huName];
  const F = [];
  const add = (k, v, d) => F.push({ k: k, v: v, d: xyR1(d) });

  /* 主卦：体用生克 —— 这是梅花的命门 */
  const rel = xyMeiRelName(g.tiElem, g.yongElem);
  const R = XY_MEI_REL[rel];
  const MW = XY_SELF_W.meiTiYong;               /* 体用方向的收敛系数，见 XY_SELF_W */
  add('主卦', g.benName + '（体' + g.tiTri + g.tiElem + ' · 用' + g.yongTri + g.yongElem
    + '，' + R.txt + '）', Math.round(R.d * MW * 10) / 10);

  /* 原书断法：「成卦之后，先看《周易》爻辞，以断吉凶。……次看卦之体用，以论五行生克。」
   * 体用是主轴，但爻辞是原典规定的第一步，不能跳。动爻爻辞按断占之词量化，
   * 权重压到体用的一半左右 —— 它是「定具体」，不是「定大局」。 */
  const yaoCi = (XY_CI[g.benName] || [])[g.dong] || '';
  if(yaoCi){
    add('动爻爻辞', xyYaoName(g.bits, g.dong) + '：' + yaoCi, xyCiScore(yaoCi) * XY_MEI_CI_W);
  }

  /* 外应 = 当天的时局卦（农历年月日 + 日支起），对全市场是同一个底色。
   * 主卦已经按个股起了，这里只做「大环境顺不顺」的加减，不抢个股的戏。
   * 拆成「用 / 体」两项列：权重本来就是 1.6 : 0.6（动爻在哪一卦，哪一卦就是「用」），
   * 合成一项的话断语里会挤出一长串分号，读不成句。 */
  const wu = XY_MEI_WY[xyRel(g.wyYong.elem, g.yongElem)] || { d: 0, txt: '' };
  const wl = XY_MEI_WY[xyRel(g.wyTi.elem, g.yongElem)] || { d: 0, txt: '' };
  const wyHead = '时局' + g.wy.up.tri + g.wy.low.tri + '·' + g.wyDong + '爻动，';
  add('外应·用', wyHead + '用' + g.wyYong.tri + g.wyYong.elem + wu.txt, xyR1(wu.d * 1.6 * 0.6));
  add('外应·体', '体' + g.wyTi.tri + g.wyTi.elem + wl.txt, xyR1(wl.d * 0.6 * 0.6));

  /* 时局卦的卦德：六十四卦各有吉凶基调，给当天定个大调子 */
  add('时局卦', g.wy.name + '（' + g.wy.x + '）', g.wy.tone * 0.4);

  /* 互卦看过程。体用位置和本卦一致：用在下卦，互卦的用就取下互。
   * （老版本这里取反了，上互下互颠倒，过程项的吉凶是错的。）
   * 乾坤二卦的互卦取自变卦，标注出来，免得看的人以为算错 */
  const huUp = XY_TRI_ELEM[XY_GUA[g.huName].upper];
  const huLow = XY_TRI_ELEM[XY_GUA[g.huName].lower];
  const huRel = xyMeiRelName(g.tiElem, g.yongIsLower ? huLow : huUp);
  add('互卦', g.huName + '（' + XY_MEI_REL[huRel].txt + '，过程'
    + (g.huFromBian ? '；乾坤无互，取自变卦' : '') + '）', XY_MEI_REL[huRel].d * 0.35);

  /* 变卦看结果 */
  const bianUp = XY_TRI_ELEM[XY_GUA[g.bianName].upper];
  const bianLow = XY_TRI_ELEM[XY_GUA[g.bianName].lower];
  const bianRel = xyMeiRelName(g.tiElem, g.yongIsLower ? bianLow : bianUp);
  add('变卦', g.bianName + '（' + XY_MEI_REL[bianRel].txt + '，结果）', XY_MEI_REL[bianRel].d * 0.5);

  /* 时令：体卦在月建、日辰上的旺衰。梅花只看月令是不够的 ——
   * 断的是「接下来一两天」，日辰的分量不比月建轻，六爻那边日辰用得很足，这里补齐。 */
  const ws = xyWangShuai(day.month.elem, g.tiElem);
  add('月建·体', '体' + g.tiElem + '于' + day.month.text + '月' + ws.label, ws.d * 0.5);
  const riElem = XY_ZHI_ELEM[XY_ZHI[day.day.zhi]];
  const wr = xyWangShuai(riElem, g.tiElem);
  add('日辰·体', '体' + g.tiElem + '于' + day.day.text + '日' + wr.label, wr.d * 0.35);

  /* 用卦（所测之事，占财即财）的旺衰 —— 老版本只算了体的旺衰，用的旺衰整个没算。
   * 梅花「以体为主，以用为财」：用无气则财薄，用得令则财厚。
   * 只旺体不论用，断出来永远是「我强而事弱」，跟六爻「财爻旺衰」根本对不上。 */
  const wu2 = xyWangShuai(day.month.elem, g.yongElem);
  add('月建·用', '用' + g.yongElem + '于' + day.month.text + '月' + wu2.label, wu2.d * 0.45);
  const wr2 = xyWangShuai(riElem, g.yongElem);
  add('日辰·用', '用' + g.yongElem + '于' + day.day.text + '日' + wr2.label, wr2.d * 0.3);

  /* 卦气：与六爻 / 周易共用同一份底子（玄一不给，见 XY_TPL） */
  if(XY_GUAQI_W.mei){
    const gq = xyGuaQi({ benName: g.benName, bianName: g.bianName }, day);
    gq.factors.forEach(f => add(f.k, f.v, Math.round(f.d * XY_GUAQI_W.mei * 10) / 10));
  }

  const score = F.reduce((a, f) => a + f.d, 0);
  const pr = xyProbOf(score, 0.85);
  const grade = xyGradeOf(score);
  const head = day.lunarText + ' ' + g.benName + '，体' + g.tiTri + g.tiElem
    + '用' + g.yongTri + g.yongElem + '，' + R.txt;
  return {
    day: day, gua: g, dong: g.dong,
    ben: ben, bian: bian, hu: hu,
    factors: F, score: score,
    up: pr.up, zt: pr.zt, grade: grade,
    duan: xyDuanOf(head, F.filter(f => f.k !== '主卦'), grade)
  };
}
function xyMeiRow(s){
  const days = XY.dayList.map(d => xyMeiDay(s, d));
  const d0 = days[0];
  return {
    s: s, sys: 'mei', days: days,
    head: d0.gua.upper + '上' + d0.gua.lower + '下',
    side: '互卦 ' + d0.gua.huName,
    guaText: d0.ben.name + '→' + d0.bian.name,
    key: xyMeiRelName(d0.gua.tiElem, d0.gua.yongElem),
    up: d0.up, zt: d0.zt, grade: d0.grade, duan: d0.duan,
    agg: xyAgg(days),
    /* 梅花应期：用卦五行得日辰同气 / 生扶之日（原书「以卦气旺衰定应期」） */
    yq: (xyTpl().yq && days.length > 1) ? xyYingQi(d0.gua.yongElem, null, days) : null
  };
}

/* ---- 7.6b 三法合参：同一只票用三套体系各断一遍 ---- */
const XY_HECAN_W = { liu: 0.45, zhou: 0.30, mei: 0.25 };
function xyHeCan(s){
  const list = [xyLiuRow(s), xyZhouRow(s), xyMeiRow(s)];
  let sum = 0, wsum = 0;
  list.forEach(r => { const w = XY_HECAN_W[r.sys] || 0; sum += r.agg.up * w; wsum += w; });
  const up = Math.round(sum / (wsum || 1));
  /* 同向度：三法都偏多或都偏空，才给高星 */
  const bull = list.filter(r => r.agg.up >= 55).length;
  const bear = list.filter(r => r.agg.up < 45).length;
  const agree = Math.max(bull, bear);
  const dir = bull >= bear ? '偏多' : '偏空';
  const tag = agree >= 3 ? '三法' + dir : agree === 2 ? '两法' + dir : '三法分歧';
  const star = Math.max(1, Math.min(5, Math.round(up / 20) + (agree >= 3 ? 1 : agree === 2 ? 0 : -1)));
  return { list: list, up: up, agree: agree, tag: tag, star: star };
}
function xyHeCanHtml(s){
  if(!s || !XY.dayList.length) return '';
  const h = xyHeCan(s);
  return '<div class="xy-hc">'
    + '<div class="hc-h">三法合参<em class="' + xyPCls(h.up) + '">' + h.up + '%</em>'
    + '<i>' + '★★★★★'.slice(0, h.star) + '☆☆☆☆☆'.slice(0, 5 - h.star) + '</i>'
    + '<u>' + h.tag + '</u></div>'
    + '<div class="hc-r">' + h.list.map(r =>
      '<span class="' + (r.sys === XY.sys ? 'on' : '') + '"><b>' + XY_SYS_NAME[r.sys] + '</b>'
      + '<em class="' + xyPCls(r.agg.up) + '">' + r.agg.up + '%</em>'
      + '<i>' + r.agg.grade + '</i></span>'
    ).join('') + '</div>'
    + '</div>';
}

/* ---- 7.7 池子 ---- */
function xyPoolCounts(){
  const c = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  c[0] = UNIVERSE.length;
  UNIVERSE.forEach(s => {
    const v = s.ztLast;
    if(v >= 1 && v <= 4) c[v]++;
  });
  /* ⑤ B+2 不看 ztLast，自己按成交额补位算均线；
   * 均线还没算完就是 0，等 ensureB2 跑完再刷一次这一行 */
  c[5] = b2Members('').length;
  return c;
}

/* ---------------- 7.8 数一：动量模型（漏斗的第二段） ----------------
 * 它不是第四种起卦法，而是一道两步漏斗：
 *   ① 先用选定的卦法（六爻 / 梅花 / 周易）把整个池子排一遍，取前 N 只当候选；
 *   ② 再对这批候选算动量模型，按模型概率重排。
 * 分工的理由：卦法回答「这只票对不对味」，动量回答「它现在还在不在涨」。
 * 两张榜都点名的票标一颗星（双榜）。
 *
 * 模型本体（把原图省掉的 α 与 ε 补回去）：
 *     M_t  = P_t / P_{t-k} − 1
 *     R̂    = α + β·M_t
 *     P(涨)= Φ( (α+β·M) / σ )
 * β 与 σ 不写死：拿**整个池子**的日 K 做 pooled OLS（样本越多越稳），
 * 打分只打候选那几只 —— 「拟合用全池、打分用候选」就是这两段的分工。
 */
const SHU = {
  k: 3,
  span: 120,
  topN: 20,           /* 初筛取前几只，0 = 全池 */
  alpha: 0, beta: 0, sigma: 0,
  pairs: 0, stocks: 0, bars: null, at: 0,
  date: '',           /* 这批日 K 的最后一根是哪天 —— 表头按它写，不按「今天」写 */
  cand: 0, total: 0,  /* 候选只数 / 池子总只数 */
  src: '',            /* live 当天实算 / store 读的存档 / replay 事后重算 —— 表头据此措辞 */
  cache: {}
};
const XY_BASE = { liu: '六爻', mei: '梅花', zhou: '周易' };
function shuBaseName(){ return XY_BASE[XY.sys] || '六爻'; }

/* ---------------- 数一的记忆模型 ----------------
 * 数一算完的那一屏，本质上不是「一段 HTML」，而是一小组数字：
 *   α / β / σ、样本只数与对数、初筛名单，以及每只票的 M / R̂ / 概率 / 排名。
 * 整屏存不下（日 K 一次几十万点），但这一组数很小 —— 一期 2~4 KB。
 *
 * 存下来能解决两件事：
 *   ① 回看秒开。重算要拉 120 根日 K 再做一遍 OLS，十几秒；有了存档直接铺表。
 *   ② 忠实。看到的是「那天确实算出来的 α / β / σ」，而不是今天拿旧数据重拟的新系数。
 * 重算这条路照样保留：更早的期数没有存档、或者换了池子 / 初筛只数，就按当期池子重算。
 */
const LS_SHU = 'alpha.shustore';
const SHU_MAX = KEEP_DAYS;         /* 按交易日裁，不是按条数 */
const SHUS = { list: [], loaded: false };

function shusLoad(){
  if(SHUS.loaded) return;
  SHUS.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_SHU) || 'null');
    SHUS.list = trimByDays(((o && o.list) || []).filter(x => x && x.date && Array.isArray(x.rows)), SHU_MAX);
  }catch(e){ SHUS.list = []; }
}
function shusPersist(){
  SHUS.list = trimByDays(SHUS.list, SHU_MAX);
  try{ lsSet(LS_SHU, JSON.stringify({ v:1, list: SHUS.list })); }catch(e){ /* 存不下就算了 */ }
}
function shusKey(o){ return o.date + '|' + o.pool + '|' + o.sys + '|' + (o.topN || 0); }
function shusGet(date, pool, sys, topN){
  shusLoad();
  const k = date + '|' + pool + '|' + sys + '|' + (topN || 0);
  return SHUS.list.filter(x => shusKey(x) === k)[0] || null;
}
function shusPut(rec){
  if(!rec || !rec.date || !rec.rows || !rec.rows.length) return;
  shusLoad();
  const k = shusKey(rec);
  const i = SHUS.list.findIndex(x => shusKey(x) === k);
  if(i >= 0) SHUS.list[i] = rec; else SHUS.list.push(rec);
  SHUS.list.sort((a,b)=> a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  SHUS.list = trimByDays(SHUS.list, SHU_MAX);
  shusPersist();
}
/* 把当前这一屏的数字拍下来。src: live 当天实算 / replay 事后重算 */
function shusSnap(date, src){
  if(!XY.rows.length || !(SHU.sigma > 0)) return;
  shusPut({
    date: date || xyDateKey(XY.at),
    pool: XY.pool, sys: XY.sys, topN: SHU.topN, k: SHU.k,
    alpha: SHU.alpha, beta: SHU.beta, sigma: SHU.sigma,
    pairs: SHU.pairs, stocks: SHU.stocks, cand: SHU.cand, total: SHU.total,
    kdate: SHU.date || '',
    src: src || 'live', at: Date.now(),
    rows: XY.rows.map(r => ({
      code: r.s.code, name: r.s.name, chg: r.s.chg,
      mom: r.mom, pred: r.pred, prob: r.agg.up,
      xyProb: r.xyProb, xyRank: r.xyRank, shuRank: r.shuRank, dual: r.dual ? 1 : 0
    }))
  });
}
/* 存档 -> 渲染用的行（字段跟 xyShuRow 出来的一致，列表 / 详情都认） */
function shusRows(rec){
  return (rec.rows || []).map(x => {
    const prob = (x.prob === null || x.prob === undefined) ? null : x.prob;
    const pred = (x.pred === null || x.pred === undefined) ? null : x.pred;
    return {
      s: { code:x.code, name:x.name, chg:x.chg, ztLast: rec.pool },
      mom: x.mom, pred: pred, sys: 'shu',
      xyProb: (x.xyProb === undefined ? null : x.xyProb),
      xyRank: x.xyRank || 0,
      shuRank: x.shuRank || 0,
      dual: !!x.dual,
      agg: { up: (prob === null ? 0 : prob), zt: 0,
             score: (pred === null ? -9 : pred * 100), grade: shuGrade(prob), n: 1 }
    };
  });
}

function shuClose(bar){ const c = bar ? Number(bar[2]) : 0; return c > 0 ? c : 0; }

/* 这批日 K 里最后一根的日期。表头原来写的是「今天 + 收盘后」——
 * 盘前打开时最后一根其实是昨天，那行字就等于在说假话。
 * 改成按数据自己报日期，不管几点打开都对得上。 */
function klLastDate(kl){
  let d = '';
  if(!kl) return d;
  Object.keys(kl).forEach(c => {
    const b = kl[c];
    if(!Array.isArray(b) || !b.length) return;
    const s = String(b[b.length - 1][0]).slice(0, 10);
    if(s > d) d = s;
  });
  return d;
}

/* 单只票的 (M, R) 面板：M 用 t 往前 k 根，R 是 t → t+1 */
function shuPairs(bars, k){
  const out = [];
  if(!Array.isArray(bars) || bars.length < k + 2) return out;
  for(let i = k; i + 1 < bars.length; i++){
    const p0 = shuClose(bars[i - k]), p1 = shuClose(bars[i]), p2 = shuClose(bars[i + 1]);
    if(!(p0 > 0) || !(p1 > 0) || !(p2 > 0)) continue;
    out.push([p1 / p0 - 1, p2 / p1 - 1]);
  }
  return out;
}

/* pooled OLS：R = α + βM + ε，σ 取残差标准差
 * （不是收益标准差 —— 概率的分母该是「模型解释不掉的那部分波动」） */
function shuFit(pairs){
  const n = pairs.length;
  if(n < 40) return null;
  let sx = 0, sy = 0;
  for(let i = 0; i < n; i++){ sx += pairs[i][0]; sy += pairs[i][1]; }
  const mx = sx / n, my = sy / n;
  let sxx = 0, sxy = 0;
  for(let i = 0; i < n; i++){
    const dx = pairs[i][0] - mx;
    sxx += dx * dx;
    sxy += dx * (pairs[i][1] - my);
  }
  if(!(sxx > 0)) return null;
  const beta = sxy / sxx, alpha = my - beta * mx;
  let ss = 0;
  for(let i = 0; i < n; i++){
    const e = pairs[i][1] - (alpha + beta * pairs[i][0]);
    ss += e * e;
  }
  return { alpha: alpha, beta: beta, sigma: Math.sqrt(ss / Math.max(1, n - 2)), n: n };
}

/* 标准正态 CDF（Abramowitz-Stegun 7.1.26，误差 < 1.5e-7） */
function shuPhi(z){
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937
    + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

function shuGrade(p){
  if(p === null || p === undefined) return '无';
  if(p >= 60) return '上吉';
  if(p >= 55) return '吉';
  if(p >= 45) return '中平';
  if(p >= 40) return '小凶';
  return '凶';
}

/* 第一段：用某套卦法把整个池子排一遍，取前 N 只。
 * 会临时改写 XY 的日期上下文，算完必须还原 —— 用户回来还要看卦。
 * at 传了就用它当起卦日（回看重算），不传就是今天。 */
function shuScreen(scope, base, topN, at){
  const bak = { at: XY.at, sz: XY.sz, dayList: XY.dayList, target: XY.target, days: XY.days, offset: XY.offset };
  try{
    xyApplyTpl();
    XY.at = at || new Date();
    XY.sz = xySiZhu(XY.at);
    XY.days = 1;
    XY.offset = 0;
    XY.dayList = xyDayList(XY.at, 1);
    XY.target = XY.dayList[0];
    const build = base === 'zhou' ? xyZhouRow : (base === 'mei' ? xyMeiRow : xyLiuRow);
    const rows = scope.map(s => build(s));
    rows.sort((a, b) => (b.agg.up - a.agg.up) || (b.agg.zt - a.agg.zt));
    const n = topN > 0 ? Math.min(topN, rows.length) : rows.length;
    return { all: rows, top: rows.slice(0, n) };
  } finally {
    Object.assign(XY, bak);
  }
}

/* 单只票在模型上的位置（xyProb / xyRank 是它在第一段里的名次，只作参照） */
function xyShuRow(s, xyProb, xyRank){
  const k = SHU.k, bars = SHU.bars ? SHU.bars[s.code] : null;
  let mom = null;
  if(Array.isArray(bars) && bars.length > k){
    const p0 = shuClose(bars[bars.length - 1 - k]), p1 = shuClose(bars[bars.length - 1]);
    if(p0 > 0 && p1 > 0) mom = p1 / p0 - 1;
  }
  const pred = mom === null ? null : SHU.alpha + SHU.beta * mom;
  const prob = (pred === null || !(SHU.sigma > 0)) ? null
    : +(shuPhi(pred / SHU.sigma) * 100).toFixed(1);
  return {
    s: s, mom: mom, pred: pred, sys: 'shu',
    xyProb: xyProb === undefined ? null : xyProb,
    xyRank: xyRank || 0,
    agg: { up: prob === null ? 0 : prob, zt: 0,
           score: pred === null ? -9 : pred * 100, grade: shuGrade(prob), n: 1 }
  };
}

/* 主流程：第一段筛 → 拉日 K 拟合 → 第二段打分重排 */
async function xyShuRun(){
  const box = $('#xy'); if(box) box.hidden = false;
  xyFit();
  const btn = $('#xyBtn'); if(btn) btn.classList.add('on');
  XY.open = true; XY.view = 'list'; XY.sel = null;
  XY.hdate = ''; XY.replay = false;
  XY.at = new Date(); XY.sz = xySiZhu(XY.at);
  XY.dayList = xyDayList(XY.at, 1);

  const pool = XY.pool;
  let scope;
  if(pool === 0) scope = UNIVERSE.slice().sort((a, b) => (b.amount || 0) - (a.amount || 0)).slice(0, 120);
  else if(pool === 5) scope = b2Members('');
  else scope = UNIVERSE.filter(s => s.ztLast === pool);
  XY.all = scope.length;
  /* 新一轮开始：先把轮次号推到新值，旧的那一轮回来时会自己发现过期。
   * 这里不再「上一轮没回来就 return」—— 那样会把屏幕停在半路，
   * 而旧轮反正会被轮次号挡住，并发跑一趟没什么代价（日 K 走服务端缓存）。 */
  const mySeq = ++XY.seq;
  XY.rows = [];
  if(!scope.length){ XY.msg = '「' + (XY_POOL_NAME[pool] || '') + '」现在没有票，换个池子看'; xyRender(); return; }

  XY.msg = '第一步：用' + shuBaseName() + '筛候选…';
  xyRender();

  /* ---- 第一段：玄学筛 ---- */
  const sc = shuScreen(scope, XY.sys, SHU.topN);
  if(!sc.top.length){ XY.msg = '第一步没筛出候选，换个池子或换套卦法'; xyRender(); return; }
  SHU.total = sc.all.length;
  SHU.cand = sc.top.length;

  /* ---- 第二段：拟合（全池）+ 打分（只打候选） ---- */
  XY.msg = '第二步：拉日 K，拟合 β…';
  xyRender();
  const key = pool + '|' + todayStr() + '|' + scope.length + '|' + XY.sys + '|' + SHU.topN;
  const hit = SHU.cache[key];
  if(hit && Date.now() - hit.at < 10 * 60 * 1000){
    Object.assign(SHU, { alpha: hit.alpha, beta: hit.beta, sigma: hit.sigma,
      pairs: hit.pairs, stocks: hit.stocks, bars: hit.bars, at: hit.at, src: 'live' });
    if(mySeq !== XY.seq || xyModel() !== 'shu') return;
    shuRankAndRender(sc.top);
    /* 今天这一屏也记一份：明天想看「昨天数一算了什么」就有真值，不用重拟 */
    try{ shusSnap(xyDateKey(XY.at), 'live'); }catch(e){}
    return;
  }

  let kl = {};
  try{ kl = await AlphaData.kline(scope.map(s => s.code), SHU.span) || {}; }
  catch(e){
    XY.msg = '日 K 没取到：' + (e && e.message ? e.message : '接口无响应');
    xyRender();
    return;
  }
  /* 拉的过程中用户把数一关掉了 / 换了池子 / 换成了数二：这一轮已经过期，别硬刷回去 */
  if(mySeq !== XY.seq || xyModel() !== 'shu') return;

  let pairs = [], withData = 0;
  scope.forEach(s => {
    const b = kl[s.code];
    if(!Array.isArray(b) || !b.length) return;
    withData++;
    pairs = pairs.concat(shuPairs(b, SHU.k));
  });
  const fit = shuFit(pairs);
  if(!fit){
    XY.msg = withData
      ? ('日 K 样本不够（' + withData + ' 只 / ' + pairs.length + ' 对），拟合不出 β')
      : '日 K 没取到（接口没响应或限流），稍等再点一次';
    xyRender();
    return;
  }
  Object.assign(SHU, { alpha: fit.alpha, beta: fit.beta, sigma: fit.sigma,
    pairs: fit.n, stocks: withData, bars: kl, at: Date.now(), src: 'live',
    date: klLastDate(kl) });
  SHU.cache[key] = { alpha: fit.alpha, beta: fit.beta, sigma: fit.sigma,
    pairs: fit.n, stocks: withData, bars: kl, at: Date.now() };
  shuRankAndRender(sc.top);
  /* 记忆模型：只存参数和每只票的 M / R̂ / 概率，不存日 K */
  try{ shusSnap(xyDateKey(XY.at), 'live'); }catch(e){}
}

/* 第二段的收尾：打分、按模型概率重排、标双榜 */
function shuRankAndRender(top){
  const rows = top.map(r => xyShuRow(r.s, r.agg.up, top.indexOf(r) + 1));
  rows.sort((a, b) => (b.agg.up - a.agg.up) || ((b.pred || -9) - (a.pred || -9)));
  const half = Math.ceil(rows.length / 2);
  rows.forEach((r, i) => { r.shuRank = i + 1; r.dual = (r.xyRank <= half && r.shuRank <= half); });
  XY.rows = rows;
  XY.all = rows.length;
  xyRender();
  xyDetailRefresh();
}

/* ---------------- 7.9 数一也回看 ----------------
 * 之前这里是一句「数一不存整屏存档」就完了 —— 于是 11-03 那天的数一点开是空的。
 * 但数一其实比卦法更可重放：
 *   第一段  卦只由「代码 + 起卦日干支」决定 → 换回那一天，筛出来的候选跟当时一样
 *   第二段  日 K 是历史的，截到那一天的收盘，M / β / σ 就都是「当时能看到的信息」
 * 缺的只有「那一期的池子」，而策略历史里存着代码 + 名称。
 * 所以：有池子就能重算，并且表头写清是重算（断法 / 模型系数是当前版本）。
 */
async function xyShuReplay(date, strict){
  if(!date) return false;
  const mySeq = ++XY.seq;        /* 这一轮的身份：回来时对不上就不许写屏 */
  histLoad();
  const p = histPeriodOf(date);
  if(!p) return false;

  let pool = XY.pool;
  let list = xyReplayScope(p, pool);
  if(!list.length && !strict){
    const k = HIST_KEYS.filter(k => xyReplayScope(p, k).length)[0];
    if(!k) return false;
    pool = k;
    list = xyReplayScope(p, pool);
  }
  if(!list.length && !strict) return false;

  XY.hdate = date;
  XY.replay = true;
  XY.pool = pool;
  XY.view = 'list';
  XY.sel = null;
  XY.rows = [];
  XY.msg = '';
  XY.all = list.length;
  XY.at = new Date(date + 'T12:00:00');
  XY.sz = xySiZhu(XY.at);
  /* 数一只预测次一交易日，不看「连算 N 天」。这里不动 XY.days / XY.offset ——
   * 那是卦法的偏好，关掉数一回到卦法时要按原样继续，不能被悄悄改回 1 天。 */
  XY.dayList = xyDayList(XY.at, 1);
  XY.target = XY.dayList[0];

  if(!list.length){
    XY.msg = '「' + (XY_POOL_NAME[pool] || '') + '」在 ' + date + ' 这一期是空的，换个池子看。';
    xyRender();
    return true;
  }

  /* 先看记忆模型里有没有这一天：有就直接铺，那是「那天实际算出来的 α / β / σ」，
   * 比重拟更忠实，也不用再拉一遍日 K。按 (日期, 池子, 卦法, 初筛只数) 精确匹配 ——
   * 换了任意一项都得重算，不能拿 A+B 的系数去算 B+2。 */
  const saved = shusGet(date, pool, XY.sys, SHU.topN);
  if(saved){
    Object.assign(SHU, {
      alpha: saved.alpha, beta: saved.beta, sigma: saved.sigma,
      pairs: saved.pairs, stocks: saved.stocks,
      cand: saved.cand || saved.rows.length, total: saved.total || list.length,
      bars: null, at: saved.at || Date.now(), date: saved.kdate || '',
      src: saved.src === 'live' ? 'live' : 'replay'
    });
    XY.rows = shusRows(saved);
    XY.all = XY.rows.length;
    xyRender();
    return true;
  }

  xyApplyTpl();
  XY.msg = '回看 ' + date + '：先用' + shuBaseName() + '筛候选…';
  xyRender();
  const sc = shuScreen(list, XY.sys, SHU.topN, XY.at);
  if(!sc.top.length){
    XY.msg = date + ' 这一期第一步没筛出候选，换个池子或换套卦法';
    xyRender();
    return true;
  }
  SHU.total = sc.all.length;
  SHU.cand = sc.top.length;

  const key = 'rp|' + pool + '|' + date + '|' + list.length + '|' + XY.sys + '|' + SHU.topN;
  const hit = SHU.cache[key];
  if(hit){
    Object.assign(SHU, { alpha: hit.alpha, beta: hit.beta, sigma: hit.sigma,
      pairs: hit.pairs, stocks: hit.stocks, bars: hit.bars, at: hit.at, src: 'replay' });
    shuRankAndRender(sc.top);
    try{ shusSnap(date, 'replay'); }catch(e){}
    return true;
  }

  XY.msg = '回看 ' + date + '：拉日 K，拟合 β…';
  xyRender();
  /* 要截到那一天，就得比「最近 120 根」多拉几天；离今天越远补得越多。 */
  const gap = Math.max(0, Math.round((Date.now() - XY.at.getTime()) / 86400000));
  const span = Math.min(600, SHU.span + gap + 10);
  let kl = {};
  try{ kl = await AlphaData.kline(list.map(s => s.code), span) || {}; }
  catch(e){
    XY.msg = '日 K 没取到：' + (e && e.message ? e.message : '接口无响应');
    xyRender();
    return true;
  }
  if(mySeq !== XY.seq || !XY.hdate || XY.hdate !== date || !XY.replay){
    return true;     /* 拉的过程中用户翻去别的日子 / 换了池子 / 换成了数二 */
  }

  /* 只留那一天及之前的 bar：之后的价格当时还看不到，混进来就是拿未来算过去。 */
  const cut = {};
  let pairs = [], withData = 0;
  list.forEach(s => {
    const b = kl[s.code];
    if(!Array.isArray(b) || !b.length) return;
    const keep = b.filter(x => String(x[0]).slice(0, 10) <= date);
    if(!keep.length) return;
    cut[s.code] = keep;
    withData++;
    pairs = pairs.concat(shuPairs(keep, SHU.k));
  });
  const fit = shuFit(pairs);
  if(!fit){
    XY.msg = date + ' 之前的日 K 样本不够（' + withData + ' 只 / ' + pairs.length
      + ' 对），拟合不出 β —— 这一期离今天太远，缓存里没有那么多根。';
    xyRender();
    return true;
  }
  Object.assign(SHU, { alpha: fit.alpha, beta: fit.beta, sigma: fit.sigma,
    pairs: fit.n, stocks: withData, bars: cut, at: Date.now(), src: 'replay',
    date: klLastDate(cut) });
  SHU.cache[key] = { alpha: fit.alpha, beta: fit.beta, sigma: fit.sigma,
    pairs: fit.n, stocks: withData, bars: cut, at: Date.now() };
  shuRankAndRender(sc.top);
  /* 重算过的也记一份（标 replay）：下次翻到这一天秒开，不用再拉 K */
  try{ shusSnap(date, 'replay'); }catch(e){}
  return true;
}

/* ---------------- 7.10 数二：趋势回归（漏斗的第二段，另一种口径） ----------------
 * 数一回答「它还在不在涨」：拿动量 M 映射到下一期收益。
 * 数二回答「它是不是沿着一条直线在涨」：对价格序列本身拟合时间趋势，再把趋势外推一期。
 *
 * 模型本体就是图上那三行，一个字没改：
 *     P_t     = a + b·t            对最近 W 根日 K 的收盘价做 OLS，t = 1..W
 *     P̂_{t+h} = a + b·(t + h)      外推 h 期（这里 h = 1，下一交易日）
 *     R̂       = P̂_{t+h} / P_t − 1
 * 图上只给了点估计（a=100、b=2 → P̂₆=112），没给标题上写的「方向概率」。
 * 补法与数一一致：σ 取**残差**标准差，再除以最后一根收盘价化成相对量，
 *     P(涨) = Φ(R̂ / σ)
 * 于是排在前面的不是「斜率最陡的」，而是「趋势相对噪声最干净的」——
 * 陡但抖成锯齿的票会被 σ 压下去，缓但贴着线走的票会被抬上来。
 *
 * 两个刻意的取舍：
 *   ① 拟合价格水平而不是对数价。图上的 a / b 就是「元/日」口径，换成对数坐标，
 *      a 和 b 就不再是那两个数，跟图对不上。代价是高价股斜率天然大，所以表里
 *      同时给「相对斜率 %/日」和 R² —— 看斜率必须连着 R² 一起看。
 *   ② 单票只有 W 根样本，t 值再大也不等于「这个趋势会延续」。所以 t 值与 R²
 *      只当质量指标摆在表上，不当显著性结论；真要看它靠不靠谱，去「策略前瞻」比实测胜率。
 */
const TR = {
  w: 20,               /* 拟合窗口：最近 W 根日 K（图上 t = 1..W） */
  h: 1,                /* 外推期数（图上 h）；只预测下一交易日，和数一保持一致 */
  span: 120,           /* 一次拉多少根日 K：回看时要截到那天，多拉一点更稳 */
  topN: 20,            /* 初筛取前几只，0 = 全池 */
  stocks: 0,           /* 拟合成功的只数（全池） */
  cand: 0, total: 0,   /* 候选只数 / 池子总只数 */
  slope: 0, r2: 0, sigma: 0,   /* 池子中位数：相对斜率 %/日、R²、相对残差 σ % */
  at: 0, src: '',
  date: '',            /* 这批日 K 的最后一根是哪天 */
  cache: {}
};

/* 当前是第几段漏斗：'' 纯卦法 / 'shu' 数一 / 'trend' 数二 */
function xyModel(){ return XY.trend ? 'trend' : (XY.shu ? 'shu' : ''); }
function xyModelOn(){ return !!(XY.shu || XY.trend); }
function xyModelName(){ const m = xyModel(); return m === 'trend' ? '数二' : (m === 'shu' ? '数一' : ''); }
/* 初筛只数是各模型自己的偏好：数一按 k=3 的动量，数二按 W 根趋势，混用会互相改设置 */
function xyTopN(){ return xyModel() === 'trend' ? TR.topN : SHU.topN; }
function xyTopNSet(n){ if(xyModel() === 'trend') TR.topN = n; else SHU.topN = n; }

/* ---------------- 数二的记忆模型 ----------------
 * 和数一同一套思路：存「参数 + 每只票的几个数」，不存日 K。
 * 区别是数二的参数是逐票的（每只票自己一条趋势线），表头那几个数是池子中位数。
 */
const LS_TRS = 'alpha.trstore';
const TRS_MAX = KEEP_DAYS;
const TRS = { list: [], loaded: false };

function trsLoad(){
  if(TRS.loaded) return;
  TRS.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_TRS) || 'null');
    TRS.list = trimByDays(((o && o.list) || []).filter(x => x && x.date && Array.isArray(x.rows)), TRS_MAX);
  }catch(e){ TRS.list = []; }
}
function trsPersist(){
  TRS.list = trimByDays(TRS.list, TRS_MAX);
  try{ lsSet(LS_TRS, JSON.stringify({ v:1, list: TRS.list })); }catch(e){ /* 存不下就算了 */ }
}
/* 窗口 W 也要进 key：换了窗口就是另一条趋势线，不能拿 W=20 的系数去贴 W=60 的表 */
function trsKey(o){ return o.date + '|' + o.pool + '|' + o.sys + '|' + (o.topN || 0) + '|' + (o.w || 0); }
function trsGet(date, pool, sys, topN, w){
  trsLoad();
  const k = date + '|' + pool + '|' + sys + '|' + (topN || 0) + '|' + (w || 0);
  return TRS.list.filter(x => trsKey(x) === k)[0] || null;
}
function trsPut(rec){
  if(!rec || !rec.date || !rec.rows || !rec.rows.length) return;
  trsLoad();
  const k = trsKey(rec);
  const i = TRS.list.findIndex(x => trsKey(x) === k);
  if(i >= 0) TRS.list[i] = rec; else TRS.list.push(rec);
  TRS.list.sort((a, b) => a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  TRS.list = trimByDays(TRS.list, TRS_MAX);
  trsPersist();
}
function trsSnap(date, src){
  if(!XY.rows.length || !TR.stocks) return;
  trsPut({
    date: date || xyDateKey(XY.at),
    pool: XY.pool, sys: XY.sys, topN: TR.topN, w: TR.w, h: TR.h,
    stocks: TR.stocks, slope: TR.slope, r2: TR.r2, sigma: TR.sigma,
    cand: TR.cand, total: TR.total, src: src || 'live', at: Date.now(),
    kdate: TR.date || '',
    rows: XY.rows.map(r => ({
      code: r.s.code, name: r.s.name, chg: r.s.chg,
      /* prob 存 null 而不是 0：那只是「没有足够日 K」，不是「上涨概率 0%」 */
      prob: r.ok ? r.agg.up : null,
      slopePct: r.slopePct, ret: r.ret, r2: r.r2, tstat: r.tstat, pred: r.pred,
      /* a / b / rel 也存：详情页要按图上的口径把这条线写出来（a=100, b=2 → P̂₆=112），
       * rel 是这只票自己的残差 —— 不存的话，回看时 σ 只能拿池子中位数糊上去 */
      a: r.fit ? r.fit.a : null, b: r.fit ? r.fit.b : null,
      rel: r.fit ? r.fit.rel : null,
      line: r.fit ? r.fit.line : null,
      xyProb: r.xyProb, xyRank: r.xyRank, trRank: r.trRank, dual: r.dual ? 1 : 0
    }))
  });
}
/* 存档 -> 渲染用的行（字段跟 xyTrRow 出来的一致，列表 / 详情都认） */
function trsRows(rec){
  return (rec.rows || []).map(x => {
    const prob = (x.prob === null || x.prob === undefined) ? null : x.prob;
    const ret = (x.ret === null || x.ret === undefined) ? null : x.ret;
    return {
      s: { code: x.code, name: x.name, chg: x.chg, ztLast: rec.pool },
      sys: 'trend', ok: prob !== null,
      slopePct: (x.slopePct === undefined ? null : x.slopePct),
      ret: ret, pred: (x.pred === undefined ? null : x.pred),
      r2: (x.r2 === undefined ? null : x.r2),
      tstat: (x.tstat === undefined ? null : x.tstat),
      a: (x.a === undefined ? null : x.a),
      b: (x.b === undefined ? null : x.b),
      rel: (x.rel === undefined ? null : x.rel),
      line: (x.line === undefined ? null : x.line),
      xyProb: (x.xyProb === undefined ? null : x.xyProb),
      xyRank: x.xyRank || 0,
      trRank: x.trRank || 0,
      dual: !!x.dual,
      agg: { up: (prob === null ? 0 : prob), zt: 0,
             score: (ret === null ? -9 : ret * 100), grade: shuGrade(prob), n: 1 }
    };
  });
}

/* 单票拟合：对最近 W 根收盘价做 OLS，返回 a / b / 残差 / R² / t 值 / 外推值
 * t 从 1 数起（图上的期数就是这么数的），所以 a + b·(W+h) 就是第 W+h 期。 */
function trFitBars(bars, w, h){
  if(!Array.isArray(bars)) return null;
  const n = Math.min(w || 20, bars.length);
  if(n < 8) return null;                       /* 少于 8 根，拟合出来纯属噪声 */
  const seg = bars.slice(bars.length - n);
  const y = new Array(n);
  for(let i = 0; i < n; i++){
    const c = shuClose(seg[i]);
    if(!(c > 0)) return null;                  /* 停牌 / 缺收价的那一段直接放弃这只 */
    y[i] = c;
  }
  const tbar = (n + 1) / 2;
  let ybar = 0;
  for(let i = 0; i < n; i++) ybar += y[i];
  ybar /= n;
  let stt = 0, sty = 0;
  for(let i = 0; i < n; i++){
    const dt = (i + 1) - tbar;
    stt += dt * dt;
    sty += dt * (y[i] - ybar);
  }
  if(!(stt > 0)) return null;
  const b = sty / stt, a = ybar - b * tbar;
  let sse = 0, sst = 0;
  for(let i = 0; i < n; i++){
    const e = y[i] - (a + b * (i + 1));
    sse += e * e;
    const d = y[i] - ybar;
    sst += d * d;
  }
  const last = y[n - 1];
  const sigma = Math.sqrt(sse / Math.max(1, n - 2));   /* 残差标准差（元） */
  const se = sigma / Math.sqrt(stt);                   /* 斜率标准误 */
  const r2 = sst > 0 ? Math.max(0, Math.min(1, 1 - sse / sst)) : 0;
  const hh = h || 1;
  const line = a + b * (n + hh);                       /* 图上的 P̂：趋势线外推 */
  const dev = last - (a + b * n);                      /* 最后一根相对趋势线的偏离 */
  /* 残差那一项要不要算进预测，得看这条线拟合得住不住：
   *   R² 高 → 价格确实贴着线走，偏离是「临时走开」，下一期会往回靠；
   *   R² 低 → 这条线没解释任何波动，它的水平就是噪声，再拿偏离去推下一期
   *           等于把一根大阳线读成「明天要跌回来」。这时退化成只算斜率。
   * 所以用 R² 当残差项的权重：R̂ = [b·h − R²·(Pₜ − 线)] / Pₜ。
   * R²=1 时它就是图上那条线（P̂ = a + b(t+h)），R²=0 时它只剩斜率。 */
  const ret = (b * hh - r2 * dev) / last;
  return {
    a: a, b: b, n: n, last: last,
    line: line,                                        /* 趋势线外推价（不做收缩） */
    pred: last * (1 + ret),                            /* 模型给的下一期价（含收缩） */
    ret: ret,
    sigma: sigma,
    rel: sigma / last,                                 /* 相对残差 —— 概率的分母 */
    r2: r2,
    tstat: se > 0 ? b / se : 0,
    slopePct: b / last * 100                           /* 相对斜率：%/根 */
  };
}

/* 池子层面的中位数：逐票拟合之后，表头需要一个「这一池大概什么状态」的数 */
function trPoolStat(kl, scope){
  const sl = [], r2 = [], sg = [];
  let n = 0;
  (scope || []).forEach(s => {
    const f = trFitBars(kl ? kl[s.code] : null, TR.w, TR.h);
    if(!f) return;
    n++; sl.push(f.slopePct); r2.push(f.r2); sg.push(f.rel * 100);
  });
  const med = arr => {
    if(!arr.length) return 0;
    const b = arr.slice().sort((x, y) => x - y);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  };
  return { stocks: n, slope: med(sl), r2: med(r2), sigma: med(sg) };
}

/* 单只票在数二上的位置 */
function xyTrRow(s, xyProb, xyRank, kl){
  const f = trFitBars(kl ? kl[s.code] : null, TR.w, TR.h);
  let prob = null;
  if(f){
    /* σ 可能小到 1e-9（桩数据里是一条完美直线），别让 Φ 直接冲到 100%：
     * 夹在 0.1~99.9 之间，措辞上也不假装「一定涨」 */
    const z = f.rel > 1e-9 ? (f.pred / f.last - 1) / f.rel : 0;
    prob = +(Math.min(99.9, Math.max(0.1, shuPhi(z) * 100)).toFixed(1));
  }
  const ret = f ? f.pred / f.last - 1 : null;
  return {
    s: s, sys: 'trend', ok: !!f, fit: f,
    slopePct: f ? f.slopePct : null,
    ret: ret, pred: f ? f.pred : null,
    r2: f ? f.r2 : null, tstat: f ? f.tstat : null,
    xyProb: xyProb === undefined ? null : xyProb,
    xyRank: xyRank || 0,
    agg: { up: prob === null ? 0 : prob, zt: 0,
           score: ret === null ? -9 : ret * 100, grade: shuGrade(prob), n: 1 }
  };
}

/* 打分 → 排序 → 标双榜。没有日 K 的票排到最后，但不从表里删掉：
 * 「这只票没算出来」本身就是要让人看见的信息，删掉就成了「它不存在」。 */
function trBuildRows(top, kl){
  const rows = top.map((r, i) => xyTrRow(r.s, r.agg.up, i + 1, kl));
  rows.sort((x, y) => {
    const px = x.ok ? x.agg.up : -1, py = y.ok ? y.agg.up : -1;
    return (py - px) || ((y.r2 || 0) - (x.r2 || 0));
  });
  const half = Math.ceil(rows.length / 2);
  rows.forEach((r, i) => { r.trRank = i + 1; r.dual = (r.xyRank <= half && r.trRank <= half); });
  return rows;
}

/* 第二段的收尾：铺表 + 存一份记忆 */
function trApply(top, kl, src){
  XY.rows = trBuildRows(top, kl);
  XY.all = XY.rows.length;
  xyRender();
  xyDetailRefresh();
  try{ trsSnap(xyDateKey(XY.at), src || 'live'); }catch(e){}
}

/* 主流程：第一段筛 → 拉日 K → 逐票拟合 → 第二段打分重排 */
async function xyTrRun(){
  const box = $('#xy'); if(box) box.hidden = false;
  xyFit();
  const btn = $('#xyBtn'); if(btn) btn.classList.add('on');
  XY.open = true; XY.view = 'list'; XY.sel = null;
  XY.hdate = ''; XY.replay = false;
  XY.at = new Date(); XY.sz = xySiZhu(XY.at);
  XY.dayList = xyDayList(XY.at, 1);

  const pool = XY.pool;
  let scope;
  if(pool === 0) scope = UNIVERSE.slice().sort((a, b) => (b.amount || 0) - (a.amount || 0)).slice(0, 120);
  else if(pool === 5) scope = b2Members('');
  else scope = UNIVERSE.filter(s => s.ztLast === pool);
  XY.all = scope.length;
  /* 同数一：轮次号一推，旧的一轮就作废；不再拿 busy 提前 return */
  const mySeq = ++XY.seq;
  XY.rows = [];
  if(!scope.length){ XY.msg = '「' + (XY_POOL_NAME[pool] || '') + '」现在没有票，换个池子看'; xyRender(); return; }

  XY.msg = '第一步：用' + shuBaseName() + '筛候选…';
  xyRender();

  /* ---- 第一段：玄学筛（跟数一同一个入口，保证两套口径筛的是同一批候选） ---- */
  const sc = shuScreen(scope, XY.sys, TR.topN);
  if(!sc.top.length){ XY.msg = '第一步没筛出候选，换个池子或换套卦法'; xyRender(); return; }
  TR.total = sc.all.length;
  TR.cand = sc.top.length;

  /* ---- 第二段：拉日 K + 逐票拟合 ---- */
  XY.msg = '第二步：拉日 K，逐票拟合趋势…';
  xyRender();
  const key = 'tr|' + pool + '|' + todayStr() + '|' + scope.length + '|' + XY.sys + '|' + TR.topN + '|' + TR.w;
  const hit = TR.cache[key];
  if(hit && Date.now() - hit.at < 10 * 60 * 1000){
    Object.assign(TR, { stocks: hit.stocks, slope: hit.slope, r2: hit.r2, sigma: hit.sigma,
      at: hit.at, src: 'live', date: klLastDate(hit.kl) });
    if(mySeq !== XY.seq || xyModel() !== 'trend') return;
    trApply(sc.top, hit.kl, 'live');
    return;
  }

  let kl = {};
  try{ kl = await AlphaData.kline(scope.map(s => s.code), TR.span) || {}; }
  catch(e){
    XY.msg = '日 K 没取到：' + (e && e.message ? e.message : '接口无响应');
    xyRender();
    return;
  }
  /* 拉的过程中用户把数二关掉了 / 换池子 / 换成数一：这一轮已过期，别硬刷回去 */
  if(mySeq !== XY.seq || xyModel() !== 'trend') return;

  const stat = trPoolStat(kl, scope);
  if(!stat.stocks){
    /* 一只都没取到 ≠ 样本太短：前者是接口没给（限流 / 断网），
     * 后者是窗口开得太大。两种说法分开，人才知道该等一等还是该改窗口。 */
    XY.msg = Object.keys(kl).length
      ? '日 K 太短（每只要 ' + TR.w + ' 根以上才拟合得出来），换个小窗口再试'
      : '日 K 没取到（接口没响应或限流），稍等再点一次';
    xyRender();
    return;
  }
  Object.assign(TR, stat, { at: Date.now(), src: 'live', date: klLastDate(kl) });
  TR.cache[key] = Object.assign({ kl: kl, at: Date.now() }, stat);
  trApply(sc.top, kl, 'live');
}

/* ---------------- 7.11 数二也回看 ----------------
 * 跟数一同样的两条腿：
 *   ① 记忆模型里这一天算过 → 直接铺，系数原样是那天的；
 *   ② 没算过 → 拿策略历史里那一期的池子 + 截到那一天收盘的日 K 重算。
 * 「截到那一天」这一步不能省：之后的收盘价当时还看不到，混进来就是拿未来算过去。
 */
async function xyTrReplay(date, strict){
  if(!date) return false;
  const mySeq = ++XY.seq;        /* 这一轮的身份：回来时对不上就不许写屏 */
  histLoad();
  const p = histPeriodOf(date);
  if(!p) return false;

  let pool = XY.pool;
  let list = xyReplayScope(p, pool);
  if(!list.length && !strict){
    const k = HIST_KEYS.filter(k => xyReplayScope(p, k).length)[0];
    if(!k) return false;
    pool = k;
    list = xyReplayScope(p, pool);
  }
  if(!list.length && !strict) return false;

  XY.hdate = date;
  XY.replay = true;
  XY.pool = pool;
  XY.view = 'list';
  XY.sel = null;
  XY.rows = [];
  XY.msg = '';
  XY.all = list.length;
  XY.at = new Date(date + 'T12:00:00');
  XY.sz = xySiZhu(XY.at);
  XY.dayList = xyDayList(XY.at, 1);
  XY.target = XY.dayList[0];

  if(!list.length){
    XY.msg = '「' + (XY_POOL_NAME[pool] || '') + '」在 ' + date + ' 这一期是空的，换个池子看。';
    xyRender();
    return true;
  }

  const saved = trsGet(date, pool, XY.sys, TR.topN, TR.w);
  if(saved){
    Object.assign(TR, {
      stocks: saved.stocks, slope: saved.slope, r2: saved.r2, sigma: saved.sigma,
      cand: saved.cand || saved.rows.length, total: saved.total || list.length,
      /* 窗口也还原：存档里那张表是按 saved.w 拟合的，表头不能报成当前滑块的数 */
      w: saved.w || TR.w, h: saved.h || TR.h,
      at: saved.at || Date.now(), date: saved.kdate || date,
      src: saved.src === 'live' ? 'live' : 'replay'
    });
    if(mySeq !== XY.seq || xyModel() !== 'trend') return true;
    XY.rows = trsRows(saved);
    XY.all = XY.rows.length;
    xyRender();
    return true;
  }

  xyApplyTpl();
  XY.msg = '回看 ' + date + '：先用' + shuBaseName() + '筛候选…';
  xyRender();
  const sc = shuScreen(list, XY.sys, TR.topN, XY.at);
  if(!sc.top.length){
    XY.msg = date + ' 这一期第一步没筛出候选，换个池子或换套卦法';
    xyRender();
    return true;
  }
  TR.total = sc.all.length;
  TR.cand = sc.top.length;

  const key = 'trr|' + pool + '|' + date + '|' + list.length + '|' + XY.sys + '|' + TR.topN + '|' + TR.w;
  const hit = TR.cache[key];
  if(hit){
    Object.assign(TR, { stocks: hit.stocks, slope: hit.slope, r2: hit.r2, sigma: hit.sigma,
      at: hit.at, src: 'replay', date: klLastDate(hit.kl) });
    if(mySeq !== XY.seq || xyModel() !== 'trend') return true;
    trApply(sc.top, hit.kl, 'replay');
    return true;
  }

  XY.msg = '回看 ' + date + '：拉日 K，逐票拟合趋势…';
  xyRender();
  /* 要截到那一天，就得比「最近 W 根」多拉几天；离今天越远补得越多。 */
  const gap = Math.max(0, Math.round((Date.now() - XY.at.getTime()) / 86400000));
  const span = Math.min(600, TR.span + gap + 10);
  let kl = {};
  try{ kl = await AlphaData.kline(list.map(s => s.code), span) || {}; }
  catch(e){
    XY.msg = '日 K 没取到：' + (e && e.message ? e.message : '接口无响应');
    xyRender();
    return true;
  }
  /* 翻去别的日子了 / 换了池子 / 换成数一：这一轮作废 */
  if(mySeq !== XY.seq || !XY.hdate || XY.hdate !== date || !XY.replay) return true;

  const cut = {};
  list.forEach(s => {
    const b = kl[s.code];
    if(!Array.isArray(b) || !b.length) return;
    const keep = b.filter(x => String(x[0]).slice(0, 10) <= date);
    if(keep.length) cut[s.code] = keep;
  });
  const stat = trPoolStat(cut, list);
  if(!stat.stocks){
    XY.msg = date + ' 之前的日 K 不够 ' + TR.w + ' 根，拟合不出趋势 —— 这一期离今天太远，缓存里没有那么多根。';
    xyRender();
    return true;
  }
  Object.assign(TR, stat, { at: Date.now(), src: 'replay', date: klLastDate(cut) });
  TR.cache[key] = Object.assign({ kl: cut, at: Date.now() }, stat);
  trApply(sc.top, cut, 'replay');
  return true;
}

/* ---------------- 8. 渲染 ----------------
 * 面板上没有「重摇」：同一只票在同一天只能有一个卦，想看另一种可能就换交易日（◀ ▶）。 */

/* 体系入口：卦法三选一（互斥），「数一」「数二」是两个叠加开关（可与任一卦法同时点亮）。
 * 两个开关之间互斥：它们都是「第二段」，同时点亮就成了三段漏斗，
 * 而数二本身就要先过一遍卦法，再叠一层数一没有意义 —— 所以点谁亮谁，另一个自动灭。 */
function xyPickSys(id){
  if(!id) return;
  XY.only = '';    /* 手动换体系 = 退出单票模式：单票那一屏是机器人开的，用户一动就回榜单 */
  if(id === 'shu' || id === 'trend'){
    const key = id === 'shu' ? 'shu' : 'trend';
    const on = !XY[key];
    XY.shu = false;
    XY.trend = false;
    XY[key] = on;                   /* 再点一下就是关掉，回到纯卦法表 */
  }else{
    if(id === XY.sys) return;
    XY.sys = id;                    /* 换卦法时叠加的模型保持原状：开着就按新卦法重筛 */
  }
  XY.view = 'list';
  XY.sel = null;
  if(xyModelOn()){
    /* 正在回看某一天时点亮模型，就按那一天重算 —— 别把人悄悄拽回今天。
     * 只有「今天」才走实时流程。 */
    if(XY.hdate){ xyModelReplay(XY.hdate); return; }
    xyModelRun();
    return;
  }
  if(xyAgain()) return;
  xyRun();
}

/* 模型的两条腿：实时 / 回看。数一数二各走各的实现，这里只做分发，
 * 免得每个调用点都写一遍 if(shu) … else if(trend) … */
function xyModelRun(){
  if(XY.trend) return xyTrRun();
  if(XY.shu) return xyShuRun();
  return xyRun();
}
function xyModelReplay(date, strict){
  if(XY.trend) return xyTrReplay(date, strict);
  if(XY.shu) return xyShuReplay(date, strict);
  return false;
}

function renderXySys(){
  const box = $('#xySys');
  if(!box) return;
  box.querySelectorAll('[data-xysys]').forEach(b => {
    const k = b.dataset.xysys;
    /* 卦法跟着 XY.sys 亮；「数一」「数二」各自跟着自己的开关亮 —— 所以可以一卦 + 一个模型同时亮 */
    b.classList.toggle('on', k === 'shu' ? !!XY.shu : (k === 'trend' ? !!XY.trend : k === XY.sys));
  });
  const t = $('#xyTitle');
  /* 标题要说清现在在哪套体系里：数一 / 数二 不是「第四种卦法」，是第二段筛选 */
  if(t) t.textContent = XY.trend
    ? ('∑ 数二 · 两段筛选（' + (XY_BASE[XY.sys] || '六爻') + ' → 趋势回归）')
    : (XY.shu
        ? ('∑ 数一 · 两段筛选（' + (XY_BASE[XY.sys] || '六爻') + ' → 动量）')
        : '☯ 玄学择时');
}

function renderXyPick(){
  const box = $('#xyPick');
  if(!box) return;
  /* 存档回看一般是只看不重算，这一行收起来。
   * 但两种情况必须留着：
   *   ① 策略历史里那一期还有池子 —— 要能换池子重算；
   *   ② 数一 —— 它没有整屏存档，全靠按当期池子重算。把这一行藏掉，
   *      就连「换池子 / 换初筛只数」的按钮都没了，人只能干看一屏，等于锁死。 */
  if(XY.hdate && !XY.replay && !xyModelOn()){
    if(!histPeriodSize(histPeriodOf(XY.hdate))){ box.hidden = true; return; }
  }
  box.hidden = false;
  box.classList.toggle('wrap', !!XY.trend);   /* 数二多一组胶囊：折行，别把池子挤出去 */
  const c = (XY.replay || XY.hdate) ? xyReplayCounts() : xyPoolCounts();
  /* 模型的第一段参数：用哪套卦法筛、取前几只。它必须先于「测算范围」出现 ——
   * 先筛再算，读起来才是那个顺序。卦法本身由上面那颗页签决定，这里只选取几只。 */
  const first = xyModelOn() ? (
      '<span class="lb">初筛</span>'
      + '<b style="font-weight:600;color:var(--gold-t)">' + esc(shuBaseName()) + '</b>'
      + '<span class="lb" style="margin-left:8px">取前</span>'
      + [10, 20, 30, 0].map(n =>
          '<button class="xy-chip sm' + (xyTopN() === n ? ' on' : '') + '" data-xytop="' + n + '">'
          + (n || '全部') + '</button>').join('')
      /* 数二多一个「窗口 W」：趋势回归的样本长度是它自己的参数，
       * 而且换 W 就是换一条趋势线 —— 所以摆在这一行，不塞进设置里 */
      + (XY.trend ? (
          '<span class="lb" style="margin-left:8px">窗口</span>'
          + [10, 20, 30, 60].map(n =>
              '<button class="xy-chip sm' + (TR.w === n ? ' on' : '') + '" data-xyw="' + n + '">'
              + n + '</button>').join('')
        ) : '')
      + '<span class="lb" style="margin-left:8px">测算范围</span>'
    ) : '<span class="lb">测算范围</span>';
  box.innerHTML = first + [0, 1, 2, 3, 4, 5].map(d => {
    /* 全市场那一池不存历史（一期几十兆），回看重算只到 ①~⑤ */
    const off = XY.replay && d === 0;
    const tip = off ? '全市场这一池不存历史，回看重算只到 ①~⑤' : '';
    return '<button class="xy-chip' + (XY.pool === d ? ' on' : '') + '" data-xyp="' + d + '"'
      + (off ? ' disabled style="opacity:.4;cursor:not-allowed"' : '')
      + (tip ? ' title="' + tip + '"' : '')
      + '>' + XY_POOL_NAME[d] + '<em>' + (c[d] || 0) + '</em></button>';
  }).join('')
  /* 两个模型都只预测下一期，没有「连算 N 天」这回事 */
  + (xyModelOn() ? '' :
      '<span class="lb" style="margin-left:8px">连算</span>'
      + [1, 3, 5].map(n =>
        '<button class="xy-chip sm' + (XY.days === n ? ' on' : '') + '" data-xydays="' + n + '">'
        + n + '天</button>').join(''));
}

/* 历史回看条：有「别的日子」可看才出现。
 * 两类日期都收进来：
 *   ① 玄学存档 —— 那天打开过面板，整屏原样存着，实心胶囊；
 *   ② 策略历史期数 —— 那天没存，但池子还在，按池子重算，虚线胶囊标「算」。
 * 只有今天一期的时候不显示 —— 那一期就是眼前这一屏，多一行纯占地方。 */
/* 今天有没有「实时」可言。
 * 周末交易所不开门，手里那份数据是上一交易日的收盘快照 —— 再挂个
 * 「今天 实时」，等于把周五的盘当成周六的盘给人看。 */
function xyTodayLive(){
  const w = xyNow().getDay();
  return w !== 0 && w !== 6;
}

/* 最近一个「有东西可看」的交易日：玄学存档或策略池存档，哪个有算哪个。
 * 非交易日打开面板时用它顶替「今天」，起卦日才不会写成周六。 */
function xyLatestDate(){
  xyhLoad();
  histLoad();
  const today = xyDateKey(xyNow());
  const set = new Set();
  XYH.list.forEach(x => { if(x && x.date && x.date < today) set.add(x.date); });
  HIST.list.forEach(p => { if(p && p.date && p.date < today) set.add(p.date); });
  return [...set].sort((a, b) => (a < b ? 1 : -1))[0] || '';
}

function renderXyHdate(){
  const box = $('#xyHdate');
  if(!box) return;
  xyhLoad();
  histLoad();
  const today = xyDateKey(xyNow());
  const map = {};
  XYH.list.forEach(x => {
    if(!x.date) return;
    map[x.date] = map[x.date] || { arch: 0, pool: 0 };
    map[x.date].arch++;
  });
  HIST.list.forEach(p => {
    if(!p || !p.date) return;
    map[p.date] = map[p.date] || { arch: 0, pool: 0 };
    map[p.date].pool = histPeriodSize(p);
  });
  /* 从近到远，只留最近 KEEP_DAYS 个交易日 —— 存档里可能还有更旧的（历史页允许往上翻），
   * 但这排回看按钮再多就挤成一片，也翻不回去那么远。 */
  const dates = Object.keys(map).filter(d => d < today).sort((a, b) => a < b ? 1 : -1).slice(0, KEEP_DAYS);
  if(!dates.length && !XY.hdate){ box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  /* 休市日没有「今天实时」可选，视觉上就把最近交易日当成当前这一期，
   * 否则一排按钮里没有一个亮的，看不出现在看的是哪天。 */
  const cur = XY.hdate || (xyTodayLive() ? '' : (dates[0] || ''));
  box.classList.toggle('on', !!cur);
  const WD = '日一二三四五六';
  /* 非交易日不给「今天 实时」这个选项 —— 它背后根本没有今天的数据，
   * 点进去只会拿上一交易日的收盘价冒充实时。 */
  let html = '<span class="lb">回看</span>';
  if(xyTodayLive()){
    html += '<button class="hd-chip now' + (cur ? '' : ' on') + '" data-xyd=""'
      + ' title="回到今天，按现在的行情重新起卦">今天<em>实时</em></button>';
  }
  dates.forEach(d => {
    const it = map[d];
    const wd = '周' + WD[new Date(d + 'T12:00:00').getDay()];
    if(it.arch){
      const sysOk = XYH.list.some(x => x.date === d && x.sys === XY.sys);
      html += '<button class="hd-chip' + (cur === d ? ' on' : '') + '" data-xyd="' + d + '"'
        + ' title="' + esc(d + ' ' + wd + ' 存了 ' + it.arch + ' 份'
            + (sysOk ? '' : '，没有' + XY_SYS_NAME[XY.sys] + '的')) + '">'
        /* 只存了一份就不显示「1」了 —— 一颗孤零零的数字反而让人猜是什么意思 */
        + d.slice(5) + (it.arch > 1 ? '<em>' + it.arch + '</em>' : '') + '</button>';
      return;
    }
    /* 没有存档但有池子：按那一期重算，标「算」并把池子只数写进 tooltip */
    html += '<button class="hd-chip rp' + (cur === d ? ' on' : '') + '" data-xyd="' + d + '"'
      + (it.pool
          ? ' title="' + esc(d + ' ' + wd + ' 没有玄学存档，按那一期的池子（' + it.pool + ' 只）重算') + '"'
          : ' title="' + esc(d + ' ' + wd + ' 这一期五个池子都是空的，也不会有玄学') + '"')
      + '>' + d.slice(5) + '<em>算</em></button>';
  });
  box.innerHTML = html;
}

function renderXySz(){
  const box = $('#xySz');
  if(!box) return;
  if(XY.hdate){ renderXySzHist(box); return; }
  /* 叠加了模型就不用四柱，表头换成模型参数 —— 这几个数才是它那一段的「卦」 */
  if(XY.trend){ renderXySzTr(box); return; }
  if(XY.shu){ renderXySzShu(box); return; }
  const sz = XY.sz, dl = XY.dayList;
  if(!sz || !dl.length) return;
  const at = sz.at;
  const d0 = dl[0], dN = dl[dl.length - 1];
  const luAt = xyLunar(at);
  /* 玄学定位走的是农历 / 干支，不是公历：公历只用来判断哪天开市。
   * 这套测算只认「日」，不认「时」—— 出来的是这一整天（或这三天）的结论，
   * 所以面板上不出现时辰：几点钟点开、几点钟点第二次，结果必须完全一样。
   * 起卦日只作记录；真正参与断卦的是「目标日」的日建与月建 —— 两者必须分开显示，
   * 否则上面写着今天的辛巳日、下面断的却是明天的壬午日，看着就像算错了。 */
  box.innerHTML =
    /* 玄一是一卦断一期：卦与动爻锚在断卦首日，这一格只是「面板是哪天打开的」，
     * 所以提示里必须写清楚，否则会读成「卦是按今天起的」。 */
    '<span title="起卦日（' + esc(sz.year.text + '年 ' + sz.month.text + '月 ' + sz.day.text + '日') + '），只作记录'
      + (xyTpl().cast === 'period'
          ? '；玄一一卦断一期，卦与动爻锚定在断卦首日 ' + esc(xyDateKey(d0.date).slice(5))
            + ' ' + esc(d0.day.text) + '日，期内不再重起' : '') + '">'
      + '<span class="k">起卦</span> <b>' + xyDateKey(at).slice(5) + '</b>'
      + '<i class="n">农历' + xyLunarText(luAt) + '</i></span>'
    + '<span title="断卦用的是目标日的日建与月建（干支历）">'
      + '<span class="k">断卦</span> <b>' + xyDateKey(d0.date).slice(5) + ' ' + d0.day.text + '日</b>'
      + '<i class="n">农历' + d0.lunarText + ' · 月建' + d0.month.text + '</i></span>'
    /* 梅花多一列「时局卦」：外应是当天的时局卦，全市场同一个，
     * 不参与个股排序，但看盘的人得知道今天的大环境是什么卦 */
    + (XY.sys === 'mei'
      ? (function(){ const sj = xyShiJu(d0);
          return '<span title="外应：以农历年支+月+日+日支起卦，全市场同一个">'
            + '<span class="k">时局</span> <b>' + sj.name + '</b>'
            + '<i class="n">' + sj.up + '上' + sj.low + '下 · ' + sj.dong + '爻动</i></span>'; })()
      : '')
    + '<span class="pill tgt">起 ' + dl.length + ' 个交易日'
      + (dl.length > 1 ? '（' + xyDateKey(dN.date).slice(5) + ' 止）' : '') + '</span>'
    /* 池子 ①~④ 的口径是「距最近涨停 N 个交易日」，可 N 是抽象的：
     * 五日图上那根阳线到底是不是涨停，肉眼常常分不出来 —— 跌停次日的地天板
     * 尤其像反弹（从 −3% 拉到 +10%，收在涨停价上，图上只是一根长阳）。
     * 所以把那个「涨停日」直接写出来：A+C 就是 dates[2] 那天封的板。 */
    + (function(){
        if(XY.pool < 1 || XY.pool > 4) return '';
        if(!ZT_HIST || !ZT_HIST.ok) return '';
        const d = String(ZT_HIST.dates[XY.pool] || '').replace(/\D/g, '');
        if(d.length < 8) return '';
        const full = d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
        return '<span title="这一池的口径：距最近涨停 ' + XY.pool + ' 个交易日 —— 也就是 '
            + full + ' 那天封的板（东财涨停池，炸板不算）">'
          + '<span class="k">涨停日</span> <b>' + d.slice(4, 6) + '-' + d.slice(6, 8) + '</b>'
          + '<i class="n">' + esc(XY_POOL_NAME[XY.pool] || '') + '</i></span>';
      })()
    /* 玄学模板切换。和右边的 ◀ ▶ 挨着，因为它们是同一类操作：
     * 「换个口径 / 换个日子，再看一遍」。切换只重算断法，不动卦、不动池子。 */
    + '<span class="xy-tpl">'
      + ['x1', 'x2'].map(id => {
          const t = XY_TPL[id];
          return '<button data-xytpl="' + id + '" class="' + (XY.tpl === id ? 'on' : '') + '"'
            + ' title="' + esc(t.tip) + '">' + t.name + '</button>';
        }).join('')
    + '</span>'
    + '<span class="xy-step"><button data-xystep="-1" title="整个窗口往前挪一个交易日">◀</button>'
    + '<button data-xystep="1" title="整个窗口往后挪一个交易日">▶</button></span>';
}

/* 数一的表头：没有四柱，只有回归出来的那几个数。
 * 玄一 / 玄二 是断卦模板，跟数值模型无关，这里不出现；
 * ◀ ▶ 挪的是「起卦窗口」，数一的窗口由 k 定，也不出现。 */
function renderXySzShu(box){
  const at = XY.at || new Date();
  const has = SHU.sigma > 0 && SHU.beta !== 0;
  box.innerHTML =
    '<span title="模型用的最后一根日 K 是哪天"><span class="k">数据</span> <b>'
      + esc((SHU.date || xyDateKey(at)).slice(5)) + '</b><i class="n">末根日 K</i></span>'
    + '<span title="第一段：先用' + shuBaseName() + '把池子排一遍，取前 '
      + (SHU.topN || '全部') + ' 只当候选；第二段再用动量模型重排">'
      + '<span class="k">初筛</span> <b>' + esc(shuBaseName()) + '</b>'
      + '<i class="n">前 ' + (SHU.topN || '全部') + ' 只 → ' + SHU.cand + ' 只</i></span>'
    + '<span title="动量窗口 k：M = Pt / Pt−k − 1，取最近 ' + SHU.k + ' 个交易日"><span class="k">窗口</span> <b>k=' + SHU.k + '</b>'
      + '<i class="n">预测下一交易日</i></span>'
    + '<span title="R = α + β·M + ε，α / β 由这批票自己的日 K 做 pooled OLS（不是演示值 0.5）'
      + '；σ 是残差标准差，概率的分母">'
      + '<span class="k">β</span> <b>' + (has ? SHU.beta.toFixed(4) : '—') + '</b>'
      + '<i class="n">α ' + (has ? (SHU.alpha * 100).toFixed(2) + '%' : '—')
      + ' · σ ' + (has ? (SHU.sigma * 100).toFixed(2) + '%' : '—') + '</i></span>'
    + '<span title="拟合样本：整个池子有多少只票、多少个 (M, R) 对。拟合用全池，打分只用候选"><span class="k">拟合</span> <b>'
      + SHU.stocks + ' 只</b><i class="n">' + (SHU.pairs || 0).toLocaleString() + ' 对</i></span>'
    + '<span class="pill tgt">R̂ = α + β·M</span>';
}

/* 回看时这一行不显示起卦 / 断卦四柱 —— 那是「今天」的信息，
 * 贴在旧表头上会被读成「这一期是这么起卦的」，正好看反。
 * 换成一条存档说明：哪一天、什么体系池子、存了几只、什么时候存的。 */
/* 数一回看的表头：跟实时那版同一个口径，但「数据」是截到那一天为止的日 K，
 * 并且必须标明是重算 —— α / β / σ 是今天的模型回头拟合出来的，不是当天存下的。 */
function renderXySzShuHist(box){
  const has = SHU.sigma > 0 && SHU.beta !== 0;
  /* src = live 表示这一屏是当天算完就存下来的（记忆模型里的原值）；
   * src = replay 表示那天没存、现在按当期池子 + 截到那天的日 K 重算的。 */
  const live = SHU.src === 'live';
  box.innerHTML =
    '<span class="pill tgt">' + (live ? '存档 ' : '重算 ') + esc(XY.hdate) + '</span>'
    + '<span title="' + (live
        ? '这一天数一是当场算的，α / β / σ 原样存着，不是今天拿旧数据重拟的'
        : '日 K 只取到这一天的收盘，之后的价格不参与 —— 不然就是拿未来算过去') + '">'
      + '<span class="k">数据</span> <b>' + esc(String(XY.hdate).slice(5)) + '</b>'
      + '<i class="n">' + (live ? '当日收盘' : '收盘为止') + '</i></span>'
    + '<span title="第一段：用' + shuBaseName() + '按那一天的干支把池子排一遍，取前 '
      + (SHU.topN || '全部') + ' 只">'
      + '<span class="k">初筛</span> <b>' + esc(shuBaseName()) + '</b>'
      + '<i class="n">前 ' + (SHU.topN || '全部') + ' 只 → ' + SHU.cand + ' 只</i></span>'
    + '<span title="动量窗口 k：M = Pt / Pt−k − 1，Pt 是那一天的收盘"><span class="k">窗口</span>'
      + ' <b>k=' + SHU.k + '</b><i class="n">预测次一交易日</i></span>'
    + '<span title="R = α + β·M + ε，' + (live ? '当天用全池日 K 拟合的系数，原样存下来' : '用截到那一天的日 K 做 pooled OLS') + '">'
      + '<span class="k">β</span> <b>' + (has ? SHU.beta.toFixed(4) : '—') + '</b>'
      + '<i class="n">α ' + (has ? (SHU.alpha * 100).toFixed(2) + '%' : '—')
      + ' · σ ' + (has ? (SHU.sigma * 100).toFixed(2) + '%' : '—') + '</i></span>'
    + '<span title="拟合样本：这一期整个池子有多少只票、多少个 (M, R) 对"><span class="k">拟合</span> <b>'
      + SHU.stocks + ' 只</b><i class="n">' + (SHU.pairs || 0).toLocaleString() + ' 对</i></span>'
    + '<span class="k" title="' + (live
        ? '这一期的池子来自策略历史；系数是那天当场算的，存在本机'
        : '池子来自策略历史里那一期；模型系数是当前版本的，所以标「重算」') + '">'
      + esc((XY_POOL_NAME[XY.pool] || '') + ' · ' + XY.rows.length + ' 只 · '
        + (live ? '当天实算' : '按当期池子重算')) + '</span>';
}

function renderXySzHist(box){
  /* 数一 / 数二：没有四柱可写，表头就报「数据截到哪天 / 初筛取几只 / 模型参数」，
   * 跟「今天」那一版同一个口径，只多一颗「重算」标。 */
  if(XY.trend && XY.replay){ renderXySzTrHist(box); return; }
  if(XY.shu && XY.replay){ renderXySzShuHist(box); return; }
  /* 重算：没有存档，是拿「策略历史」里那一期的池子重新起的卦。
   * 卦跟那天一样（只由代码 + 目标日干支决定），但断法系数是当前模板的，
   * 所以绝对不能写成「那天的存档」，否则等于给用户看一份不存在的东西。 */
  if(XY.replay){
    const dl = XY.dayList, d0 = dl[0];
    if(!d0) return;
    const dN = dl[dl.length - 1];
    box.innerHTML =
      '<span class="pill tgt">重算 ' + esc(XY.hdate) + '</span>'
      + '<span title="起卦日 = 策略历史里记下的那一天，不是今天">'
        + '<span class="k">起卦</span> <b>' + esc(String(XY.hdate).slice(5)) + '</b></span>'
      + '<span title="断卦用的是目标日的日建与月建（干支历）">'
        + '<span class="k">断卦</span> <b>' + xyDateKey(d0.date).slice(5) + ' ' + esc(d0.day.text) + '日</b>'
        + '<i class="n">农历' + esc(d0.lunarText) + ' · 月建' + esc(d0.month.text) + '</i></span>'
      + '<span class="pill tgt">起 ' + dl.length + ' 个交易日'
        + (dl.length > 1 ? '（' + xyDateKey(dN.date).slice(5) + ' 止）' : '') + '</span>'
      /* 重算是真重算，所以玄一 / 玄二照旧能切；存档回看不能切，那会改掉当年的分数 */
      + '<span class="xy-tpl">'
        + ['x1', 'x2'].map(id => {
            const t = XY_TPL[id];
            return '<button data-xytpl="' + id + '" class="' + (XY.tpl === id ? 'on' : '') + '"'
              + ' title="' + esc(t.tip) + '">' + t.name + '</button>';
          }).join('')
      + '</span>'
      + '<span class="k" title="没有那天的玄学存档，这一屏是按策略历史里那一期的票重算的">'
        + esc((XY_POOL_NAME[XY.pool] || '') + ' · ' + XY.rows.length + ' 只 · 按当期池子重算') + '</span>';
    return;
  }
  const rec = XYH_CUR;
  let info = '这一天没有「' + XY_SYS_NAME[XY.sys] + '」的存档';
  if(rec){
    const t = rec.at ? new Date(rec.at) : null;
    const hhmm = t ? ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) : '';
    info = XY_SYS_NAME[rec.sys] + ' · ' + (XY_POOL_NAME[rec.pool] || '')
      + ' · 连算 ' + (rec.span || 1) + ' 天 · ' + rec.n + ' 只'
      + (hhmm ? ' · ' + hhmm + ' 存' : '');
  }
  box.innerHTML = '<span class="pill tgt">回看 ' + esc(XY.hdate) + '</span>'
    + '<span class="k">' + esc(info) + '</span>'
    + '<span class="pill">只读 · 不随行情变化</span>';
}

function xyPCls(v){
  if(v >= 62) return 'hi';
  if(v <= 42) return 'lo';
  return '';
}
/* 应期列只在「一卦断一期 + 连算多日」时出现：单日就那一天，立应期没有意义 */
function xyHasYq(){
  return !!(xyTpl().yq && XY.dayList.length > 1);
}
function xyRowHtml(r, i){
  const s = r.s;
  const g = r.agg.grade;
  const gcls = g === '上吉' ? 'g1' : g === '吉' ? 'g2' : g === '中平' ? 'g3'
    : g === '小凶' ? 'g4' : 'g5';
  const wq = xyTpl().agg === 'equal' ? '期内等权平均' : '近重远轻加权';
  const tip = '综合（' + wq + '，' + r.agg.n + ' 天）上涨 ' + r.agg.up + '% / 涨停 ' + r.agg.zt.toFixed(1) + '% ' + g + '\n'
    + r.days.map((d, k) => 'D' + (k + 1) + ' ' + d.day.text + ' ' + d.day.day.text + '日：'
      + d.up + '% / 涨停 ' + d.zt.toFixed(0) + '% ' + d.grade).join('\n')
    + (r.yq ? '\n应期：' + r.yq.label + ' · ' + xyDateKey(r.yq.day.date).slice(5)
        + ' ' + r.yq.day.day.text + '日（' + r.yq.why + '）' : '');
  const yqCell = xyHasYq()
    ? (r.yq
        ? '<span class="yq" title="应在 ' + esc(r.yq.label + ' · ' + xyDateKey(r.yq.day.date).slice(5)
            + ' ' + r.yq.day.day.text + '日（' + r.yq.why + '）') + '">' + esc(r.yq.label) + '</span>'
        : '<span class="yq none" title="期内没有一天用神得力，无应">—</span>')
    : '';
  return '<div class="xy-row' + (xyHasYq() ? ' yq' : '') + (state.selected === s.code ? ' on' : '')
    + '" data-code="' + esc(s.code) + '" title="' + esc(tip) + '">'
    + '<span class="rk' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code)
    + (s.chg != null ? ' · ' + pct(s.chg) : '') + '</em></span>'
    + '<span class="gua">' + esc(r.guaText).replace('→', '<i>→</i>') + '</span>'
    + '<span class="gong">' + esc(r.side) + '</span>'
    + '<span class="ysl">' + esc(r.key) + '</span>'
    + '<span class="xy-agg ' + xyPCls(r.agg.up) + '" title="' + wq + '">' + r.agg.up + '%</span>'
    + '<span class="xy-agg" title="综合涨停概率">' + r.agg.zt.toFixed(1) + '%</span>'
    + '<span class="xy-grade ' + gcls + '">' + g + '</span>'
    + yqCell
    + '</div>';
}

/* ---- 8.x 数一的列表 / 详情 ----
 * 表里同时摆着两段的结果：左边是玄学（第一段）给的票和它的名次，
 * 右边是动量模型（第二段）重排后的结论，最后一列「双榜」标两颗榜都点名的票。
 * 排序按第二段（模型概率）—— 这就是「再用数一筛一遍」的意思。
 */
function xyRowShu(r, i){
  const s = r.s;
  const g = r.agg.grade;
  const gcls = g === '上吉' ? 'g1' : g === '吉' ? 'g2' : g === '中平' ? 'g3'
    : g === '小凶' ? 'g4' : 'g5';
  const momPct = r.mom === null ? null : r.mom * 100;
  const predPct = r.pred === null ? null : r.pred * 100;
  const sg = v => (v === null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(2) + '%');
  const tip = s.name + ' ' + s.code + '\n'
    + '第一段 · ' + shuBaseName() + '：上涨概率 ' + (r.xyProb === null ? '—' : r.xyProb + '%')
      + '，排第 ' + r.xyRank + ' / ' + SHU.cand + '\n'
    + '第二段 · 数一：动量 M（' + SHU.k + '日）' + sg(momPct)
      + '　R̂ = ' + (SHU.alpha * 100).toFixed(2) + '% + ' + SHU.beta.toFixed(4) + '×M = ' + sg(predPct)
      + '　P(涨) = Φ(R̂/σ) = ' + r.agg.up.toFixed(1) + '%\n'
    + '数一榜排第 ' + r.shuRank + ' / ' + SHU.cand + (r.dual ? '　★ 双榜' : '');
  return '<div class="xy-row shu" data-code="' + esc(s.code) + '" title="' + esc(tip) + '">'
    + '<span class="rk' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code)
      + (s.chg != null ? ' · ' + pct(s.chg) : '') + '</em></span>'
    + '<span class="xy-agg" style="text-align:right">'
      + (r.xyProb === null ? '—' : r.xyProb + '%')
      + '<i style="font-style:normal;font-size:10px;opacity:.55;margin-left:4px">#' + r.xyRank + '</i></span>'
    + '<span class="xy-agg" style="text-align:right">' + sg(momPct) + '</span>'
    + '<span class="xy-agg" style="text-align:right">' + sg(predPct) + '</span>'
    + '<span class="xy-agg ' + xyPCls(r.agg.up) + '" style="text-align:right">'
      + r.agg.up.toFixed(1) + '%</span>'
    + '<span class="dual' + (r.dual ? '' : ' none') + '">' + (r.dual ? '★' : '·') + '</span>'
    + '</div>';
}

function renderXyListShu(){
  const body = $('#xyBody');
  if(!body) return;
  if(!XY.rows.length){
    body.innerHTML = '<div class="xy-loading">' + esc(XY.msg || '正在筛…') + '</div>';
    return;
  }
  const head = '<div class="xy-head shu"><span>#</span><span>标的</span>'
    + '<span style="text-align:right" title="第一段：用' + shuBaseName()
      + '排出来的上涨概率和名次">玄学 ' + shuBaseName() + '</span>'
    + '<span style="text-align:right" title="第二段：k 日动量 M = Pt / Pt−k − 1">动量 M（' + SHU.k + '日）</span>'
    + '<span style="text-align:right" title="R̂ = α + β·M，下一交易日期望收益">预测 R̂</span>'
    + '<span style="text-align:right" title="P(涨) = Φ(R̂/σ)，按这个降序排">数一 Φ</span>'
    + '<span style="text-align:center" title="两段都在前半段的票">双榜</span></div>';
  body.innerHTML = head + XY.rows.map(xyRowShu).join('')
    + '<div class="xy-loading" style="padding:9px 8px 3px;font-size:11px;line-height:1.95">'
      + '单击看右侧个股 · 双击看排盘<br>'
      + '两段漏斗：' + shuBaseName() + ' 从 ' + SHU.total + ' 只里取前 ' + SHU.cand
      + ' → 数一重排（M = Pₜ/Pₜ₋' + SHU.k + ' − 1 → R̂ = α + β·M → P(涨) = Φ(R̂/σ)）<br>'
      + 'α ' + (SHU.alpha * 100).toFixed(2) + '%　β ' + SHU.beta.toFixed(4)
      + '　σ ' + (SHU.sigma * 100).toFixed(2) + '%　·　拟合样本 ' + SHU.stocks + ' 只 / '
      + (SHU.pairs || 0).toLocaleString() + ' 对（β 由整个池子的日 K 回归得出，不是演示值 0.5）'
      + (XY.pool === 0 ? '<br>全市场那一池只算成交额前 120 只 —— 几千只票的日 K 拉不动' : '')
    + '</div>';
}

function renderShuDetail(){
  const body = $('#xyBody'), r = XY.sel;
  if(!body || !r) return;
  const s = r.s;
  const f2 = v => (v === null || v === undefined || !isFinite(v)) ? '—'
    : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  const momPct = r.mom === null ? null : r.mom * 100;
  const predPct = r.pred === null ? null : r.pred * 100;
  const stage1 = [
    ['第一段', shuBaseName(), '先用它把整个池子排一遍'],
    ['玄学概率', (r.xyProb === null ? '—' : r.xyProb + '%'), '在 ' + SHU.total + ' 只里的上涨概率'],
    ['玄学名次', '#' + r.xyRank + ' / ' + SHU.cand, '取前 ' + SHU.cand + ' 只进第二段']
  ].map(x => '<div class="f"><span>' + x[0] + '</span><b>' + x[1] + '</b></div>').join('');
  const stage2 = [
    ['动量 M', f2(momPct), '近 ' + SHU.k + ' 个交易日涨幅：Pₜ / Pₜ₋' + SHU.k + ' − 1'],
    ['β', SHU.beta.toFixed(4), '整个池子日 K 的回归斜率（演示值是 0.5，差一个数量级）'],
    ['α', f2(SHU.alpha * 100), '回归截距'],
    ['预测 R̂', f2(predPct), 'α + β·M，下一交易日期望'],
    ['σ', (SHU.sigma * 100).toFixed(2) + '%', '残差标准差 —— 概率的分母'],
    ['上涨概率', r.agg.up.toFixed(1) + '%', 'Φ(R̂ / σ)'],
    ['数一名次', '#' + r.shuRank + ' / ' + SHU.cand, r.dual ? '★ 双榜：两段都在前半段' : '只有一段在前半段']
  ].map(x => '<div class="f"><span>' + x[0] + '</span><b>' + x[1] + '</b></div>').join('');

  body.innerHTML = '<button class="xy-back" id="xyBack">← 返回排名</button>'
    + '<div class="xy-sec">'
      + '<div class="xy-sec-h">' + esc(nameFix(s.code, s.name)) + ' ' + esc(s.code) + ' · 两段漏斗</div>'
      + '<div class="xy-sec-h" style="font-size:11.5px;opacity:.75;margin-top:2px">第一步 · 玄学筛</div>'
      + '<div class="xy-fac">' + stage1 + '</div>'
      + '<div class="xy-sec-h" style="font-size:11.5px;opacity:.75;margin-top:10px">第二步 · 数一筛</div>'
      + '<div class="xy-fac">' + stage2 + '</div>'
      + '<div class="xy-duan"><p>'
        + '它先被' + shuBaseName() + '排在第 ' + r.xyRank + '（上涨概率 '
        + (r.xyProb === null ? '—' : r.xyProb + '%') + '），进候选；'
        + '再看最近 ' + SHU.k + ' 个交易日' + (momPct === null ? '没有足够日 K'
            : '涨 ' + f2(momPct) + '（' + (momPct >= 0 ? '强' : '弱') + '动量）')
        + '，按 β=' + SHU.beta.toFixed(4) + ' 折算，下一期期望 '
        + (predPct === null ? '—' : f2(predPct)) + '；以 σ=' + (SHU.sigma * 100).toFixed(2)
        + '% 计，模型给 ' + r.agg.up.toFixed(1) + '%。'
        + (r.dual ? '两段都排在前面 —— 这才是有意思的那种。' : '')
      + '</p></div>'
      + '<div class="xy-duan" style="margin-top:6px"><p style="opacity:.72;font-size:11px">'
        + '回归样本是重叠的（M 之间共享 k−1 根 K 线），β 只当收缩估计用，不当显著性结论；'
        + '真要看它靠不靠谱，去「策略前瞻」比 T+3 实测胜率。</p></div>'
    + '</div>';
}

/* 数二的表头：逐票拟合，所以没有「一个 β」可写 —— 给的是池子中位数。
 * 斜率 / R² / σ 三个数必须一起看：斜率单独看会把「抖成锯齿但整体上翘」的票排到前面。 */
function renderXySzTr(box){
  const at = XY.at || new Date();
  const has = TR.stocks > 0;
  const sgn = v => (v >= 0 ? '+' : '') + v.toFixed(2);
  box.innerHTML =
    '<span title="模型用的最后一根日 K 是哪天"><span class="k">数据</span> <b>'
      + esc((TR.date || xyDateKey(at)).slice(5)) + '</b><i class="n">末根日 K</i></span>'
    + '<span title="第一段：先用' + shuBaseName() + '把池子排一遍，取前 '
      + (TR.topN || '全部') + ' 只当候选；第二段再用趋势回归重排">'
      + '<span class="k">初筛</span> <b>' + esc(shuBaseName()) + '</b>'
      + '<i class="n">前 ' + (TR.topN || '全部') + ' 只 → ' + TR.cand + ' 只</i></span>'
    + '<span title="拟合窗口 W：对最近 ' + TR.w + ' 根收盘价拟合 Pₜ = a + b·t，再外推 h=' + TR.h + ' 期">'
      + '<span class="k">窗口</span> <b>W=' + TR.w + '</b><i class="n">外推 h=' + TR.h + '</i></span>'
    + '<span title="池子里所有票的相对斜率中位数（b ÷ 最后收盘价）：正数=整体在往上走">'
      + '<span class="k">斜率</span> <b>' + (has ? sgn(TR.slope) + '%' : '—') + '</b><i class="n">中位 · 每根</i></span>'
    + '<span title="池子中位 R²：趋势线解释了价格波动的多少，低于 0.2 基本就是噪声">'
      + '<span class="k">R²</span> <b>' + (has ? TR.r2.toFixed(2) : '—') + '</b><i class="n">中位</i></span>'
    + '<span title="池子中位相对残差 σ：概率的分母，越小说明价格越贴着趋势线">'
      + '<span class="k">σ</span> <b>' + (has ? TR.sigma.toFixed(2) + '%' : '—') + '</b><i class="n">残差</i></span>'
    + '<span title="拟合成功的只数（每只票至少 ' + TR.w + ' 根日 K）"><span class="k">拟合</span> <b>'
      + TR.stocks + ' 只</b></span>'
    + '<span class="pill tgt">P̂ = a + b(t+h)</span>';
}

/* 数二回看的表头：跟实时同一口径，但「数据」截到那一天，并且标清是存档还是重算 */
function renderXySzTrHist(box){
  const has = TR.stocks > 0;
  const live = TR.src === 'live';
  const sgn = v => (v >= 0 ? '+' : '') + v.toFixed(2);
  box.innerHTML =
    '<span class="pill tgt">' + (live ? '存档 ' : '重算 ') + esc(XY.hdate) + '</span>'
    + '<span title="' + (live
        ? '这一天数二是当场算的，逐票的趋势线原样存着，不是今天拿旧数据重拟的'
        : '日 K 只取到这一天的收盘，之后的价格不参与 —— 不然就是拿未来算过去') + '">'
      + '<span class="k">数据</span> <b>' + esc(String(XY.hdate).slice(5)) + '</b>'
      + '<i class="n">' + (live ? '当日收盘' : '收盘为止') + '</i></span>'
    + '<span title="第一段：用' + shuBaseName() + '按那一天的干支把池子排一遍，取前 '
      + (TR.topN || '全部') + ' 只">'
      + '<span class="k">初筛</span> <b>' + esc(shuBaseName()) + '</b>'
      + '<i class="n">前 ' + (TR.topN || '全部') + ' 只 → ' + TR.cand + ' 只</i></span>'
    + '<span title="拟合窗口 W，外推 h 期"><span class="k">窗口</span> <b>W=' + TR.w
      + '</b><i class="n">外推 h=' + TR.h + '</i></span>'
    + '<span title="池子相对斜率中位数"><span class="k">斜率</span> <b>'
      + (has ? sgn(TR.slope) + '%' : '—') + '</b><i class="n">中位 · 每根</i></span>'
    + '<span title="池子中位 R²"><span class="k">R²</span> <b>'
      + (has ? TR.r2.toFixed(2) : '—') + '</b><i class="n">中位</i></span>'
    + '<span title="池子中位相对残差 σ"><span class="k">σ</span> <b>'
      + (has ? TR.sigma.toFixed(2) + '%' : '—') + '</b><i class="n">残差</i></span>'
    + '<span title="拟合成功的只数"><span class="k">拟合</span> <b>' + TR.stocks + ' 只</b></span>'
    + '<span class="k" title="' + (live
        ? '这一期的池子来自策略历史；趋势线是那天当场拟合的，存在本机'
        : '池子来自策略历史里那一期；趋势线是当前版本回头拟合的，所以标「重算」') + '">'
      + esc((XY_POOL_NAME[XY.pool] || '') + ' · ' + XY.rows.length + ' 只 · '
        + (live ? '当天实算' : '按当期池子重算')) + '</span>';
}

/* ---- 数二的列表 / 详情 ----
 * 左边是玄学（第一段）给的票和名次，中间是这条趋势线的三个数（斜率 / 预测 / R²），
 * 右边是重排后的概率。排序按概率 —— 而概率 = Φ(R̂/σ)，所以实际排的是信噪比。
 */
function xyRowTr(r, i){
  const s = r.s;
  const f2 = v => (v === null || v === undefined || !isFinite(v)) ? '—'
    : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  const slopePct = r.slopePct === null || r.slopePct === undefined ? null : r.slopePct;
  const retPct = r.ret === null || r.ret === undefined ? null : r.ret * 100;
  const r2Txt = (r.r2 === null || r.r2 === undefined) ? '—' : r.r2.toFixed(2);
  const tip = s.name + ' ' + s.code + '\n'
    + '第一段 · ' + shuBaseName() + '：上涨概率 ' + (r.xyProb === null ? '—' : r.xyProb + '%')
      + '，排第 ' + r.xyRank + ' / ' + TR.cand + '\n'
    + (r.ok
        ? '第二段 · 数二：趋势斜率 ' + f2(slopePct) + '/根　R² ' + r2Txt
          + '　t ' + (r.tstat === null ? '—' : r.tstat.toFixed(2)) + '\n'
          + 'P̂ = ' + (r.pred === null ? '—' : r.pred.toFixed(2)) + '　R̂ = ' + f2(retPct)
          + '　P(涨) = Φ(R̂/σ) = ' + r.agg.up.toFixed(1) + '%\n'
        : '第二段 · 数二：这只票日 K 不足 ' + TR.w + ' 根，拟合不出趋势\n')
    + '数二榜排第 ' + r.trRank + ' / ' + TR.cand + (r.dual ? '　★ 双榜' : '');
  return '<div class="xy-row trend" data-code="' + esc(s.code) + '" title="' + esc(tip) + '">'
    + '<span class="rk' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code)
      + (s.chg != null ? ' · ' + pct(s.chg) : '') + '</em></span>'
    + '<span class="xy-agg" style="text-align:right">'
      + (r.xyProb === null ? '—' : r.xyProb + '%')
      + '<i style="font-style:normal;font-size:10px;opacity:.55;margin-left:4px">#' + r.xyRank + '</i></span>'
    + '<span class="xy-agg' + (slopePct !== null && slopePct >= 0 ? ' hi' : (slopePct === null ? '' : ' lo')) + '" style="text-align:right">'
      + (slopePct === null ? '—' : (slopePct >= 0 ? '+' : '') + slopePct.toFixed(2) + '%') + '</span>'
    + '<span class="xy-agg" style="text-align:right">' + f2(retPct) + '</span>'
    + '<span class="xy-agg ' + (r.ok ? xyPCls(r.agg.up) : '') + '" style="text-align:right">'
      + (r.ok ? r.agg.up.toFixed(1) + '%' : '—') + '</span>'
    + '<span class="r2' + (r.r2 !== null && r.r2 >= 0.6 ? ' hi' : (r.r2 !== null && r.r2 < 0.2 ? ' lo' : '')) + '">'
      + r2Txt + '</span>'
    + '<span class="dual' + (r.dual ? '' : ' none') + '">' + (r.dual ? '★' : '·') + '</span>'
    + '</div>';
}

function renderXyListTr(){
  const body = $('#xyBody');
  if(!body) return;
  if(!XY.rows.length){
    body.innerHTML = '<div class="xy-loading">' + esc(XY.msg || '正在筛…') + '</div>';
    return;
  }
  const head = '<div class="xy-head trend"><span>#</span><span>标的</span>'
    + '<span style="text-align:right" title="第一段：用' + shuBaseName()
      + '排出来的上涨概率和名次">玄学 ' + shuBaseName() + '</span>'
    + '<span style="text-align:right" title="相对斜率 b ÷ 最后收盘价，单位 %/根；正数=向上">斜率 %/日</span>'
    + '<span style="text-align:right" title="P̂ = a + b(W+h)，折算成相对最后一根收盘价的涨跌幅">预测 R̂</span>'
    + '<span style="text-align:right" title="P(涨) = Φ(R̂/σ)，按这个降序排">数二 Φ</span>'
    + '<span style="text-align:right" title="趋势线解释了价格波动的多少；太低说明这条线没意义">R²</span>'
    + '<span style="text-align:center" title="两段都在前半段的票">双榜</span></div>';
  const noFit = XY.rows.filter(r => !r.ok).length;
  body.innerHTML = head + XY.rows.map(xyRowTr).join('')
    + '<div class="xy-loading" style="padding:9px 8px 3px;font-size:11px;line-height:1.95">'
      + '单击看右侧个股 · 双击看详情<br>'
      + '两段漏斗：' + shuBaseName() + ' 从 ' + TR.total + ' 只里取前 ' + TR.cand
      + ' → 数二重排（Pₜ = a + b·t → P̂ = a + b(t+' + TR.h + ') → R̂ = P̂/Pₜ − 1 → P(涨) = Φ(R̂/σ)）<br>'
      + 'R̂ 里的残差项按 R² 收缩：R² 高才认为「偏离趋势会回归」，R² 低就只算斜率<br>'
      + '窗口 W ' + TR.w + ' 根　·　斜率中位 ' + (TR.slope >= 0 ? '+' : '') + TR.slope.toFixed(2)
      + '%/根　R² 中位 ' + TR.r2.toFixed(2) + '　σ 中位 ' + TR.sigma.toFixed(2) + '%'
      + '　·　拟合 ' + TR.stocks + ' 只'
      + (noFit ? '（' + noFit + ' 只日 K 不足，排最后）' : '')
      + '<br>排的是「趋势相对噪声」而不是斜率本身：R² 太低、σ 太大的票，斜率再陡也上不去'
      + (XY.pool === 0 ? '<br>全市场那一池只算成交额前 120 只 —— 几千只票的日 K 拉不动' : '')
    + '</div>';
}

function renderTrDetail(){
  const body = $('#xyBody'), r = XY.sel;
  if(!body || !r) return;
  const s = r.s;
  const f2 = v => (v === null || v === undefined || !isFinite(v)) ? '—'
    : (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  const slopePct = r.slopePct === null || r.slopePct === undefined ? null : r.slopePct;
  const retPct = r.ret === null || r.ret === undefined ? null : r.ret * 100;
  const stage1 = [
    ['第一段', shuBaseName(), '先用它把整个池子排一遍'],
    ['玄学概率', (r.xyProb === null ? '—' : r.xyProb + '%'), '在 ' + TR.total + ' 只里的上涨概率'],
    ['玄学名次', '#' + r.xyRank + ' / ' + TR.cand, '取前 ' + TR.cand + ' 只进第二段']
  ].map(x => '<div class="f"><span>' + x[0] + '</span><b>' + x[1] + '</b></div>').join('');
  /* 线上价：实时那屏在 fit 里，回看读存档时在行上 —— 两处取一个 */
  const linePx = (r.fit && r.fit.line != null) ? r.fit.line : (r.line != null ? r.line : null);
  const stage2 = [
    ['窗口', 'W=' + TR.w + ' · h=' + TR.h, '对最近 ' + TR.w + ' 根收盘价拟合，外推 ' + TR.h + ' 期'],
    ['a', (r.fit ? r.fit.a.toFixed(2) : (r.a === null || r.a === undefined ? '—' : Number(r.a).toFixed(2))), '截距（元）：第 0 期的理论价'],
    ['b', (r.fit ? r.fit.b.toFixed(3) : (r.b === null || r.b === undefined ? '—' : Number(r.b).toFixed(3))), '斜率（元/根）：每往后一根，价格往上抬多少'],
    ['斜率', (slopePct === null ? '—' : (slopePct >= 0 ? '+' : '') + slopePct.toFixed(2) + '%'), 'b ÷ 最后收盘价 —— 相对斜率，跨股票可比'],
    ['R²', (r.r2 === null ? '—' : r.r2.toFixed(3)), '趋势线解释了价格波动的多少'],
    ['t 值', (r.tstat === null ? '—' : r.tstat.toFixed(2)), '斜率 ÷ 标准误；样本只有 ' + TR.w + ' 根，别当显著性结论'],
    ['σ', (r.fit ? (r.fit.rel * 100).toFixed(2) + '%'
        : (r.rel != null ? (r.rel * 100).toFixed(2) + '%'
          : (TR.sigma ? TR.sigma.toFixed(2) + '%（池子中位）' : '—'))),
      '残差标准差 ÷ 最后收盘价 —— 概率的分母'],
    ['线上价', (linePx === null ? '—' : linePx.toFixed(2)),
      '趋势线外推 a + b·(W+h)，不做收缩'],
    ['预测 P̂', (r.pred === null ? '—' : r.pred.toFixed(2)), '模型给的下一期价（残差项按 R² 收缩后）'],
    ['预测 R̂', f2(retPct), '[b·h − R²·(Pₜ − 线)] / Pₜ，下一交易日期望'],
    ['上涨概率', (r.ok ? r.agg.up.toFixed(1) + '%' : '—'), 'Φ(R̂ / σ)'],
    ['数二名次', '#' + r.trRank + ' / ' + TR.cand, r.dual ? '★ 双榜：两段都在前半段' : '只有一段在前半段']
  ].map(x => '<div class="f"><span>' + x[0] + '</span><b>' + x[1] + '</b></div>').join('');

  body.innerHTML = '<button class="xy-back" id="xyBack">← 返回排名</button>'
    + '<div class="xy-sec">'
      + '<div class="xy-sec-h">' + esc(nameFix(s.code, s.name)) + ' ' + esc(s.code) + ' · 两段漏斗</div>'
      + '<div class="xy-sec-h" style="font-size:11.5px;opacity:.75;margin-top:2px">第一步 · 玄学筛</div>'
      + '<div class="xy-fac">' + stage1 + '</div>'
      + '<div class="xy-sec-h" style="font-size:11.5px;opacity:.75;margin-top:10px">第二步 · 数二筛（趋势回归）</div>'
      + '<div class="xy-fac">' + stage2 + '</div>'
      + '<div class="xy-duan"><p>'
        + (r.ok
            ? '它先被' + shuBaseName() + '排在第 ' + r.xyRank + '（上涨概率 '
              + (r.xyProb === null ? '—' : r.xyProb + '%') + '），进候选；'
              + '再看最近 ' + TR.w + ' 根收盘价，趋势斜率 '
              + (slopePct === null ? '—' : (slopePct >= 0 ? '+' : '') + slopePct.toFixed(2) + '%/根')
              + '、R² ' + (r.r2 === null ? '—' : r.r2.toFixed(2))
              + '，外推一根得到 P̂ ' + (r.pred === null ? '—' : r.pred.toFixed(2))
              + '（' + f2(retPct) + '）；以残差 σ 计，模型给 ' + r.agg.up.toFixed(1) + '%。'
              + (r.dual ? '两段都排在前面 —— 这才是有意思的那种。' : '')
            : '它先被' + shuBaseName() + '排在第 ' + r.xyRank + ' 进候选，但这只票的日 K 不足 '
              + TR.w + ' 根，拟合不出趋势线，所以只摆在这里不参与重排。')
      + '</p></div>'
      + '<div class="xy-duan" style="margin-top:6px"><p style="opacity:.72;font-size:11px">'
        + '单票趋势回归只有 ' + TR.w + ' 根样本，t 值再大也不等于「这个趋势会延续」；'
        + 'R² 低的时候斜率基本是噪声，别单看斜率选票 —— 所以预测里的残差项按 R² 收缩过：'
        + '线都拟合不住时，它退化成「只算斜率」，不会把一根大阳线读成明天要跌回来。'
        + '要判它靠不靠谱，去「策略前瞻」比 T+' + TR.h + ' 实测胜率。</p></div>'
    + '</div>';
}

function renderXyList(){
  const body = $('#xyBody');
  if(!body) return;
  if(XY.trend){ renderXyListTr(); return; }
  if(XY.shu){ renderXyListShu(); return; }
  if(!XY.rows.length){
    body.innerHTML = '<div class="xy-loading">' + (XY.msg || '正在起卦…') + '</div>';
    return;
  }
  const wqTip = xyTpl().agg === 'equal' ? '期内各日辰等权平均' : '近重远轻加权（D1 权重最高，往后递减）';
  const head = '<div class="xy-head' + (xyHasYq() ? ' yq' : '') + '"><span>#</span><span>标的</span>'
    + '<span>本卦 → 变卦（首日）</span>'
    + '<span>' + (XY.sys === 'liu' ? '宫 / 世应' : (XY.sys === 'zhou' ? '上下卦' : '互卦')) + '</span>'
    + '<span>' + (XY.sys === 'liu' ? '用神' : (XY.sys === 'zhou' ? '动爻' : '体用')) + '</span>'
    + '<span style="text-align:right" title="' + esc(wqTip) + '">上涨</span>'
    + '<span style="text-align:right" title="综合涨停概率">涨停</span>'
    + '<span style="text-align:center">吉凶</span>'
    + (xyHasYq() ? '<span style="text-align:center" title="一卦断一期：这一卦的应在期内第几天">应期</span>' : '')
    + '</div>';
  /* 全市场这一池现在是全部起卦（五千多只），一次性拼 innerHTML 会卡好几秒 ——
   * 每行还带一段多日 tip，整块 HTML 能到好几 MB。先铺前 200 行让人马上看到结果，
   * 剩下的每 400 行补一批，中间让出一帧，主线程始终能响应。 */
  const CHUNK = 200;
  let html = head + XY.rows.slice(0, CHUNK).map(xyRowHtml).join('');
  /* 单击只联动右栏、双击才进排盘 —— 这行提示得写出来，否则点一下没反应像卡住了 */
  html += '<div class="xy-loading" style="padding:7px 0 3px;font-size:11px">'
    + (XY.all > XY.rows.length ? '共 ' + XY.all + ' 只，只对前 ' + XY.rows.length + ' 只起卦 · ' : '')
    + '单击看右侧个股 · 双击看排盘详情</div>';
  body.innerHTML = html;
  if(XY.rows.length > CHUNK){
    let i = CHUNK;
    const grow = () => {
      const tails = body.querySelectorAll('.xy-loading');
      const tail = tails[tails.length - 1];
      if(!tail) return;                    /* 面板已经重渲染过，这批作废 */
      tail.insertAdjacentHTML('beforebegin',
        XY.rows.slice(i, i + 400).map(xyRowHtml).join(''));
      i += 400;
      if(i < XY.rows.length) setTimeout(grow, 16);
    };
    setTimeout(grow, 16);
  }
}

/* 六爻爻线图（不带纳甲，周易/梅花共用） */
function xyGua6(bits, dong, small){
  const rows = [];
  for(let pos = 6; pos >= 1; pos--){
    const yang = !!bits[pos - 1];
    rows.push('<div class="xy-g6-r' + ((pos === dong) ? ' mv' : '') + '">'
      + '<span class="xy-yao ' + (yang ? 'yang' : 'yin') + '"><i></i>' + (yang ? '' : '<i></i>') + '</span>'
      + '<em>' + (pos === dong ? '动' : '') + '</em></div>');
  }
  return '<div class="xy-g6' + (small ? ' sm' : '') + '">' + rows.join('') + '</div>';
}

/* 六爻排盘表：从上爻往下排 */
function renderXyPan(r, sz){
  const yongPos = r.yong.pos, yongFu = r.yongFu;
  const rows = [];
  for(let pos = 6; pos >= 1; pos--){
    const l = r.lines[pos - 1];
    const f = r.fu[pos];
    const isYong = (!yongFu && pos === yongPos) || (yongFu && f && f.liuqin === '妻财');
    const mark = l.moving ? (r.cast.yao[pos - 1] === 9 ? '○' : '×') : '';
    rows.push('<div class="xy-pan-r' + (l.shi ? ' shi' : '') + (l.moving ? ' mv' : '') + '">'
      + '<span class="ls">' + l.liushen + '</span>'
      + '<span class="fu">' + (f ? f.liuqin + ' ' + f.zhi + f.elem : '') + '</span>'
      + '<span class="lq' + (isYong ? ' yong' : '') + '">' + l.liuqin + '</span>'
      + '<span class="nj">' + l.gan + l.zhi + l.elem + '</span>'
      + '<span class="xy-yao ' + (l.yao ? 'yang' : 'yin') + '"><i></i>' + (l.yao ? '' : '<i></i>')
      + (mark ? '<em class="mk">' + mark + '</em>' : '') + '</span>'
      + '<span class="sy">' + (l.shi ? '世' : (l.ying ? '应' : '')) + '</span>'
      + '<span class="bian">' + (l.moving ? l.bianLiuQin + ' ' + l.bianZhi + l.bianElem : '') + '</span>'
      + '</div>');
  }
  return '<div class="xy-pan"><div class="xy-pan-h"><span>六神</span><span>伏神</span><span>六亲</span>'
    + '<span>纳甲</span><span>爻象</span><span>世应</span><span>变爻</span></div>' + rows.join('') + '</div>';
}

/* 三天摘要卡：一只票的 D1/D2/D3 一眼看完 */
function xyGCls(g){
  return g === '上吉' ? 'g1' : g === '吉' ? 'g2' : g === '中平' ? 'g3' : g === '小凶' ? 'g4' : 'g5';
}
/* 详情页顶部那条「涨停履历」。
 * 用户是拿五日图对的 —— 图上根本分不出哪根是涨停：跌停次日的地天板
 * （比如 002536 在 11-03 跌停、11-04 从 −3% 拉到 +10% 收在涨停价上）
 * 在五日线里只是一根长阳，看着像反弹。所以把「哪天封的、几点封的、几连板、
 * 炸过几次」直接摊出来，比「距最近涨停 2 个交易日」好懂得多。
 * 只在实时那一屏给：回看时 ZT_HIST 是今天的，贴上去就成了未来函数。 */
function xyZtBar(code){
  if(XY.hdate || !ZT_HIST || !ZT_HIST.ok) return '';
  const hits = (ZT_HIST.hits || {})[code];
  if(!hits || !hits.length) return '';
  const info = (ZT_HIST.info || {})[code] || {};
  const fmtD = i => {
    const d = String(ZT_HIST.dates[i] || '').replace(/\D/g, '');
    return d.length >= 8 ? d.slice(4, 6) + '-' + d.slice(6, 8) : '—';
  };
  const last = Math.min.apply(null, hits);
  /* 上游偶尔会把同一只票在同一天的池子里给两行，hits 里就会出现 [2,2]。
   * 去重之后再算「10 日内还封过哪几天」，否则会念出「11-04、11-04」。 */
  const uniq = Array.from(new Set(hits)).sort((a, b) => a - b);
  const lbc = Number(info.lbc || info.boards || 0);
  const fbt = String(info.fbt || '').replace(/\D/g, '');
  const hhmm = fbt.length >= 4 ? fbt.slice(0, 2) + ':' + fbt.slice(2, 4) : '';
  const zbc = Number(info.zbc || 0);
  const parts = ['最近涨停 ' + fmtD(last), lbc > 1 ? lbc + ' 连板' : '首板'];
  if(hhmm) parts.push(hhmm + ' 封板');
  parts.push(zbc > 0 ? '炸板 ' + zbc + ' 次' : '没炸板');
  const others = uniq.filter(i => i !== last).map(fmtD);
  const tail = others.length ? ' · 10 日内还封过 ' + others.join('、') : '';
  return '<div class="xy-ztbar"><b>涨停履历</b><span>'
    + esc(parts.join(' · ') + tail) + '</span></div>';
}

function xyDayCards(r){
  let html = '<div class="xy-days">' + r.days.map((d, i) =>
    '<div class="xy-day' + (i === 0 ? ' on' : '') + '">'
    + '<div class="h"><b>D' + (i + 1) + '</b><span>' + xyDateKey(d.day.date).slice(5)
      + ' ' + d.day.day.text + '日</span></div>'
    + '<div class="v"><em class="' + xyPCls(d.up) + '">' + d.up + '%</em>'
      + '<i>涨停 ' + d.zt.toFixed(0) + '%</i></div>'
    + '<div class="g ' + xyGCls(d.grade) + '">' + d.grade + '</div>'
    + '</div>'
  ).join('');
  /* 末尾补一张「综合」卡：排名就是按它排的，点进详情要能看到 */
  if(r.agg){
    /* 应期塞进副标题，不另起一行 —— 卡片高度是固定的，多一行会挤坏网格 */
    const sub = (xyTpl().agg === 'equal' ? '期内等权' : '近重远轻加权')
      + (r.yq ? ' · 应 ' + r.yq.label : '');
    const subTip = r.yq
      ? '应在 ' + r.yq.label + ' · ' + xyDateKey(r.yq.day.date).slice(5) + ' ' + r.yq.day.day.text + '日（' + r.yq.why + '）'
      : '';
    html += '<div class="xy-day sum">'
      + '<div class="h"><b>综合</b><span title="' + esc(subTip) + '">' + esc(sub) + '</span></div>'
      + '<div class="v"><em class="' + xyPCls(r.agg.up) + '">' + r.agg.up + '%</em>'
      + '<i>涨停 ' + r.agg.zt.toFixed(0) + '%</i></div>'
      + '<div class="g ' + xyGCls(r.agg.grade) + '">' + r.agg.grade + '</div>'
      + '</div>';
  }
  return html + '</div>';
}

function renderXyDetail(){
  const body = $('#xyBody');
  const r = XY.sel;
  if(!body || !r) return;
  if(XY.trend){ renderTrDetail(); return; }
  if(XY.shu){ renderShuDetail(); return; }
  const head = '<button class="xy-back" id="xyBack">← 返回排名</button>';
  let inner = '';

  if(XY.sys === 'liu'){
    inner = r.days.map((d, i) => {
      const sz = { month: d.day.month, day: d.day.day, kong: d.day.kong };
      const meta = '<div class="xy-fac">'
        + '<div class="f"><span>日建</span><b>' + d.day.day.text + '（' + d.day.day.elem + '）</b></div>'
        + '<div class="f"><span>月建</span><b>' + d.day.month.text + '（' + d.day.month.elem + '）</b></div>'
        + '<div class="f"><span>旬空</span><b>' + d.day.kong.map(z => XY_ZHI[z]).join('') + '</b></div>'
        + '<div class="f"><span>动爻</span><b>' + xyYaoName(d.gua.bits, d.gua.dong) + '（第 ' + d.gua.dong + ' 爻）</b></div>'
        + '<div class="f"><span>取数</span><b>' + d.gua.nums.v + ' ÷8 余 ' + d.gua.nums.up + ' → ' + d.gua.upper
          + '，商 ' + d.gua.nums.q + ' ÷8 余 ' + d.gua.nums.low + ' → ' + d.gua.lower
          + '，动爻（' + d.gua.nums.all + ' + ' + xyCastZhiNo(d.day) + '）÷6'
          + (xyTpl().cast === 'period' ? '（锚定首日日支序）' : '') + '</b></div>'
        + '<div class="f"><span>卦体</span><b>' + d.ben.gong + '宫' + d.ben.gongElem + ' · 世' + d.ben.shi + '应' + d.ben.ying + '</b></div>'
        + '</div>';
      return '<div class="xy-sec">'
        + '<div class="xy-sec-h">D' + (i + 1) + ' · ' + d.day.text + ' ' + d.day.day.text + '日 · '
          + d.ben.name + ' → ' + d.bian.name + '</div>'
        + '<div class="xy-duan"><p>' + esc(d.duan) + '</p></div>'
        + renderXyPan(d, sz) + meta
        + '</div>';
    }).join('');
  } else if(XY.sys === 'zhou'){
    inner = r.days.map((d, i) => {
      const zb = XY_ZHOU[d.ben.name] || { x: '' };
      const zz = XY_ZHOU[d.bian.name] || { x: '' };
      return '<div class="xy-sec">'
        + '<div class="xy-sec-h">D' + (i + 1) + ' · ' + d.day.text + ' ' + d.day.day.text + '日 · 农历'
          + d.day.lunarText + ' · ' + d.ben.name + ' → ' + d.bian.name + '</div>'
        + '<div class="xy-two">'
        + '<div class="c"><div class="t">本卦</div>' + xyGua6(d.gua.bits, d.gua.dong)
          + '<b>' + d.ben.name + '</b><span>' + zb.x + '</span>'
          + '<em class="ci">' + esc(d.ci.ben) + '</em></div>'
        + '<div class="c"><div class="t">变卦</div>' + xyGua6(d.gua.bianBits, 0)
          + '<b>' + d.bian.name + '</b><span>' + zz.x + '</span>'
          + '<em class="ci">' + esc(d.ci.bian) + '</em></div>'
        + '</div>'
        + '<div class="xy-ci"><span>' + xyYaoName(d.gua.bits, d.gua.dong) + '：</span>'
          + esc(d.ci.yao) + '</div>'
        + '<div class="xy-fac">'
        + '<div class="f"><span>动爻</span><b>' + xyYaoName(d.gua.bits, d.gua.dong) + '（第 ' + d.gua.dong + ' 爻）</b></div>'
        + '<div class="f"><span>爻位</span><b>' + (xyDeWei(d.gua.bits, d.gua.dong) ? '得位（阳居阳位 / 阴居阴位）' : '失位（阳居阴位 / 阴居阳位）') + '</b></div>'
        + '<div class="f"><span>取数</span><b>' + d.gua.nums.v + ' ÷8 余 ' + d.gua.nums.up + ' → ' + d.gua.upper
          + '，商 ' + d.gua.nums.q + ' ÷8 余 ' + d.gua.nums.low + ' → ' + d.gua.lower + '</b></div>'
        + '</div>'
        + '<div class="xy-duan"><p>' + esc(d.duan) + '</p>'
        + '<p class="k">' + d.factors.filter(f => f.k !== '本卦卦辞' && f.k !== '动爻爻辞' && f.k !== '变卦卦辞')
            .map(f => f.k + '：' + f.v).join('；') + '</p></div>'
        + '</div>';
    }).join('');
  } else {
    inner = r.days.map((d, i) => {
      const rel = xyMeiRelName(d.gua.tiElem, d.gua.yongElem);
      return '<div class="xy-sec">'
        + '<div class="xy-sec-h">D' + (i + 1) + ' · ' + d.day.text + ' ' + d.day.day.text + '日 · 农历'
          + d.day.lunarText + ' · ' + d.ben.name + ' → ' + d.bian.name + '</div>'
        + '<div class="xy-three">'
        + '<div class="c"><div class="t">本卦</div>' + xyGua6(d.gua.bits, d.gua.dong)
          + '<b>' + d.ben.name + '</b></div>'
        + '<div class="c"><div class="t">互卦</div>' + xyGua6(d.gua.huBits, 0)
          + '<b>' + d.hu.name + '</b></div>'
        + '<div class="c"><div class="t">变卦</div>' + xyGua6(d.gua.bianBits, 0)
          + '<b>' + d.bian.name + '</b></div>'
        + '</div>'
        + '<div class="xy-fac">'
        + '<div class="f"><span>体卦</span><b>' + d.gua.tiTri + '（' + d.gua.tiElem + '）</b></div>'
        + '<div class="f"><span>用卦</span><b>' + d.gua.yongTri + '（' + d.gua.yongElem + '）</b></div>'
        + '<div class="f"><span>体用</span><b>' + rel + '</b></div>'
        + '<div class="f"><span>外应</span><b>' + d.gua.wy.name + '·' + d.gua.wyDong + '爻动，用'
          + d.gua.wyYong.tri + '（' + d.gua.wyYong.elem + '）</b></div>'
        + '<div class="f"><span>取数</span><b>' + d.gua.nums.v + ' ÷8 余 ' + d.gua.nums.up + ' → ' + d.gua.upper
          + '，商 ' + d.gua.nums.q + ' ÷8 余 ' + d.gua.nums.low + ' → ' + d.gua.lower
          + '，动第 ' + d.gua.dong + ' 爻</b></div>'
        /* 时局卦的取数是另一套（农历年月日 + 日支），跟主卦的一数起卦不能混在一行里，
         * 否则会读成「主卦是按农历起的」—— 老版本就是把这两套算式的数拼在了一起。 */
        + '<div class="f"><span>时局取数</span><b>农历' + d.day.lunarText + '：年' + d.gua.yn + ' + 月'
          + d.gua.mn + ' + 日' + d.gua.dn + ' = ' + d.gua.base + ' → ' + d.gua.wy.up.tri
          + '；' + d.gua.base + ' + 日支' + esc(XY_ZHI[d.day.day.zhi]) + '（' + d.gua.zn + '）= ' + d.gua.tot
          + ' → ' + d.gua.wy.low.tri + '，动第 ' + d.gua.wyDong + ' 爻</b></div>'
        + '</div>'
        + '<div class="xy-duan"><p>' + esc(d.duan) + '</p>'
        + '<p class="k">' + d.factors.map(f => f.k + '：' + f.v).join('；') + '</p></div>'
        + '</div>';
    }).join('');
  }

  body.innerHTML = head + xyZtBar(r.s && r.s.code) + xyHeCanHtml(r.s) + xyDayCards(r) + inner;
}

function xyRender(){
  const body = $('#xyBody');
  if(!body) return;
  /* 回看：先把这一天的存档找出来（xyhPick 会顺手把池子 / 连算对齐），
   * 表头要用它，所以放在渲染之前。找不到就是 null，下面照实说。
   * 数一没有整屏存档，也就不该被存档里的池子改掉当前选择。 */
  XYH_CUR = (XY.hdate && !xyModelOn()) ? xyhPick(XY.hdate, !XY.replay) : null;
  body.classList.toggle('hist', !!XY.hdate);
  renderXySys();
  renderXySz();
  renderXyPick();
  renderXyHdate();
  if(XY.hdate){
    /* ---- 数一 / 数二：没有整屏存档，但可以按那一天的池子重算 ---- */
    if(xyModelOn()){
      if(!XY.replay){
        if(histPeriodSize(histPeriodOf(XY.hdate))){ xyModelReplay(XY.hdate); return; }
        body.innerHTML = '<div class="xy-loading">' + esc(XY.hdate)
          + ' 这一期五个池子都是空的，' + xyModelName() + '没有票可算。<br>'
          + '点上面的「今天」回到实时测算，或换一个有池子的日子。</div>';
        return;
      }
      if(!XY.rows.length){
        body.innerHTML = '<div class="xy-loading">' + esc(XY.msg || '正在重算…') + '</div>';
        return;
      }
      if(XY.view === 'detail' && XY.sel){
        const fresh = XY.rows.filter(x => x.s.code === XY.sel.s.code)[0];
        if(fresh) XY.sel = fresh;
        renderXyDetail();
      } else {
        renderXyList();
      }
      return;
    }
    /* 有存档就原样贴回去，不重算 —— 那一屏是当时算的，重算出来就是另一回事。
     * 没有存档时走第二条路：拿策略历史里那一期的池子重算（XY.replay）。 */
    if(XYH_CUR && !XY.replay){
      body.innerHTML = XYH_CUR.html;
      return;
    }
    /* 存档里有这一天、但没有当前这个体系（比如只存了六爻，现在切到梅花）：
     * 能用当期池子重算就重算，别只留一句「没有梅花」让人干看着。
     * 重算会改掉表头 / 范围那一行，所以重画一次。 */
    if(!XY.replay && xyReplayRun(XY.hdate)){
      renderXySz();
      renderXyPick();
      renderXyHdate();
    }
    if(XY.replay){
      if(!XY.rows.length){
        body.innerHTML = '<div class="xy-loading">' + esc(XY.hdate)
          + ' 那一期的这个池子是空的，换个池子或换个体系看看。</div>';
        return;
      }
      if(XY.view === 'detail' && XY.sel){
        const fresh = XY.rows.filter(x => x.s.code === XY.sel.s.code)[0];
        if(fresh) XY.sel = fresh;
        renderXyDetail();
      } else {
        renderXyList();
      }
      return;
    }
    body.innerHTML = '<div class="xy-loading">' + esc(XY.hdate) + ' 这一天没有「' + esc(XY_SYS_NAME[XY.sys])
      + '」的存档，策略历史里也没有那一期的池子，重算不了。<br>'
      + '点上面的「今天」回到实时测算。</div>';
    return;
  }
  if(XY.view === 'detail' && XY.sel){
    const fresh = XY.rows.filter(x => x.s.code === XY.sel.s.code)[0];
    if(fresh) XY.sel = fresh;
    renderXyDetail();
  } else {
    renderXyList();
  }
}

/* 回看中改体系 / 换池子 / 换连算：不重算的场合只换一张存档表；
 * 重算的场合要按同一个「起卦日」重来一遍，否则会把用户丢回今天。 */
function xyAgain(strict){
  if(!XY.hdate) return false;
  XY.view = 'list';
  XY.sel = null;
  const b = $('#xyBody'); if(b) b.scrollTop = 0;
  if(xyModelOn()){
    /* 数一 / 数二：换池子 / 换初筛只数 / 换窗口都要按那一天重跑一遍拟合（异步，自己会渲染） */
    if(!histPeriodSize(histPeriodOf(XY.hdate))) return false;
    xyModelReplay(XY.hdate, !!strict);
    return true;
  }
  if(XY.replay){
    xyReplayRun(XY.hdate, true);
  }else if(histPeriodSize(histPeriodOf(XY.hdate))){
    /* 存档（只读）里换池子 / 换连算：这一期还有池子就改成「按当期池子重算」。
     * 存档那屏是按某一个池子算死的，换池子只能重算，不然点了没反应。 */
    xyReplayRun(XY.hdate);
  }
  xyRender();
  return true;
}

/* 翻到某一天。传空串就是回到今天实时。
 * 那天没有存档、但策略历史里还留着那一期的池子时，直接按池子重算 ——
 * 「没存过」和「看不了」是两件事，不能让前者变成后者。 */
function xyhOpen(date){
  /* 非交易日点「回到今天」= 回到最近一个交易日。没有今天的行情可算，
   * 硬走实时那条路会拿上一交易日的收盘价当今天用。 */
  if(!date && !xyTodayLive()) date = xyLatestDate();
  const wasReplay = XY.replay;  XY.hdate = date || '';
  XY.only = '';    /* 手动翻日期 = 看那一期榜单，不是单票 */
  XY.replay = false;
  XY.view = 'list';
  XY.sel = null;
  XYH_CUR = null;
  /* 从重算回到「今天」必须真重算一遍：重算把 XY.rows / dayList / at 全改成那天的了，
   * 只把 hdate 清空的话，屏幕上还是 11-03 那屏，却写着「今天」。 */
  if(!XY.hdate && wasReplay){
    /* 开着模型时回今天也要走模型那条路 —— 不然会掉回卦法表，
     * 标题却还亮着「数二」，看着像模型算出了一堆卦。 */
    if(xyModelOn()) xyModelRun(); else xyRun(true);
    return;
  }
  if(XY.hdate){
    xyhLoad();
    /* 数一 / 数二没有整屏存档（参数每天重算），但它们比卦法更能重放 ——
     * 卦按那一天的干支起，日 K 截到那一天收盘，池子取策略历史里那一期。 */
    if(xyModelOn()){
      XY.rows = [];
      XY.msg = '';
      xyModelReplay(XY.hdate);
      const b0 = $('#xyBody'); if(b0) b0.scrollTop = 0;
      return;
    }
    if(!XYH.list.some(x => x.date === XY.hdate)) xyReplayRun(XY.hdate);
  }
  const b = $('#xyBody'); if(b) b.scrollTop = 0;
  xyRender();
}

/* 把面板贴到结果区上：位置、尺寸跟着 .main 走，窗口变了再算一次 */
function xyFit(){
  const main = document.querySelector('.main');
  const box = $('#xy');
  if(!main || !box || box.hidden) return;
  const r = main.getBoundingClientRect();
  const top = Math.max(6, r.top);
  const h = Math.min(r.height, window.innerHeight - top - 14);
  box.style.left = Math.round(r.left) + 'px';
  box.style.top = Math.round(top) + 'px';
  box.style.width = Math.round(r.width) + 'px';
  box.style.height = Math.round(Math.max(320, h)) + 'px';
  /* 顶栏那颗「☯ 策略交互」跟着面板开合亮/灭 */
  const pb = $('#topXy'); if(pb) pb.classList.toggle('on', !box.hidden);
}
window.addEventListener('resize', ()=>{ if(XY.open) xyFit(); });

/* 主流程：铺日序列 → 逐票逐日取数起卦 → 本地断 → 按首日概率排名 */
function xyRun(fresh){
  if(!UNIVERSE.length){ toast('还没拉到行情，等界面加载完再起卦'); return; }
  /* 数一 / 数二不是卦：它们要拉日 K 做拟合，走另一条异步流程 */
  if(xyModelOn()){ xyModelRun(); return; }
  xyApplyTpl();   /* 先把当前模板的系数落地，再算 —— 切模板就是换这套系数重算一遍 */
  const box = $('#xy');
  if(box) box.hidden = false;
  xyFit();
  const btn = $('#xyBtn'); if(btn) btn.classList.add('on');
  XY.open = true;
  XY.view = 'list';
  XY.sel = null;
  XY.rows = [];
  XY.msg = '';
  XY.hdate = '';   /* 只要走重算这条路，就是「回到今天」，先把回看状态清掉 */
  XY.replay = false;

  /* 只记「今天是哪天」：这套测算没有「此刻」的概念，起卦钟点不进任何取数公式。
   * 之所以留这个字段，是因为要判断「从哪天往后数交易日」，以及跨自然日后重算日序列。
   * 休市日（周末）退到最近交易日：数据本来就是那天的收盘快照，
   * 起卦日写成周六的话，日建干支就错了 —— 六爻按日建起卦，差一天整盘卦都不一样。 */
  let tick = xyNow();
  if(!xyTodayLive()){
    const d = xyLatestDate();
    if(d) tick = new Date(d + 'T12:00:00');
  }
  if(fresh || !XY.at || xyDateKey(XY.at) !== xyDateKey(tick)) XY.at = tick;
  const now = XY.at;
  XY.sz = xySiZhu(now);
  /* ◀ ▶ 挪的是「从哪天开始往后数」。正数往后推，负数往前找过去的日子。
   * 起点统一按自然日算，再让 xyDayList 自己找第一个交易日，
   * 这样在周末连点也不会因为落点不是交易日而卡住不动。 */
  let base = now;
  if(XY.offset > 0) base = xyNextTradeDay(now, XY.offset);
  else if(XY.offset < 0) base = xyPrevTradeDay(now, -XY.offset);
  XY.dayList = xyDayList(base, XY.days);
  XY.target = XY.dayList[0];

  /* 测算范围：0 全市场 / 1~4 涨停后手（按 ztLast 分池）/ 5 策略⑤ B+2
   * B+2 跟前四池不同源 —— 它不看涨停历史，是自己按成交额补位 + 均线筛出来的 30 只。
   * 均线没算完就先把这一池算出来：ensureB2 跑完只在 ready 为真时回填一次，
   * 失败就不回填 —— 否则 ready 永远 false，这里会自己调自己，转成死循环。 */
  if(XY.pool === 5 && !B2.ready && !B2.busy){
    ensureB2().then(() => { if(B2.ready && XY.pool === 5 && XY.open && !XY.hdate) xyRun(false); });
  }
  let scope;
  /* 单票模式优先：不看池子，直接锁这一只。
   * 池外票（不在任何策略池）也能算 —— 卦只由「代码 + 目标日干支」决定，
   * 跟它在不在池子里没有关系。机器人问卦走的就是这条。 */
  if(XY.only) scope = UNIVERSE.filter(s => s.code === XY.only);
  else if(XY.pool === 0) scope = UNIVERSE;
  else if(XY.pool === 5){
    scope = b2Members('');
    /* 实时算不出来（均线没铺完、数据源没给量比）就拿最近一期存档顶上。
     * 周末 / 盘前最容易撞上：上一交易日明明有 30 只，这里却写「一只都没有」。 */
    if(!scope.length){
      const rec = b2sLastBefore(histTradeDay());
      if(rec && rec.items && rec.items.length) scope = b2sRows(rec);
    }
  }
  else scope = UNIVERSE.filter(s => s.ztLast === XY.pool);
  XY.all = scope.length;

  if(!scope.length){
    if(XY.only){
      XY.msg = '没找到 ' + XY.only + ' —— 代码不在全市场列表里，或者行情还没拉完。';
      xyRender();
      return;
    }
    XY.msg = '「' + XY_POOL_NAME[XY.pool] + '」现在没有票 —— '
      + (XY.pool === 5
          ? (B2.ready
              ? '放量涨 >3% 且站上 5/10 日线的票今天一只都没有，换个池子看'
              : '正在按成交额往下补位算均线，稍等一下再点一次')
          : (ZT_HIST && ZT_HIST.ok ? '这个池子今天是空的，换个池子看' : '涨停历史还没拉回来，稍等一下再点'));
    xyRender();
    return;
  }

  /* 全市场这一池全部起卦，不再只取成交额前 120。
   * 原来那 120 的截断很坑：群里发一只成交额排在后面的票来查，
   * 玄学面板里根本没有它，机器人截出来就是一张跟这只票无关的图。 */
  const list = scope;
  const build = XY.sys === 'zhou' ? xyZhouRow : (XY.sys === 'mei' ? xyMeiRow : xyLiuRow);
  XY.rows = list.map((s, i) => {
    const r = build(s);
    r.seq = i;
    return r;
  });
  /* 先按未取整的综合分排，再按概率。
   * 概率是分数线性映射后四舍五入的整数，直接拿它当主键会让一大堆票并列，
   * 并列时只能按数组顺序（代码序）决定名次 —— 前五名就成了「同分里排在最前的五只」，
   * 三套体系自然对不上。改成按分数排，概率只会「不增」，界面上看着仍然是降序。 */
  XY.rows.sort((a, b) => (b.agg.score - a.agg.score) || (b.agg.up - a.agg.up) || (b.agg.zt - a.agg.zt));
  /* 单票模式算完直接进详情：这一屏本来就是这只票的卦，没有榜单可回 */
  if(XY.only && XY.rows.length){
    XY.view = 'detail';
    XY.sel = XY.rows[0];
  }
  xyRender();
  /* 顺手把这一屏存一份，明天打开还能翻回来对答案。
   * 单票那屏不存：回看时是榜单存档，塞一条只有一只票的进去会把日期条搞乱。 */
  if(!XY.only) xyhSnap();
  /* 存完再刷一次日期条：今天这一期不进条里（就是眼前这一屏），
   * 但「有没有别的日子可回看」这件事可能刚变过 */
  renderXyHdate();
  xyDetailRefresh();
}

/* ---------------- 机器人入口 ----------------
 * QQ 群里「@我 002536 周易1」走这两个函数。
 * 单独开成 window 上的口子，是因为机器人那边是用 CDP 往页面里 eval 的，
 * 只能碰到全局作用域 —— 直接调 xyRun 拿不到，而且参数一多容易传错。 */

/* 单票起卦：只算这一只，算完直接进详情页。
 *   code 6 位代码 / sys zhou|liu|mei / days 1|3|5 / date 空=今天，'YYYY-MM-DD'=往期
 * 返回 'ok' | 'no-stock' | 'no-universe' | 'no-replay' | 'empty' | 'err:…' */
window.xySingle = function(code, sys, days, date){
  try{
    if(!UNIVERSE.length) return 'no-universe';
    const c = String(code || '').replace(/\D/g, '').slice(-6);
    if(!UNIVERSE.filter(x => x.code === c)[0]) return 'no-stock';
    if(sys === 'zhou' || sys === 'liu' || sys === 'mei') XY.sys = sys;
    const d = Number(days);
    XY.days = (d === 1 || d === 3 || d === 5) ? d : 3;
    XY.only = c;
    XY.offset = 0;
    XY.sel = null;
    const box = $('#xy'); if(box) box.hidden = false;
    const btn = $('#xyBtn'); if(btn) btn.classList.add('on');
    XY.open = true;
    const dd = String(date || '');
    if(dd){
      if(!xyReplayRun(dd)){ XY.only = ''; return 'no-replay'; }
      xyRender();
    }else{
      XY.hdate = ''; XY.replay = false;
      xyRun(true);
    }
    return (XY.rows && XY.rows.length) ? 'ok' : 'empty';
  }catch(e){ return 'err:' + (e && e.message || e); }
};

/* 这只票的「归属」：今天在不在五个池子里、往期哪几期进过池。
 * 机器人拿它决定话术 —— 在池就直说，不在池就问要不要看往期那一期。 */
window.__botPoolInfo = function(code){
  try{
    const c = String(code || '').replace(/\D/g, '').slice(-6);
    const inToday = [...document.querySelectorAll('#pools .prow')]
      .some(x => String(x.dataset.code || '').slice(-6) === c);
    histLoad();
    const hits = [];
    (HIST.list || []).forEach(p => {
      HIST_KEYS.forEach(k => {
        if((p.pools[k] || []).some(x => String(x.code || '').slice(-6) === c)){
          hits.push({ date: p.date, pool: k });
        }
      });
    });
    const s = UNIVERSE.filter(x => x.code === c)[0];
    return JSON.stringify({
      code: c,
      name: s ? (s.name || '') : '',
      known: !!s,
      inToday: inToday,
      today: histTradeDay(),
      hits: hits,
      dates: (HIST.list || []).map(p => p.date)
    });
  }catch(e){ return JSON.stringify({ err: String(e && e.message || e) }); }
};

/* 截图失败时的文字兜底：把当前这一只票的卦摘成几行，别让人只收到一句「没截到」 */
window.__botGuaBrief = function(){
  try{
    const r = XY.sel;
    if(!r || !r.s) return '';
    const agg = r.agg || {};
    const lines = ['▎' + (r.s.name || '') + ' ' + (r.s.code || '')
      + ' · ' + (XY_SYS_NAME[XY.sys] || '') + ' · ' + (XY.days || 3) + '天'
      + (XY.hdate ? ' · ' + String(XY.hdate).slice(5) + ' 起卦' : '')];
    lines.push('上涨概率 ' + (agg.up || 0) + '% · 涨停 ' + (+(agg.zt || 0)).toFixed(1)
      + '% · ' + (agg.grade || '中平'));
    (r.days || []).forEach((d, i) => {
      lines.push('D' + (i + 1) + ' ' + xyDateKey(d.day.date).slice(5) + ' · ' + (d.up || 0) + '%');
    });
    return lines.join('\n');
  }catch(e){ return ''; }
};

function xyClose(){
  const box = $('#xy'); if(box) box.hidden = true;
  XY.open = false;
  XY.only = '';    /* 收面板就退出单票模式，下次打开是正常榜单 */
  const b = $('#xyBtn'); if(b) b.classList.remove('on');
  const p = $('#topXy'); if(p) p.classList.remove('on');
  const h = $('#histXy2'); if(h) h.classList.remove('on');
}

/* ---------------- 9. 事件 ---------------- */
/* 「策略交互」按策略按钮那套交互：点一下亮着并起卦，再点一下收起。 */
$('#xyBtn').addEventListener('click', ()=>{
  if(XY.open){ xyClose(); return; }
  /* 主界面已经套了「A+B」这类话术的话，玄学默认就测那个池子 */
  const used = (state.conds || []).filter(c => c.f === 'ztLast' && c.op === '=' && Number(c.v) >= 1 && Number(c.v) <= 4)[0];
  if(used) XY.pool = Number(used.v);
  XY.offset = 0;
  XY.only = '';    /* 手动打开面板 = 看榜单，不是单票 */
  xyRun(true);
});
$('#xyClose').addEventListener('click', xyClose);

/* 玄学面板右上角「历史」：先把玄学收掉，再切到策略历史页。
 * 不先关的话，fixed 的玄学面板会盖在新页面上，看着像没反应。
 * 从某一天翻过来看玄学的，回去时落在同一天那期上 —— 否则从 11-03 点回去，
 * 看到的是最近一期，「我刚才看的哪一期」就断了。 */
$('#xyHist').addEventListener('click', ()=>{
  const d = XY.hdate || '';
  xyClose();
  setView('history');
  if(d){
    const i = HIST.list.findIndex(p => p.date === d);
    if(i >= 0){ HIST.picked = true; HIST.cur = i; renderHistory(); }
  }
});

/* 体系入口有两处：左上三颗卦法按钮，信息条右端那颗「玄学 / 数学」开关。
 * 两处都走 xyPickSys，免得两边行为慢慢跑偏。 */
$('#xySys').addEventListener('click', e => {
  const b = e.target.closest('[data-xysys]');
  if(b) xyPickSys(b.dataset.xysys);
});
$('#xySz').addEventListener('click', e => {
  const b = e.target.closest('[data-xysys]');
  if(b) xyPickSys(b.dataset.xysys);
});

/* 回看日期条：点哪颗翻到哪一天，点「今天」回到实时 */
$('#xyHdate').addEventListener('click', e => {
  const b = e.target.closest('[data-xyd]');
  if(!b) return;
  xyhOpen(b.dataset.xyd || '');
});

$('#xyPick').addEventListener('click', e => {
  const dp = e.target.closest('[data-xyp]');
  if(dp){
    const d = Number(dp.dataset.xyp);
    if(d === XY.pool) return;
    XY.pool = d;
    XY.only = '';      /* 手点池子 = 退出单票模式，回榜单 */
    /* 池子是用户自己点的：那天这个池子空着就照实说空，别偷偷换到别的池 */
    if(xyAgain(!!xyModelOn())) return;
    xyRun();
    return;
  }
  const tt = e.target.closest('[data-xytop]');
  if(tt){
    const n = Number(tt.dataset.xytop);
    if(n === xyTopN()) return;
    xyTopNSet(n);
    /* 回看中换取几只：按那一天重筛，不要顺手退回今天 */
    if(XY.hdate && xyModelOn()){ xyModelReplay(XY.hdate, true); return; }
    xyModelRun();
    return;
  }
  /* 数二的「窗口 W」：换窗口就是换一条趋势线，整段重算（回看中按那一天重算） */
  const ww = e.target.closest('[data-xyw]');
  if(ww){
    const n = Number(ww.dataset.xyw);
    if(n === TR.w) return;
    TR.w = n;
    TR.cache = {};                 /* 缓存 key 里带 w，但旧的那批也没必要留着占内存 */
    if(XY.hdate){ xyModelReplay(XY.hdate, true); return; }
    xyTrRun();
    return;
  }
  const dd = e.target.closest('[data-xydays]');
  if(dd){
    const n = Number(dd.dataset.xydays);
    if(n === XY.days) return;
    XY.days = n;
    XY.only = '';      /* 手点天数 = 退出单票模式 */
    if(xyAgain()) return;
    xyRun();
  }
});

$('#xySz').addEventListener('click', e => {
  /* 玄学模板：玄一 / 玄二。切完要整盘重算 —— 断法系数、吉凶档位、概率标度全变了，
   * 只刷表格不重算的话，分数还是旧模板的分数，标签却已经换了。 */
  const tp = e.target.closest('[data-xytpl]');
  if(tp){
    if(tp.dataset.xytpl === XY.tpl) return;
    XY.tpl = tp.dataset.xytpl;
    XY.view = 'list';
    XY.sel = null;
    /* 重算回看里切模板：按同一个起卦日重来，别顺手退回今天 */
    if(XY.replay){ xyReplayRun(XY.hdate); xyRender(); return; }
    xyRun();
    return;
  }
  const b = e.target.closest('[data-xystep]');
  if(!b) return;
  /* ◀ ▶ 挪的是「相对今天」的窗口，重算回看锚在某一期上，挪过去就不再是那一期了 */
  if(XY.replay){ toast('重算回看锚在这一期上，要看别的日子点上面的日期条'); return; }
  XY.offset = xyClamp(XY.offset + Number(b.dataset.xystep), -30, 30);
  xyRun();
});

/* 单击一行：只把右栏跟过去 + 行高亮，不跳详情；详情要双击。
 * 以前单击就切视图，结果双击时第二下正好落在详情页顶部的「← 返回排名」上 ——
 * 一进一出，看着像根本没进去。 */
function xyPickRow(row){
  const code = row && row.dataset ? row.dataset.code : '';
  if(!code) return false;
  /* 存档里可能有今天已经不在 UNIVERSE 的老票，那就只动玄学这边，别让右边显示错的票 */
  if(!UNIVERSE.some(x => x.code === code)) return false;
  state.selected = code;
  document.querySelectorAll('#xyBody .xy-row').forEach(x => x.classList.toggle('on', x === row));
  renderDetail();
  /* 右栏可能是从上面几屏滚下来的，不回到顶，用户会以为右边没跟着换 */
  const de = $('#detail'); if(de) de.scrollTop = 0;
  return true;
}
/* 双击进「预测详细」：D1 排盘那一屏，左上角有「← 返回排名」 */
function xyOpenRow(code){
  /* 存档回看是只读的：存档里那些行没有对应的 XY.rows，点进去也没有详情可看。
   * 重算回看有完整的 XY.rows，详情照常能点 */
  if(XY.hdate && !XY.replay) return false;
  const r = XY.rows.filter(x => x.s.code === code)[0];
  if(!r) return false;
  XY.view = 'detail';
  XY.sel = r;
  $('#xyBody').scrollTop = 0;
  xyRender();
  return true;
}
/* 双击判定自己来：400ms 内点同一行两下就算双击。
 * 单靠 dblclick 那条事件在部分嵌入环境里不派发，而「两次 click」哪里都成立。 */
let xyTapCode = '', xyTapAt = 0;
$('#xyBody').addEventListener('click', e => {
  if(e.target.closest('#xyBack')){
    XY.view = 'list';
    XY.sel = null;
    xyTapCode = ''; xyTapAt = 0;
    xyRender();
    return;
  }
  const row = e.target.closest('[data-code]');
  if(!row) return;
  const code = row.dataset.code, now = Date.now();
  const dbl = (xyTapCode === code && now - xyTapAt < 420);
  xyTapCode = dbl ? '' : code;
  xyTapAt = dbl ? 0 : now;
  xyPickRow(row);
  if(dbl) xyOpenRow(code);
});
/* 原生 dblclick 也接上（正常浏览器两条路都走，xyOpenRow 幂等，重复进来无害） */
$('#xyBody').addEventListener('dblclick', e => {
  if(XY.view === 'detail') return;
  const row = e.target.closest('[data-code]');
  if(!row) return;
  xyTapCode = ''; xyTapAt = 0;
  xyPickRow(row);
  xyOpenRow(row.dataset.code);
});

document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  if(XY.open) xyClose();
});

/* ================= 内置 DeepSeek 网页版（免 token） ================= */
function dsTip(msg, cls){
  const t = $('#dsTip');
  if(!t) return;
  t.className = 'ds-tip' + (cls ? ' ' + cls : '');
  t.textContent = msg;
}
function dsCopyFallback(text, done){
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch(e) { /* 复制不了就让用户手动选 */ }
  document.body.removeChild(ta);
  if(done) done();
}
function dsCopy(text, tip){
  const done = ()=>{ if(tip) toast(tip); };
  try {
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(done, ()=>dsCopyFallback(text, done));
      return true;
    }
  } catch(e) { /* 退回 execCommand */ }
  dsCopyFallback(text, done);
  return true;
}
function dsOpen(quiet){
  if(!quiet) dsTip('正在打开 DeepSeek 窗口…');
  fetch('/api/deepseek').then(r => r.json()).then(j => {
    if(j.ok) dsTip(j.reused ? '窗口刚开过，看屏幕右侧。' : '窗口已打开（停靠右侧），首次用要登录一下。', 'ok');
    else dsTip(j.error || '打开失败', 'bad');
  }).catch(e => dsTip('本地服务没响应：' + e.message, 'bad'));
}

/* A 版服务端会把这两个按钮从 HTML 里摘掉，这里必须容忍元素不存在 ——
 * 否则 $() 拿到 null 抛错，后面所有绑定都跟着停摆。 */
const _dsBtnEl = $('#dsBtn');
if(_dsBtnEl) _dsBtnEl.addEventListener('click', e => {
  const p = $('#dsPop');
  if(!p) return;
  p.hidden = !p.hidden;
  e.stopPropagation();
});
document.addEventListener('click', e => {
  const p = $('#dsPop');
  if(!p || p.hidden) return;
  if(e.target.closest('#dsPop') || e.target.closest('#dsBtn')) return;
  p.hidden = true;
});
$('#dsOpen').addEventListener('click', ()=>dsOpen(false));

/* ================= 涨停后手：四条「上板之后」的现成策略 ================= */
/* 策略名按用户口径叫 A+B / A+C / A+D / A+E（原来叫策略一~四）。
 * 口径（距最近涨停第几天）只活在代码里，界面上不要再写成悬浮说明 ——
 * 那是选股逻辑，鼠标一停就被人看走了。 */
const ZTP_LIST = [
  { d:1, no:'①', n:'A+B' },
  { d:2, no:'②', n:'A+C' },
  { d:3, no:'③', n:'A+D' },
  { d:4, no:'④', n:'A+E' }
];

function rvFmtZtDate(d){
  const s = String(d || '');
  return s.length === 8 ? (s.slice(4, 6) + '-' + s.slice(6, 8)) : s;
}

function renderZtp(){
  const bar = $('#ztpBar');
  if(!bar) return;
  const c = state.conds.length === 1 ? state.conds[0] : null;
  const ok = ZT_HIST && ZT_HIST.ok;
  /* 加载完就把每条策略命中多少只直接标在按钮上，不用一个个点 */
  let cnt = {};
  if(ok){
    UNIVERSE.forEach(s=>{
      const v = s.ztLast;
      if(v >= 1 && v <= 4) cnt[v] = (cnt[v] || 0) + 1;
    });
  }
  document.querySelectorAll('#ztpBar .ztp-b').forEach(b=>{
    const d = Number(b.dataset.ztl);
    const item = ZTP_LIST.find(x=>x.d === d);
    const on = !!(c && c.f === 'ztLast' && c.op === '=' && Number(c.v) === d);
    b.classList.toggle('on', on);
    b.innerHTML = (item ? item.n : ('距最近涨停 ' + d + ' 天'))
      + (ok ? '<em>' + (cnt[d] || 0) + '</em>' : '');
  });
  const tip = $('#ztpTip');
  if(!tip) return;
  const used = (state.conds || []).some(x=>x.f === 'ztLast');
  if(used && !ok){
    tip.textContent = ZT_HIST_BUSY
      ? '正在回查最近 10 个交易日的涨停池，回来后自动出结果…'
      : '要用涨停历史：点上面任意一条会自动拉取（非交易日或网络不通时可能拉不到）';
    tip.classList.toggle('wait', !!ZT_HIST_BUSY);
  }else if(ok){
    /* 把「今天 / 昨天」落成具体日期，避免零点前后搞混 */
    tip.textContent = '口径：涨停池（封住的涨停，炸板不算）· 最新交易日 '
      + rvFmtZtDate(ZT_HIST.dates[0]) + '（今天）、' + rvFmtZtDate(ZT_HIST.dates[1]) + '（昨天）';
    tip.classList.remove('wait');
  }else{
    tip.textContent = '按涨停池口径（封住的涨停）；套用后可以继续叠加换手、市值等条件';
    tip.classList.remove('wait');
  }
}

/* ================= 分池视图：① ② ③ ④ 各自标题 + 自己的票 ================= */
const RM_KEY = 'alpha.resmode';

/* ================= 策略⑤ B+2 ================= */
const B2 = { bars:{}, fail:new Set(), busy:false, ready:false };
const B2_SIZE = 30;
const B2_ITEM = { d:5, no:'⑤', n:'B+2' };

/* 全市场按当日成交额从高到低 */
function b2Ranked(){
  return UNIVERSE.filter(s => Number(s.amount) > 0)
    .sort((a,b)=>Number(b.amount)-Number(a.amount));
}

/* 条件二：放量上涨（量比 > 1 且涨幅 > 3%）。纯快照字段，最便宜，先筛 */
function b2Pre(s){
  if(!(Number(s.price) > 0)) return false;
  if(!(Number(s.chg) > 3)) return false;
  /* 量比是「估出来的」时不要拿它卡条件。数据源没给量比时 data.js 会填 1
   * 并打 est 标记，而条件是 volRatio > 1 —— 恒不成立。
   * 周末 / 盘前加载的是上一交易日收盘快照，量比那一栏通常是空的，
   * 于是整池算出 0 只，界面写着「今天一只都没有」，看着像没数据。 */
  if(hasVR(s) && !(Number(s.volRatio) > 1)) return false;
  return true;
}

/* 最近 n 根收盘的均值；数据不够返回 null */
function maAt(bars, n, livePrice){
  if(!Array.isArray(bars) || !bars.length) return null;
  const closes = [];
  bars.forEach(b=>{ const c = Number(b && b[2]); if(c > 0) closes.push(c); });
  if(!closes.length) return null;
  const t = new Date();
  const today = t.getFullYear() * 10000 + (t.getMonth()+1) * 100 + t.getDate();
  const lastBarDay = Number(String(bars[bars.length-1][0]).replace(/-/g,''));
  const lastIsToday = lastBarDay === today;
  if(livePrice > 0 && !state.preOpen){
    if(lastIsToday) closes[closes.length-1] = livePrice;
    else closes.push(livePrice);
  }
  if(closes.length < n) return null;
  let sum = 0;
  for(let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum / n;
}

/* 条件三：现价站上 5 日线与 10 日线。日K 没缓存 → null（跳过，不猜） */
function b2Ma(s){
  const px = Number(s.price);
  const ma5  = maAt(B2.bars[s.code], 5,  px);
  const ma10 = maAt(B2.bars[s.code], 10, px);
  if(!(ma5 > 0) || !(ma10 > 0)) return null;
  if(!(px > ma5 && px > ma10)) return null;
  return [ +ma5.toFixed(2), +ma10.toFixed(2) ];
}

/* 按成交额顺序往下取，满足二三就收，够 30 只为止（补位逻辑就在这里） */
function b2Members(kw){
  const out = [];
  const ranked = b2Ranked();
  for(let i = 0; i < ranked.length && out.length < B2_SIZE; i++){
    const s = ranked[i];
    if(kw && !(s.code.includes(kw) || nameFix(s.code, s.name).toLowerCase().includes(kw))) continue;
    if(!b2Pre(s)) continue;
    const ma = b2Ma(s);
    if(!ma) continue;
    s.ma5 = ma[0];
    s.ma10 = ma[1];
    out.push(s);
  }
  return out;
}

/* 批量补日K；拉不到就记进 fail，别每轮重复请求 */
async function b2Fetch(codes){
  let n = 0;
  for(let i = 0; i < codes.length; i += 40){
    const part = codes.slice(i, i + 40);
    let pack = null;
    try{ pack = await AlphaData.kline(part, 40); }catch(e){ pack = null; }
    const got = pack || {};
    part.forEach(c=>{
      const bars = got[c];
      if(Array.isArray(bars) && bars.length){ B2.bars[c] = bars; n++; }
      else B2.fail.add(c);
    });
  }
  return n;
}

/* 边扫边补：确认够 30 只就停，不把全市场都拉一遍 */
async function ensureB2(){
  if(!UNIVERSE.length || B2.busy) return;
  const ranked = b2Ranked();
  if(!ranked.length) return;
  B2.busy = true;
  renderPools();
  try{
    for(let round = 0; round < 12; round++){
      const need = [];
      let got = 0;
      for(let i = 0; i < ranked.length && got < B2_SIZE; i++){
        const s = ranked[i];
        if(!b2Pre(s)) continue;
        if(B2.bars[s.code]){ if(b2Ma(s)) got++; continue; }
        if(B2.fail.has(s.code)) continue;
        need.push(s.code);
      }
      if(got >= B2_SIZE || !need.length) break;
      await b2Fetch(need.slice(0, 60));
    }
    B2.ready = true;
  }catch(e){
    console.warn('[alpha] B+2 均线计算失败', e);
  }finally{
    B2.busy = false;
  }
  renderPools();
  if(B2.ready){
    /* 算出来了就按交易日落一份盘：明天盘前没有成交额时，拿它顶上 */
    const arr = b2Members('');
    if(arr.length) b2sSave(histTradeDay(), arr);
    /* 均线算完 B+2 才有票，这时候补记一期，历史里第 5 列才不会永远是空的 */
    histAfterRefresh();
  }
}

function resetB2(){
  B2.bars = {}; B2.fail = new Set(); B2.ready = false; B2.busy = false;
}

/* ---- B+2 名单落盘 ----
 * B+2 的三个条件是「成交额 + 放量 >3% + 站上 5/10 日线」，盘前没有成交额，
 * 开盘头十几分钟量比也失真 —— 这一列在那个时段天然算不出来。
 * 以前算完只活在内存里，第二天早上必然一片空白，昨天筛出来的那 30 只白丢了。
 * 现在算出来就按交易日存一份（留最近 5 期），算不出来时拿最近一期顶上去。 */
const LS_B2 = 'alpha.b2store';
const B2_STORE_MAX = 5;
const B2S = { list: [], loaded: false };

function b2sLoad(){
  if(B2S.loaded) return;
  B2S.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_B2) || 'null');
    const arr = (o && Array.isArray(o.list)) ? o.list : [];
    B2S.list = arr.filter(p => p && p.date && Array.isArray(p.items) && p.items.length)
      .slice(-B2_STORE_MAX);
  }catch(e){ B2S.list = []; }
}

function b2sSave(date, arr){
  if(!date || !arr || !arr.length) return;
  b2sLoad();
  const items = arr.map(x=>({
    code: x.code,
    name: nameFix(x.code, x.name),
    chg: (x.chg === null || x.chg === undefined) ? null : +Number(x.chg).toFixed(2),
    amount: Number(x.amount) > 0 ? +Number(x.amount).toFixed(2) : null,
    ma5: (x.ma5 === null || x.ma5 === undefined) ? null : x.ma5,
    ma10: (x.ma10 === null || x.ma10 === undefined) ? null : x.ma10
  }));
  const sig = items.map(i => i.code + ':' + i.chg).join(',');
  const old = B2S.list.find(p => p.date === date);
  if(old && old.sig === sig) return;             /* 一模一样就别重写 */
  B2S.list = B2S.list.filter(p => p.date !== date);
  B2S.list.push({ date: date, at: Date.now(), sig: sig, items: items });
  B2S.list = B2S.list.slice(-B2_STORE_MAX);
  try{ lsSet(LS_B2, JSON.stringify({ v:1, list: B2S.list })); }catch(e){ /* 存不下不影响本页 */ }
}

/* 最近一期存档：取「不晚于 today」的最新一份。
 * 原来这里是「排除 today 这一期」，盘中用着没问题，一到周末就出事：
 * 周六打开时 histTradeDay() 已经退到周五，周五那份存档正好被排除掉，
 * 于是拿周四的顶上，界面一直挂着「上一交易日（11/05）」——
 * 明明 11-06 收盘就算过、也存进去了，就是不给看。 */
function b2sLastBefore(today){
  b2sLoad();
  const t = String(today || '');
  for(let i = B2S.list.length - 1; i >= 0; i--){
    const d = String(B2S.list[i].date || '');
    if(!t || d <= t) return B2S.list[i];
  }
  return null;
}

/* 存档 -> 渲染用的行对象（字段名跟实时行情对齐，tail 才能照常显示成交额） */
function b2sRows(rec){
  return (rec.items || []).map(x=>({
    code: x.code, name: nameFix(x.code, x.name),
    chg: x.chg, amount: x.amount, ma5: x.ma5, ma10: x.ma10,
    _saved: true
  }));
}

/* ---------------- 代码 → 名称 的本地字典 ----------------
 * 数据源有时候只给代码不给名称（扶摇快照就不带 name；盘前新浪 trade=0，
 * 整张表被当停牌股过滤掉，名字表也就建不起来），于是池子和历史里只剩 6 位数字。
 * 这里把每次拿到的 (代码, 名称) 累积到本地，渲染时统一兜底：
 *   名字为空、或者干脆就是代码本身 → 用字典补上。
 * 所以连昨天已经存坏的旧记录，今天打开也能把名字补回来，不用等下一次刷新。 */
const LS_NAMES = 'alpha.names';
let NAME_BOOK = null;

function nameBook(){
  if(NAME_BOOK) return NAME_BOOK;
  NAME_BOOK = {};
  try{
    const o = JSON.parse(localStorage.getItem(LS_NAMES) || 'null');
    if(o && typeof o === 'object' && !Array.isArray(o)) NAME_BOOK = o;
  }catch(e){}
  /* data.js 那份名称缓存（扶摇补字段用的）比本地字典更全，有就并进来 */
  try{
    const m = (window.AlphaData && AlphaData.names) ? AlphaData.names() : null;
    if(m) Object.keys(m).forEach(k=>{ if(m[k] && !NAME_BOOK[k]) NAME_BOOK[k] = m[k]; });
  }catch(e){}
  return NAME_BOOK;
}

/* 内置名称表（media/names.json，随包内嵌）。
 * 扶摇快照本身不带名称，靠新浪那份缓存补；而那份缓存只要超过 1000 条就当有效，
 * 拉到一半也存得下去，之后一直用残缺的表 —— 北交所（920/8 开头）整片没名字，
 * 界面上就是「920085 920085」。这份表是打包时从新浪全量生成的全市场对照，
 * 不依赖网络、也不受缓存残缺影响。 */
const LS_NAMES_V = 'alpha.names.v';      /* 记住这份表是哪天灌进去的，便于换新表 */
let NAMES_READY = false;

async function builtinNames(){
  if(NAMES_READY) return 0;
  NAMES_READY = true;
  try{
    const r = await fetch('media/names.json', { cache: 'force-cache' });
    if(!r.ok) return 0;
    const m = await r.json();
    const b = nameBook();
    let n = 0;
    Object.keys(m).forEach(k=>{
      const v = m[k];
      if(v && b[k] !== v){ b[k] = v; n++; }
    });
    return n;
  }catch(e){ return 0; }
}

/* 行情到手就记一笔，只收「名称不是代码」的那些 */
function nameBookFill(rows){
  const b = nameBook();
  let n = 0;
  (rows || []).forEach(s=>{
    const c = String((s && s.code) || '').replace(/\D/g, '').slice(-6);
    const nm = (s && s.name) ? String(s.name).trim() : '';
    if(!c || !nm || nm === c) return;
    if(b[c] !== nm){ b[c] = nm; n++; }
  });
  if(n) try{ lsSet(LS_NAMES, JSON.stringify(b)); }catch(e){ /* 存不下不影响本页 */ }
  /* 新名字进来就顺手把历史里的旧记录修一遍：昨天那期存的是代码，现在能补成中文了 */
  if(n){
    try{ if(histRepairNames()){ if(typeof VIEW !== 'undefined' && VIEW === 'history') renderHistory(); } }catch(e){}
  }
  return n;
}

/* 渲染统一走这里：有名字用名字，没名字查字典，再没有才退回代码 */
/* 板块名兜底（跟 data.js 的 cleanChip 同一套判断）：
 * 有的源给的是 GBK 字节被按 UTF-8 解出来的残串，界面上就是一串「◇◇◇」，
 * 分组 / 板块筛选 / 短线精灵的版块统计全被它带脏。入口拦一道，各处按「没有板块」显示。 */
function secFix(v){
  const s = String(v == null ? '' : v).trim();
  if(!s) return '';
  if(/[\uFFFD\uE000-\uF8FF\u00C0-\u00FF\u0000-\u001F]/.test(s)) return '';
  return s;
}

function nameFix(code, name){
  const c = String(code == null ? '' : code).replace(/\D/g, '').slice(-6);
  const nm = name == null ? '' : String(name).trim();
  if(nm && nm !== c) return nm;
  const b = nameBook();
  return (c && b[c]) || nm || c;
}

function poolMembers(){
  const out = { 1:[], 2:[], 3:[], 4:[], 5:[] };
  const kw = (state.kw || '').trim().toLowerCase();
  UNIVERSE.forEach(s=>{
    const v = s.ztLast;
    if(!(v >= 1 && v <= 4)) return;
    if(kw && !(s.code.includes(kw) || nameFix(s.code, s.name).toLowerCase().includes(kw))) return;
    out[v].push(s);
  });
  /* 池子内按当日涨幅从强到弱；没有涨幅（盘前）就按评分 */
  [1,2,3,4].forEach(k=>out[k].sort((a,b)=>{
    const ca = (a.chg === null || a.chg === undefined) ? -999 : a.chg;
    const cb = (b.chg === null || b.chg === undefined) ? -999 : b.chg;
    return cb - ca || (b.score||0) - (a.score||0);
  }));
  out[5] = b2Members(kw);
  return out;
}

/* 一列 = 一个策略：标题 + 命中数 + 均涨 + 股票流水 */
function poolColHtml(it, arr, emptyMsg, tailFn, note){
  const avg = arr.length
    ? arr.reduce((a,x)=>a + ((x.chg === null || x.chg === undefined) ? 0 : x.chg), 0) / arr.length
    : null;
  const rows = arr.length ? arr.map(x=>{
    const chg = (x.chg === null || x.chg === undefined) ? null : x.chg;
    return '<div class="prow' + (x.code === state.selected ? ' on' : '') + '" data-code="' + x.code + '">'
      + '<span class="nm"><b>' + esc(nameFix(x.code, x.name)) + '</b><em>' + x.code + '</em></span>'
      + '<span class="chg ' + (chg == null ? '' : clsOf(chg)) + '">' + (chg == null ? '—' : pct(chg)) + '</span>'
      + '<span class="n">' + tailFn(x) + '</span>'
      + '</div>';
  }).join('') : '<div class="pools-empty">' + emptyMsg + '</div>';
  const noteHtml = note ? '<div class="pool-note">' + esc(note) + '</div>' : '';
  return '<section class="pool">'
    + '<div class="pool-h">'
    + '<b>' + it.no + ' ' + it.n + '</b>'
    + '<em>' + arr.length + '</em>'
    + '<span>' + (avg == null ? '—' : '均涨 ' + pct(avg)) + '</span></div>'
    + '<div class="pool-list">' + noteHtml + rows + '</div>'
    + '</section>';
}

function renderPools(){
  const box = $('#pools');
  if(!box) return;
  const ztOk = !!(ZT_HIST && ZT_HIST.ok);
  const g = poolMembers();
  const ztTail = x => {
    const board = x.ztBoard >= 2 ? (x.ztBoard + '板') : null;
    return board || (x.turnover != null ? (x.turnover.toFixed(1) + '%') : '—');
  };
  const b2Tail = x => (Number(x.amount) > 0 ? Number(x.amount).toFixed(0) + '亿' : '—');
  const ztMsg = ZT_HIST_BUSY
    ? '正在回查最近 10 个交易日的涨停池…'
    : '要分池，得先拉一次涨停历史 —— 点右上角「刷新」或稍等一下';

  let html = ZTP_LIST.map(it=>{
    /* 涨停历史没回来时，前四列照旧摆出来给一句提示，别整块消失 */
    if(!ztOk) return poolColHtml(it, [], ztMsg, ztTail);
    return poolColHtml(it, g[it.d] || [], '这个池子今天没有票', ztTail);
  }).join('');

  /* ⑤ B+2 不依赖涨停历史，自己算、自己出，不受前四列影响。
   * 算不出来（盘前没成交额 / 均线还没铺完）就拿最近一期存档顶上 ——
   * 宁可显示「昨天收盘那份名单」，也不该只剩一句「正在补位」。 */
  let b2Arr = g[5] || [];
  let b2Note = '';
  let b2Empty = '正在按成交额往下补位，凑满 30 只…';
  if(!UNIVERSE.length) b2Empty = '还没有行情数据，先在上方选数据源加载';
  else if(B2.ready) b2Empty = '今天没有满足条件的票';
  if(!b2Arr.length){
    const rec = b2sLastBefore(histTradeDay());
    if(rec){
      b2Arr = b2sRows(rec);
      /* 周末不会重算，别让人对着「稍等一下或点刷新」白等 */
      const ph = sessionPhase();
      b2Note = '上一交易日（' + rec.date.slice(5).replace('-', '/') + '）收盘算出的名单，'
        + (ph === 'weekend'
            ? '周末休市不会重算，下个交易日开盘后自动更新。'
            : (state.preOpen
                ? '盘前没有成交额、量比也不准，开盘后自动重算。'
                : '今天还没重算出来，稍等一下或点刷新。'));
    }
  }
  /* 实时那份算出来了就顺手存一份，明天早上才有得看 */
  if(B2.ready && (g[5] || []).length) b2sSave(histTradeDay(), g[5]);
  html += poolColHtml(B2_ITEM, b2Arr, b2Empty, b2Tail, b2Note);

  box.innerHTML = html;
  poolNavUpdate();          /* 列数 / 宽度变了，翻页条跟着更新 */
  if(typeof mobPoolChips === 'function') mobPoolChips();
}

/* ================= 策略历史 ================= */
const LS_HIST = 'alpha.history';
const HIST_MAX = KEEP_DAYS;       /* 只留最近 10 个交易日 */
const HIST_KEYS = [1, 2, 3, 4, 5];   /* 1-4 按涨停间隔分池，5 是 B+2 */

const HIST = {
  list: [],        /* 按日期升序：[{ date, pools:{1:[],2:[],3:[],4:[]}, miss, at }] */
  cur: 0,          /* 当前查看的期（list 里的下标） */
  picked: false,   /* 有没有替用户挑过默认期 */
  loaded: false,
  busy: false,
  sig: '',         /* 上一张快照的指纹：一样就不再重写 localStorage */
  tried: new Set() /* 这次打开已经拿日 K 核对过的「期|代码」，避免反复请求 */
};

function histLoad(){
  if(HIST.loaded) return;
  HIST.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_HIST) || 'null');
    const arr = (o && Array.isArray(o.list)) ? o.list : [];
    HIST.list = arr.filter(p=>p && p.date && p.pools).map(p=>({
      date: p.date,
      pools: { 1:p.pools[1]||[], 2:p.pools[2]||[], 3:p.pools[3]||[], 4:p.pools[4]||[], 5:p.pools[5]||[] },
      miss: p.miss || 0,
      at: p.at || 0
    })).sort((a,b)=> a.date < b.date ? -1 : (a.date > b.date ? 1 : 0)).slice(-HIST_MAX);
  }catch(e){ HIST.list = []; }
}

function histSave(){
  try{
    lsSet(LS_HIST, JSON.stringify({ v:1, list: HIST.list.slice(-HIST_MAX) }));
  }catch(e){ /* 存不下就算了，本页还能看 */ }
}

/* 老记录里 name 存的是代码（那天数据源没给名称），现在有字典了就补回来。
 * 补完落盘，以后打开都是名字，不用每次再算。 */
function histRepairNames(){
  histLoad();
  const b = nameBook();
  if(!Object.keys(b).length) return 0;
  let n = 0;
  HIST.list.forEach(p=>{
    HIST_KEYS.forEach(k=>{
      (p.pools[k] || []).forEach(x=>{
        const nm = x.name == null ? '' : String(x.name).trim();
        if(nm && nm !== x.code) return;
        const got = b[x.code];
        if(got){ x.name = got; n++; }
      });
    });
  });
  if(n) histSave();
  return n;
}

/* 取某一期的池子快照。玄学那边要靠它把过去的期数重算出来 */
function histPeriodOf(date){
  if(!date) return null;
  histLoad();
  return HIST.list.filter(p => p.date === date)[0] || null;
}

/* 这一期五个池子总共记了多少只 —— 用来判断「这一期能不能重算」 */
function histPeriodSize(p){
  if(!p) return 0;
  return HIST_KEYS.reduce((a, k) => a + ((p.pools[k] || []).length), 0);
}

/* 这一期对应哪个交易日 */
function histTradeDay(){
  if(ZT_HIST && ZT_HIST.ok && ZT_HIST.dates && ZT_HIST.dates.length){
    const d = String(ZT_HIST.dates[0]).replace(/\D/g,'');
    if(d.length === 8) return d.slice(0,4) + '-' + d.slice(4,6) + '-' + d.slice(6,8);
  }
  /* 09:15 之前（含周末）盘面还没成交，手里只有上一交易日的收盘价，
   * 这一期就该记在那一天。记成今天的话，今天一开盘就把昨天那期顶掉了。 */
  if(state.preOpen || sessionPhase() === 'pre' || sessionPhase() === 'weekend') return prevTradeDayStr();
  return state.tradeDate || todayStr();
}

/* 上一交易日（YYYY-MM-DD）。节假日推不准，只用来给盘前那期定日期 */
/* 「最近的交易日」—— 含今天（今天是工作日就是今天）。
 * 周末 / 节假日没有行情，顶栏不能直接把今天当交易日写上去，
 * 否则周日显示「交易日 2026-11-08」，看着像数据是今天的但没更新。
 * 这里只跳周末：节假日靠行情自带的 preOpen / 盘前提示兜底，
 * 不去猜一个不准的日历。 */
function latestTradeDayStr(){
  const d = new Date();
  while(d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

function prevTradeDayStr(){
  const d = new Date();
  do { d.setDate(d.getDate() - 1); } while (d.getDay() === 0 || d.getDay() === 6);
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

/* 拍一张快照。返回 true 表示真的写入了（内容变了） */
function histSnapshot(){
  histLoad();
  if(!(ZT_HIST && ZT_HIST.ok)) return false;      /* 没有涨停历史就没有池子，别存空壳 */
  const date = histTradeDay();
  const g = poolMembers();
  const old = HIST.list.find(p=>p.date === date);
  /* B+2 要等日 K 铺完才算得出来。没算出来就别拿一份空的把它覆盖掉 */
  const keys = B2.ready ? HIST_KEYS : HIST_KEYS.filter(k=>k !== 5);
  const total = keys.reduce((a,k)=>a + (g[k]||[]).length, 0);
  if(!total) return false;

  const pools = {};
  keys.forEach(k=>{
    pools[k] = (g[k]||[]).map(x=>({
      code: x.code,
      name: nameFix(x.code, x.name),
      chg: (x.chg === null || x.chg === undefined) ? null : +Number(x.chg).toFixed(2),
      nex: null,       /* 次日涨幅，% */
      nd: null         /* 次日是哪一天 */
    }));
  });
  if(!B2.ready && old && old.pools && old.pools[5]) pools[5] = old.pools[5];

  const sig = date + '|' + keys.map(k=>(pools[k]||[]).map(x=>x.code+':'+x.chg).join(',')).join('|');
  if(sig === HIST.sig) return false;

  /* 收盘定稿不许被半截快照盖掉：盘前 / 盘中打开时，涨幅整列还是 0 或半截价，
   * 盖上去等于把这一天的真值毁掉。
   * 另外，盘前 / 竞价那批报价描述的是「上一交易日」，拿它去写上一交易日那一期
   * 就是一堆 0.00% —— 这种期干脆不写，交给回补按当日数据算。 */
  const ph = sessionPhase();
  if((ph === 'pre' || ph === 'auction') && date !== todayStr()) return false;
  if(old && bfFullDay(old) && bfPartialNow()) return false;

  /* 回补期是「事后用日K算出来的完整一期」：盘前 / 集合竞价那会儿实时快照只有昨收，
   * 涨跌幅整列是空 —— 拿它盖上去等于把刚补好的数据毁掉。所以只让更完整的那份过。 */
  if(old && old.bf){
    const nChg = ps => Object.keys(ps || {}).reduce((a,k)=>
      a + (ps[k] || []).filter(x=>x.chg !== null && x.chg !== undefined).length, 0);
    if(nChg(pools) < nChg(old.pools)) return false;
  }

  /* 同一天重拍：把已经算好的次日结果带过来，别因为重算就丢掉 */
  if(old){
    keys.forEach(k=>{
      const map = {};
      (old.pools[k]||[]).forEach(x=>{ map[x.code] = x; });
      (pools[k]||[]).forEach(x=>{
        const o = map[x.code];
        if(o){ x.nex = (o.nex === undefined ? null : o.nex); x.nd = o.nd || null; }
      });
    });
  }
  /* partial：这张快照是不是收盘前拍的（半截）。收盘后拍的才算这一天的定稿，
   * 以后回补时就有依据判断「这期要不要重算」。 */
  const rec = { date, pools, miss: (old && old.miss) || 0, at: Date.now(), partial: bfPartialNow() ? 1 : 0 };
  if(old) HIST.list[HIST.list.indexOf(old)] = rec;
  else HIST.list.push(rec);

  HIST.list.sort((a,b)=> a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
  if(HIST.list.length > HIST_MAX) HIST.list = HIST.list.slice(-HIST_MAX);
  HIST.sig = sig;
  histSave();
  return true;
}

/* 在日 K 里找「这一期那天」那根，用下一根算涨幅。
 * 每根是 [日期,开,收,高,低,量,(额,振幅,涨跌幅…)]：东财带涨跌幅，腾讯/新浪兜底只有 6 位，
 * 所以优先用下一根自带的涨跌幅，没有就按收盘价比。 */
function histNextBar(bars, date){
  if(!Array.isArray(bars) || bars.length < 2) return null;
  let i = -1;
  for(let k = bars.length - 1; k >= 0; k--){
    if(String(bars[k][0]).slice(0,10) === date){ i = k; break; }
  }
  if(i < 0 || i + 1 >= bars.length) return null;
  const cur = bars[i], nx = bars[i+1];
  const c0 = Number(cur[2]), c1 = Number(nx[2]);
  let nex = null;
  const raw = nx[8];
  if(raw !== null && raw !== undefined && raw !== '' && isFinite(Number(raw))) nex = Number(raw);
  else if(c0 > 0 && c1 > 0) nex = (c1 / c0 - 1) * 100;
  if(nex === null || !isFinite(nex)) return null;
  return { nex: +nex.toFixed(2), nd: String(nx[0]).slice(0,10) };
}

/* 一组票的汇总：当日均涨 / 次日均涨 / 次日上涨家数 */
function histAgg(arr){
  const o = { n:0, chgN:0, chgSum:0, nexN:0, nexSum:0, win:0 };
  (arr||[]).forEach(x=>{
    o.n++;
    if(x.chg !== null && x.chg !== undefined){ o.chgN++; o.chgSum += Number(x.chg); }
    if(x.nex !== null && x.nex !== undefined){ o.nexN++; o.nexSum += Number(x.nex); if(x.nex > 0) o.win++; }
  });
  return o;
}

function histAllOf(p){
  const a = [];
  HIST_KEYS.forEach(k=>(p.pools[k]||[]).forEach(x=>a.push(x)));
  return a;
}

/* 这一期有没有「该算但还没算」的次日表现。 */
function histPending(p){
  let n = 0;
  HIST_KEYS.forEach(k=>(p.pools[k]||[]).forEach(x=>{
    if((x.nex === null || x.nex === undefined) && !HIST.tried.has(p.date + '|' + x.code)) n++;
  }));
  return n;
}

/* 用日 K 结算次日表现。force=true 时连已经算过的也重算（右上角那个刷新按钮） */
async function histSettle(force){
  histLoad();
  if(HIST.busy) return;
  if(!(window.AlphaData && AlphaData.kline)) return;
  if(!HIST.list.length) return;

  const targets = HIST.list.filter(p => force ? true : histPending(p) > 0);
  if(!targets.length){
    if(force) toast('这一期的次日表现已经是最新的了');
    return;
  }

  HIST.busy = true;
  const note = $('#histNote');
  if(note) note.innerHTML = '正在用日 K 核对次日表现…';
  let got = 0, failed = false;

  /* 一期一次请求，新的先算：网络断了也只影响后面几期，前面的照常显示 */
  for(let i = targets.length - 1; i >= 0; i--){
    const p = targets[i];
    const need = [];
    HIST_KEYS.forEach(k=>(p.pools[k]||[]).forEach(x=>{
      if(force || x.nex === null || x.nex === undefined) need.push(x.code);
    }));
    const uniq = Array.from(new Set(need));
    if(!uniq.length) continue;

    let kl = null;
    try{ kl = await AlphaData.kline(uniq, 90) || {}; }
    catch(e){ failed = true; break; }

    HIST_KEYS.forEach(k=>(p.pools[k]||[]).forEach(x=>{
      HIST.tried.add(p.date + '|' + x.code);
      const r = histNextBar(kl[x.code], p.date);
      if(r){ x.nex = r.nex; x.nd = r.nd; got++; }
      else if(force){ x.nex = null; x.nd = null; }
    }));
  }

  HIST.busy = false;
  if(got) histSave();
  if(VIEW === 'history') renderHistory();
  if(failed) toast('日 K 没取到，次日表现先空着');
}

/* 手机上每张卡先露几只。六个是照着 iPhone 一屏能扫完、又不至于只剩一只定的：
 * 卡片头部 + 统计行 + 表头之后，六行正好把一张卡填成一个方块。 */
const HP_FOLD = 6;

function renderHistory(){
  histLoad();
  const seg = $('#histSeg'), pools = $('#histPools'), note = $('#histNote');
  if(!seg || !pools) return;
  histRepairNames();          /* 老记录只有代码的，趁现在有名称字典补上 */

  if(!HIST.list.length){
    seg.innerHTML = '';
    if(note) note.innerHTML = '';
    renderHistXy('');
    pools.innerHTML = '<div class="hist-empty"><b>还没有历史</b>'
      + '回到「选股」页，五个池子选出票之后会自动记下第一期；<br>'
      + '到下一个交易日再打开这里，每只票右边就会多出一列「次日」表现。<br>'
      + '<span style="opacity:.72">只留最近 ' + HIST_MAX + ' 个交易日 · 存在本机 · 不上传</span></div>';
    return;
  }

  /* 第一次进来替用户挑一期：优先「最近一期已经有次日数据」的那期 ——
   * 用户点开历史想看的就是「昨天选的票今天怎么样」，而不是今天这期全是「明天」。 */
  if(!HIST.picked){
    HIST.picked = true;
    let best = HIST.list.length - 1;
    for(let i = HIST.list.length - 1; i >= 0; i--){
      if(histAgg(histAllOf(HIST.list[i])).nexN > 0){ best = i; break; }
    }
    HIST.cur = best;
  }
  if(HIST.cur < 0 || HIST.cur >= HIST.list.length) HIST.cur = HIST.list.length - 1;
  const last = histTradeDay();

  /* 日期条：新的排左边 */
  const idx = HIST.list.map((p,i)=>i).reverse();
  seg.innerHTML = idx.map(i=>{
    const p = HIST.list[i];
    const a = histAgg(histAllOf(p));
    const done = a.nexN > 0;
    /* 回补期标一个「补」：不是那天实时拍下来的，是事后按涨停池 + 日K 回算的 */
    const sub = (p.bf ? '补 · ' : '') + (done ? ('次日 ' + pct(a.nexSum / a.nexN)) : '待结算');
    const tip = p.date + (p.bf
      ? (p.live ? '（那天只开到一半，这一期已按当日涨停池 + 日K 重算成整天数据）'
                : '（回补期：那天没开软件，按当日涨停池 + 日K 事后回算）')
      : '');
    return '<button data-i="' + i + '" class="' + (i === HIST.cur ? 'on ' : '') + (done ? 'done' : 'wait')
      + '" title="' + esc(tip) + '">'
      + '<b>' + p.date.slice(5) + '</b><em>' + sub + '</em></button>';
  }).join('');

  const p = HIST.list[HIST.cur];
  const all = histAgg(histAllOf(p));
  const overall = all.nexN ? (all.nexSum / all.nexN) : null;
  if(note){
    note.innerHTML = '共 <b>' + HIST.list.length + '</b>/' + HIST_MAX + ' 个交易日 · '
      + '本期 <b>' + p.date + '</b>' + (p.bf ? ' <b title="那天没开软件（或只开到一半），这一期是按当日涨停池 + 日K 事后回算的；①~④ 与实时一致，⑤ 近似">回补</b>' : '') + ' · 次日均涨 '
      + '<b class="' + (overall == null ? '' : clsOf(overall)) + '">'
      + (overall == null ? '待结算' : pct(overall)) + '</b>'
      + (all.nexN ? '（' + all.win + '/' + all.nexN + ' 上涨）' : '')
      + ' · 按日 K 收盘价算';
  }

  /* 玄学入口跟着当前这一期走。两边的日期口径是同一个（都是「那天你在看盘」），
   * 所以直接拿 p.date 去玄学存档里找，不用换算。 */
  renderHistXy(p.date);

  pools.innerHTML = ZTP_LIST.concat([B2_ITEM]).map(it=>{
    const arr = p.pools[it.d] || [];
    const s = histAgg(arr);
    const chgAvg = s.chgN ? s.chgSum / s.chgN : null;
    const nexAvg = s.nexN ? s.nexSum / s.nexN : null;
    const isLast = p.date >= last;
    /* 回补期的 ⑤ 是近似的：候选只在涨停池并集里，跟当天实时的全市场排名不是一回事。
     * 表头标出来，别让人拿它当「那天就是这 30 只」。 */
    const approx = !!(p.bf && p.b2approx && it.d === 5);

    const rows = arr.length ? arr.map(x=>{
      const today = (x.chg === null || x.chg === undefined)
        ? '<span class="v na">—</span>'
        : '<span class="v ' + clsOf(x.chg) + '">' + pct(x.chg) + '</span>';
      let nx;
      if(x.nex !== null && x.nex !== undefined) nx = '<span class="v ' + clsOf(x.nex) + '">' + pct(x.nex) + '</span>';
      else nx = '<span class="v wait">' + (isLast ? '明天' : '待结算') + '</span>';
      return '<div class="hp-r" data-code="' + x.code + '" title="' + esc(nameFix(x.code, x.name)) + ' ' + x.code
        + (x.nd ? '｜' + x.nd + ' 收盘' : '') + '">'
        + '<span class="nm"><b>' + esc(nameFix(x.code, x.name)) + '</b><em>' + x.code + '</em></span>'
        + today + nx + '</div>';
    }).join('') : '<div class="hp-empty">这一期这个池子是空的</div>';

    /* 一个池子九十多只，五张卡全展开就是四百多行 —— 手机上谁也滑不到底。
     * 所以窄屏只露前 6 只，其余折起来，点一下展开。桌面端不显示这颗按钮
     * （CSS 里 .hp-more 默认 display:none，只在 media 内打开）。 */
    const more = arr.length > HP_FOLD
      ? '<button class="hp-more" type="button" data-n="' + arr.length + '">展开全部 ' + arr.length + ' 只</button>'
      : '';

    return '<section class="hp">'
      /* 表头只留「① A+B / 110 只」，口径不写进 title —— 那是选股逻辑，别摆在外面。
       * 回补期那句「⑤ 是近似的」跟策略无关，留着，免得把近似名单当成真值。 */
      + '<div class="hp-h"' + (approx
        ? ' title="回补期：⑤ 的候选只在涨停池并集里（全市场当日成交额排名事后拿不到），这份名单是近似的"'
        : '') + '>'
      +   '<b>' + it.no + ' ' + it.n + '</b><em>' + arr.length + ' 只' + (approx ? ' · 近似' : '') + '</em>'
      + '</div>'
      + '<div class="hp-sub">'
      +   '<span>今日 <i class="' + (chgAvg == null ? '' : clsOf(chgAvg)) + '">'
      +     (chgAvg == null ? '—' : pct(chgAvg)) + '</i></span>'
      +   '<span>次日 <i class="' + (nexAvg == null ? 'wait' : clsOf(nexAvg)) + '">'
      +     (nexAvg == null ? (isLast ? '—' : '待结算') : pct(nexAvg)) + '</i></span>'
      +   '<span><i class="' + (s.nexN ? '' : 'wait') + '">'
      +     (s.nexN ? ('上涨 ' + s.win + '/' + s.nexN) : '—') + '</i></span>'
      + '</div>'
      + '<div class="hp-list">'
      +   '<div class="hp-th"><span>股票</span><span>今日</span><span>次日</span></div>'
      +   rows + more
      + '</div>'
      + '</section>';
  }).join('');

  /* 进到这一页才发现断档也能补：后台补完自己重画，不用守在这里等 */
  try{ bfMaybe(false).catch(()=>{}); }catch(e){}
}

/* ================= 没看盘的日子：打开时自动补回来 =================
 * 五个池子原本只有「那天开着软件」才拍得下来。人不可能天天看盘 ——
 * 出去三天回来，中间那几期就是空的：历史页断档、玄学翻不回去、数一也没得算。
 *
 * 但这些其实都能事后重建，不需要"当时在场"：
 *   · 涨停池接口支持按日期回查（date=YYYYMMDD），"距最近涨停几天"能原样还原
 *     → ① ~ ④ 的成员、连板数、那天的涨停家数
 *   · 日 K 里有每天的收盘价和成交量 → 当日涨幅、量比（当日量 ÷ 前 5 日均量）、
 *     5/10 日均线；⑤ B+2 的三个条件全都能算
 * 所以缺的那几天，用历史数据重算一遍就行 —— 数据一次都不会丢。
 *
 * 和实时口径的差别（页面上会标「回补」）：
 *   ① ~ ④ 用的是涨停池自带的当日涨跌幅，成员和涨幅与实时那一期逐只一致
 *          （不再依赖日K，停牌 / 拉不到K线的票也不会被漏掉）；
 *   ⑤ 要「全市场当日成交额排名」，事后拿不到 —— 只能在涨停池并集里按成交额补位，
 *      比当时那份名单窄。所以只在没有实时记录时才用它，而且表头标「近似」。
 * 已经实时拍完整一天的期数绝不覆盖：那才是真值。
 * 只有「盘中拍的半截」（收盘前拍的，池子还在变、涨幅也不是收盘价）才允许被整天数据替换。
 */
const BF_MAX = 10;           /* 一次最多补 10 个交易日（和涨停历史窗口一样长） */
const BFILL = { busy:false, checkedAt:0, done:false };

/* 收盘定稿的时刻：15:05（盘后接口那边数据落定的时间，早一点还在跳动） */
const BF_CLOSE_MIN = 15 * 60 + 5;
function bfMinuteNow(){ const d = new Date(); return d.getHours() * 60 + d.getMinutes(); }
/* 现在拍的快照算不算「定稿」：15:05 之前拍的都只是半截 */
function bfPartialNow(){ return bfMinuteNow() < BF_CLOSE_MIN; }
/* 今天的盘走完了没（周末由 dates 自己排除，节假日接口会原样返回上一交易日） */
function bfTodayDone(){ return !bfPartialNow(); }
/* 这一期算不算「一整天」的数据：
 *   bf=1        → 事后按当日涨停池回算的，整天
 *   partial=0/1 → 拍的时候是不是收盘后
 *   老记录没有 partial 字段 → 用拍摄时间倒推（15:05 之后拍的才算定稿） */
function bfFullDay(p){
  if(!p) return false;
  if(p.bf) return true;
  if(p.partial !== undefined) return !p.partial;
  const at = Number(p.at) || 0;
  if(!at) return true;
  const d = new Date(at);
  return (d.getHours() * 60 + d.getMinutes()) >= BF_CLOSE_MIN;
}

/* 'YYYYMMDD' / Date / 'YYYY-MM-DD' 都归一成 2026-11-03 */
function bfDs(v){
  if(v instanceof Date){
    return v.getFullYear() + '-' + String(v.getMonth()+1).padStart(2,'0') + '-' + String(v.getDate()).padStart(2,'0');
  }
  const s = String(v == null ? '' : v).replace(/\D/g, '');
  return s.length === 8 ? s.slice(0,4) + '-' + s.slice(4,6) + '-' + s.slice(6,8) : '';
}
function bfNum(v){ return String(v == null ? '' : v).replace(/\D/g, ''); }

/* 日K 里找某一天那根，返回下标；找不到 -1 */
function bfBarIdx(bars, date){
  if(!Array.isArray(bars)) return -1;
  const k = bfNum(date);
  for(let i = bars.length - 1; i >= 0; i--){
    if(bfNum(bars[i] && bars[i][0]) === k) return i;
  }
  return -1;
}

/* 第 i 根相对前一根的涨跌幅。复权价除权那天会失真，所以夹一道范围：
 * 真涨跌幅最大也就北交所 30%，超过 ±45% 的一律当成算不出，不编。 */
function bfChgAt(bars, i){
  if(!Array.isArray(bars) || i <= 0 || i >= bars.length) return null;
  const c0 = Number(bars[i-1][2]), c1 = Number(bars[i][2]);
  if(!(c0 > 0 && c1 > 0)) return null;
  const v = (c1 / c0 - 1) * 100;
  if(!isFinite(v) || v > 45 || v < -45) return null;
  return +v.toFixed(2);
}

/* ⑤ B+2 的算法：放量涨 3% 且站上 5/10 日线，按成交额从高到低补位凑 30 只。
 * codes 传什么就扫什么 —— 实时那一列扫的是全市场（UNIVERSE），
 * 回补也得这样才算同一个口径；只在涨停池里扫会挑出一批小票，对不上。
 * getBars(code) 而不是直接给一张表：候选的日K可能一半在全市场缓存里、一半是现拉的。 */
function bfB2Pick(date, getBars, codes, info){
  const out = [];
  codes.forEach(c=>{
    const bs = getBars(c);
    const i = bfBarIdx(bs, date);
    if(i < 9) return;
    const chg = bfChgAt(bs, i);
    if(!(chg > 3)) return;
    const px = Number(bs[i][2]), vol = Number(bs[i][5]);
    if(!(px > 0) || !(vol > 0)) return;
    const prev = bs.slice(i - 5, i).map(b=>Number(b[5]));
    if(prev.length < 5 || prev.some(v=>!(v > 0))) return;
    const v5 = prev.reduce((a,b)=>a+b,0) / 5;
    if(!(vol / v5 > 1)) return;                        /* 量比 > 1 */
    const cl = bs.slice(i - 9, i + 1).map(b=>Number(b[2]));
    if(cl.length < 10 || cl.some(v=>!(v > 0))) return;
    const ma5 = cl.slice(-5).reduce((a,b)=>a+b,0) / 5;
    const ma10 = cl.reduce((a,b)=>a+b,0) / 10;
    if(!(px > ma5 && px > ma10)) return;               /* 站上 5 / 10 日线 */
    const e = { code:c, name:nameFix(c, (info && info[c] && info[c].name) || ''), chg:chg, nex:null, nd:null };
    const nx = bfChgAt(bs, i + 1);
    if(nx !== null){ e.nex = nx; e.nd = bfDs(bs[i+1][0]); }
    e.amount = +(vol * px * 100 / 1e8).toFixed(2);
    out.push(e);
  });
  out.sort((a,b)=>b.amount - a.amount);
  return out.slice(0, B2_SIZE).map(e=>({ code:e.code, name:e.name, chg:e.chg, nex:e.nex, nd:e.nd }));
}

/* 全市场日K：回补 ⑤ 要用到每一只当天的成交额排名，只拉一次、整个会话复用。
 * 本地服务把日K缓存在磁盘上，实测 400 只一批约 3 秒，全市场 40 秒上下。 */
let BFALL = null, BFALL_BUSY = null;
async function bfAllBars(onProg){
  if(BFALL) return BFALL;
  if(BFALL_BUSY) return await BFALL_BUSY;
  const job = (async () => {
    const codes = [];
    (typeof UNIVERSE !== 'undefined' ? UNIVERSE : []).forEach(s=>{
      const c = String((s && s.code) || '').replace(/\D/g,'').slice(-6);
      if(/^\d{6}$/.test(c)) codes.push(c);
    });
    /* 全市场还没加载完（启动早期 UNIVERSE 是空的）—— 直接说没拿到，
     * 别把空表当结果缓存，否则这一整个会话的 ⑤ 都是空的。 */
    if(codes.length < 100) return null;
    const map = {};
    for(let i = 0; i < codes.length; i += 200){
      const part = codes.slice(i, i + 200);
      let pack = null;
      try{ pack = await AlphaData.kline(part, 60); }catch(e){ pack = null; }
      if(pack) Object.keys(pack).forEach(c=>{
        const b = pack[c];
        if(Array.isArray(b) && b.length >= 12) map[c] = b;
      });
      if(onProg) onProg(Math.min(1, (i + 200) / Math.max(1, codes.length)));
    }
    /* 一只都没拿到就从缓存里退出来，下次重试 */
    if(Object.keys(map).length < 100) return null;
    BFALL = map;
    return map;
  })();
  BFALL_BUSY = job;
  try{
    return (await job) || {};
  }finally{
    if(BFALL_BUSY === job) BFALL_BUSY = null;
  }
}

/* 候选票（涨停池并集）的日K：优先用实时 ⑤ 已经拉过的 B2.bars，缺的再补 */
async function bfBarsFor(codes){
  const out = {};
  const need = [];
  codes.forEach(c=>{
    const b = B2.bars[c];
    if(Array.isArray(b) && b.length >= 12) out[c] = b;
    else need.push(c);
  });
  for(let i = 0; i < need.length; i += 60){
    const part = need.slice(i, i + 60);
    let pack = null;
    try{ pack = await AlphaData.kline(part, 60); }catch(e){ pack = null; }
    if(pack) Object.keys(pack).forEach(c=>{
      if(Array.isArray(pack[c]) && pack[c].length) out[c] = pack[c];
    });
  }
  return out;
}

/* 该补哪几天：从「最新一期」往后到今天之前的交易日，外加中间断开的那些。
 * manual=true（点了「补齐空缺」）就把 10 个交易日里所有缺的都算上 —— 手动点就是想把洞填干净 */
function bfGapDates(dates, manual){
  histLoad();
  const today = todayStr();
  const done = bfTodayDone();
  /* 「今天」也算过去 —— 前提是收盘了。盘中的日K还是半截，回算了也是错的，
   * 那时候交给实时快照；收盘后再打开，今天这一天同样按日K + 涨停池回算，
   * 不用等第二天。 */
  const all = (dates || []).map(bfDs).filter(Boolean).sort();
  const past = all.filter(d => d < today || (d === today && done));
  if(!past.length) return [];

  const rec = {};
  HIST.list.forEach(p=>{ rec[p.date] = p; });
  /* 这一天还欠什么：没有 / 只有盘中半截 / ①~④ 有了但 ⑤ 空着（且没试过补） */
  const need = d => {
    const p = rec[d];
    if(!p) return true;
    if(!bfFullDay(p)) return true;
    if(!(p.pools[5] || []).length && !p.b2try) return true;
    return false;
  };

  if(manual) return past.filter(need).slice(-BF_MAX);
  if(!HIST.list.length){
    /* 一次都没用过：垫最近 3 个交易日，别一上来拉 10 天的量 */
    return past.slice(-3);
  }
  const first = HIST.list[0].date;
  const latest = HIST.list[HIST.list.length - 1].date;
  /* 用 >= ：最新那一期本身也可能是「盘中半截」，收盘后再打开要能就地修好 */
  const gap = past.filter(d => d >= latest);                    /* 最新一期之后，到今天 */
  const hole = past.filter(d => d > first && d < latest);       /* 中间断开的 */
  return Array.from(new Set(gap.concat(hole))).filter(need).sort().slice(-BF_MAX);
}

/* 单独一天的涨停池，按日期缓存。
 * 为什么要自己再取一遍、而不是直接用 ztHist 的 hits：
 * ztHist 一次并发打 8 个日期，接口偶尔会把某天截成半页（47 只只回 39 只），
 * 那一天就会凭空少几只，「距最近涨停几天」跟着错位 —— 后面几期的池子全歪。
 * 这里逐日顺序取，同一天最多 4 次，两次一致才认；**只有确认完整的那一版才进缓存**，
 * 半截的结果一律不缓存 —— 否则一次抖动会把后面所有期一起带歪。 */
const BFP_CACHE = new Map();
function bfPoolSig(rows){ return (rows || []).map(r=>r.code).sort().join(','); }
async function bfPoolOne(dnum){
  if(BFP_CACHE.has(dnum)) return BFP_CACHE.get(dnum);
  const got = [];
  let best = null;                       /* 兜底：重试完还不完整时，用最大的那一版 */
  for(let t = 0; t < 4 && got.length < 2; t++){
    try{
      const p = await AlphaData.ztPool('zt', dnum);
      if(p && p.rows && p.rows.length){
        const total = Number(p.total) || 0;
        const raw = Number(p.raw != null ? p.raw : p.rows.length);
        /* total 超过一页（300）时没法用条数判断，直接就当完整 */
        const complete = !(total > 0 && total <= 300 && raw < total);
        if(!best || p.rows.length > best.rows.length) best = p.rows;
        if(!complete) continue;          /* 半截：再取一次，别拿它顶数 */
        got.push(p.rows);
        /* 连着两次一模一样就可以收手了 */
        if(got.length >= 2 && bfPoolSig(got[got.length-1]) === bfPoolSig(got[got.length-2])){
          BFP_CACHE.set(dnum, got[got.length-1]);
          return got[got.length-1];
        }
      }
    }catch(e){ /* 重试 */ }
  }
  /* 取到完整但两次不一致：条数多的那版更可能是没被截断的，认它并缓存 */
  if(got.length){
    const pick = got.length > 1 && got[1].length > got[0].length ? got[1] : got[0];
    BFP_CACHE.set(dnum, pick);
    return pick;
  }
  /* 始终不完整：返回拿到的最全那一版，但**不缓存** —— 下一期重算时再试一次 */
  return best || [];
}

/* 重建一期。返回 { date, pools, ... }；不是交易日 / 拿不到涨停池 → null */
async function bfBuildOne(date){
  const h = await AlphaData.ztHist(5, bfNum(date));
  if(!h || !h.ok || !h.dates || !h.dates.length) return null;
  /* 那天不是交易日时，接口会把上一个交易日原样再给一遍 —— 认出来，别造一个假期 */
  if(bfDs(h.dates[0]) !== date) return null;

  /* 5 个交易日的池子逐日拿全，按「最早出现的那一天」定池号 */
  const days = h.dates.slice(0, 5).map(bfDs);
  const byDay = [];
  const info = {};
  for(let i = 0; i < days.length; i++){
    const rows = await bfPoolOne(bfNum(days[i]));
    const m = new Map();
    rows.forEach(r=>{
      m.set(r.code, r);
      if(!info[r.code]) info[r.code] = r;      /* 取最近那次的名称 */
    });
    byDay.push(m);
  }

  /* 候选 = 5 天池子的并集 + ztHist 的 hits + 全市场日K里这几天涨停过的。
   * 池子只用来「找人」，不用来定「哪一天涨停」—— 接口事后会修订历史池
   * （退市整理、长期停牌的票会被剔掉，实测 600592 在 10-29 涨停、现在池子里没有了），
   * 拿池子位置当池号会整体错位一天。 */
  function limPct(c){
    const n = String((info[c] && info[c].name) || nameBook()[c] || '');
    if(/ST/i.test(n)) return 4.8;
    if(/^(300|301|688|689)/.test(c)) return 19.8;
    if(/^(83|87|88|43|92)/.test(c)) return 29.8;
    return 9.8;
  }
  const cand = [], seen = new Set();
  const push = c => { if(!seen.has(c)){ seen.add(c); cand.push(c); } };
  byDay.forEach(m=>{
    m.forEach((r, c)=>{
      if(!info[c]) info[c] = r;
      /* 退市整理期（名字带「退」）不在实时全市场快照里，当初也不会进池子 */
      if(/退\s*$/.test(String(r.name || '').trim())) return;
      push(c);
    });
  });
  const hits = h.hits || {};
  Object.keys(hits).forEach(c=>{
    if(!info[c] && h.info && h.info[c]) info[c] = h.info[c];
    if(/退\s*$/.test(String((info[c] && info[c].name) || '').trim())) return;
    push(c);
  });
  /* 全市场日K在手上时也不拿它扩候选：实测会把「事后看着像涨停」的票多算进来
   * （11-03 的 ① 从 110 涨到 123），反而和当时那一屏对不上。
   * 候选只认涨停池，日K 只用来定「哪一天涨停」和算涨幅。 */
  if(!cand.length) return null;

  /* 候选自己的日K优先（这批就是按它算的，稳），全市场那份只补空缺 */
  const bars = await bfBarsFor(cand);
  const B = c => bars[c] || (BFALL && BFALL[c]);

  /* 归池：以日 K 为准 —— 涨停是价格事实，池子只是候选来源。
   * 从当天往回找最近一个「涨幅打到涨停」的交易日：0 = 今天还封着（不进池），
   * 1 = 昨天涨停… 找不到（除权、数据缺口）就退回池子/hits 的位置。 */
  function poolIdx(c){
    for(let i = 0; i < byDay.length; i++) if(byDay[i].has(c)) return i;
    const hh = hits[c];
    return hh ? Math.min.apply(null, hh) : -1;
  }
  const bucketOf = {};
  cand.forEach(c=>{
    const bs = B(c);
    if(bs && bs.length){
      const th = limPct(c);
      for(let k = 0; k < days.length; k++){
        const i = bfBarIdx(bs, bfNum(days[k]));
        if(i < 1) continue;
        const v = bfChgAt(bs, i);
        if(v === null) continue;
        if(v >= th){
          if(k >= 1 && k <= 4) bucketOf[c] = k;
          return;                     /* 找到最近那次涨停，定案 */
        }
      }
    }
    const pi = poolIdx(c);
    if(pi >= 1 && pi <= 4) bucketOf[c] = pi;
  });
  const buckets = { 1:[], 2:[], 3:[], 4:[] };
  Object.keys(bucketOf).forEach(c=>{ buckets[bucketOf[c]].push(c); });

  const pools = { 1:[], 2:[], 3:[], 4:[], 5:[] };

  /* 池子成员的当日涨幅：日K 相邻两根收盘价还原（和实时那一期的口径一致）。
   * 注意不能用涨停池记录里的涨跌幅 —— 那是「它上一次涨停那天」的，不是这一天的。
   * 拉不到日K的票照样留在池子里（它确实在「距最近涨停 k 天」这个集合里），
   * 只是涨幅显示「—」，不会像以前那样被整只漏掉。 */
  function entry(c){
    const bs = B(c);
    const i = bfBarIdx(bs, date);
    const ir = info[c] || {};
    const chg = (i >= 1) ? bfChgAt(bs, i) : null;
    const e = { code:c, name:nameFix(c, ir.name || ''), chg:chg, nex:null, nd:null };
    if(i >= 0){
      const nx = bfChgAt(bs, i + 1);
      if(nx !== null){ e.nex = nx; e.nd = bfDs(bs[i+1][0]); }
    }
    return e;
  }

  let stopped = 0;
  for(let k = 1; k <= 4; k++){
    buckets[k].forEach(c=>{
      const e = entry(c);
      if(e.chg === null) stopped++;      /* 只是没有涨幅，不再把票踢出去 */
      pools[k].push(e);
    });
    /* 和实时那期一样：池内按当日涨幅从强到弱 */
    pools[k].sort((a,b)=>(b.chg == null ? -999 : b.chg) - (a.chg == null ? -999 : a.chg));
  }
  /* 四列全空只可能是那天不是交易日 / 数据没回来 —— 宁可返回 null，别写一期空壳 */
  if(!(pools[1].length + pools[2].length + pools[3].length + pools[4].length)) return null;

  /* ⑤ B+2：和实时同一个口径 —— 扫全市场，按当日成交额从高到低补位。
   * 全市场日K还没拉到时先按候选池算一版（快），记 b2approx=1，
   * 等 bfAllBars 拉完再回来把它换成真值（bfB2Upgrade）。 */
  const wide = !!BFALL;
  pools[5] = bfB2Pick(date, B, wide ? Object.keys(BFALL) : cand, info);

  return {
    date: date,
    pools: pools,
    miss: 0,
    at: Date.now(),
    partial: 0,
    bf: 1,
    /* 全市场日K还没到位时先按候选池算的 ⑤ —— 会由 bfB2Upgrade 换成真值 */
    b2approx: wide ? 0 : 1,
    b2try: 1,
    bfStopped: stopped,
    bfCand: cand.length
  };
}

/* 把一批日子补进 HIST。
 *   · 没有记录      → 整期写进去
 *   · 只有盘中半截   → 用整天数据替换，半截原件留在 p.live 里备查
 *   · 已经是整天    → ①②③④ 一个字都不动（那才是真值），只补它缺的 ⑤
 */
async function bfRun(list, manual){
  if(BFILL.busy || !list || !list.length) return 0;
  BFILL.busy = true;
  const btn = $('#histBackfill');
  if(btn){ btn.classList.add('busy'); btn.textContent = '补齐中…'; }
  const keep = (HIST.list[HIST.cur] || {}).date || '';
  let ok = 0, fail = 0, skipped = 0;
  try{
    /* ⑤ 要按全市场成交额排名来挑，先把日K备齐（本地服务有磁盘缓存，约 20 秒）。
     * 拿不到也不耽误 ①②③④ —— 那一列会先给个按候选池算的近似值。 */
    if(!BFALL && typeof UNIVERSE !== 'undefined' && UNIVERSE.length >= 100){
      try{
        await bfAllBars(p=>{ if(btn) btn.textContent = '取全市场日K ' + Math.round(p * 100) + '%'; });
      }catch(e){ console.warn('[alpha] 全市场日K 没拿到', e); }
    }
    for(let i = 0; i < list.length; i++){
      const d = list[i];
      if(btn) btn.textContent = '补齐 ' + (i+1) + '/' + list.length;
      try{
        const rec = await bfBuildOne(d);
        if(!rec){ fail++; continue; }
        histLoad();
        const old = HIST.list.filter(p=>p.date === d)[0];
        if(old && bfFullDay(old)){
          /* 这天已经是定稿（实时拍的 or 上次回补的）：①②③④ 不碰。
           * 只差 ⑤ 的话就地补上 —— 那一列原本要等日K，常常就空了。 */
          if((old.pools[5] || []).length || !(rec.pools[5] || []).length){
            old.b2try = 1;
            histSave();
            skipped++; continue;
          }
          old.pools[5] = rec.pools[5];
          old.b2approx = rec.b2approx;
          old.b2try = 1;
          old.b2fixAt = Date.now();
          histSave();
          try{ b2sSave(d, rec.pools[5]); }catch(e){}
          ok++;
          continue;
        }
        if(old){
          /* 盘中拍的半截：整期换成按当日数据回算的整天。
           * 原件留在 live 里 —— 万一以后要核对「当时看到的是什么」，还在。 */
          rec.live = { at: old.at, pools: old.pools };
        }
        if(old) HIST.list[HIST.list.indexOf(old)] = rec;
        else HIST.list.push(rec);
        HIST.list.sort((a,b)=> a.date < b.date ? -1 : (a.date > b.date ? 1 : 0));
        if(HIST.list.length > HIST_MAX) HIST.list = HIST.list.slice(-HIST_MAX);
        HIST.sig = '';                    /* 下一张快照重新比指纹，别拿旧指纹挡着 */
        histSave();
        /* ⑤ 也落一份存档：第二天盘前首页那一列才有名单可顶 */
        if(rec.pools[5] && rec.pools[5].length){
          try{ b2sSave(d, rec.pools[5]); }catch(e){}
        }
        ok++;
      }catch(e){
        console.warn('[alpha] 补齐 ' + d + ' 失败', e);
        fail++;
      }
    }
  }finally{
    BFILL.busy = false;
    BFILL.done = true;
    BFILL.checkedAt = Date.now();
    if(btn){ btn.classList.remove('busy'); btn.textContent = '补齐空缺'; }
  }

  if(ok && typeof VIEW !== 'undefined' && VIEW === 'history'){
    /* 别把人正在看的那一期换掉 */
    const i = HIST.list.findIndex(p=>p.date === keep);
    HIST.cur = i >= 0 ? i : HIST.list.length - 1;
    renderHistory();
  }
  if(ok){
    const got = HIST.list.filter(p=>p.bf).slice(-ok).map(p=>p.date.slice(5));
    toast('已补齐 ' + ok + ' 个交易日：' + got.join(' / ') + '（按当日日K + 涨停池回算）');
  }else if(manual){
    toast(fail ? '这几天没补上：接口没给数据，稍后再试' : '没有要补的日子，最近的都是齐的');
  }else if(fail && skipped === 0){
    console.warn('[alpha] 补齐历史：' + fail + ' 期失败');
  }
  /* ⑤ 先按候选池算了一版，等全市场日K到位再换成真值（几十秒，后台跑） */
  if(ok && !BFALL) setTimeout(()=>{ bfB2Upgrade(); }, 900);
  return ok;
}

/* 把「按候选池估算」的 ⑤ 换成扫全市场的真值。
 * 只在全市场日K就绪后跑一次，之后所有期都是真口径。 */
async function bfB2Upgrade(){
  histLoad();
  const need = HIST.list.filter(p => p && p.bf && p.b2approx);
  if(!need.length) return 0;
  /* 全市场还没加载完（刚启动就点了补齐）—— 过 20 秒再试，最多试 3 次 */
  if(typeof UNIVERSE === 'undefined' || UNIVERSE.length < 100){
    if(!bfB2Upgrade._try) bfB2Upgrade._try = 0;
    if(bfB2Upgrade._try++ < 3) setTimeout(()=>{ bfB2Upgrade(); }, 20000);
    return 0;
  }
  const btn = $('#histBackfill');
  let n = 0;
  try{
    const all = await bfAllBars(p=>{
      if(btn){ btn.classList.add('busy'); btn.textContent = '补 ⑤ ' + Math.round(p * 100) + '%'; }
    });
    need.forEach(p=>{
      const list = bfB2Pick(p.date, c=>all[c], Object.keys(all), {});
      if(!list.length) return;
      p.pools[5] = list;
      p.b2approx = 0;
      p.b2fixAt = Date.now();
      try{ b2sSave(p.date, list); }catch(e){}
      n++;
    });
    if(n){
      histSave();
      if(typeof VIEW !== 'undefined' && VIEW === 'history'){
        const keep = (HIST.list[HIST.cur] || {}).date || '';
        const i = HIST.list.findIndex(x=>x.date === keep);
        HIST.cur = i >= 0 ? i : HIST.list.length - 1;
        renderHistory();
      }
      console.log('[alpha] ⑤ 已按全市场重算 ' + n + ' 期');
    }
  }catch(e){
    console.warn('[alpha] ⑤ 重算失败', e);
  }finally{
    if(btn){ btn.classList.remove('busy'); btn.textContent = '补齐空缺'; }
  }
  return n;
}

/* 检查 + 补。refresh / 打开历史页 / 启动时都会顺手调一次，重复调用安全 */
async function bfMaybe(manual){
  if(BFILL.busy) return 0;
  if(!window.AlphaData || !AlphaData.ztHist) return 0;
  if(!manual && BFILL.checkedAt && Date.now() - BFILL.checkedAt < 5 * 60 * 1000) return 0;

  let dates = [];
  if(ZT_HIST && ZT_HIST.ok && ZT_HIST.dates && ZT_HIST.dates.length){
    dates = ZT_HIST.dates;
  }else{
    /* 涨停历史还没拉过：单独取一次日期表，不污染当前 UNIVERSE 的状态 */
    try{
      const h = await AlphaData.ztHist(10, bfNum(todayStr()));
      if(h && h.ok) dates = h.dates || [];
    }catch(e){ return 0; }
  }
  BFILL.checkedAt = Date.now();
  if(!dates.length) return 0;

  const gap = bfGapDates(dates, !!manual);
  if(!gap.length){
    if(manual) toast('最近 10 个交易日的历史都是齐的，没有要补的');
    return 0;
  }
  return await bfRun(gap, !!manual);
}

/* 刷新完顺手记一期、顺手结算，出问题不许影响选股主流程 */
function histAfterRefresh(){
  try{
    const wrote = histSnapshot();
    if(wrote && VIEW === 'history') renderHistory();
    if(HIST.list.some(p=>histPending(p) > 0)) histSettle(false);
  }catch(e){ console.warn('[alpha] 策略历史', e); }
  /* 没看盘的那几天：后台补，不挡选股主流程（失败就等下一次刷新 / 手动点） */
  try{ bfMaybe(false).catch(()=>{}); }catch(e){ /* 补齐是附加功能，绝不让它影响主界面 */ }
}

/* 历史页右上角那颗「玄学」：存档和「有池子可重算」都算能用，只有两样都没有才压暗。
 * 玄学存档从 v1.5.0 才开始记，而且要那天打开过面板才写一份 ——
 * 所以更早的期数基本都没存档，但池子还在，按池子重算一样看得到。 */
function renderHistXy(date){
  const b = $('#histXy');
  if(!b) return;
  b.dataset.date = date || '';
  b.classList.remove('none');
  if(!date){
    b.classList.add('none');
    b.title = '还没有策略历史，也就没有对应的玄学';
    return;
  }
  xyhLoad();
  const pool = XYH.list.filter(x => x.date === date);
  if(pool.length){
    const names = [];
    pool.forEach(x => { const s = XY_SYS_NAME[x.sys]; if(names.indexOf(s) < 0) names.push(s); });
    b.title = '看 ' + date + ' 的玄学存档：' + names.join(' / ') + '，共 ' + pool.length + ' 份';
    return;
  }
  const n = histPeriodSize(histPeriodOf(date));
  if(n){
    b.title = date + ' 没有玄学存档，可以按那一期的池子（' + n + ' 只）重算';
    return;
  }
  b.classList.add('none');
  b.title = date + ' 既没有玄学存档，那一期五个池子也都是空的';
}

/* 从历史页翻到这一期的玄学：有存档放存档，没存档就按池子重算。
 * 玄学面板是 fixed 覆盖层，底下的策略历史还在，关掉就回到这一页。 */
function xyOpenHist(date){
  xyhLoad();
  const pool = XYH.list.filter(x => x.date === date);

  /* 数一 / 数二优先走自己的路：它们没有整屏存档（xyhSnap 会跳过），
   * 但有「记忆模型」+「按当期池子重算」两条腿。这里要是先落到下面
   * 的存档分支，贴上去的是卦法那一屏，模型的表就是空的 —— 这正是
   * 「历史页只有今天能看」的那道墙。 */
  if(xyModelOn()){
    if(!histPeriodSize(histPeriodOf(date))){
      toast(date + ' 这一期还没有池子，' + xyModelName() + '算不了；点「补齐空缺」把那天补回来再试');
      return;
    }
    const bx = $('#xy');
    if(bx) bx.hidden = false;
    XY.open = true;
    const bt = $('#xyBtn'); if(bt) bt.classList.add('on');
    XY.view = 'list';
    XY.sel = null;
    XY.hdate = date;
    XY.replay = false;
    XYH_CUR = null;
    const bb = $('#xyBody'); if(bb) bb.scrollTop = 0;
    xyModelReplay(date);        /* 异步，自己会渲染 */
    xyFit();
    return;
  }

  if(pool.length){
    /* 那天存过：走存档那条老路，只读，不重算 */
    XY.replay = false;
    XY.hdate = date;
    /* 那天存的是哪个体系就切到哪个：点进来是想看「那天算了什么」，
     * 不是想看「那天算的六爻」—— 那天可能压根没算六爻 */
    if(!pool.some(x => x.sys === XY.sys)) XY.sys = pool[0].sys;
  }else if(!xyReplayRun(date)){
    toast(date + ' 既没有玄学存档，也没有那一期的池子，看不了');
    return;
  }
  const box = $('#xy');
  if(box) box.hidden = false;
  XY.open = true;
  const btn = $('#xyBtn'); if(btn) btn.classList.add('on');
  XY.view = 'list';
  XY.sel = null;
  XYH_CUR = null;
  const b = $('#xyBody'); if(b) b.scrollTop = 0;
  xyRender();
  xyFit();
}

function histInit(){
  const seg = $('#histSeg'), pools = $('#histPools'), btn = $('#histReload');
  if(seg) seg.addEventListener('click', e=>{
    const b = e.target.closest('button');
    if(!b) return;
    HIST.cur = Number(b.dataset.i) || 0;
    renderHistory();
  });
  if(pools) pools.addEventListener('click', e=>{
    /* 「展开全部」：窄屏把这一张卡撑开，按钮就地变成「收起」。
     * 展开状态不写进 HIST —— 换个日期重画就该回到折叠，不然滑到底下
     * 突然遇到一张九十多行的卡，比折叠更难受。
     * 注意用的是 .full 不是 .open：.open 现在是「这张卡摊开没摊开」，
     * 由下面那颗标题栏控制；.full 是「摊开之后还要不要露全部九十多行」。 */
    const m = e.target.closest('.hp-more');
    if(m){
      const card = m.closest('.hp');
      if(card){
        const on = card.classList.toggle('full');
        m.textContent = on ? '收起' : ('展开全部 ' + (m.dataset.n || '') + ' 只');
      }
      return;
    }
    /* 窄屏：整张卡默认收成一行，点标题那一行摊开 / 收起。
     * 只在窄屏认这个动作 —— 桌面端五列并排、本来就全摊开，
     * 误点一下标题把卡收起来反而是坏事。 */
    if(window.matchMedia('(max-width:900px)').matches && !e.target.closest('.hp-r, .hp-list')){
      const card = e.target.closest('.hp');
      if(card){
        const on = card.classList.toggle('open');
        if(!on) card.classList.remove('full');
        return;
      }
    }
    const r = e.target.closest('.hp-r');
    if(!r || !r.dataset.code) return;
    histOpen(r.dataset.code);
  });
  if(btn) btn.addEventListener('click', ()=> histSettle(true));
  const bf = $('#histBackfill');
  if(bf) bf.addEventListener('click', ()=> bfMaybe(true));
  const hx = $('#histXy');
  if(hx) hx.addEventListener('click', ()=> xyOpenHist(hx.dataset.date || ''));
}

/* 从历史里点一只票，跳到选股页看它的详情。
 * 不能直接用 pickStock：refresh 会把 selected 拨回「当前条件下第一只」，
 * 而历史里那只票往往已经被今天的条件筛掉了，点完等于没点。 */
function histOpen(code){
  state.selected = code;
  setView('screen');
  refresh();
  if(state.selected !== code && UNIVERSE.some(x=>x.code === code)){
    state.selected = code;
    renderDetail();
  }
}

function applyResMode(){
  /* 选股页只有四列分池这一种视图：统计卡 / 工具栏 / 表格 / 条件面板一律不显示 */
  const pools = $('#pools'), stats = $('#stats');
  const tool = document.querySelector('.toolbar');
  const wrap = document.querySelector('.tablewrap');
  const bar = $('#ztpBar'), pane = $('#paneCond');
  if(pools) pools.hidden = false;
  if(stats) stats.hidden = true;
  if(tool) tool.hidden = true;
  if(wrap) wrap.hidden = true;
  if(bar) bar.hidden = true;
  if(pane) pane.hidden = true;
  renderPools();
  renderStgNow();
}

/* 列表模式已移除：选股页固定四列分池。这个函数只为兼容老调用点，传什么都回分池。 */
function setResMode(){
  state.resMode = 'pool';
  try{ localStorage.removeItem(RM_KEY); }catch(e){}
  applyResMode();
  refresh();
}

/* ---------- 分池横向滑动 / 翻页 ---------- */
function poolStep(){
  const box = $('#pools');
  if(!box) return 0;
  const first = box.querySelector('.pool');
  return first ? first.getBoundingClientRect().width + 10 : 0;
}

function poolNavUpdate(){
  const box = $('#pools'), bar = $('#poolBar');
  if(!box || !bar) return;
  const n = box.querySelectorAll('.pool').length;
  const step = poolStep();
  const per = (step > 0 && box.clientWidth > 0)
    ? Math.max(1, Math.round((box.clientWidth + 10) / step)) : 4;
  const pages = Math.max(1, Math.ceil(n / per));
  const cur = (step > 0 && per > 0)
    ? Math.min(pages, Math.round(box.scrollLeft / step) + 1) : 1;
  const label = $('#poolPage');
  if(label) label.innerHTML = '第 <b>' + cur + '</b> / ' + pages + ' 屏';
  bar.hidden = false;
  const prev = $('#poolPrev'), next = $('#poolNext');
  if(prev) prev.disabled = box.scrollLeft <= 1;
  if(next) next.disabled = box.scrollLeft >= box.scrollWidth - box.clientWidth - 2;
}

function poolNav(dir){
  const box = $('#pools');
  if(!box) return;
  const step = poolStep() || box.clientWidth;
  box.scrollBy({ left: dir * step, behavior: 'smooth' });
}

if($('#poolPrev')) $('#poolPrev').addEventListener('click', ()=>poolNav(-1));
if($('#poolNext')) $('#poolNext').addEventListener('click', ()=>poolNav(1));
if($('#pools')) $('#pools').addEventListener('scroll', poolNavUpdate, { passive:true });
window.addEventListener('resize', ()=>{ if(!$('#pools') || !$('#pools').hidden) poolNavUpdate(); });

function applyZtPreset(days){
  const d = Number(days) || 1;
  state.conds = [{ f:'ztLast', op:'=', v:d }];
  state.logic = 'AND';
  setStgMode('visual');
  renderConds();
  saveStrategyState();
  renderZtp();
  refresh();
  const item = ZTP_LIST.find(x=>x.d === d);
  const loaded = ZT_HIST && ZT_HIST.ok;
  toast('已套用「' + (item ? item.n : ('距最近涨停 ' + d + ' 天')) + '」'
    + (loaded ? ' · 命中 ' + state.matched.length + ' 只' : ' · 正在回查涨停池…'));
}

/* ================= 事件 ================= */
/* ---------- 策略模式事件 ---------- */
document.querySelectorAll('.stab').forEach(b=>{
  b.addEventListener('click', ()=>setStgMode(b.dataset.stgmode));
});

let exTimer = null;
$('#exInput').addEventListener('input', e=>{
  state.expr = e.target.value;
  renderGutter();
  clearTimeout(exTimer);
  exTimer = setTimeout(()=>applyExpr(state.expr), 200);
});
$('#exInput').addEventListener('scroll', e=>{
  const g = $('#exGutter');
  if(g) g.scrollTop = e.target.scrollTop;
});
$('#exInput').addEventListener('keydown', e=>{
  if(e.key === 'Tab'){
    e.preventDefault();
    insertAtCursor(e.target, '  ');
    state.expr = e.target.value;
  }
  if((e.ctrlKey || e.metaKey) && e.key === 'Enter'){
    e.preventDefault();
    applyExpr($('#exInput').value);
    toast('已按表达式筛选');
  }
});
$('#exFromCond').addEventListener('click', ()=>{
  const t = STG_DSL.fromConds(state.conds, state.logic);
  if(!t){ toast('可视化条件还是空的，先去加一条'); return; }
  $('#exInput').value = t;
  applyExpr(t);
  toast('已转成表达式，可以接着手改');
});
$('#exCheat').addEventListener('click', ()=>{
  const box = $('#exCheatBox');
  box.hidden = !box.hidden;
  if(!box.hidden && !box.dataset.filled){ box.innerHTML = cheatHtml(); box.dataset.filled = '1'; }
});
$('#exCheatBox').addEventListener('click', e=>{
  const sn = e.target.closest('[data-snip]');
  if(sn){
    const t = SNIPPETS[Number(sn.dataset.snip)];
    if(t){
      $('#exInput').value = t.e;
      applyExpr(t.e);
      toast('已套用「' + t.n + '」');
    }
    return;
  }
  const it = e.target.closest('[data-ins]');
  if(!it) return;
  insertAtCursor($('#exInput'), it.dataset.ins);
  applyExpr($('#exInput').value);
});

$('#condList').addEventListener('change', e=>{
  const row = e.target.closest('.cond');
  if(!row) return;
  const i = +row.dataset.i;
  if(e.target.classList.contains('cond-field')){
    const f = e.target.value;
    const d = FIELDS[f];
    state.conds[i].f = f;
    state.conds[i].op = (d.type==='bool') ? '=' : '>';
    state.conds[i].v = (d.type==='bool') ? 1 : (f==='pe'?30:1);
    renderConds();
  } else if(e.target.classList.contains('cond-op')){
    state.conds[i].op = e.target.value;
  } else if(e.target.classList.contains('cond-val')){
    state.conds[i].v = Number(e.target.value);
  }
  refresh();
});
$('#condList').addEventListener('input', e=>{
  if(!e.target.classList.contains('cond-val')) return;
  const row = e.target.closest('.cond');
  state.conds[+row.dataset.i].v = Number(e.target.value);
  refresh();
});
$('#condList').addEventListener('click', e=>{
  if(!e.target.classList.contains('del')) return;
  const row = e.target.closest('.cond');
  state.conds.splice(+row.dataset.i, 1);
  renderConds(); refresh();
});
$('#addCond').addEventListener('click', ()=>{
  state.conds.push({f:'volRatio', op:'>', v:1.5});
  renderConds(); refresh();
});

/* 涨停后手：点一下直接换成对应条件并跑一遍 */
document.querySelectorAll('#ztpBar .ztp-b').forEach(b=>{
  b.addEventListener('click', ()=>applyZtPreset(b.dataset.ztl));
});

/* 池子里：点一行 = 看详情。桌面是右侧常驻栏，手机是底部抽屉（scrollDetailIntoView 里分叉） */
$('#pools').addEventListener('click', e=>{
  const row = e.target.closest('[data-code]');
  if(!row) return;
  state.selected = row.dataset.code;
  document.querySelectorAll('#pools .prow').forEach(x=>x.classList.toggle('on', x === row));
  /* renderDetail 万一半路抛错（某个字段还没到），不能连累抽屉打不开 */
  try{ renderDetail(); }catch(err){ console.warn('[alpha] 详情渲染', err); }
  scrollDetailIntoView();
});
$('#logicSeg').addEventListener('click', e=>{
  const b = e.target.closest('button');
  if(!b) return;
  state.logic = b.dataset.logic;
  [...$('#logicSeg').children].forEach(x=>x.classList.toggle('on', x===b));
  refresh();
});

document.querySelectorAll('.tab').forEach(t=>{
  t.addEventListener('click', ()=>{
    document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('active', x===t));
    const w = t.dataset.tab==='weight';
    const expr = state.stgMode === 'expr';
    $('#paneCond').hidden = w || expr;
    const pe = $('#paneExpr');
    if(pe) pe.hidden = w || !expr;
    $('#paneWeight').hidden = !w;
    if(w) renderWeights();
  });
});
$('#paneWeight').addEventListener('input', e=>{
  if(e.target.type!=='range') return;
  state.weights[e.target.dataset.k] = Number(e.target.value);
  const sum = FACTORS.reduce((a,f)=>a+state.weights[f.k],0) || 1;
  document.querySelectorAll('#paneWeight .wrow').forEach(row=>{
    const inp = row.querySelector('input');
    const key = inp.dataset.k;
    row.querySelector('.wrow-val').textContent = Math.round(state.weights[key]/sum*100)+'%';
  });
  refresh();
});

$('#theadRow').addEventListener('click', e=>{
  const th = e.target.closest('th');
  if(!th || !th.dataset.sort) return;
  const k = th.dataset.sort;
  if(state.sort.key===k) state.sort.dir *= -1;
  else state.sort = {key:k, dir: k==='name'?1:-1};
  sortResults(); renderHead(); renderTable();
});
$('#tbody').addEventListener('click', e=>{
  const tr = e.target.closest('tr');
  if(!tr || !tr.dataset.code) return;
  state.selected = tr.dataset.code;
  renderTable(); renderDetail();
  scrollDetailIntoView();
});

/* 窄屏（手机 / 平板竖屏）下详情是底部抽屉：点一行滑出来，点遮罩收回去。
 * 桌面宽度直接 return —— 桌面上它就是右栏，常驻。 */
function scrollDetailIntoView(){
  if(window.innerWidth > 900) return;
  const d = document.getElementById('detail');
  /* 别再拿 offsetHeight 当门槛：抽屉是 fixed + translateY(103%)，
   * 第一次打开时内容还没落位、高度是 0，加了判断就永远开不了。 */
  if(!d) return;
  d.classList.add('open');
  const m = document.getElementById('detMask');
  if(m) m.classList.add('on');
}

function detailClose(){
  const d = document.getElementById('detail');
  const m = document.getElementById('detMask');
  if(d) d.classList.remove('open');
  if(m) m.classList.remove('on');
}

(function(){
  const m = document.getElementById('detMask');
  if(m) m.addEventListener('click', detailClose);
  window.addEventListener('keydown', e=>{ if(e.key === 'Escape') detailClose(); });
})();
$('#kw').addEventListener('input', e=>{ state.kw = e.target.value; refresh(); });

/* ---------- 详情面板顶部搜索：全市场定位 ----------
 * 左侧 #kw 那个框是在「筛选结果」里过滤，池外票永远搜不到。
 * 这里直接查 UNIVERSE，不受任何条件限制。事件用委托绑在 #detail 上 ——
 * 那个容器每渲染一次就整体换 innerHTML，直接绑 input 会跟着 DOM 一起消失。 */
function detFindGo(){
  const kw = String(state.detKw || '').trim();
  if(!kw) return;
  let hit = null;
  if(/^\d{6}$/.test(kw)) hit = UNIVERSE.find(x => x.code === kw);
  else hit = UNIVERSE.find(x => (x.name || '').indexOf(kw) >= 0);
  if(!hit){ toast('没找到「' + kw + '」，换个代码或名字试试'); return; }
  if(hit.code === state.selected) return;
  state.selected = hit.code;
  renderDetail();
  /* 重建后把光标放回搜索框末尾，方便接着搜下一只 */
  const box = $('#detKw');
  if(box){ try{ box.focus(); box.setSelectionRange(box.value.length, box.value.length); }catch(e){} }
}
$('#detail').addEventListener('input', e => {
  if(e.target.id !== 'detKw') return;
  state.detKw = e.target.value;
  if(/^\d{6}$/.test(e.target.value.trim())) detFindGo();   /* 代码打满 6 位就走 */
});
$('#detail').addEventListener('keydown', e => {
  if(e.target.id !== 'detKw' || e.key !== 'Enter') return;
  e.preventDefault();
  detFindGo();
});

$('#btnRun').addEventListener('click', ()=>{
  refresh();
  const r = $('#resCount');
  r.style.transition='none'; r.style.color='var(--accent-2)'; r.style.transform='scale(1.25)';
  setTimeout(()=>{ r.style.transition='.45s'; r.style.color=''; r.style.transform='scale(1)'; }, 60);
  toast('筛选完成，命中 '+state.results.length+' 只标的');
});
$('#btnSave').addEventListener('click', ()=>{
  try{
    saveStrategyState();
    toast('策略已保存到本地');
  }catch(err){ toast('保存失败：浏览器存储不可用'); }
});
$('#btnExport').addEventListener('click', ()=>{
  if(!state.results.length){ toast('没有可导出的结果'); return; }
  const head = ['代码','名称','现价','涨跌幅%','评分','换手率%','主力净流入(亿)','量比','20日乖离%','PE'];
  const rows = state.results.map(s=>[s.code,s.name,s.price.toFixed(2),s.chg.toFixed(2),s.score.toFixed(1),
    s.turnover.toFixed(2),s.mainInflow.toFixed(2),(hasVR(s)?s.volRatio.toFixed(2):''),s.ma20Dev.toFixed(2),s.pe.toFixed(1)]);
  const csv = '\ufeff' + [head, ...rows].map(r=>r.join(',')).join('\n');
  const url = URL.createObjectURL(new Blob([csv], {type:'text/csv;charset=utf-8'}));
  const a = document.createElement('a');
  a.href = url; a.download = 'alpha-screen-'+Date.now()+'.csv';
  a.click(); URL.revokeObjectURL(url);
  toast('已导出 '+state.results.length+' 条记录');
});

document.addEventListener('keydown', e=>{
  if((e.metaKey||e.ctrlKey) && e.key==='Enter'){ e.preventDefault(); $('#btnRun').click(); }
});

let toastTimer;
function toast(msg){
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(()=>t.classList.remove('show'), 2000);
}

/* ================= 数据源接入 ================= */
function setLoading(on, text){
  $('#loading').classList.toggle('show', on);
  if(text) $('#loadingText').textContent = text;
  state.loading = !!on;      /* 别的页面据此区分「正在加载」和「真的没数据」 */
}

/* 空数据时统一给一句话：加载中 / 没配置 / 配了但没数据 */
function emptyHint(what){
  if(state.loading) return '正在加载行情…<br><span style="font-size:11px;opacity:.7">组合模式首次启动要等 20~40 秒</span>';
  if(!AlphaData.getConfig().type) return '还没有配置数据源<br><span style="font-size:11px;opacity:.7">到「设置 → 数据源」启用一个源之后才会有行情</span>';
  return '当前没有行情数据' + (what ? '（' + what + '）' : '') + '<br><span style="font-size:11px;opacity:.7">点右上角刷新按钮重试</span>';
}

/* 只把数据源名字写上去，不等数据回来。
 * 组合模式冷启动要 30 秒上下，这期间顶部不能一直挂着「未配置」 */
function paintSrcBadge(cfg){
  const meta = (window.AlphaData && cfg && AlphaData.meta[cfg.type]) || null;
  if(!meta) return;
  const b = $('#srcBadge'), n = $('#srcName');
  if(b) b.textContent = meta.short;
  if(n) n.textContent = meta.name;
}

function updateSourceBar(cfg, count){
  const meta = (window.AlphaData && AlphaData.meta[cfg.type]) || {name:'未配置', short:'—'};
  $('#srcBadge').textContent = meta.short;
  $('#srcName').textContent = meta.name;
  /* 组合模式下把「谁补了多少」写在数据源名称的 title 里，鼠标一停就能看到 */
  if(cfg.type === 'multi' && AlphaData.comboStat){
    const s = AlphaData.comboStat();
    if(s){
      const MAIN_NAME = { em:'东财', fuyao:'扶摇', sina:'新浪' };
      const bits = [(MAIN_NAME[s.main] || s.main || '—') + ' 全市场'];
      if(s.em) bits.push('东财补行业 ' + s.em + ' 只');
      if(s.ths) bits.push('同花顺补 ' + s.ths + ' 只');
      bits.push('TdxQuant 补 ' + s.tdx + ' 只');
      bits.push('TickFlow 补 ' + s.tf + ' 只');
      $('#srcName').title = bits.join(' · ') + (s.err.length ? '\n' + s.err.join('\n') : '');
    }
  }else{
    $('#srcName').removeAttribute('title');
  }
  paintMktBar();
}

/* 组合模式不再挑食：扶摇 / TdxQuant / TickFlow 谁有就谁上，
 * 一家都没有也能跑 —— 新浪免 Key 打底，剩下两段等配了 Key 再补。
 * 以前要求「必须有扶摇 Key」才让开，等于逼用户二选一，这次放开。 */
function autoPickSource(cfg){
  const p = (cfg && cfg.providers) || {};
  const has = id => !!(p[id] && p[id].key);
  if(has('fuyao') || has('tdx') || has('tickflow')) return 'multi';
  return '';
}

/* 页面顶部的数据源提示条。 */
function showSrcBar(title, msg, tone, action){
  let el = $('#srcErr');
  if(!el){
    el = document.createElement('div');
    el.id = 'srcErr';
    el.style.cssText = 'flex:0 0 auto;margin:10px 16px 0;'
      + 'display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:9px;'
      + 'font-size:12.5px;line-height:1.6;'
      + 'box-shadow:0 8px 24px rgba(0,0,0,.38)';
    const bar = document.querySelector('.topbar');
    if(bar && bar.parentNode) bar.insertAdjacentElement('afterend', el);
    else document.body.appendChild(el);
  }
  const err = tone !== 'tip';
  el.style.background = err ? 'rgba(34,18,20,.97)' : 'rgba(30,25,12,.97)';
  el.style.border = '1px solid ' + (err ? 'rgba(240,69,90,.5)' : 'rgba(216,163,58,.5)');
  el.style.color = err ? '#ffc2c9' : '#e8cf9a';
  const accent = err ? '#ff8d9b' : '#f0d19a';
  const btnBd = err ? 'rgba(240,69,90,.55)' : 'rgba(216,163,58,.55)';
  const btnBg = err ? 'rgba(240,69,90,.18)' : 'rgba(216,163,58,.16)';
  const btnFg = err ? '#ffd7dc' : '#f7e6bf';
  const act = action === undefined ? '去设置数据源' : action;
  el.innerHTML = '<span><b style="color:' + accent + '">' + esc(title) + '</b>　' + esc(msg) + '</span>'
    + (act ? '<button id="srcErrGo" style="flex:0 0 auto;border:1px solid ' + btnBd + ';'
      + 'background:' + btnBg + ';color:' + btnFg + ';border-radius:6px;padding:4px 10px;'
      + 'font-size:12px;cursor:pointer">' + esc(act) + '</button>' : '');
  if(act) $('#srcErrGo').addEventListener('click', ()=>openSettings('source'));
}
function showSrcError(msg){ showSrcBar('行情没加载出来', msg, 'err'); }
function showSrcNotice(msg){ showSrcBar('还没有配置数据源', msg, 'tip'); }
function clearSrcError(){ const el = $('#srcErr'); if(el) el.remove(); }

/* 加载失败：清空列表、标明用的是哪个源，然后把原因显示出来 */
function failSource(cfg, err){
  UNIVERSE = [];
  state.sourceCfg = cfg || {type:''};
  state.latency = null;
  state.loadedAt = new Date();
  state.estFields = new Set();
  state.selected = null;
  renderConds();
  refresh();
  updateSourceBar(state.sourceCfg, 0);
  /* 没有可用的源 → 情绪 / 涨停池 / 梯队一起收起来，别一半空一半有数 */
  if(!state.sourceCfg.type){ moodOff(); renderLadder(); ladCounts(); }
  if(!err) return;                     // 未配置的情况由调用方自己给提示
  showSrcError(err.message ? err.message : String(err));
}

/* ================= 盘前：补上一交易日的完整收盘数据 ================= */
const BF = { running:false, done:0, total:0, seq:0 };

async function backfillPrevDay(rows){
  if(!rows.length) return;
  if(!rows[0] || !rows[0].preOpen) return;
  /* seq：换数据源时旧的那轮自己退出，别和新的一起抢请求 */
  const my = ++BF.seq;
  BF.running = true; BF.done = 0; BF.total = rows.length;
  updateBackfillBar();
  try{
    const sina = await AlphaData.load({ type:'sina', limit: 6000 });
    if(my !== BF.seq) return;
    const byCode = new Map();
    rows.forEach(r=>byCode.set(r.code, r));
    let n = 0;
    (sina || []).forEach(s=>{
      const r = byCode.get(s.code);
      if(!r || !(s.price > 0)) return;
      r.price = s.price;
      r.chg = +Number(s.chg).toFixed(2);      /* 新浪给三位小数，统一成两位 */
      if(s.turnover > 0) r.turnover = s.turnover;
      if(s.amount > 0) r.amount = s.amount;
      if(s.pe > 0) r.pe = s.pe;
      if(s.floatCap > 0) r.floatCap = s.floatCap;
      if(s.open > 0) r.open = s.open;
      if(s.high > 0) r.high = s.high;
      if(s.low > 0) r.low = s.low;
      if(s.volume > 0) r.volume = s.volume;
      if(s.prevClose > 0) r.preClose = s.prevClose;
      r.dayClose = 'prev';       /* 标记：这份是上一交易日的收盘数据 */
      n++;
    });
    BF.done = n;
    refresh();
  }catch(e){
    console.warn('[alpha] 盘前补上一交易日数据失败', e);
  }finally{
    if(my === BF.seq){ BF.running = false; updateBackfillBar(true); }
  }
}

/* 上一交易日是几号：按周末往前推。节假日推不准，所以界面上只说
 * 「上一交易日」，日期只当辅助信息，不写死。 */
function prevTradeDayHint(){
  const d = new Date();
  do { d.setDate(d.getDate() - 1); } while (d.getDay() === 0 || d.getDay() === 6);
  return (d.getMonth() + 1) + '/' + d.getDate();
}

function updateBackfillBar(finished){
  if(!state.preOpen) return;
  const el = $('#srcErr');
  if(!el) return;
  if(finished){
    const filled = UNIVERSE.filter(x=>x.dayClose).length;
    showSrcBar('盘前 · 上一交易日（' + prevTradeDayHint() + '）收盘',
      '现价 / 涨跌幅 / 换手 / 成交额 / PE 都是那天收盘的真实数据，已补 ' + filled + ' 只。'
      + '09:15 集合竞价后刷新，自动切回实时行情。',
      'tip', '');
    ownBar();
    return;
  }
  const span = el.querySelector('span');
  if(span){
    span.innerHTML = '<b style="color:#f0d19a">正在补上一交易日收盘数据</b>　'
      + '新浪全市场快照，一次拿完，几秒就好';
  }
}

/* ================= 交易时段 · 自动刷新 =================
 * 09:15 集合竞价一开始，行情接口才会吐「今天」的价；在那之前拿到的
 * 全是上一交易日的收盘价。所以按时段决定刷多快、界面上怎么说明：
 *   09:15–09:30 集合竞价   15 秒一刷，顶栏标「集合竞价」+ 更新中说明
 *   09:30–11:30 / 13:00–15:00 连续交易   30 秒一刷
 *   其余时段拉长到 3~10 分钟，只为让收盘价落定
 */
function sessionPhase(d){
  const t = d || new Date();
  const w = t.getDay();
  if(w === 0 || w === 6) return 'weekend';
  const m = t.getHours() * 60 + t.getMinutes();
  if(m < 9*60+15) return 'pre';
  if(m < 9*60+30) return 'auction';
  if(m < 11*60+30) return 'open';
  if(m < 13*60) return 'noon';
  if(m < 15*60) return 'open';
  return 'closed';
}

const PHASE_META = {
  pre:     { name:'盘前',     tone:'',     tick: 0 },
  auction: { name:'集合竞价', tone:'warn', tick: 15000 },
  open:    { name:'交易中',   tone:'live', tick: 30000 },
  noon:    { name:'午间休市', tone:'',     tick: 180000 },
  closed:  { name:'已收盘',   tone:'',     tick: 600000 },
  weekend: { name:'休市',     tone:'',     tick: 0 }
};

function renderPhase(){
  const el = $('#mktPhase');
  if(!el) return sessionPhase();
  const ph = sessionPhase();
  const meta = PHASE_META[ph];
  el.className = 'mkt-phase' + (meta.tone ? ' ' + meta.tone : '');
  el.innerHTML = '<i></i>' + meta.name;
  el.title = meta.tick
    ? meta.name + ' · 每 ' + Math.round(meta.tick / 1000) + ' 秒自动刷新'
    : meta.name + ' · 不自动刷新';
  return ph;
}

/* 竞价 / 刚开盘时挂一条说明：现在拿到的是上一交易日的价，别让人误以为今天就这样了 */
let HINT_KEY = '';
function sessionHint(){
  const ph = sessionPhase();
  const key = ph + '|' + (state.preOpen ? 1 : 0);
  if(key === HINT_KEY) return;
  const cur = $('#srcErr');
  const mine = cur && cur.dataset.owner === 'session';
  if(cur && !mine) return;                 /* 有别的报错在，不抢它的位置 */
  HINT_KEY = key;
  if(ph === 'auction'){
    showSrcBar('集合竞价 · 数据更新中',
      '09:15–09:30 交易所只给竞价参考价，成交价要等 09:25 撮合、09:30 开盘才定。'
      + '界面每 15 秒自动取一次，价格会跟着变。', 'tip', '');
  }else if(ph === 'pre' && state.preOpen){
    showSrcBar('盘前 · 上一交易日收盘',
      '还没开盘，现在显示的是上一交易日收盘价。09:15 集合竞价后自动切到今天的行情。', 'tip', '');
  }else if(ph === 'open' && state.preOpen){
    showSrcBar('开盘 · 数据更新中',
      '刚开盘，行情接口还在切今天的快照。每 30 秒自动刷新，不用手动点。', 'tip', '');
  }else{
    if(mine) clearSrcError();              /* 只收拾自己挂上去的那条 */
    return;
  }
  const b = $('#srcErr');
  if(b) b.dataset.owner = 'session';
}

/* 别的提示（盘前补数据进度等）挂上来之后，也归「时段条」管，
 * 这样 09:15 一到就能被竞价提示顶掉，不会一直挂着旧话 */
function ownBar(){ const b = $('#srcErr'); if(b) b.dataset.owner = 'session'; HINT_KEY = ''; }

let TICK_AT = 0;
async function tickRefresh(){
  const meta = PHASE_META[sessionPhase()];
  if(!meta.tick) return;
  if(Date.now() - TICK_AT < meta.tick) return;
  if(state.loading || !UNIVERSE.length) return;
  if(!state.sourceCfg || !state.sourceCfg.type) return;
  if(state.tradeDate) return;              /* 在看历史交易日，别把数据刷回今天 */
  if(document.hidden) return;              /* 窗口在后台就别刷了 */
  TICK_AT = Date.now();
  const keep = state.selected && state.selected.code;
  try{
    const rows = await AlphaData.load(state.sourceCfg);
    if(!rows || !rows.length) return;
    UNIVERSE = rows;
    nameBookFill(rows);          /* 名称字典：给没名字的行 / 旧历史记录兜底 */
    state.loadedAt = new Date();
    state.preOpen = !!(rows[0] && rows[0].preOpen);
    /* 新一批行对象身上没有 ztLast / ztDays / ztBoard —— 涨停历史已经在手就先贴回去。
     * 不贴的话，自动刷新跑一次，A+B / A+C 这些按「距最近涨停」分池的池子就全空了
     * （ensureZtHist 见 ZT_HIST.ok 为真会直接返回，不会自己补），
     * 玄学那边按池子起卦也会跟着变成「这个池子今天是空的」。 */
    if(ZT_HIST && ZT_HIST.ok) applyZtHist(ZT_HIST);
    try{ await applyVolRatio(rows); }catch(e){ /* 缓存没铺满就先不算 */ }
    if(keep) state.selected = UNIVERSE.find(x => x.code === keep) || null;
    refresh();
    updateSourceBar(state.sourceCfg, rows.length);
    renderPhase();
    sessionHint();
  }catch(e){ /* 网络抖一下就算了，下一轮再来 */ }
}

function startAutoRefresh(){
  renderPhase();
  sessionHint();
  setInterval(() => { renderPhase(); tickRefresh(); }, 5000);
  document.addEventListener('visibilitychange', () => {
    if(!document.hidden){ TICK_AT = 0; renderPhase(); tickRefresh(); }
  });
}

/* ================= 量比：用本地日 K 的 5 日均量现算 ================= */
function tradingMinutes(d){
  const t = d || new Date();
  const m = t.getHours() * 60 + t.getMinutes();
  const O1 = 9*60+30, C1 = 11*60+30, O2 = 13*60, C2 = 15*60;
  if(m <= O1) return 0;
  if(m <= C1) return m - O1;
  if(m <= O2) return 120;
  if(m <= C2) return 120 + (m - O2);
  return 240;
}

let VOL5_N = 0;

async function applyVolRatio(rows){
  if(!rows || !rows.length) return 0;
  let pack = null;
  try{ pack = await AlphaData.vol5(); }catch(e){ return 0; }
  const map = (pack && pack.map) || {};
  VOL5_N = pack && pack.n ? pack.n : Object.keys(map).length;
  if(!Object.keys(map).length) return 0;

  const mins = state.preOpen ? 240 : tradingMinutes(new Date());
  if(!(mins > 0)) return 0;          // 09:30 之前算不了，交给盘前那条路

  let hit = 0;
  rows.forEach(s=>{
    const p = map[s.code];
    if(!p) return;
    /* 盘前：p[0] 是「最后一天之前 5 天」，量用那天的全天量
     * 盘中：p[1] 是「今天之前 5 天」，量用今天的实时累计量 */
    const sum5 = state.preOpen ? p[0] : p[1];
    const vol  = state.preOpen ? p[2] : s.volume;
    if(!(sum5 > 0) || !(vol > 0)) return;
    const avg5 = sum5 / 5;                       // 手
    const vr = vol * 240 / (avg5 * mins);
    if(!isFinite(vr) || vr <= 0) return;
    s.volRatio = +vr.toFixed(2);
    if(s.est) s.est.volRatio = false;
    hit++;
  });
  return hit;
}

async function applySource(cfg, silent){
  setLoading(true, '正在拉取行情数据…');
  try{
    const t0 = performance.now();
    /* 组合模式：TdxQuant / TickFlow 都是按代码查，一次最多 80 只，
     * 所以把「自选 + 策略池 + 当前结果头部」作为补数据的目标，不是全市场 */
    if(cfg.type === 'multi'){
      const focus = [];
      const push = c=>{ const k = String(c||'').replace(/\D/g,'').slice(-6); if(k && focus.indexOf(k) < 0) focus.push(k); };
      getWatch().forEach(push);
      try{ (getPool() || []).forEach(p=>(p.codes || []).forEach(push)); }catch(e){}
      (state.results || []).slice(0, 40).forEach(s=>push(s.code));
      cfg.comboFocus = focus.slice(0, 80);
    }
    const rows = await AlphaData.load(cfg);
    state.latency = performance.now() - t0;
    if(!rows || !rows.length) throw new Error('数据源返回空列表');

    UNIVERSE = rows;
    nameBookFill(rows);   /* 名称字典：之后无论怎么渲染（池子 / 历史 / 存档）都补得上 */
    state.sourceCfg = cfg;
    state.loadedAt = new Date();
    resetZtHist();   /* 换了源 / 换了日期，之前的涨停轨迹不能接着用 */
    resetB2();       /* 均线同理：换了源，前 30 名和日K都要重算 */
    /* 盘前：快照里只有昨收，没有涨跌幅。先定下来，量比要用它选口径 */
    state.preOpen = !!(rows[0] && rows[0].preOpen);
    /* 量比：三家数据源都不给，以前填常数 1 导致「量比 > 1.5」永远 0 只。
     * 现在用本地日K缓存的 5 日均量现算，是真实值。算不出来就保持空，不编。 */
    try{ await applyVolRatio(rows); }catch(e){ /* 缓存没铺满就先不算 */ }
    /* 估算字段取「全部标的的并集」：老版本只看第一只，第一只恰好没估算字段时全表都不标「估」 */
    const estSet = new Set();
    rows.forEach(r=>Object.keys(r.est || {}).forEach(k=>estSet.add(k)));
    state.estFields = estSet;
    /* estFields 是并集：只要有票缺就算。missFields 才是「整列都没有」，
     * 这种字段上的条件必然把全表筛空，得在条件行上直接标出来。 */
    /* 只有「缺了就填成常数」的字段才会把条件筛空：
     * volRatio 恒为 1、mainInflow 恒为 0。
     * ma20Dev / rsi / high20 虽然也是估的，但值会随涨跌幅变化，条件仍然有意义。 */
    const missSet = new Set();
    ['volRatio', 'mainInflow'].forEach(k=>{
      if(rows.length && rows.every(r => r.est && r.est[k])) missSet.add(k);
    });
    state.missFields = missSet;
    state.selected = null;

    clearSrcError();
    if(state.preOpen){
      showSrcBar('盘前',
        '还没开盘，现在显示的是上一交易日收盘价。涨跌幅 / 换手 / 量比要等 09:15 集合竞价后才有。',
        'tip', '');
      ownBar();
    }
    renderConds();
    refresh();
    updateSourceBar(cfg, rows.length);
    setLoading(false);
    /* 盘前：实时接口只有昨收，用日K把上一交易日的涨跌幅补出来（异步，不挡界面） */
    if(state.preOpen) backfillPrevDay(rows);
    /* 刚配好数据源：情绪温度计 / 连板梯队如果正开着，立刻补上 */
    if(VIEW === 'market') moodFetch(true);
    if(VIEW === 'ladder'){ ladFetch(true); ladCounts(); }
    if(!silent){
      const s = cfg.type === 'multi' && AlphaData.comboStat ? AlphaData.comboStat() : null;
      toast(s
        ? '组合加载 ' + rows.length + ' 只 · ' + ({ em:'东财', fuyao:'扶摇', sina:'新浪' }[s.main] || s.main)
          + ' 打底' + (s.ths ? ' · 同花顺补 ' + s.ths : '') + ' · Tdx 补 ' + s.tdx + ' · TF 补 ' + s.tf
        : '已加载 '+rows.length+' 只 · '+AlphaData.meta[cfg.type].name);
    }
    return true;
  }catch(e){
    setLoading(false);
    console.error('[alpha] 数据加载失败', e);
    /* 扶摇 / 组合模式偶发超时，整屏空着很难受。新浪免 Key 且稳，
     * 自动顶一轮先把行情显示出来，并在顶部说明「这次是兜底数据」。
     * 只兜一次，兜底也失败就老老实实报错。 */
    if(!applySource._fb && cfg && cfg.type !== 'sina' && cfg.type !== 'custom'){
      applySource._fb = true;
      try{
        const ok = await applySource({ type:'sina', limit:6000 }, true);
        applySource._fb = false;
        if(ok){
          showSrcBar('主数据源不可用，已临时切到新浪',
            '「' + (AlphaData.meta[cfg.type] ? AlphaData.meta[cfg.type].name : cfg.type)
            + '」这次没响应（' + String(e.message || e).slice(0, 40) + '），先显示新浪的行情。'
            + '它只给现价 / 涨跌幅 / 换手 / 成交额，量比用本地日K算，五档盘口和行业没有。',
            'tip', '');
          return true;
        }
      }catch(e2){ applySource._fb = false; }
    }
    failSource(cfg, e);
    if(!silent) toast('加载失败：'+e.message);
    return false;
  }
}

/* ---------- 配置弹窗 ---------- */
let modalType = 'em';

function setTab(type){
  modalType = type;
  document.querySelectorAll('#srcTabs button').forEach(b=>{
    b.classList.toggle('on', b.dataset.type===type);
  });
  document.querySelectorAll('.src-pane').forEach(p=>{
    p.hidden = p.dataset.pane !== type;
  });
}

function readForm(){
  const cfg = {
    type: modalType, limit: 300, token: '',
    refreshToken: '', thsToken: '',
    host: 'ft.10jqka.com.cn', codes: '',
    custom: { url:'', method:'GET', headers:{}, path:'' }
  };
  if(modalType === 'em') cfg.limit = Number($('#emLimit').value);
  if(modalType === 'ts'){
    cfg.token = $('#tsToken').value.trim();
    cfg.limit = Number($('#tsLimit').value);
  }
  if(modalType === 'ths'){
    cfg.refreshToken = $('#thsRefresh').value.trim();
    cfg.host = $('#thsHost').value.trim() || 'ft.10jqka.com.cn';
    cfg.codes = $('#thsCodes').value.replace(/\s+/g, ' ').trim();
  }
  if(modalType === 'custom'){
    let headers = {};
    const h = $('#cuHeader').value.trim();
    if(h){
      try { headers = JSON.parse(h); }
      catch(e){ throw new Error('请求头不是合法 JSON'); }
    }
    cfg.custom = {
      url: $('#cuUrl').value.trim(),
      method: $('#cuMethod').value,
      headers: headers,
      path: $('#cuPath').value.trim()
    };
  }
  return cfg;
}

function syncProxy(){
  if(location.protocol === 'file:'){
    AlphaData.setProxy($('#proxyAddr').value.trim() || 'http://127.0.0.1:5173');
  }
}

async function testConn(){
  const msg = $('#testMsg');
  const btn = $('#btnTest');
  let cfg;
  try { cfg = readForm(); }
  catch(e){ msg.className = 'test-msg err'; msg.textContent = e.message; return; }

  msg.className = 'test-msg';
  msg.textContent = '正在测试连接…';
  btn.disabled = true;
  try{
    syncProxy();
    const rows = await AlphaData.load(cfg);
    if(!rows.length) throw new Error('返回 0 条数据');
    const s = rows[0];
    msg.className = 'test-msg ok';
    msg.textContent = '连接成功 · ' + rows.length + ' 条 · 示例 ' + s.name + ' '
      + s.price.toFixed(2) + ' (' + signed(s.chg) + '%)';
  }catch(e){
    msg.className = 'test-msg err';
    msg.textContent = '失败：' + e.message;
  }finally{
    btn.disabled = false;
  }
}

async function applyConn(){
  const msg = $('#testMsg');
  let cfg;
  try { cfg = readForm(); }
  catch(e){ msg.className = 'test-msg err'; msg.textContent = e.message; return; }

  if(cfg.type === 'ts' && !cfg.token){
    msg.className = 'test-msg err';
    msg.textContent = '请先填写 Tushare Token';
    return;
  }
  if(cfg.type === 'ths' && !cfg.refreshToken){
    msg.className = 'test-msg err';
    msg.textContent = '请先填写同花顺 refresh_token';
    return;
  }
  if(cfg.type === 'custom' && !cfg.custom.url){
    msg.className = 'test-msg err';
    msg.textContent = '请先填写自定义接口地址';
    return;
  }

  syncProxy();
  const prev = AlphaData.getConfig();
  const merged = Object.assign({}, prev, cfg);
  merged.custom = Object.assign({}, prev.custom, cfg.custom);
  AlphaData.saveConfig(merged);
  closeSettings();
  await applySource(merged, false);
}

/* ---------- 设置页 ---------- */
$('#btnSettings').addEventListener('click', ()=>openSettings('net'));
$('#railSettings').addEventListener('click', ()=>openSettings('net'));
/* 底栏那颗主题图标是按钮里的「按钮」：点它只换主题，别顺带把设置面板打开 */
const rfThemeBtn = $('#railSettings .rf-theme');
if(rfThemeBtn) rfThemeBtn.addEventListener('click', e=>{ e.stopPropagation(); cycleTheme(); });
$('#setClose').addEventListener('click', closeSettings);
$('#setNav').addEventListener('click', e=>{
  const b = e.target.closest('button');
  if(b) setPane(b.dataset.sec);
});
$('#btnApply') && $('#btnApply').addEventListener('click', applyConn);
$('#netSave').addEventListener('click', saveNet);
$('#btnDiag').addEventListener('click', runDiag);
$('#btnClearCache').addEventListener('click', ()=>{
  if(window.AlphaData && AlphaData.clearCache) AlphaData.clearCache();
  toast('缓存已清空');
});
document.querySelectorAll('.sw[data-key]').forEach(el=>{
  el.addEventListener('click', ()=>{
    el.classList.toggle('on');
    const on = el.classList.contains('on');
    if(el.dataset.key === 'gzip') SET.net.gzip = on;
    if(el.dataset.key === 'cacheOn') SET.net.cacheOn = on;
    writeSettings(); applySettings();
  });
});
$('#segScheme').addEventListener('click', e=>{
  const b = e.target.closest('button'); if(b) setScheme(b.dataset.v);
});
$('#segDensity').addEventListener('click', e=>{
  const b = e.target.closest('button'); if(b) setDensity(b.dataset.v);
});
$('#segScale').addEventListener('click', e=>{
  const b = e.target.closest('button'); if(b) applyScale(b.dataset.v);
});
$('#segIntro').addEventListener('click', e=>{
  const b = e.target.closest('button'); if(!b) return;
  SET.ui.intro = b.dataset.v;
  writeSettings();
  applySettings();
  if(SET.ui.intro === 'once') lsSet('alpha.introSeen', '1');
  toast(SET.ui.intro === 'off' ? '启动视频已关闭'
      : (SET.ui.intro === 'once' ? '下次启动直接进主界面，片头不再播' : '每次启动都会播放片头'));
});
$('#segTheme').addEventListener('click', e=>{
  const b = e.target.closest('button'); if(!b) return;
  applyTheme(b.dataset.v);
  writeSettings();
  toast('已切到' + themeOf(SET.ui.theme).n);
});
const _gdBtnEl = $('#btnGuide');
if(_gdBtnEl) _gdBtnEl.addEventListener('click', openGuide);   /* A 版里这个按钮已被服务端删掉 */
$('#gdClose').addEventListener('click', closeGuide);
$('#gdStart').addEventListener('click', closeGuide);
$('#guide').addEventListener('click', e=>{ if(e.target.id === 'guide') closeGuide(); });

/* 引导第一步说的是「怎么才拿到行情」，两端不一样：
 *   手机版（安卓壳）首启已经由本机服务塞好了新浪源，打开就有数据；
 *   桌面版刻意不替用户挑源（见 data.js getConfig 的注释），得去设置里点一下。
 * 同一份文案糊两端，必有一端是骗人的，所以按 UA 分叉。 */
(function(){
  const tip = $('#gdSrcTip');
  if(!tip) return;
  const mob = /AlphaAndroid/.test(navigator.userAgent);
  tip.innerHTML = mob
    ? '已经默认接好<b>新浪财经全市场实时行情</b>，打开就是真实数据，不用配任何东西。<br>想要五档盘口、分钟 K，再去「设置 → 数据源」填 TdxQuant / 扶摇 的 Key。'
    : '先去「设置 → 数据源」点一下<b>新浪财经</b>（免 Key、全市场实时快照），之后每次打开都会自动接上。<br>想要五档盘口、分钟 K，再填 TdxQuant / 扶摇 的 Key。';
})();

/* ---------- 免责声明 ---------- */
$('#discOk').addEventListener('click', discAgree);

/* ---------- AI 助手交互 ---------- */
$('#aiFab').addEventListener('click', ()=>{ AI_UI.open ? aiClose() : aiOpen(); });
$('#adClose').addEventListener('click', aiClose);
$('#adClear').addEventListener('click', ()=>{ AI_UI.msgs = []; aiRenderMsgs(); });
$('#adSend').addEventListener('click', ()=>aiAsk($('#adText').value));
$('#adText').addEventListener('keydown', e=>{
  if(e.key === 'Enter' && !e.shiftKey){ e.preventDefault(); aiAsk($('#adText').value); }
});
/* 输入框随字数长高（一行装不下就长，最多 5 行左右） */
$('#adText').addEventListener('input', e=>{
  const t = e.target;
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 120) + 'px';
});
$('#adQuick').addEventListener('click', e=>{
  const b = e.target.closest('[data-q]');
  if(b) aiAsk(b.dataset.q);
});
$('#adBody').addEventListener('click', e=>{
  const a = e.target.closest('[data-applyplan]');
  if(a){ aiApplyPlan(Number(a.dataset.applyplan)); return; }
  const s = e.target.closest('[data-saveplan]');
  if(s){ aiSavePlan(Number(s.dataset.saveplan)); }
});
/* Ctrl/Cmd + K 呼出助手（输入框里按不抢） */
document.addEventListener('keydown', e=>{
  if($('#disc')) return;              /* 免责声明没同意前，快捷键一律不响应 */
  if((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k'){
    const t = e.target;
    if(t && /^(INPUT|TEXTAREA)$/.test(t.tagName)) return;
    e.preventDefault();
    AI_UI.open ? aiClose() : aiOpen();
  }
  if(e.key === 'Escape' && AI_UI.open) aiClose();
});
$('#selDigits').addEventListener('change', e=>setDigits(e.target.value));
$('#scanSave').addEventListener('click', ()=>{
  SET.scan.strong = clamp(Number($('#scanStrong').value)||85, 50, 99);
  SET.scan.limit = clamp(Number($('#scanLimit').value)||0, 0, 500);
  writeSettings(); applySettings(); fillSettingsForm();
  toast('筛选参数已保存');
});
$('#btnExportCfg').addEventListener('click', exportConfig);
$('#btnImportCfg').addEventListener('click', ()=>$('#fileCfg').click());
$('#fileCfg').addEventListener('change', e=>{
  if(e.target.files && e.target.files[0]) importConfig(e.target.files[0]);
  e.target.value = '';
});
$('#btnReset').addEventListener('click', resetConfig);

/* ---------- AI 设置 ---------- */
$('#aiProviders').addEventListener('click', e=>{
  const b = e.target.closest('[data-p]');
  if(!b) return;
  SET.ai.provider = b.dataset.p;
  const pr = AI_PROVIDERS.find(x=>x.id === b.dataset.p);
  if(pr){
    if(pr.base) SET.ai.base = pr.base;
    SET.ai.model = (pr.models && pr.models[0]) || '';
    if(pr.mode !== 'both') SET.ai.mode = pr.mode;
  }
  writeSettings(); fillAiForm();
});
$('#aiMode').addEventListener('click', e=>{
  const b = e.target.closest('button');
  if(b && b.dataset.mode) setAiMode(b.dataset.mode);
});
$('#aiShowKey').addEventListener('click', ()=>{
  const el = $('#aiKey');
  el.type = el.type === 'password' ? 'text' : 'password';
  $('#aiShowKey').classList.toggle('on', el.type === 'text');
});
$('#aiKey').addEventListener('input', paintKeyHint);
$('#aiUaSw').addEventListener('click', ()=>{
  $('#aiUaSw').classList.toggle('on');
  $('#aiUaRow').hidden = !$('#aiUaSw').classList.contains('on');
});
$('#aiUaRand').addEventListener('click', ()=>{
  $('#aiUa').value = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'
    + (120 + Math.floor(Math.random()*10)) + '.0.0.0 Safari/537.36';
});
$('#aiSave').addEventListener('click', saveAi);
$('#aiTest').addEventListener('click', testAi);
$('#aiTestTop').addEventListener('click', testAi);
$('#aiTryOpen').addEventListener('click', ()=>{ closeSettings(); aiOpen(); });
$('#aiClear').addEventListener('click', clearAi);
$('#aiReload').addEventListener('click', reloadAiConfig);
$('#aiCopyPath').addEventListener('click', copyAiPath);
$('#aiAdvHead').addEventListener('click', ()=>{
  const box = $('#aiAdvBody');
  box.hidden = !box.hidden;
  $('#aiAdvHead').classList.toggle('open', !box.hidden);
});/* ---------- 视图与页面交互 ---------- */
$('#viewNav').addEventListener('click', e=>{
  const b = e.target.closest('button');
  if(b) setView(b.dataset.view);
});
['mkUp','mkDown','mkFlow'].forEach(id=>{
  const el = document.getElementById(id);
  if(el) el.addEventListener('click', e=>{
    const r = e.target.closest('[data-code]');
    if(r) pickStock(r.dataset.code);
  });
});
$('#monTabs').addEventListener('click', e=>{
  const b = e.target.closest('button');
  if(!b) return;
  MON_KIND = b.dataset.mon;
  document.querySelectorAll('#monTabs button').forEach(x=>x.classList.toggle('on', x === b));
  renderMonitor();
});
$('#monChips').addEventListener('click', e=>{
  const b = e.target.closest('.chip-btn');
  if(!b) return;
  MON_CHIP = b.dataset.chip;
  renderMonitor();
});
$('#monBody').addEventListener('click', e=>{
  const tr = e.target.closest('tr[data-code]');
  if(tr) pickStock(tr.dataset.code);
});
/* ---------- 连板梯队交互 ---------- */
$('#ldKind').addEventListener('click', e=>{
  const b = e.target.closest('button[data-ld-kind]');
  if(!b) return;
  LAD.kind = b.dataset.ldKind;
  LAD.closed = {};
  ladSave();
  const cur = LAD.data[LAD.kind];
  if(cur && cur.date === (LAD.date || ladToday())) renderLadder();
  else ladFetch(true);
  ladCounts();
});
$('#ldBoard').addEventListener('click', e=>{
  const b = e.target.closest('button[data-ld-board]');
  if(!b) return;
  LAD.board = b.dataset.ldBoard;
  ladSave();
  renderLadder();
});
$('#ldDateBtn').addEventListener('click', ()=>{
  const inp = $('#ldDate');
  inp.value = (LAD.date || ladToday()).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
  if(inp.showPicker){ try{ inp.showPicker(); return; }catch(e){} }
  inp.style.display = 'block'; inp.focus(); inp.click();
});
$('#ldDate').addEventListener('change', e=>{
  const v = String(e.target.value || '').replace(/\D/g, '');
  e.target.style.display = 'none';
  if(!v) return;
  LAD.date = v;
  ladSave();
  ladFetch(true);
  ladCounts();
});
$('#ldReload').addEventListener('click', ()=>{ ladFetch(true); ladCounts(); });
$('#ldBody').addEventListener('click', e=>{
  const h = e.target.closest('.ld-sec-h');
  if(h){
    const sec = h.parentElement;
    const lv = sec.dataset.lv;
    sec.classList.toggle('open');
    if(sec.classList.contains('open')) delete LAD.closed[lv]; else LAD.closed[lv] = true;
    ladSave();
    return;
  }
  const card = e.target.closest('.ld-card');
  if(!card) return;
  const code = card.dataset.code;
  if(UNIVERSE.some(s=>s.code === code)){ pickStock(code); return; }
  if(!isWatched(code)) toggleWatch(code);
  renderWatch();
  toast('已加入自选：' + code + '（不在当前样本池，自选里能看到它）');
});
$('#watchAdd').addEventListener('click', addWatchByInput);
$('#watchInput').addEventListener('keydown', e=>{ if(e.key === 'Enter') addWatchByInput(); });

/* 自选工具条：搜索 / 筛选 / 导出 / 视图 / 列设置 / 刷新 */
$('#watchSearch').addEventListener('input', e=>{ WSTATE.q = e.target.value; renderWatch(); });
$('#watchView').addEventListener('click', e=>{
  const b = e.target.closest('button[data-wv]');
  if(!b) return;
  WSTATE.mode = b.dataset.wv;
  wstateSave();
  renderWatch();
});
$('#watchFilter').addEventListener('click', e=>{ e.stopPropagation(); openWatchFilter(e.currentTarget); });
$('#watchCols').addEventListener('click', e=>{ e.stopPropagation(); openWatchCols(e.currentTarget); });
$('#watchExport').addEventListener('click', watchExport);
$('#watchReload').addEventListener('click', async ()=>{
  const cfg = AlphaData.getConfig();
  if(!cfg.type){ toast('还没有配置数据源'); openSettings('source'); return; }
  const btn = $('#watchReload');
  btn.classList.add('on');
  await applySource(cfg, true);
  btn.classList.remove('on');
  toast('已刷新');
});

/* 看盘页可点的卡片 / 标题：统一在这里收口，别给每张卡单独挂监听 */
document.addEventListener('click', e=>{
  const hit = e.target && e.target.closest ? e.target.closest('[data-rank]') : null;
  if(hit) openRank(hit.dataset.rank);
});
$('#watchClear') && $('#watchClear').addEventListener('click', ()=>{
  setWatch([]); renderWatch(); toast('自选已清空');
});
/* 自选：表格行、卡片、删除按钮都走这一处委托
 * 点一行 = 就地弹详情抽屉（sdOpen），不再整页跳到选股；想去看全屏的选股上下文，
 * 抽屉里的详情本身就能点，或者从左侧导航过去。 */
$('#watchPane').addEventListener('click', e=>{
  const del = e.target.closest('[data-del]');
  if(del){
    e.stopPropagation();
    toggleWatch(del.dataset.del);
    renderWatch();
    /* 抽屉正好开着这一只：把里面的「已在自选」也跟着翻成「加入自选」 */
    if(SD.open && del.dataset.del === state.selected) renderDetail();
    return;
  }
  const card = e.target.closest('[data-code]');
  if(card) sdOpen(card.dataset.code);
});
$('#poolNew').addEventListener('click', ()=>openPoolForm());
$('#poolFromNow').addEventListener('click', ()=>{
  openPoolForm();
  $('#pfUseNow').checked = true;
});
$('#pfCancel').addEventListener('click', ()=>{ $('#poolForm').hidden = true; });
$('#pfSave').addEventListener('click', ()=>{
  const name = ($('#pfName').value||'').trim();
  if(!name){ toast('先给策略起个名字'); $('#pfName').focus(); return; }
  savePool(name, ($('#pfDesc').value||'').trim(), $('#pfUseNow').checked);
  $('#poolForm').hidden = true;
  $('#pfName').value = ''; $('#pfDesc').value = '';
});
$('#poolWrap').addEventListener('click', e=>{
  const s = e.target.closest('[data-scan]');
  if(s){ scanPool(Number(s.dataset.scan)); return; }
  const a = e.target.closest('[data-apply]');
  if(a){ applyPool(Number(a.dataset.apply)); return; }
  const d = e.target.closest('[data-del]');
  if(d){
    const pool = getPool();
    const name = pool[Number(d.dataset.del)] ? pool[Number(d.dataset.del)].name : '';
    if(name && !confirm('删除策略「' + name + '」？')) return;
    pool.splice(Number(d.dataset.del), 1);
    setPool(pool); renderPool();
  }
});
$('#detail').addEventListener('click', e=>{
  /* 玄学块上的「看排盘详情」：把玄学面板拉起来，直接落在这一只的详情上。
   * 榜收起来也照样能跳 —— XY.rows 一直在，不用重新起卦。 */
  const xl = e.target.closest('[data-xylook]');
  if(xl){
    const hit = xyRowOf(xl.dataset.xylook);
    if(!hit){ toast('这一期的玄学榜里没有这只票，重算一下再看'); return; }
    const box = $('#xy'); if(box) box.hidden = false;
    XY.open = true; XY.view = 'detail'; XY.sel = hit.r;
    const bt = $('#xyBtn'); if(bt) bt.classList.add('on');
    xyRender();
    const yb = $('#xyBody'); if(yb) yb.scrollTop = 0;
    return;
  }
  const w = e.target.closest('[data-watch]');
  if(w){
    const on = toggleWatch(w.dataset.watch);
    renderDetail();
    if(VIEW === 'watch') renderWatch();
    toast(on ? '已加入自选' : '已移出自选');
    return;
  }

  /* 消息面：切组 / 展开 / 刷新 / AI 汇总 —— 只重绘这一块，不动整个详情面板 */
  const tab = e.target.closest('[data-nwt]');
  if(tab){ NWS.tab = tab.dataset.nwt; NWS.open = false; nwsPaint(); return; }
  const act = e.target.closest('[data-nw]');
  if(!act) return;
  const s = nwsCur();
  if(!s) return;
  if(act.dataset.nw === 'more'){ NWS.open = !NWS.open; nwsPaint(); return; }
  if(act.dataset.nw === 'refresh'){ NWS.ai[s.code] = null; nwsFetch(s, true); return; }
  if(act.dataset.nw === 'ai'){ nwsAi(); }
});

document.addEventListener('keydown', e=>{
  if(e.key === 'Escape' && $('#settings').classList.contains('show')) closeSettings();
});

$('#factorWrap').addEventListener('input', e=>{
  const r = e.target.closest('.fac-range');
  if(!r) return;
  state.weights[r.dataset.k] = Number(r.value);
  renderWeights();
  computeScores();
  sortResults();
  renderStats(); renderTable(); renderDetail();
  renderFactor();
});

/* ================= 设置 ================= */
const LS_SET = 'alpha.settings';
const LS_INTRO_MIG = 'alpha.introMigratedToAlways';  /* 片头默认值从 once 迁回 always 的一次性标记 */
const SET_DEF = {
  net:  { timeout:20, batch:45, retry:1, gzip:true, cache:60, cacheOn:true },
  scan: { strong:85, limit:0 },
  ui:   { scheme:'cn', digits:2, density:'normal', intro:'always', theme:'dark' },
  ai:   { provider:'deepseek', base:'https://api.deepseek.com', model:'deepseek-chat',
          mode:'chat', effort:'',
          key:'', ua:true, uaText:'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          temp:0.3, maxTokens:16384, ctx:128000, rounds:100, timeout:60, retry:1 }
};
let SET = readSettings();

function readSettings(){
  const d = JSON.parse(JSON.stringify(SET_DEF));
  try{
    const raw = JSON.parse(localStorage.getItem(LS_SET)||'null');
    if(raw) ['net','scan','ui','ai'].forEach(k=>{ if(raw[k]) Object.assign(d[k], raw[k]); });
    if(!d.ui.intro) d.ui.intro = 'always';
    /* 片头默认值走了一圈：最早是 always → 为省 6.8 秒启动时间被自动改成 once
     * （老版本那次迁移把 once 写进了每个老配置里）→ 现在改回 always。
     * 迁移条件只看「值是 once 且没迁过」：这样无论 once 是旧默认落下来的、
     * 还是老版本自动写进去的，都会在升级后第一次启动恢复成每次播放；
     * 迁过一次就写 LS_INTRO_MIG，之后用户在设置里选「只播一次」不会被再改回去。
     * 「不播」(off) 不动 —— 那是用户明确关掉的。 */
    if(d.ui.intro === 'once' && !localStorage.getItem(LS_INTRO_MIG)){
      d.ui.intro = 'always';
      lsSet(LS_INTRO_MIG, '1');
      try{ localStorage.setItem(LS_SET, JSON.stringify(Object.assign({}, raw || {}, { ui: Object.assign({}, (raw && raw.ui) || {}, { intro: 'always' }) }))); }catch(e){}
    }
    if(!d.ui.theme) d.ui.theme = 'dark';
  }catch(e){}
  return d;
}
function writeSettings(){ lsSet(LS_SET, JSON.stringify(SET)); }

function cssv(n, def){
  const v = getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  return v || def;
}
function upColor(){ return cssv('--up','#f0455a'); }
function downColor(){ return cssv('--down','#0fb87f'); }
function px(v){ return Number(v||0).toFixed(SET.ui.digits||2); }
/* 涨跌幅。null 表示「这个时点没有」（盘前），显示「—」而不是 +0.00% */
function pct(v){
  if(v === null || v === undefined || v === '') return '—';
  return (v>0?'+':'')+Number(v).toFixed(2)+'%';
}
function clsOf(v){ return v>0?'up':(v<0?'down':'flat'); }

function applySettings(){
  if(window.AlphaData && AlphaData.setNet){
    AlphaData.setNet({
      timeout: SET.net.timeout,
      batch: SET.net.batch,
      retry: SET.net.retry,
      gzip: SET.net.gzip,
      cache: SET.net.cacheOn ? SET.net.cache : 0
    });
  }
  /* 涨跌色只决定「谁套谁」，色值本身由主题给（--up0 红 / --dn0 绿）。
   * 早先这里写死 #f0455a / #0fb87f，换浅色主题后这两个高饱和色在浅底上发飘，
   * 而且主题改了它们不跟着改。 */
  const root = document.documentElement.style;
  if(SET.ui.scheme === 'us'){
    root.setProperty('--up', 'var(--dn0)');
    root.setProperty('--down', 'var(--up0)');
  }else{
    root.setProperty('--up', 'var(--up0)');
    root.setProperty('--down', 'var(--dn0)');
  }
  document.body.dataset.density = SET.ui.density || 'normal';
  if(UNIVERSE.length) refresh();
}

/* ---------- 主题 ---------- */
const THEMES = [
  { k:'dark',  n:'夜间模式', i:'\u263e', d:'深色底，默认，夜里盯盘不刺眼' },
  { k:'light', n:'日间模式', i:'\u2600', d:'浅色底，白天在亮环境里更清楚' },
  { k:'eye',   n:'护眼模式', i:'\u25d1', d:'豆沙绿纸感底，长时间看屏幕不累' }
];
function themeOf(k){ return THEMES.find(t=>t.k===k) || THEMES[0]; }

function applyTheme(k){
  const t = themeOf(k);
  SET.ui.theme = t.k;
  const html = document.documentElement;
  if(t.k === 'dark') html.removeAttribute('data-theme');
  else html.dataset.theme = t.k;
  /* 浏览器自带的滚动条、输入框、下拉框也跟着换，不然浅色页面里会冒出深色滚动条 */
  html.style.colorScheme = t.k === 'dark' ? 'dark' : 'light';
  document.querySelectorAll('#segTheme button').forEach(b=>b.classList.toggle('on', b.dataset.v===t.k));
  const foot = $('#railSettings');
  if(foot){
    foot.dataset.theme = t.k;
    const gl = foot.querySelector('.rf-theme');
    if(gl){ gl.textContent = t.i; gl.title = '当前：' + t.n + '，点一下换下一个'; }
  }
  /* 图表重画：网格色和坐标轴字是拼进 SVG 字符串的，不重画就还是上一个主题的色。
   * 这里只调纯渲染函数，不碰 setView —— 那条路会顺手重新拉一遍行情。 */
  try{
    if(VIEW === 'screen') renderTable();
    else if(VIEW === 'watch') renderWatch();
    else if(VIEW === 'market') renderMarket();
    else if(VIEW === 'ladder') renderLadder();
    else if(VIEW === 'factor') renderFactor();
    else if(VIEW === 'pool') renderPool();
    if(state.selected) renderDetail();
  }catch(e){}
}

/* 点底栏那个小图标：夜间 → 日间 → 护眼 → 夜间 */
function cycleTheme(){
  const i = THEMES.findIndex(t=>t.k === (SET.ui.theme || 'dark'));
  applyTheme(THEMES[(i + 1) % THEMES.length].k);
  writeSettings();
  toast('已切到' + themeOf(SET.ui.theme).n);
}

/* ---------- 设置页开关 ---------- */
function openSettings(sec){
  const cfg = AlphaData.getConfig();
  /* 新浪是内置免 Key 源，不在三家卡片里 → 卡片默认停在扶摇 */
  PROV.cur = (cfg.type && cfg.type !== 'sina') ? cfg.type : 'fuyao';
  renderSourcePane();
  if($('#proxyAddr')) $('#proxyAddr').value = AlphaData.getProxy();
  if($('#proxyRow')) $('#proxyRow').hidden = location.protocol !== 'file:';
  const msg = $('#testMsg');
  if(msg){ msg.textContent = ''; msg.className = 'test-msg'; }

  fillSettingsForm();
  $('#settings').classList.add('show');
  setPane(sec || 'net');
}
function closeSettings(){ $('#settings').classList.remove('show'); }

function setPane(sec){
  document.querySelectorAll('#setNav button').forEach(b=>b.classList.toggle('on', b.dataset.sec===sec));
  document.querySelectorAll('.set-pane').forEach(p=>p.classList.toggle('on', p.dataset.sec===sec));
  $('.set-main').scrollTop = 0;
  if(sec === 'ai'){ fillAiForm(); loadSecrets(true); }
  if(sec === 'net'){ renderProxyInfo(); if(!$('#diagBody').children.length) renderDiag([]); }
  if(sec === 'about') renderAbout();
}

function fillSettingsForm(){
  $('#netTimeout').value = SET.net.timeout;
  $('#netBatch').value = SET.net.batch;
  $('#netRetry').value = SET.net.retry;
  $('#netCache').value = SET.net.cache;
  $('#swGzip').classList.toggle('on', !!SET.net.gzip);
  $('#swCache').classList.toggle('on', !!SET.net.cacheOn);
  $('#scanStrong').value = SET.scan.strong;
  $('#scanLimit').value = SET.scan.limit;
  document.querySelectorAll('#segScheme button').forEach(b=>b.classList.toggle('on', b.dataset.v===SET.ui.scheme));
  document.querySelectorAll('#segDensity button').forEach(b=>b.classList.toggle('on', b.dataset.v===SET.ui.density));
  const sc = getUiScale();
  document.querySelectorAll('#segScale button').forEach(b=>b.classList.toggle('on', Number(b.dataset.v)===sc));
  document.querySelectorAll('#segIntro button').forEach(b=>b.classList.toggle('on', b.dataset.v===SET.ui.intro));
  $('#selDigits').value = String(SET.ui.digits);
}

/* ---------- 界面缩放 ---------- */
const LS_SCALE = 'alpha.uiscale';
function getUiScale(){
  const v = Number(localStorage.getItem(LS_SCALE) || 1);
  return (v >= 0.8 && v <= 1.6) ? v : 1;
}
function applyScale(v){
  const s = Number(v) || 1;
  lsSet(LS_SCALE, String(s));
  document.documentElement.style.setProperty('--ui-scale', s);
  /* 大字号下可用宽度变窄，给表格开个精简模式（隐藏次要列） */
  document.documentElement.classList.toggle('ui-lg', s >= 1.12);
  document.querySelectorAll('#segScale button').forEach(b=>b.classList.toggle('on', Number(b.dataset.v)===s));
}

/* ---------- 新手引导 ---------- */
const LS_GUIDED = 'alpha.guided';
function openGuide(){ $('#guide').hidden = false; }
function closeGuide(){
  $('#guide').hidden = true;
  if($('#gdNoMore').checked) lsSet(LS_GUIDED, '1');
}
function guideInit(){
  if(!localStorage.getItem(LS_GUIDED)) openGuide();
}

/* ---------- 启动页 ---------- */
const APP_VER = '1.5.47';            /* 版本号只写这一处：启动页和「关于」都从这里取 */

/* 安卓壳（见 android/）在 UA 尾巴上挂了 AlphaAndroid/1.0。
 * 手机上有几处要跟桌面分开：不放片头、引导文案不同 —— 都从这里判断，别各写各的。 */
const IS_ANDROID = /AlphaAndroid/.test(navigator.userAgent);

/* ---------- 版本闸门（离线版的「低两个版本打不开」） ----------
 * 发出去的 exe 是离线单文件，远端关不掉它，所以把规矩写进程序自己身上：
 *   · VER_TTL 给每个版本登记一个截止日，到点自己停住，不进主界面；
 *   · MIN_VER 是兜底红线，比它低的一律不看日期直接拦。
 * 发新版：往 VER_TTL 加一行，再把 MIN_VER 提到「新版本 - 2」。
 * 旧的 TTL 行不要删 —— 删了以后老包就查不到自己的日子了。
 * 效果：1.5.13 的截止日已过、1.5.14 也快到，所以「比我低两个版本」自然打不开。 */
/* 发过的版本，按时间顺序往后加。只在这里加一行，门槛就不用自己算：
 * 「低两个版本打不开」= MIN_VER 取 APP_VER 往前数第二个。 */
const VER_ORDER = ['1.5.13', '1.5.14', '1.5.15', '1.5.16', '1.5.17', '1.5.18', '1.5.19', '1.5.20', '1.5.21', '1.5.22', '1.5.23', '1.5.24', '1.5.25', '1.5.26', '1.5.27', '1.5.28', '1.5.29', '1.5.30', '1.5.31', '1.5.32', '1.5.33', '1.5.34', '1.5.35', '1.5.36', '1.5.37', '1.5.38', '1.5.39', '1.5.40', '1.5.41', '1.5.42', '1.5.43', '1.5.44', '1.5.45', '1.5.46', '1.5.47'];
const VER_TTL = {
  '1.5.13': '2026-10-31',
  '1.5.14': '2026-12-31',
  '1.5.15': '2026-11-15',
  '1.5.16': '2026-11-16',  /* A 版只活 10 天：每次打包按「今天 + 10 天」往上推 */
  '1.5.17': '2026-11-16',
  '1.5.18': '2026-11-16',
  '1.5.19': '2026-11-16',
  '1.5.20': '2026-11-16',
  '1.5.21': '2026-11-17',
  '1.5.22': '2026-11-18',
  '1.5.23': '2026-11-19',
  '1.5.24': '2026-11-20',
  '1.5.25': '2026-11-21',
  '1.5.26': '2026-11-22',
  '1.5.27': '2026-11-23',
  '1.5.28': '2026-11-24',
  '1.5.29': '2026-11-25',
  '1.5.30': '2026-11-26',
  '1.5.31': '2026-11-27',
  '1.5.32': '2026-11-28',
  '1.5.33': '2026-11-29',
  '1.5.34': '2026-11-30',
  '1.5.35': '2026-12-01',
  '1.5.36': '2026-12-02',
  '1.5.37': '2026-12-03',
  '1.5.38': '2026-12-04',
  '1.5.39': '2026-12-05',
  '1.5.40': '2026-12-06',
  '1.5.41': '2026-12-07',
  '1.5.42': '2026-12-08',
  '1.5.43': '2026-12-09',
  '1.5.44': '2026-12-10',
  '1.5.45': '2026-12-11',
  '1.5.46': '2026-11-18',
  '1.5.47': '2026-11-18'
};
/* 低两个版本：自动从 VER_ORDER 里往前数两位，忘了手动改也不会漏。
 * 表里查不到当前版本时，退回「补丁号 - 2」。 */
const _vi = VER_ORDER.indexOf(APP_VER);
const MIN_VER = _vi >= 2
  ? VER_ORDER[_vi - 2]
  : (function(){
      const p = verNum(APP_VER);
      return p[0] + '.' + p[1] + '.' + Math.max(0, p[2] - 2);
    })();
const APP_DL  = '';                  /* 最新版下载页；留空就不显示下载按钮，提示去要新版 */
const LS_SEEN = 'alpha.seenAt';      /* 见过的最大日期，用来识破「把系统时间调回去」 */

function verNum(v){ return String(v || '0').split('.').map(function(n){ return parseInt(n, 10) || 0; }); }
function verCmp(a, b){
  const A = verNum(a), B = verNum(b);
  for(let i = 0; i < 3; i++){ const d = (A[i] || 0) - (B[i] || 0); if(d) return d > 0 ? 1 : -1; }
  return 0;
}
function dayStr(d){
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/* 三种拦法：时间回拨 / 低于门槛 / 过了本版有效期。返回 {ok:true, left} 才放行。 */
function verGate(ST){
  /* 闸门只对「发出去的 A 版」有意义 —— 那个是给别人用的，远端关不掉它，
   * 只能让它到日子自己停、逼着回来要新版。除此之外都放行：
   *   · 0-1.exe / node server.js —— 自用开发版，一天改八遍，不该被自己的闸门挡；
   *   · 手机版 —— 自己编的包，同样没有「发新版回收旧版」这回事。
   * A 版的标记是服务端直接打在 <html data-ed="A"> 上的，同步就能读到，
   * 不赌 /api/ping 那次请求成没成。 */
  if(IS_ANDROID || document.documentElement.getAttribute('data-ed') !== 'A'){
    return { ok:true, left:null, ttl:'' };
  }
  const now = new Date();
  const today = dayStr(now);
  let seen = '';
  try{ seen = localStorage.getItem(LS_SEEN) || ''; }catch(e){}
  /* 见过的日期如果跑到一个月以后，一定是脏数据（换机器、系统时间错乱、或者调试时
   * 把日期往前拨过），留着它等于给自己判了个远期禁闭：每天都被按那一天算有效期，
   * 把时间改回来也解不开。这种情况直接丢掉重记 —— 一个月内的超前仍然照旧拦。 */
  if(seen && seen > today){
    const gap = (new Date(seen + 'T00:00:00') - new Date(today + 'T00:00:00')) / 86400000;
    if(gap > 30){ seen = ''; try{ localStorage.removeItem(LS_SEEN); }catch(e){} }
  }
  /* 取「今天」和「以前见过的最晚一天」里更晚的那个来算有效期。
   * 这样把系统时间调回去占不到便宜，但也不硬拦 —— 早先写成「时间比上次早就不给开」，
   * 结果有人系统时间本来错的、调准之后反而更早，越修越打不开，直接锁死。 */
  const eff = (seen && seen > today) ? seen : today;
  /* 1) 兜底红线 */
  if(verCmp(APP_VER, MIN_VER) < 0) return { ok:false, reason:'tooLow', min: MIN_VER };
  /* 2) 本版的截止日。
   * A 版的截止日不查表 —— 由服务端按 **exe 自己的文件时间 + 3 天** 算出来传进来，
   * 这样每打一次包就自动续 3 天，不用手工登记日期，也不会忘了登记。 */
  const ttl = (ST && ST.ttl) || VER_TTL[APP_VER] || '';
  if(ttl && eff > ttl) return { ok:false, reason:'expired', ttl: ttl, today: today, eff: eff, rolled: eff !== today };
  /* 见过更晚的日期就保留那个，别被改时间洗掉 */
  try{ if(!seen || today > seen) localStorage.setItem(LS_SEEN, today); }catch(e){}
  const left = ttl ? Math.round((new Date(ttl + 'T23:59:59') - now) / 86400000) : null;
  return { ok:true, left: left, ttl: ttl };
}

/* ================= A 版兑换码（第二道闸门） =================
 * 层次分工：
 *   verGate   —— 版本到期（3 天），过期连激活页都不给，直接让去换新版；
 *   licGate   —— 兑换码（5 天），没激活就停在这一页；
 *   服务端    —— 验 HMAC 签名、绑机器、写到期时间。前端只负责显示，
 *                而且不缓存「已激活」这种布尔：每次启动重问一次，
 *                改 localStorage 也不会凭空多出一个授权。
 */
function isEdA(){
  return !IS_ANDROID && document.documentElement.getAttribute('data-ed') === 'A';
}

/* 问一次授权状态。非 A 版直接返回 null，后面两个闸门都按老路走。 */
async function licState(){
  if(!isEdA()) return null;
  try{
    const r = await fetch('/api/lic/state', { cache: 'no-store' });
    const j = await r.json();
    return (j && j.ok) ? j : { offline: true };
  }catch(e){
    return { offline: true };
  }
}

/* 16 位按 4-4-4 分组，边打边分隔 —— 手抄长串最容易在这里串行 */
function licFmtTyping(v){
  const r = String(v || '').toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 16);
  return r.replace(/(.{4})(?=.)/g, '$1-');
}

function licShow(ST){
  const box = $('#lic');
  if(!box) return;
  box.hidden = false;
  try{ document.documentElement.classList.add('locked'); }catch(e){}
  const err = $('#licErr');
  if(err){ err.textContent = ''; err.classList.remove('ok'); }
  const hint = $('#licHint');
  if(hint){
    hint.textContent = (ST && ST.offline)
      ? '本机服务没响应 —— 兑换码要它来验。关掉重开一次试试。'
      : '没有码？联系作者要一个。';
  }
  /* 这份授权绑在别的机器上：说清楚，别让人以为码抄错了 */
  if(ST && ST.boundMid && ST.boundMid !== ST.mid){
    if(err) err.textContent = '这台机器上没有有效授权（上次那份绑在别的机器上）';
  }
  const inp = $('#licInput');
  if(inp){
    inp.value = '';
    inp.classList.remove('bad');
    setTimeout(()=>{ try{ inp.focus(); }catch(e){} }, 140);
  }
}

async function licActivate(){
  const inp = $('#licInput'), btn = $('#licGo'), err = $('#licErr');
  if(!inp || !btn) return;
  const raw = inp.value.replace(/[^0-9A-Za-z]/g, '');
  if(raw.length !== 16){
    if(err){ err.textContent = '兑换码是 16 位，格式像 XXXX-XXXX-XXXX-XXXX'; err.classList.remove('ok'); }
    inp.classList.add('bad');
    setTimeout(()=>inp.classList.remove('bad'), 700);
    return;
  }
  btn.disabled = true;
  const label = btn.textContent;
  btn.textContent = '正在验证…';
  try{
    const r = await fetch('/api/lic/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: raw })
    });
    const j = await r.json();
    if(j && j.ok){
      if(err){ err.textContent = '激活成功，正在进入…'; err.classList.add('ok'); }
      setTimeout(()=>{ try{ location.reload(); }catch(e){} }, 650);
      return;
    }
    if(err){ err.textContent = (j && j.error) || '激活失败，再试一次'; err.classList.remove('ok'); }
    inp.classList.add('bad');
    setTimeout(()=>inp.classList.remove('bad'), 700);
  }catch(e){
    if(err){ err.textContent = '本机服务没响应：' + (e && e.message ? e.message : '请求失败'); err.classList.remove('ok'); }
  }
  btn.disabled = false;
  btn.textContent = label;
}

(function licBind(){
  const inp = $('#licInput');
  if(!inp) return;
  inp.addEventListener('input', ()=>{
    const pos = inp.selectionStart === inp.value.length;
    inp.value = licFmtTyping(inp.value);
    if(pos) inp.setSelectionRange(inp.value.length, inp.value.length);
  });
  inp.addEventListener('keydown', e=>{
    if(e.key === 'Enter'){ e.preventDefault(); licActivate(); }
  });
  const go = $('#licGo');
  if(go) go.addEventListener('click', licActivate);
})();

function verGateShow(g){
  const box = $('#vgate'); if(!box) return;
  const now = new Date();
  const today = dayStr(now);
  const HINT_NEW = '换新版不会丢自选和策略 —— 那些存在本机配置目录里，新版打开还在。';
  /* 号码直接写成可点的 chip：点一下进剪贴板（全局 [data-copy] 委托），加好友不用手抄 */
  const CONTACT = '<b class="cn" data-copy="1974147300" title="点一下复制 QQ / 微信">'
    + 'QQ / 微信同号 1974147300</b>';
  let title = '这个版本已经不能用了', tag = '版本校验', body = '', hint = '';

  if(g.reason === 'tooLow'){
    title = '版本太旧，打不开了';
    body = '<div class="vg-rows">'
      + '<div class="vg-row"><span>你手上这个版本</span><b class="bad">v' + (g.cur || APP_VER) + '</b></div>'
      + '<div class="vg-row"><span>现在至少需要</span><b>v' + g.min + '</b></div>'
      + '</div>'
      + '<div class="vg-note">旧版的数据源接口和评分口径已经跟新版对不上，<b>继续用会给出错的数据</b>，'
      + '所以从这个版本起停用了。<br>'
      + '<b>联系作者更新版本</b>，要一个最新的 exe，覆盖旧的就行，不用卸载：<br>'
      + CONTACT + '</div>';
    hint = HINT_NEW;
  }else{
    title = '这个版本的体验期到了';
    body = '<div class="vg-rows">'
      + '<div class="vg-row"><span>当前版本</span><b>v' + APP_VER + '</b></div>'
      + '<div class="vg-row"><span>可用到</span><b class="bad">' + g.ttl + '</b></div>'
      + '<div class="vg-row"><span>今天</span><b>' + today + '</b></div>'
      + '</div>'
      + '<div class="vg-note">体验版按版本登记有效期，到日子自动停用，不是针对某一台机器。'
      + '<b>联系作者更新版本就恢复了</b>：<br>' + CONTACT
      + (g.rolled ? '<br>另外：本机今天的日期（' + g.today + '）比上次打开时还早，'
          + '有效期按上次的 ' + g.eff + ' 算，改系统时间绕不过去。' : '')
      + '</div>';
    hint = HINT_NEW;
  }

  $('#vgTitle').textContent = title;
  $('#vgTag').textContent = tag;
  $('#vgBody').innerHTML = body;
  const hintEl = $('#vgHint');
  hintEl.textContent = hint;

  const dl = $('#vgDl');
  if(APP_DL){
    dl.disabled = false;
    dl.textContent = '去下载最新版';
    dl.onclick = function(){ window.open(APP_DL, '_blank'); };
  }else{
    /* 没配下载页：按钮就干一件事 —— 把作者号码塞进剪贴板，然后说清楚下一步 */
    dl.disabled = false;
    dl.textContent = '联系作者更新';
    dl.onclick = function(){
      const v = '1974147300';
      try{ if(navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(v); }catch(e){}
      cnLegacyCopy(v);
      toast('已复制作者 QQ / 微信：' + v + ' —— 找他要最新的 exe，覆盖旧的就行');
    };
  }

  /* 片头是静态 HTML，init 提前返回时它还停在「正在启动…」，得先按掉 */
  const intro = document.getElementById('intro');
  if(intro){ intro.hidden = true; intro.style.display = 'none'; }

  box.hidden = false;
  try{ document.documentElement.classList.add('locked'); }catch(e){}
}
const INTRO_SRC  = 'media/intro-1920x1080.mp4';
const INTRO_POST = 'media/poster.jpg';
const INTRO_FAIL_MS = 4500;         /* 这么久还没起播就判失败，直接放行
                                     * （片源就在本机，正常机器 1 秒内就起播；
                                     *  原来 8 秒，遇上解不了 H.264 的机器就是干等 8 秒） */
const INTRO_VBAR = 72;              /* 视频段只走到进度条的 72%，剩下留给「进入界面」 */
const LS_INTRO_SEEN = 'alpha.introSeen';

let introDone = false;
let introEl = null, introBar = null, introPhase = null, introEsc = null;

function introSetBar(p){
  if(introBar) introBar.style.width = Math.max(0, Math.min(100, p)).toFixed(1) + '%';
}
function introSay(t){ if(introPhase) introPhase.textContent = t; }

/* 「关于」里的版本号也从这个常量来，改版本只改一处 */
document.querySelectorAll('#aboutVer,#aboutVer2,#railVer').forEach(e=>{ e.textContent = e.id === 'railVer' ? 'v' + APP_VER : APP_VER; });

/* 版本标识：A 版由本机服务上报（内置密钥的发行版），普通版留空 */
let EDITION = '';

/* A 版判定。两个来源，任一成立就算：
 *   1. <html data-ed="A">  —— A 版的服务端出页面时直接打在标签上，解析到就有，
 *      不依赖 /api/ping 那次同步请求成没成；
 *   2. EDITION            —— 心跳 / 首帧探测问回来的。
 * 用 data-ed 兜底是因为片头要不要播这件事不能赌网络：同步请求万一被拦，
 * EDITION 就是空串，A 版又会开始放视频。 */
function isA(){
  return EDITION === 'A' || document.documentElement.getAttribute('data-ed') === 'A';
}

function applyEdition(){
  const A = isA();
  const tag = A ? ' · A 版' : '';
  const bv = $('#aboutVer');   if(bv) bv.textContent = APP_VER + tag;
  const bv2 = $('#aboutVer2'); if(bv2) bv2.textContent = APP_VER + tag;
  const rv = $('#railVer');    if(rv) rv.textContent = 'v' + APP_VER + (A ? '·A' : '');  /* 侧栏窄，A 版只留一个字母 */
  const ttl = '0-1 · 量化辅助看盘工具' + (A ? ' · A 版' : '');
  if(document.title !== ttl) document.title = ttl;
  /* A 版的顶栏「● DeepSeek」「? 怎么用」由服务端出页面时就从 HTML 里摘掉了，
   * 这里只是兜底（万一页面是从别处缓存来的旧版）。普通版照旧。 */
  /* DeepSeek 是「开个独立浏览器窗口」的入口，手机上根本没有这回事；
   * 「怎么用?」在窄屏上把顶栏挤成三行，而底部 tab 条已经能到每一个页面。
   * 两个都在手机版收起来（A 版本来就不给）。 */
  [$('#dsBtn'), $('#btnGuide')].forEach(el=>{
    if(!el) return;
    el.style.display = (A || IS_ANDROID) ? 'none' : '';
  });
  /* 手机版不放片头，「启动视频」这一项留着只会让人点半天没反应，整行藏掉。
   * A 版留着 —— 片头照放，得让人能自己关。 */
  const ri = $('#rowIntro');
  if(ri) ri.style.display = IS_ANDROID ? 'none' : '';
}

/* 首帧就问一次版本：心跳要等 loadSecrets 之后才打，中间那一下按钮是露着的。
 * /api/ping 是纯内存应答，同步取一次（毫秒级）比「先闪一下再消失」体面。 */
(function editionProbe(){
  try{
    const x = new XMLHttpRequest();
    x.open('GET', '/api/ping?ed=1', false);
    x.send(null);
    if(x.status !== 200) return;
    const j = JSON.parse(x.responseText);
    EDITION = (j && j.edition) || '';
    applyEdition();
  }catch(e){ /* 拿不到就等心跳，别把开屏卡住 */ }
})();

/* 声音开关：图标不换，静音时用 CSS 划一道斜杠 */
function introSndSync(on){
  const b = $('#introSnd');
  if(!b) return;
  b.classList.toggle('off', !on);
  b.title = on ? '静音' : '开启声音';
}

/* 放行：进度补满、淡出启动层，然后照常走免责声明。
 * wait 给「结束画面」留一点停留时间，别让进度条刚满就消失 */
function introFinish(wait, msg){
  if(introDone) return;
  introDone = true;
  introSetBar(100);
  introSay(msg || '就绪');
  if(introEsc){ document.removeEventListener('keydown', introEsc, true); introEsc = null; }
  setTimeout(()=>{
    if(introEl){
      introEl.classList.add('out');
      setTimeout(()=>{ try{ introEl.remove(); }catch(e){} }, 560);
    }
    discInit();
  }, wait || 0);
}

function introInit(){
  introEl = $('#intro');
  const vid = $('#introVideo');
  if(!introEl || !vid){ discInit(); return; }

  /* 手机版不放片头：本地服务已经起好了，再让人干等一段视频纯属找别扭。
   * A 版照放 —— 这一版是发给别人用的，片头就是它的门面，
   * 设置里「启动视频」那一行也一并留着，让人能自己关（见 applyEdition）。 */
  if(IS_ANDROID){
    try{ introEl.remove(); }catch(e){}
    introEl = null;
    discInit();
    return;
  }

  /* 设置里关了，或者「只播一次」已经播过 → 直接进主界面 */
  if(SET.ui.intro === 'off'
     || (SET.ui.intro === 'once' && localStorage.getItem(LS_INTRO_SEEN))){
    try{ introEl.remove(); }catch(e){}
    introEl = null;
    discInit();
    return;
  }

  introBar = $('#introBar');
  introPhase = $('#introPhase');
  const ver = $('#introVer');
  if(ver) ver.textContent = 'v' + APP_VER + '  ·  © 2026 神仙道';

  document.documentElement.classList.add('locked');

  /* 封面图垫底：视频还没起播、或这台机器压根解不了 H.264 时，
   * 底下这一层保证不会是纯黑（CSS 的 background-image 不认 mp4，别往里塞片源） */
  const bg = $('#introBg');
  if(bg) bg.style.backgroundImage = 'url("' + INTRO_POST + '")';

  /* 片源必须自己挂上去：漏了这一行 video 会一直停在 readyState=0，
   * 表现就是「黑屏 + 什么都不播」 */
  if(!vid.getAttribute('src')) vid.src = INTRO_SRC;

  /* 带声音起播：开窗时已经给了 --autoplay-policy=no-user-gesture-required
   * （见 server.js 的 launchWindow），有声自动播放不会被拦 —— 以前这里硬写
   * muted = true，等于把启动参数里那句「启动视频带声音」白给了。
   * 万一哪天换成普通浏览器打开、真被策略拦了，下面的 play().catch 会退回静音，
   * 并且右下角的 ♪ 一直在，用户自己点一下就开。 */
  vid.muted = false;
  try{ vid.volume = 1; }catch(e){}
  introSndSync(true);

  introSetBar(5);
  introSay('正在加载片头…');

  let timer = setTimeout(()=>{
    /* 兜底：8 秒还没真正开始播，就别耗着了 */
    if(!vid.currentTime || vid.currentTime < 0.05) introFinish(700, '片头加载失败，正在进入…');
  }, INTRO_FAIL_MS);
  const bail = ()=>{
    clearTimeout(timer);
    introFinish(700, '片头加载失败，正在进入…');
  };

  vid.addEventListener('loadeddata', ()=>{
    clearTimeout(timer);
    vid.classList.add('on');        /* 有画面了再淡入，避开第一帧黑场 */
    introSay('正在启动…');
  });
  vid.addEventListener('error', bail);
  vid.addEventListener('timeupdate', ()=>{
    if(!vid.duration || !isFinite(vid.duration)) return;
    const r = vid.currentTime / vid.duration;
    introSetBar(5 + r * (INTRO_VBAR - 5));
    if(r > .6) introSay('正在准备数据…');
  });
  vid.addEventListener('ended', ()=>{
    clearTimeout(timer);
    lsSet(LS_INTRO_SEEN, '1');
    introFinish(360);
  });

  /* play() 可能被浏览器策略拒绝；静音重试一次，还不行才判失败 */
  const p = vid.play();
  if(p && typeof p.catch === 'function'){
    p.catch(()=>{
      vid.muted = true;
      introSndSync(false);
      const p2 = vid.play();
      if(p2 && typeof p2.catch === 'function') p2.catch(bail);
    });
  }

  const snd = $('#introSnd');
  if(snd) snd.addEventListener('click', ()=>{
    vid.muted = !vid.muted;
    if(!vid.muted){ try{ vid.volume = 1; }catch(e){} }
    introSndSync(!vid.muted);
    if(vid.paused){ const q = vid.play(); if(q && q.catch) q.catch(()=>{}); }
  });

  const skip = ()=>{
    clearTimeout(timer);
    try{ vid.pause(); }catch(e){}
    lsSet(LS_INTRO_SEEN, '1');
    introFinish(0);
  };
  const btn = $('#introSkip');
  if(btn) btn.addEventListener('click', skip);

  /* 点片头任意位置都算跳过 —— 右下角那颗按钮从「唯一入口」降级成「提示」。
   * 只有 ♪ 除外（那是调声音，点了不该连带把片头关了）。
   * 片头是「看个气氛」，不该变成一个必须等的加载条。 */
  introEl.addEventListener('click', e => {
    if(e.target.closest('#introSnd')) return;
    skip();
  });

  /* Esc 等同跳过：片头不该拦人。监听只活到片头结束（introFinish 里摘掉） */
  introEsc = e=>{ if(e.key === 'Escape') skip(); };
  document.addEventListener('keydown', introEsc, true);
}

/* ---------- 启动闸口：许可与来源 ---------- */
/* 流程：片头播完 → 这一层 → 主界面。**每次启动都拦**，不记「已同意」——
 * 要的就是「每次用之前都过一遍许可与来源」。
 *
 * 两个刻意的设计：
 * 1) 内容不在这里再抄一份。运行时把「设置 → 许可与来源」那段 .set-pane 克隆进来，
 *    条款只有一处正文，改了不会两边不一致。克隆后把所有 id 摘掉：设置页里的原件
 *    还占着 aboutVer / btnQuit 这些 id，留着会撞。
 * 2) 必须滑到底才能点。按钮一开始是 disabled 的，scroll 到末尾才变「我已阅读并同意」；
 *    内容短到不用滚（小屏或裁过的版本）时直接放行，别把人卡在「滑不到底」。 */

function gateFill(){
  const box = $('#discBody');
  if(!box || box.dataset.filled) return;
  const src = document.querySelector('.set-pane[data-sec="about"]');
  if(!src){ box.innerHTML = '<p>许可与来源未找到，请到「设置 → 许可与来源」查看。</p>'; return; }
  const clone = src.cloneNode(true);
  clone.querySelectorAll('[id]').forEach(e=>e.removeAttribute('id'));
  /* 「运行」那张卡里带「退出 0-1」按钮，进界面之前既不需要也不该能点 */
  clone.querySelectorAll('.card').forEach(c=>{ if(/退出 0-1/.test(c.textContent)) c.remove(); });
  clone.classList.add('on');           /* .set-pane 默认 display:none，这里要显形 */
  box.appendChild(clone);
  box.dataset.filled = '1';
}

function gateCheck(){
  const box = $('#discBody'), ok = $('#discOk'), hint = $('#discHint');
  if(!box || !ok) return;
  /* 留 6px 容差：高 DPI 下 scrollTop 常是小数，严格相等会永远差一点 */
  const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 6;
  ok.disabled = !atEnd;
  ok.textContent = atEnd ? '我已阅读并同意' : '请先读到末尾';
  if(hint) hint.textContent = atEnd
    ? '读完了就继续 —— 祝交易顺利'
    : '滑到底部读完再继续 —— 每次启动都会让你过一遍';
}

function discAgree(){
  const el = $('#disc');
  document.documentElement.classList.remove('locked');
  if(!el){ guideInit(); return; }
  el.classList.add('out');
  setTimeout(()=>{ try{ el.remove(); }catch(e){} guideInit(); }, 210);
}

function discInit(){
  const el = $('#disc');
  if(!el){ guideInit(); return; }      /* 被裁剪的版本没有闸口，直接进引导 */
  document.documentElement.classList.add('locked');
  gateFill();
  const box = $('#discBody');
  if(box){
    box.addEventListener('scroll', gateCheck, { passive:true });
    /* 等一帧：克隆进来的图（赞赏码）有尺寸后 scrollHeight 才准 */
    requestAnimationFrame(()=>{ gateCheck(); setTimeout(gateCheck, 120); });
  }
  const b = $('#discOk');
  if(b) b.focus();
}

function renderProxyInfo(){
  const isFile = location.protocol === 'file:';
  $('#proxyNow').textContent = isFile
    ? AlphaData.getProxy() + '（页面以 file:// 打开，需手动指定代理）'
    : location.origin + '（由本地服务直接托管）';
  $('#proxyState').textContent = isFile ? '需确认' : '运行中';
  $('#proxyState').className = 'test-msg ' + (isFile ? '' : 'ok');
}

function renderAbout(){
  const ed = isA() ? ' · A 版' : '';
  $('#aboutRun').textContent = location.protocol === 'file:'
    ? '直接打开 HTML 文件' + ed
    : '本地服务 / exe' + ed + '（' + location.origin + '）';
}

/* ---------- 网络设置 ---------- */
function saveNet(){
  const t = clamp(Number($('#netTimeout').value)||20, 3, 180);
  const b = clamp(Number($('#netBatch').value)||45, 5, 300);
  const r = clamp(Number($('#netRetry').value)||0, 0, 5);
  const c = clamp(Number($('#netCache').value)||0, 0, 3600);
  SET.net.timeout = t; SET.net.batch = b; SET.net.retry = r; SET.net.cache = c;
  writeSettings(); applySettings(); fillSettingsForm();
  toast('网络设置已保存 · 超时 ' + t + 's / 批量 ' + b + 's / 重试 ' + r + ' 次');
}

/* ---------- 连接诊断 ---------- */
const PROBES = [
  { name:'东方财富 · 行情列表', url:'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=1&fltt=2&invt=2&fid=f6&fs=m:0+t:6&fields=f2,f12,f14' },
  { name:'东方财富 · 板块接口', url:'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=1&fltt=2&invt=2&fid=f3&fs=m:90+t:2&fields=f3,f12,f14' },
  { name:'腾讯行情 · 单只快照', url:'https://qt.gtimg.cn/q=sh600519' },
  { name:'同花顺 iFinD', url:'https://ft.10jqka.com.cn/' },
  { name:'Tushare Pro', url:'https://api.tushare.pro' }
];

function renderDiag(rows){
  const body = $('#diagBody');
  if(!rows.length){
    body.innerHTML = PROBES.map(p=>'<tr data-u="'+p.url+'"><td>'+p.name+'</td>'
      + '<td><span class="st"><i></i>未测试</span></td><td class="num">—</td><td class="num">—</td></tr>').join('');
    return;
  }
  body.innerHTML = rows.map(r=>{
    const cls = r.state==='ok' ? 'ok' : r.state==='bad' ? 'bad' : 'wait';
    const txt = r.state==='ok' ? '可达' : r.state==='bad' ? '不可达' : '测试中';
    return '<tr><td>'+r.name+'</td>'
      + '<td><span class="st '+cls+'"><i></i>'+txt+'</span></td>'
      + '<td class="num">'+(r.ms!=null?r.ms+' ms':'—')+'</td>'
      + '<td class="num" style="text-align:left;font-size:12px;color:var(--txt-3)">'+(r.note||'')+'</td></tr>';
  }).join('');
}

async function runDiag(){
  const btn = $('#btnDiag');
  btn.disabled = true;
  const rows = PROBES.map(p=>({name:p.name, state:'wait', ms:null, note:'正在连接…'}));
  renderDiag(rows);
  for(let i=0;i<PROBES.length;i++){
    const p = PROBES[i];
    try{
      const t0 = performance.now();
      const r = await fetch(AlphaData.apiRoot()+'/api/probe?u='+encodeURIComponent(p.url), { signal: AbortSignal.timeout(9000) });
      const j = await r.json();
      rows[i].ms = j.ms != null ? j.ms : Math.round(performance.now()-t0);
      rows[i].state = j.ok ? 'ok' : 'bad';
      rows[i].note = j.ok ? ('HTTP ' + j.status + ' · ' + Math.round((j.bytes||0)/1024) + ' KB') : (j.error || ('HTTP ' + j.status));
      if(!j.ok && j.status >= 400) rows[i].note = 'HTTP ' + j.status + '（能连上，接口拒绝）';
    }catch(e){
      rows[i].state = 'bad';
      rows[i].note = /timeout|abort/i.test(e.message) ? '超时' : '代理未运行？';
    }
    renderDiag(rows);
  }
  btn.disabled = false;
  const ok = rows.filter(r=>r.state==='ok').length;
  toast('诊断完成 · ' + ok + '/' + rows.length + ' 个接口可达');
}

/* ---------- 显示设置 ---------- */
function setScheme(v){ SET.ui.scheme = v; writeSettings(); applySettings(); fillSettingsForm(); }
function setDensity(v){ SET.ui.density = v; writeSettings(); applySettings(); fillSettingsForm(); }
function setDigits(v){ SET.ui.digits = Number(v)||2; writeSettings(); applySettings(); }

/* ---------- 设置镜像 ---------- */
const STORE_KEYS = [
  'alpha.settings', 'alpha.strategy', 'alpha.datasource',
  'alpha.watch', 'alpha.pool', 'alpha.sprite',
  'alpha.brief', 'alpha.review', 'alpha.ladder', 'alpha.mood', 'alpha.uiscale',
  /* 下面这几个以前没进镜像，于是换个窗口 / 换个端口（5173 被占就会起在 5174，
   * 那是另一个 origin，localStorage 是空的）策略历史、B+2 存档、名称字典就全丢了 ——
   * 「昨天那期怎么没策略」多半是这么来的。它们和设置一样属于本机数据，一起备份。 */
  'alpha.history', 'alpha.b2store', 'alpha.namemap', 'alpha.xyhist', 'alpha.shustore'
];
const STORE = { last:'', busy:false };

function storeSnap(){
  const o = {};
  STORE_KEYS.forEach(k=>{
    const v = localStorage.getItem(k);
    if(v !== null) o[k] = v;
  });
  /* 自检信息：出问题时能一眼看出这个窗口到底有没有数据 */
  try{
    o._info = {
      watch: getWatch().length,
      pool: getPool().length,
      conds: (state.conds || []).length,
      at: new Date().toISOString()
    };
  }catch(e){}
  return o;
}

async function storePush(force){
  if(STORE.busy) return;
  let s, snap;
  try{ snap = storeSnap(); s = JSON.stringify(snap); }catch(e){ return; }
  /* 一个 alpha.* 都没有说明这个窗口还没数据（刚换配置目录、还没恢复），
   * 这时候推上去只会把别的窗口存好的设置搅浑，干脆不推 */
  if(!STORE_KEYS.some(k=>k in snap)) return;
  if(!force && s === STORE.last) return;      // 没变化就不写盘
  STORE.busy = true;
  try{
    const r = await fetch(aiRoot() + '/api/store', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body:s
    });
    if(r.ok) STORE.last = s;
  }catch(e){ /* 服务不在就跳过，下一轮再传 */ }
  STORE.busy = false;
}

/* 空值判定：null / '' / [] / {} 都算「这个窗口还没有这份数据」 */
function storeEmpty(v){
  if(v === null || v === undefined) return true;
  const t = String(v).trim();
  return t === '' || t === '[]' || t === '{}' || t === 'null';
}

/* 恢复一次就打个标记，以后不再恢复。
 * 没有这个标记的话，「恢复默认」清空设置后，下次启动又会被老数据填回来。 */
const LS_SYNCED = 'alpha.storeSynced';

async function storeHydrate(){
  if(localStorage.getItem(LS_SYNCED) === '1') return false;
  /* 这一步在主流程最前面 await，服务没起 / 卡住时会把整个启动拖死，
   * 所以给自己一个硬上限：1.5 秒拿不到就当没有本机配置，直接往下走。 */
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const tid = ac ? setTimeout(()=>{ try{ ac.abort(); }catch(e){} }, 1500) : 0;
  try{
    const r = await fetch(aiRoot() + '/api/store', { cache:'no-store', signal: ac ? ac.signal : undefined });
    const j = await r.json();
    const d = (j && j.data) || {};
    let n = 0;
    Object.keys(d).forEach(k=>{
      if(k.indexOf('alpha.') !== 0 || typeof d[k] !== 'string') return;
      /* 只填「当前为空」的键，不覆盖窗口里已有的数据 */
      if(storeEmpty(localStorage.getItem(k))){ lsSet(k, d[k]); n++; }
    });
    lsSet(LS_SYNCED, '1');
    return n > 0;
  }catch(e){ return false; }
  finally{ if(tid) clearTimeout(tid); }
}

function storeStart(){
  storePush(true);
  setInterval(()=>storePush(), 15000);
  document.addEventListener('visibilitychange', ()=>{
    if(document.visibilityState === 'hidden') storePush();
  });
}

/* ---------- 配置备份 ---------- */
function exportConfig(){
  const cfg = AlphaData.getConfig();
  const pack = {
    _app:'0-1', _version:'1.1.0', _at:new Date().toISOString(),
    settings: SET,
    strategy: { conds: state.conds, logic: state.logic, weights: state.weights },
    datasource: cfg,
    watch: getWatch(),
    pool: getPool()
  };
  const blob = new Blob([JSON.stringify(pack, null, 2)], { type:'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'alpha-config-' + new Date().toISOString().slice(0,10) + '.json';
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href), 3000);
  toast('配置已导出');
}

function importConfig(file){
  const fr = new FileReader();
  fr.onload = () => {
    try{
      const p = JSON.parse(fr.result);
      if(p.settings) ['net','scan','ui'].forEach(k=>{ if(p.settings[k]) Object.assign(SET[k], p.settings[k]); });
      if(p.strategy && Array.isArray(p.strategy.conds)){
        state.conds = p.strategy.conds;
        state.logic = p.strategy.logic || 'AND';
        if(p.strategy.weights) Object.assign(state.weights, p.strategy.weights);
      }
      if(p.datasource) AlphaData.saveConfig(p.datasource);
      if(Array.isArray(p.watch)) setWatch(p.watch);
      if(Array.isArray(p.pool)) lsSet(LS_POOL, JSON.stringify(p.pool));
      writeSettings(); applySettings(); fillSettingsForm();
      renderConds(); renderWeights(); refresh();
      toast('配置已导入');
    }catch(e){
      toast('导入失败：文件格式不对');
    }
  };
  fr.readAsText(file);
}

function resetConfig(){
  if(!confirm('恢复默认会清空筛选条件、因子权重、网络参数和自选股，数据源配置保留。确定继续？')) return;
  localStorage.removeItem(LS_SET);
  localStorage.removeItem('alpha.strategy');
  localStorage.removeItem(LS_WATCH);
  localStorage.removeItem(LS_POOL);
  SET = readSettings();
  state.conds = []; state.logic = 'AND';
  state.weights = { trend:30, volume:20, capital:25, value:15, sentiment:10 };
  applySettings(); fillSettingsForm(); renderConds(); renderWeights(); refresh();
  toast('已恢复默认');
}

/* ================= 视图切换 ================= */
let VIEW = 'screen';

function setView(v){
  /* 切页时先把个股详情抽屉收掉：详情面板要搬回选股页原位，不能跟着抽屉走 */
  if($('#sdDrawer') && !$('#sdDrawer').hidden) sdClose();
  if(typeof detailClose === 'function') detailClose();
  /* 精灵页的规则抽屉同理：它是 fixed 的，不手动收会盖到下一个页面上 */
  if(typeof spClose === 'function') spClose();
  VIEW = v;
  /* 手机底部 5 格跟着当前页走（桌面这条是空操作，mobbar 根本不显示） */
  if(typeof mobSync === 'function') mobSync(v);
  document.querySelectorAll('#viewNav button').forEach(b=>b.classList.toggle('on', b.dataset.view===v));
  document.querySelectorAll('.main-col > [data-view]').forEach(el=>{ el.hidden = el.dataset.view !== v; });
  /* 离开复盘页时把板块抽屉收掉，别让它挂在下个页面上 */
  if(v !== 'review' && typeof rvCloseBoard === 'function') rvCloseBoard();
  if(v !== 'industry' && typeof bdCloseBoard === 'function') bdCloseBoard();
  if(v === 'sprite'){
    renderSprite();
    if(!SPRITE.autoStarted){ SPRITE.autoStarted = true; if(!SPRITE.running) spriteStart(); }
  }
  else if(v === 'market'){ renderMarket(); moodFetch(); }
  else if(v === 'review'){ rvRender(); rvLoad(); }
  else if(v === 'monitor') renderMonitor();
  else if(v === 'watch') renderWatch();
  else if(v === 'ladder'){ renderLadder(); ladFetch(); ladCounts(); }
  else if(v === 'industry') renderBoards(BD.kind);
  else if(v === 'factor') renderFactor();
  else if(v === 'history'){ renderHistory(); if(HIST.list.some(p=>histPending(p) > 0)) histSettle(false); }
  else if(v === 'pool') renderPool();
}

function pickStock(code){
  state.selected = code;
  setView('screen');
  refresh();
  /* 手机上从池子里点一只票 = 想看它。setView 会先把详情抽屉收起来，
   * 这里等数据落位再推上来；桌面宽度下 scrollDetailIntoView 自己 return。 */
  setTimeout(()=>{ try{ renderDetail(); scrollDetailIntoView(); }catch(e){} }, 420);
}

/* ================= 个股详情抽屉 =================
 * 自选股里点一行不再跳到选股页，而是把右侧那块 #detail 原地搬进右侧抽屉。
 * 搬的是同一个 DOM 节点，所以详情里的消息面切组、加自选、玄学跳转全都不用改；
 * 关抽屉时按注释占位符塞回原位，选股页的右栏照旧。 */
const SD = { open:false, slot:null };

function sdOpen(code){
  const s = UNIVERSE.find(x=>x.code === code);
  if(!s){ toast('当前样本池里没有这只票'); return; }
  const el = $('#detail'), body = $('#sdBody');
  if(!el || !body) return;
  if(!SD.open){
    SD.slot = document.createComment('detail-slot');
    el.parentNode.insertBefore(SD.slot, el);
    body.appendChild(el);
    $('#sdDrawer').hidden = false;
    document.body.classList.add('sd-open');
    SD.open = true;
  }
  state.selected = code;
  el.scrollTop = 0;
  renderDetail();
  const sub = $('#sdSub');
  if(sub) sub.textContent = nameFix(s.code, s.name) + ' · ' + s.code + ' · ' + (secFix(s.sector) || '未分类');
}

function sdClose(){
  if(!SD.open) return;
  const el = $('#detail');
  if(el && SD.slot && SD.slot.parentNode) SD.slot.parentNode.insertBefore(el, SD.slot);
  if(SD.slot) SD.slot.remove();
  SD.slot = null;
  $('#sdDrawer').hidden = true;
  document.body.classList.remove('sd-open');
  SD.open = false;
  if(VIEW === 'screen') renderDetail();
}

$('#sdClose').addEventListener('click', sdClose);
document.addEventListener('keydown', e=>{
  if(e.key === 'Escape' && SD.open) sdClose();
});
/* 点抽屉外面就收起来（点自选表格里的行不算「外面」—— 那是换一只继续看） */
document.addEventListener('click', e=>{
  if(!SD.open) return;
  if(e.target.closest('#sdDrawer')) return;
  if(e.target.closest('#watchPane [data-code]')) return;
  sdClose();
}, true);

/* ================= 市场情绪温度计 ================= */
const MOOD_PHASE = [
  { max:25, name:'冰点', cls:'m-cold', tip:'跌停多、涨停少，接力容易亏钱。今天只做观察，别开新仓。' },
  { max:45, name:'退潮', cls:'m-cold', tip:'赚钱效应在退，前期强势股容易补跌。减仓为主，别追高。' },
  { max:60, name:'震荡', cls:'m-mid',  tip:'多空拉锯，只有少数主线能赚钱。轻仓、只做最强的一两个方向。' },
  { max:80, name:'升温', cls:'m-hot',  tip:'涨停变多、封板率回升，可以做，但要挑有连板高度的票。' },
  { max:101, name:'高潮', cls:'m-fire', tip:'情绪过热，往往离分歧不远。手里有的可以兑现，别在这个位置追首板。' }
];

let MOOD_DATA = null;   /* 全市场情绪数据，看盘页的「涨停家数」也用它 */

/* 有没有可用的数据源。 */
function srcReady(){ return !!AlphaData.getConfig().type; }

function moodOff(){
  MOOD_DATA = null;
  const box = $('#moodBox');
  if(box) box.className = 'mood';
  const s = $('#moodScore'); if(s) s.textContent = '—';
  const p = $('#moodPhase'); if(p) p.textContent = '未配置';
  const f = $('#moodFill'); if(f) f.style.width = '0%';
  const a = $('#moodAdvice');
  if(a) a.textContent = '配置数据源后显示全市场情绪：涨停 / 炸板 / 跌停池，免 Key，东财全市场口径。';
  const fc = $('#moodFacts'); if(fc) fc.innerHTML = '';
}

function moodCalc(d){
  const Z = d.zt, B = d.zb, D = d.dt, H = d.maxBoard, L = d.lb;
  const seal = (Z + B) > 0 ? Z / (Z + B) : 0.5;
  let score = 45
    + Math.min(40, Z * 1.0)
    - Math.min(45, D * 1.5)
    + (seal - 0.5) * 40
    + Math.min(15, Math.max(0, (H - 2) * 3))
    + Math.min(10, L * 0.6);
  return { score: clamp(Math.round(score), 0, 100), seal };
}

function renderMood(d){
  const box = $('#moodBox');
  if(!box) return;
  if(!d){
    $('#moodScore').textContent = '—';
    $('#moodPhase').textContent = '读取失败';
    $('#moodAdvice').textContent = '拉不到涨停池数据，可能是非交易日或网络不通。';
    $('#moodFacts').innerHTML = '';
    $('#moodFill').style.width = '0%';
    return;
  }
  const { score, seal } = moodCalc(d);
  const ph = MOOD_PHASE.find(p=>score < p.max) || MOOD_PHASE[MOOD_PHASE.length - 1];
  box.className = 'mood ' + ph.cls;
  $('#moodScore').textContent = score;
  $('#moodPhase').textContent = ph.name;
  $('#moodFill').style.width = score + '%';
  $('#moodAdvice').textContent = ph.tip;
  $('#moodFacts').innerHTML = [
    ['涨停', d.zt, 'up'],
    ['炸板', d.zb, ''],
    ['跌停', d.dt, 'down'],
    ['封板率', Math.round(seal * 100) + '%', ''],
    ['最高', d.maxBoard + ' 板', ''],
    ['连板', d.lb + ' 只', '']
  ].map(x=>'<div class="mf"><span>'+x[0]+'</span><b class="'+x[2]+'">'+x[1]+'</b></div>').join('');
}

async function moodFetch(force){
  if(!srcReady()){ moodOff(); return; }
  const today = ladToday();
  let cache = null;
  try{ cache = JSON.parse(localStorage.getItem('alpha.mood') || 'null'); }catch(e){}
  if(!force && cache && cache.date === today && (Date.now() - cache.at) < 5 * 60000){
    MOOD_DATA = cache;
    renderMood(cache);
    if(VIEW === 'market') renderMarket();
    return;
  }
  const box = $('#moodBox');
  if(box) box.classList.add('busy');
  try{
    const [zt, zb, dt] = await Promise.all([
      AlphaData.ztPool('zt', today), AlphaData.ztPool('zb', today), AlphaData.ztPool('dt', today)
    ]);
    const d = {
      date: today, at: Date.now(),
      zt: zt.rows.length, zb: zb.rows.length, dt: dt.rows.length,
      maxBoard: zt.rows.reduce((a,s)=>Math.max(a, s.boards || 1), 0),
      lb: zt.rows.filter(s=>(s.boards || 1) >= 2).length
    };
    try{ localStorage.setItem('alpha.mood', JSON.stringify(d)); }catch(e){}
    MOOD_DATA = d;
    renderMood(d);
    if(VIEW === 'market') renderMarket();   /* 涨停家数改用全市场口径，重新渲染一次 */
  }catch(e){
    MOOD_DATA = null;
    renderMood(null);
  }finally{
    if(box) box.classList.remove('busy');
  }
}

/* ================= 榜单明细弹窗 ================= */
const RANK = { kind:'up', cache:{} };

function rankKindName(k){
  return { up:'涨幅榜', down:'跌幅榜', zt:'涨停池', zb:'炸板池', dt:'跌停池' }[k] || '榜单';
}

function closeRank(){ const el = $('#rankBox'); if(el) el.remove(); }

function ensureRankBox(){
  let el = $('#rankBox');
  if(el) return el;
  el = document.createElement('div');
  el.id = 'rankBox';
  el.className = 'rank-mask';
  el.innerHTML = '<div class="rank-panel">'
    + '<header><b id="rankTitle">榜单</b><span id="rankSub"></span><span class="sp"></span>'
    + '<button class="rank-x" id="rankClose" title="关闭（Esc）">&times;</button></header>'
    + '<div class="rank-tabs" id="rankTabs"></div>'
    + '<div class="rank-body" id="rankBody"></div></div>';
  document.body.appendChild(el);
  $('#rankClose').addEventListener('click', closeRank);
  el.addEventListener('click', e=>{ if(e.target === el) closeRank(); });
  document.addEventListener('keydown', function esc(e){
    if(e.key === 'Escape' && $('#rankBox')) closeRank();
  });
  return el;
}

function openRank(kind){
  ensureRankBox();
  RANK.kind = kind || 'up';
  renderRank();
}

function renderRank(){
  const k = RANK.kind;
  ensureRankBox();
  $('#rankTitle').textContent = rankKindName(k);
  const tabs = ['up','down','zt','zb','dt'];
  $('#rankTabs').innerHTML = tabs.map(t=>
    '<button data-rk="'+t+'"'+(t===k?' class="on"':'')+'>'+rankKindName(t)+'</button>').join('');
  document.querySelectorAll('#rankTabs button').forEach(b=>{
    b.addEventListener('click', ()=>{ RANK.kind = b.dataset.rk; renderRank(); });
  });
  if(k === 'up' || k === 'down') renderRankChg(k);
  else loadRankPool(k);
}

/* 涨跌幅榜：直接用当前样本池，不额外请求 */
function renderRankChg(k){
  const L = UNIVERSE || [];
  if(!L.length){
    $('#rankSub').textContent = '';
    $('#rankBody').innerHTML = '<div class="lad-empty">当前没有行情数据<br>先到「设置 → 数据源」加载行情</div>';
    return;
  }
  const arr = L.slice().sort((a,b)=> k === 'up' ? b.chg - a.chg : a.chg - b.chg);
  const use = arr.filter(s=> k === 'up' ? s.chg > 0 : s.chg < 0);
  $('#rankSub').textContent = '样本 '+L.length+' 只 · '+(k==='up'?'上涨':'下跌')+' '+use.length+' 只';
  if(!use.length){
    $('#rankBody').innerHTML = '<div class="lad-empty">这一侧没有标的</div>';
    return;
  }
  const CAP = 500;
  $('#rankBody').innerHTML = '<table><thead><tr>'
    + '<th class="l">#</th><th class="l">标的</th><th>现价</th><th>涨跌幅</th>'
    + '<th>换手</th><th>成交额(亿)</th><th>流通市值(亿)</th><th>评分</th>'
    + '</tr></thead><tbody>'
    + use.slice(0, CAP).map((s,i)=>'<tr>'
        + '<td class="l rk-i">'+(i+1)+'</td>'
        + '<td class="l"><b>'+esc(nameFix(s.code, s.name))+'</b> <span style="color:var(--txt-3);font-size:11.5px">'+s.code+'</span></td>'
        + '<td>'+s.price.toFixed(2)+'</td>'
        + '<td class="'+clsOf(s.chg)+'">'+pct(s.chg)+'</td>'
        + '<td>'+(s.turnover ? s.turnover.toFixed(2)+'%' : '—')+'</td>'
        + '<td>'+(s.amount != null ? s.amount.toFixed(2) : '—')+'</td>'
        + '<td>'+(s.floatCap ? s.floatCap.toFixed(0) : '—')+'</td>'
        + '<td>'+s.score.toFixed(1)+'</td>'
      + '</tr>').join('')
    + '</tbody></table>'
    + (use.length > CAP ? '<div class="lad-empty" style="padding:12px 0 0">只列出前 '+CAP+' 只</div>' : '');
}

/* 封板时间：东财给的是 HHMMSS 字符串 */
function hhmmss(v){
  const s = String(v || '').replace(/\D/g, '').padStart(6, '0');
  if(!s || s === '000000') return '—';
  return s.slice(0,2)+':'+s.slice(2,4)+':'+s.slice(4,6);
}

async function loadRankPool(k){
  const date = LAD.date || ladToday();
  const hit = RANK.cache[k];
  if(hit && hit.date === date){ renderRankPool(k, hit); return; }
  $('#rankSub').textContent = '正在拉取…';
  $('#rankBody').innerHTML = '<div class="lad-empty">正在拉取'+rankKindName(k)+'…</div>';
  try{
    const r = await AlphaData.ztPool(k, date);
    RANK.cache[k] = r;
    if(RANK.kind === k) renderRankPool(k, r);
  }catch(e){
    if(RANK.kind !== k) return;
    $('#rankSub').textContent = '';
    $('#rankBody').innerHTML = '<div class="lad-empty">'+esc(e.message || String(e))+'</div>';
  }
}

function renderRankPool(k, r){
  /* 按首次封板时间排，早封板的排前面（更强势） */
  const rows = (r.rows || []).slice().sort((a,b)=>
    String(a.fbt || '999999').localeCompare(String(b.fbt || '999999')));
  $('#rankSub').textContent = '日期 '+r.date+' · 共 '+rows.length+' 只 · 东财全市场口径';
  if(!rows.length){
    $('#rankBody').innerHTML = '<div class="lad-empty">这天没有记录（非交易日或数据还没生成）</div>';
    return;
  }
  const isZt = k === 'zt', isDt = k === 'dt';
  $('#rankBody').innerHTML = '<table><thead><tr>'
    + '<th class="l">#</th><th class="l">标的</th><th>现价</th><th>涨跌幅</th>'
    + (isZt ? '<th>首次封板</th><th>最后封板</th><th>连板</th><th>炸板</th><th>封单额(亿)</th>' : '')
    + (isDt ? '<th>连续跌停</th>' : '')
    + (k === 'zb' ? '<th>炸板时间</th>' : '')
    + '<th>换手</th><th>行业</th>'
    + '</tr></thead><tbody>'
    + rows.map((s,i)=>'<tr>'
        + '<td class="l rk-i">'+(i+1)+'</td>'
        + '<td class="l"><b>'+esc(nameFix(s.code, s.name))+'</b> <span style="color:var(--txt-3);font-size:11.5px">'+s.code+'</span></td>'
        + '<td>'+s.price.toFixed(2)+'</td>'
        + '<td class="'+clsOf(s.chg)+'">'+pct(s.chg)+'</td>'
        + (isZt
            ? '<td>'+hhmmss(s.fbt)+'</td><td>'+hhmmss(s.lbt)+'</td>'
              + '<td>'+(s.boards >= 2 ? '<b class="up">'+s.boards+' 板</b>' : '首板')+'</td>'
              + '<td>'+(s.zbc || 0)+'</td>'
              + '<td>'+(s.fund ? (s.fund/1e8).toFixed(2) : '—')+'</td>'
            : '')
        + (isDt ? '<td>'+(s.days || 1)+' 天</td>' : '')
        + (k === 'zb' ? '<td>'+hhmmss(s.fbt)+'</td>' : '')
        + '<td>'+(s.turnover ? s.turnover.toFixed(2)+'%' : '—')+'</td>'
        + '<td>'+esc(secFix(s.sector) || '—')+'</td>'
      + '</tr>').join('')
    + '</tbody></table>';
}

/* ================= 看盘 ================= */
function renderMarket(){
  renderMkSrc();
  const L = UNIVERSE;
  if(!L.length){
    $('#mkCards').innerHTML = '<div class="kpi"><div class="k-t">暂无数据</div><div class="k-v">—</div><div class="k-s">先到「设置 → 数据源」加载行情</div></div>';
    $('#mkUp').innerHTML = $('#mkDown').innerHTML = $('#mkSector').innerHTML = $('#mkFlow').innerHTML = '<div class="lad-empty">暂无数据</div>';
    $('#mkBreadth').innerHTML = $('#mkRadar').innerHTML = $('#mkLadderMini').innerHTML = '<div class="lad-empty">暂无数据</div>';
    return;
  }
  const up = L.filter(s=>s.chg>0), down = L.filter(s=>s.chg<0);
  const flat = L.length - up.length - down.length;
  const avg = L.reduce((a,s)=>a+s.chg,0)/L.length;
  const limit = L.filter(s=>limitState(s).up).length;
  const flow = L.reduce((a,s)=>a+(s.mainInflow||0),0);
  /* 这两个字段不是每家都给的（新浪、扶摇都不给），没有就明说，不当成 0 */
  const hasSector = L.some(s=>s.sector && s.sector !== '—');
  const hasFlow = L.some(s=>typeof s.mainInflow === 'number' && s.mainInflow !== 0);
  const amount = L.reduce((a,s)=>a+(s.amount||0),0);
  const avgTurn = L.reduce((a,s)=>a+(s.turnover||0),0)/L.length;
  const strong = L.filter(s=>s.chg>=5).length;
  const weak = L.filter(s=>s.chg<=-5).length;
  const ztN = MOOD_DATA ? MOOD_DATA.zt : limit;
  const dtN = MOOD_DATA ? MOOD_DATA.dt : L.filter(s=>limitState(s).dn).length;
  const maxB = MOOD_DATA ? MOOD_DATA.maxBoard : 0;

  $('#mkCards').innerHTML =
    '<div class="kpi click" data-rank="up" title="点开看涨跌排行">'
      + '<div class="k-t">个股涨 / 平 / 跌</div>'
      + '<div class="k-v"><span class="up">'+up.length+'</span><small>/</small><span style="color:var(--txt-3)">'+flat+'</span><small>/</small><span class="down">'+down.length+'</span></div>'
      + '<div class="k-s">上涨率 '+(up.length/L.length*100).toFixed(1)+'% · 样本 '+L.length+'</div></div>'
    + '<div class="kpi"><div class="k-t">强势 / 弱势</div>'
      + '<div class="k-v"><span class="up">'+strong+'</span><small>/</small><span class="down">'+weak+'</span></div>'
      + '<div class="k-s">涨幅 ≥5% / 跌幅 ≤-5%</div></div>'
    + '<div class="kpi click" data-rank="zt" title="点开看涨停名单">'
      + '<div class="k-t">涨停 / 跌停</div>'
      + '<div class="k-v"><span class="up">'+ztN+'</span><small>/</small><span class="down">'+dtN+'</span></div>'
      + '<div class="k-s">'+(MOOD_DATA ? '东财涨停池 · 全市场' : '样本池 · 按各自涨跌停价')+'</div></div>'
    + '<div class="kpi"><div class="k-t">最高连板</div>'
      + '<div class="k-v">'+(maxB ? maxB+' <small>板</small>' : '—')+'</div>'
      + '<div class="k-s">'+(MOOD_DATA ? '连板 ' + MOOD_DATA.lb + ' 只（≥2 板）' : '需要涨停池数据')+'</div></div>'
    + '<div class="kpi"><div class="k-t">成交额</div>'
      + '<div class="k-v">'+(amount ? amount.toFixed(0)+' <small>亿</small>' : '—')+'</div>'
      + '<div class="k-s">样本合计 · 当前数据源口径</div></div>'
    + '<div class="kpi"><div class="k-t">平均换手</div>'
      + '<div class="k-v">'+avgTurn.toFixed(2)+'<small>%</small></div>'
      + '<div class="k-s">等权 · 样本 '+L.length+' 只</div></div>';

  renderBreadth(L, up, flat, down, avg);
  renderRadar(L, up, down, ztN, dtN, maxB, avgTurn, amount);
  renderLadderMini();

  const byChg = L.slice().sort((a,b)=>b.chg-a.chg);
  $('#mkUp').innerHTML = listRows(byChg.filter(s=>s.chg>0).slice(0,10));
  $('#mkDown').innerHTML = listRows(byChg.filter(s=>s.chg<0).slice(-10).reverse());

  /* 板块热度优先用新浪板块榜（49 个行业，名字是干净的）；
   * 接口还没回来 / 挂了才退回「按个股 sector 字段自己聚合」那套。
   * 这里只能 kick 一次：拉失败时 boardMini() 还是 null，若无条件重画就会
   * 「重画→再拉→再失败→再重画」转死整个页面，所以加 boardIdle + 成功才重画。 */
  const bm = boardMini();
  /* 同花顺那份异步拉：只试一次（BOARD_THS_TRY 挡住重试），
   * 拉到了再重绘一次；拉不到就继续用新浪那份，不会空白。 */
  if(!BOARD_THS && !BOARD_THS_TRY){
    BOARD_THS_TRY = 1;
    boardThsLoad().then(ok=>{ if(ok && VIEW === 'market') renderMarket(); });
  }
  if(!bm && !BOARD_THS && boardIdle('industry')){
    boardLoad('industry').then(()=>{ if(VIEW === 'market' && boardMini()) renderMarket(); });
  }
  const secs = bm || sectorAgg().sort((a,b)=>b.avg-a.avg).slice(0,10);
  const sn = $('#mkSectorNote');
  if(sn){
    sn.textContent = BOARD_THS
      ? ('同花顺' + (BOARD_NAME[BOARD_KIND] || '行业') + ' · ' + BOARD_THS.rows.length + ' 个 · 按涨跌幅')
      : '新浪行业板块 · 按涨跌幅';
  }
  $('#mkSector').innerHTML = (!bm && !hasSector)
    ? '<div class="lad-empty">当前数据源不提供行业字段<br><span style="font-size:11px;opacity:.7">接 TdxQuant 或开组合模式后，自选和策略池里的票会带上行业</span></div>'
    : (secs.length
        ? secs.map(o=>{
            const w = Math.min(100, Math.abs(o.avg)/6*100);
            const col = o.avg>=0 ? upColor() : downColor();
            const tip = o.lead
              ? esc(o.name + '　领涨 ' + o.lead + (o.leadChg != null ? ' ' + pct(o.leadChg) : '')
                  + (o.inflow != null ? '　净流入 ' + (o.inflow >= 0 ? '+' : '') + o.inflow.toFixed(2) + ' 亿' : ''))
              : esc(o.name);
            return '<div class="sector-row"><span class="nm" title="' + tip + '">'+esc(o.name)+'</span>'
              + '<span class="bar"><i style="width:'+w+'%;background:'+col+'"></i></span>'
              + '<span class="vl '+clsOf(o.avg)+'">'+pct(o.avg)+'</span></div>';
          }).join('')
        : '<div class="lad-empty">暂无板块数据</div>');

  /* 主力净流入优先用**板块级**（同花顺那张表每个行业都带净流入，50 条够排）。
   * 个股级的 mainInflow 只有 TdxQuant 给，扶摇 / 新浪都不给，
   * 之前整张榜就剩一只茅台，看着像坏了。 */
  if(BOARD_THS && BOARD_THS.rows.length){
    const bf = BOARD_THS.rows.filter(o => o.inflow != null && o.inflow !== 0)
      .sort((a,b)=>b.inflow-a.inflow).slice(0,10);
    const fn = $('#mkFlowNote');
    if(fn) fn.textContent = (BOARD_NAME[BOARD_KIND] || '行业') + '板块 · 同花顺 · TOP 10';
    $('#mkFlow').innerHTML = bf.length
      ? bf.map((o,i)=>'<div class="lrow"><span class="idx">'+(i+1)+'</span>'
          + '<span class="nm">'+esc(o.name)+'</span>'
          + '<span class="cg '+(o.inflow>=0?'up':'down')+'">'
          + (o.inflow>=0?'+':'')+Number(o.inflow).toFixed(2)+'亿</span></div>').join('')
      : '<div class="lad-empty">暂时没有净流入数据</div>';
    return;
  }

  if(!hasFlow){
    $('#mkFlow').innerHTML = '<div class="lad-empty">当前数据源不提供主力净流入<br><span style="font-size:11px;opacity:.7">扶摇 / 新浪都不给这个字段；需要的话接 TdxQuant</span></div>';
    return;
  }
  const byFlow = L.filter(s=>typeof s.mainInflow === 'number' && s.mainInflow !== 0)
    .sort((a,b)=>b.mainInflow-a.mainInflow).slice(0,10);
  $('#mkFlow').innerHTML = byFlow.map((s,i)=>'<div class="lrow" data-code="'+s.code+'">'
    + '<span class="idx">'+(i+1)+'</span>'
    + '<span class="nm">'+esc(nameFix(s.code, s.name))+'<em>'+s.code+'</em></span>'
    + '<span class="cg '+(s.mainInflow>=0?'up':'down')+'">'+(s.mainInflow>=0?'+':'')+Number(s.mainInflow||0).toFixed(2)+'亿</span></div>').join('');
}

/* 涨跌分布：11 档柱状图，全部来自当前样本池 */
function renderBreadth(L, up, flat, down, avg){
  const labels = ['≤-7','-7~-5','-5~-3','-3~-1','-1~0','平','0~1','1~3','3~5','5~7','≥7'];
  /* 互斥分桶：每只票只落进一个桶，避免 0 和边界值被重复计数 */
  const bucketOf = v => {
    if(v <= -7) return 0;
    if(v <= -5) return 1;
    if(v <= -3) return 2;
    if(v <= -1) return 3;
    if(v < 0)   return 4;
    if(v === 0) return 5;
    if(v <= 1)  return 6;
    if(v <= 3)  return 7;
    if(v <= 5)  return 8;
    if(v <= 7)  return 9;
    return 10;
  };
  const cnt = new Array(11).fill(0);
  L.forEach(s=>{ if(typeof s.chg === 'number' && isFinite(s.chg)) cnt[bucketOf(s.chg)]++; });
  const mx = Math.max(1, ...cnt);
  const BH = 70;                                   // 柱区固定像素高，百分比高度在 flex 里会塌
  const bars = labels.map((t,i)=>{
    const n = cnt[i];
    const h = n ? Math.max(3, Math.round(n / mx * BH)) : 0;
    const col = i < 5 ? downColor() : i === 5 ? cssv('--axis','rgba(255,255,255,.22)') : upColor();
    return '<div class="b" title="'+t+'：'+n+' 只">'
      + '<b>'+(n || '')+'</b>'
      + '<i style="height:'+h+'px;background:'+col+'"></i>'
      + '<em>'+t+'</em></div>';
  }).join('');
  const med = (()=>{
    const a = L.map(s=>s.chg).filter(v=>typeof v === 'number' && isFinite(v)).sort((x,y)=>x-y);
    return a.length ? (a.length % 2 ? a[(a.length-1)/2] : (a[a.length/2-1]+a[a.length/2])/2) : 0;
  })();
  $('#bhNote').textContent = '样本 ' + L.length + ' 只';
  $('#mkBreadth').innerHTML = '<div class="bh">'+bars+'</div>'
    + '<div class="bh-foot">'
      + '<span>下跌 <b class="down">'+down.length+'</b></span>'
      + '<span>平盘 <b>'+flat+'</b></span>'
      + '<span>上涨 <b class="up">'+up.length+'</b></span>'
      + '<span>平均 <b class="'+clsOf(avg)+'">'+pct(avg)+'</b></span>'
      + '<span>中位 <b class="'+clsOf(med)+'">'+pct(med)+'</b></span>'
    + '</div>';
}

/* 情绪雷达：五个维度全部由当前真实数据算出，0-100 */
function renderRadar(L, up, down, ztN, dtN, maxB, avgTurn, amount){
  const n = L.length || 1;
  const breadth = up.length / n * 100;                       // 上涨占比
  const limitS = Math.min(100, ztN * 1.6);                   // 涨停强度
  const seal = (MOOD_DATA && (MOOD_DATA.zt + MOOD_DATA.zb) > 0)
    ? MOOD_DATA.zt / (MOOD_DATA.zt + MOOD_DATA.zb) * 100 : 50;  // 封板率
  const height = Math.min(100, maxB * 16);                   // 连板高度
  const heat = Math.min(100, avgTurn * 12);                  // 换手活跃度
  const dims = [
    { k:'广度', v: breadth },
    { k:'涨停', v: limitS },
    { k:'封板', v: seal },
    { k:'高度', v: height },
    { k:'活跃', v: heat }
  ];
  const cx = 78, cy = 74, R = 56;
  const pt = (i, r)=>{
    const a = -Math.PI/2 + i * 2*Math.PI/5;
    return [cx + Math.cos(a)*r, cy + Math.sin(a)*r];
  };
  const rings = [0.25, 0.5, 0.75, 1].map(f=>{
    const p = dims.map((_,i)=>pt(i, R*f).join(',')).join(' ');
    return '<polygon points="'+p+'" fill="none" stroke="'+cssv('--grid','rgba(255,255,255,.09)')+'" stroke-width="1"/>';
  }).join('');
  const axes = dims.map((_,i)=>{
    const [x,y] = pt(i, R);
    return '<line x1="'+cx+'" y1="'+cy+'" x2="'+x+'" y2="'+y+'" stroke="'+cssv('--grid','rgba(255,255,255,.09)')+'" stroke-width="1"/>';
  }).join('');
  const poly = dims.map((d,i)=>pt(i, R * Math.max(0.06, Math.min(1, d.v/100))).join(',')).join(' ');
  const labels = dims.map((d,i)=>{
    const [x,y] = pt(i, R + 15);
    return '<text x="'+x+'" y="'+(y+3)+'" text-anchor="middle" font-size="10" fill="'+cssv('--axis','#8a99ad')+'">'+d.k+'</text>';
  }).join('');
  const score = Math.round(dims.reduce((a,d)=>a+d.v,0)/dims.length);
  const col = score >= 60 ? '#f0455a' : score >= 40 ? '#f0b24a' : '#0fb87f';
  $('#mkRadar').innerHTML =
    '<div class="radar-wrap">'
      + '<svg width="156" height="148" viewBox="0 0 156 148">'
        + rings + axes
        + '<polygon points="'+poly+'" fill="'+col+'33" stroke="'+col+'" stroke-width="1.6"/>'
        + dims.map((d,i)=>{
            const [x,y] = pt(i, R * Math.max(0.06, Math.min(1, d.v/100)));
            return '<circle cx="'+x+'" cy="'+y+'" r="2.2" fill="'+col+'"/>';
          }).join('')
        + labels
        + '<text x="'+cx+'" y="'+(cy+5)+'" text-anchor="middle" font-size="17" font-weight="700" fill="'+col+'">'+score+'</text>'
      + '</svg>'
      + '<div class="radar-legend">'
        + dims.map(d=>'<span>'+d.k+'<b>'+Math.round(d.v)+'</b></span>').join('')
        + '<span style="color:var(--txt-3);font-size:10.5px;margin-top:2px">综合 '+score+' 分</span>'
      + '</div>'
    + '</div>';
}

/* 涨停梯队 mini：只列档位 + 每档最多 3 只，点开看全量 */
const MKLAD = { data: null, at: 0 };
function renderLadderMini(){
  const box = $('#mkLadderMini');
  if(!box) return;
  const paint = r=>{
    const rows = (r && r.rows) || [];
    if(!rows.length){ box.innerHTML = '<div class="lad-empty">暂无涨停数据</div>'; return; }
    const groups = {};
    rows.forEach(s=>{ const k = Math.max(1, s.boards || 1); (groups[k] = groups[k] || []).push(s); });
    const keys = Object.keys(groups).map(Number).sort((a,b)=>b-a).slice(0, 5);
    box.innerHTML = '<div class="lmini">' + keys.map(k=>{
      const arr = groups[k];
      const cls = k >= 5 ? 'lv5' : k === 4 ? 'lv4' : k === 3 ? 'lv3' : k === 2 ? 'lv2' : 'lv1';
      const names = arr.slice(0, 3).map(s=>s.name).join('、');
      return '<div class="r"><span class="lv '+cls+'">'+(k >= 5 ? k+'板+' : k === 1 ? '首板' : k+'板')+'</span>'
        + '<span class="nm">'+esc(names)+'</span>'
        + '<span class="n">'+arr.length+' 只</span></div>';
    }).join('') + '</div>';
  };
  if(MKLAD.data && Date.now() - MKLAD.at < 120000){ paint(MKLAD.data); return; }
  if(!srcReady()){ box.innerHTML = '<div class="lad-empty">配置数据源后显示</div>'; return; }
  box.innerHTML = '<div class="lad-empty">正在拉取涨停池…</div>';
  AlphaData.ztPool('zt', LAD.date || ladToday()).then(r=>{
    MKLAD.data = r; MKLAD.at = Date.now();
    if(VIEW === 'market') paint(r);
  }).catch(()=>{ box.innerHTML = '<div class="lad-empty">拉不到涨停池</div>'; });
}

function listRows(arr){
  if(!arr.length) return '<div class="lad-empty">暂无数据</div>';
  return arr.map((s,i)=>'<div class="lrow" data-code="'+s.code+'">'
    + '<span class="idx">'+(i+1)+'</span>'
    + '<span class="nm">'+esc(nameFix(s.code, s.name))+'<em>'+s.code+'</em></span>'
    + '<span class="pv">'+px(s.price)+'</span>'
    + '<span class="cg '+clsOf(s.chg)+'">'+pct(s.chg)+'</span></div>').join('');
}

/* ================= 自选 ================= */
const LS_WATCH = 'alpha.watch';
function getWatch(){ try{ return JSON.parse(localStorage.getItem(LS_WATCH)||'[]'); }catch(e){ return []; } }
function setWatch(a){ lsSet(LS_WATCH, JSON.stringify(a)); }
function isWatched(c){ return getWatch().indexOf(c) >= 0; }

function toggleWatch(code){
  const a = getWatch();
  const i = a.indexOf(code);
  if(i >= 0){
    a.splice(i,1); setWatch(a); wgRemove(code);
    return false;
  }
  a.unshift(code); setWatch(a); wgAdd(code);
  return true;
}

/* ---------- 分组 ---------- */
const LS_WG = 'alpha.watchGroups';
const WG = { list: [], active: 'all' };

function wgLoad(){
  let saved = null;
  try{ saved = JSON.parse(localStorage.getItem(LS_WG) || 'null'); }catch(e){}
  if(saved && Array.isArray(saved.list)) WG.list = saved.list.filter(g=>g && g.id && g.name);
  if(saved && saved.active) WG.active = saved.active;
  if(!WG.list.length){
    /* 第一次启用分组：把已经存在的自选直接收进「默认分组」，
     * 不然老用户打开会看到一堆「未分组」，还以为数据丢了 */
    WG.list = [{ id:'g_default', name:'默认分组', codes: getWatch().slice() }];
  }
  /* 存过的 active 指向已删掉的分组时，退回「全部」 */
  if(WG.active !== 'all' && WG.active !== 'ungrouped' && !wgGet(WG.active)) WG.active = 'all';
}
function wgSave(){
  try{ localStorage.setItem(LS_WG, JSON.stringify({ list: WG.list, active: WG.active })); }catch(e){}
}
function wgGet(id){ return WG.list.filter(g=>g.id===id)[0] || null; }

function wgCodesOf(id){
  const all = getWatch();
  if(id === 'all') return all;
  if(id === 'ungrouped'){
    const inAny = {};
    WG.list.forEach(g=>g.codes.forEach(c=>{ inAny[c] = 1; }));
    return all.filter(c=>!inAny[c]);
  }
  const g = wgGet(id);
  return g ? all.filter(c=>g.codes.indexOf(c) >= 0) : all;
}

/* 新加的自选落到「当前选中的分组」；选的是「全部/未分组」就不归类 */
function wgAdd(code){
  if(WG.active === 'all' || WG.active === 'ungrouped') return;
  const g = wgGet(WG.active);
  if(!g || g.codes.indexOf(code) >= 0) return;
  g.codes.unshift(code);
  wgSave();
}
function wgRemove(code){
  let dirty = false;
  WG.list.forEach(g=>{
    const i = g.codes.indexOf(code);
    if(i >= 0){ g.codes.splice(i,1); dirty = true; }
  });
  if(dirty) wgSave();
}

/* ================= 个股右键菜单 ================= */
const CTX = { code: '', on: false };

/* 名字优先取当前行情里的；取不到就只显示代码，不编 */
function ctxNameOf(code){
  try{
    const s = (UNIVERSE || []).filter(x => x.code === code)[0];
    if(s && s.name) return s.name;
  }catch(e){}
  return '';
}

function ctxClose(){
  const el = $('#ctxMenu');
  if(!el || !CTX.on) return;
  el.classList.remove('show');
  el.hidden = true;
  CTX.on = false;
  CTX.code = '';
}

function ctxOpen(code, x, y){
  const el = $('#ctxMenu');
  if(!el) return;
  CTX.code = code;
  const w = isWatched(code);
  const nm = ctxNameOf(code);
  el.innerHTML =
      '<div class="ctx-h">' + (nm ? '<b>' + esc(nm) + '</b>' : '') + esc(code) + '</div>'
    + '<button class="ctx-b' + (w ? ' on' : '') + '" data-act="watch">'
      + '<i>' + (w ? '★' : '☆') + '</i>' + (w ? '移出自选' : '加入自选') + '</button>'
    + '<div class="ctx-sep"></div>'
    + '<button class="ctx-b" data-act="copy"><i>⧉</i>复制代码</button>'
    + '<button class="ctx-b" data-act="open"><i>◎</i>在选股页看详情</button>';
  /* 先按左上角摆一次量出真实尺寸，再夹进视口 —— 靠右/靠下的行右键时不会出界 */
  el.hidden = false;
  el.style.left = '0px';
  el.style.top = '0px';
  const r = el.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight;
  el.style.left = Math.max(8, Math.min(x, vw - r.width - 8)) + 'px';
  el.style.top  = Math.max(8, Math.min(y, vh - r.height - 8)) + 'px';
  el.classList.add('show');
  CTX.on = true;
}

function ctxCopy(text){
  const done = () => toast('已复制：' + text);
  /* 先走 execCommand：同步、立刻有反馈，而且这次点击本身就是用户手势，一定放行。
   * Clipboard API 在页面没焦点、或没有剪贴板权限时既不 resolve 也不 reject，
   * 拿它当主路会让按钮点上去像没反应 —— 所以它只当兜底，而且必须加超时。 */
  if(ctxCopyFallback(text, done)) return;
  const clip = navigator.clipboard;
  if(clip && clip.writeText){
    let settled = false;
    const fail = () => {
      if(settled) return;
      settled = true;
      toast('复制失败，手动记一下：' + text);
    };
    try{
      clip.writeText(text).then(()=>{ if(!settled){ settled = true; done(); } }, fail);
    }catch(e){ fail(); return; }
    setTimeout(fail, 800);   /* 既不成功也不失败的情况，兜住，别让人干等 */
    return;
  }
  toast('复制失败，手动记一下：' + text);
}
function ctxCopyFallback(text, done){
  try{
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if(ok){ done(); return true; }
    return false;
  }catch(e){ return false; }
}

/* 右键：只在真的点到个股行时才接管 */
document.addEventListener('contextmenu', e=>{
  const row = e.target.closest ? e.target.closest('[data-code]') : null;
  const raw = row ? String(row.dataset.code || '') : '';
  const code = raw.replace(/\D/g, '').slice(-6);
  if(code.length !== 6){ ctxClose(); return; }   /* 空白处交还给系统菜单 */
  e.preventDefault();
  ctxOpen(code, e.clientX, e.clientY);
});

$('#ctxMenu').addEventListener('click', e=>{
  const b = e.target.closest('[data-act]');
  if(!b) return;
  const code = CTX.code;
  const act = b.dataset.act;
  ctxClose();
  if(!code) return;

  if(act === 'watch'){
    const on = toggleWatch(code);
    /* 详情面板和自选页上都有「加没加」的标记，跟着刷一遍，不然点完看着没反应 */
    try{ renderDetail(); }catch(err){}
    if(VIEW === 'watch'){ try{ renderWatch(); }catch(err){} }
    toast(on ? '已加入自选：' + code : '已移出自选：' + code);
    return;
  }
  if(act === 'copy'){ ctxCopy(code); return; }
  if(act === 'open'){ pickStock(code); return; }
});

/* 点别处 / 滚动 / 改窗口大小 / Esc 都收起来，免得菜单挂在屏幕上。
 * 注意 target 可能是 document 本身（合成事件、或点在滚动条上），它没有 closest，
 * 不判一下会直接抛 TypeError，把整条监听链带挂。 */
document.addEventListener('mousedown', e=>{
  if(!CTX.on) return;
  const t = e.target;
  const inside = t && t.closest ? !!t.closest('#ctxMenu') : false;
  if(!inside) ctxClose();
}, true);
document.addEventListener('keydown', e=>{
  if(e.key === 'Escape') ctxClose();
});
window.addEventListener('resize', ctxClose);
window.addEventListener('scroll', ctxClose, true);

/* 新建分组：标签行里直接长出一个输入框，回车确认、Esc 取消 */
function wgNewInline(){
  const box = $('#wgTabs');
  if(!box || $('#wgNewInput')) return;
  const wrap = document.createElement('span');
  wrap.className = 'wg-new-inp';
  wrap.innerHTML = '<input id="wgNewInput" maxlength="12" placeholder="分组名，回车确认">';
  box.appendChild(wrap);
  const inp = wrap.querySelector('input');
  inp.focus();
  let done = false;
  const finish = ok=>{
    if(done) return;
    done = true;
    const v = (inp.value || '').trim();
    wrap.remove();
    if(!ok || !v) return;
    const g = { id:'g' + Date.now(), name: v.slice(0,12), codes: [] };
    WG.list.push(g);
    WG.active = g.id;
    wgSave();
    renderWatch();
    toast('已新建分组：' + g.name);
  };
  inp.addEventListener('keydown', e=>{
    if(e.key === 'Enter') finish(true);
    else if(e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', ()=>finish(true));
}

function wgRename(id){
  const g = wgGet(id);
  const box = $('#wgTabs');
  if(!g || !box || $('#wgNewInput')) return;
  const tab = box.querySelector('[data-wg="'+id+'"]');
  const wrap = document.createElement('span');
  wrap.className = 'wg-new-inp';
  wrap.innerHTML = '<input id="wgNewInput" maxlength="12">';
  const inp = wrap.querySelector('input');
  inp.value = g.name;
  if(tab) tab.replaceWith(wrap); else box.appendChild(wrap);
  inp.focus(); inp.select();
  let done = false;
  const finish = ok=>{
    if(done) return;
    done = true;
    const v = (inp.value || '').trim();
    wrap.remove();
    if(ok && v){ g.name = v.slice(0,12); wgSave(); }
    renderWatch();
  };
  inp.addEventListener('keydown', e=>{
    if(e.key === 'Enter') finish(true);
    else if(e.key === 'Escape') finish(false);
  });
  inp.addEventListener('blur', ()=>finish(true));
}

function wgDel(id){
  const g = wgGet(id);
  if(!g) return;
  if(!confirm('删除分组「' + g.name + '」？\n组里的股票不会从自选里删掉。')) return;
  WG.list = WG.list.filter(x=>x.id !== id);
  if(WG.active === id) WG.active = 'all';
  wgSave();
  renderWatch();
}

function renderWgTabs(){
  const all = getWatch();
  const box = $('#wgTabs');
  if(!box) return;
  const tab = (id, name, n, extra)=>'<button class="wg-tab'+(WG.active===id?' on':'')+'" data-wg="'+id+'" title="'+esc(name)+'">'
    + esc(name) + '<em>'+n+'</em>' + (extra || '') + '</button>';
  let html = tab('all', '全部', all.length);
  WG.list.forEach(g=>{
    html += tab(g.id, g.name, wgCodesOf(g.id).length,
      '<span class="wg-x" data-wgdel="'+g.id+'" title="删除分组">×</span>');
  });
  const inAny = {};
  WG.list.forEach(g=>g.codes.forEach(c=>{ inAny[c] = 1; }));
  const un = all.filter(c=>!inAny[c]).length;
  if(un) html += tab('ungrouped', '未分组', un);
  html += '<button class="wg-add" id="wgNew" title="新建分组">＋ 新建分组</button>';
  box.innerHTML = html;

  box.querySelectorAll('.wg-tab').forEach(b=>{
    b.addEventListener('click', e=>{
      if(e.target.closest('[data-wgdel]')) return;
      WG.active = b.dataset.wg;
      wgSave();
      renderWatch();
    });
    b.addEventListener('dblclick', e=>{
      const id = b.dataset.wg;
      if(id !== 'all' && id !== 'ungrouped'){ e.preventDefault(); wgRename(id); }
    });
  });
  box.querySelectorAll('[data-wgdel]').forEach(x=>{
    x.addEventListener('click', e=>{ e.stopPropagation(); wgDel(x.dataset.wgdel); });
  });
  const nb = $('#wgNew');
  if(nb) nb.addEventListener('click', wgNewInline);
}

/* ---------- 视图 / 筛选 / 列 ---------- */
const LS_WVIEW = 'alpha.watchView';
const LS_WCOL = 'alpha.watchCols';
const WSTATE = {
  mode: 'list',          // list | grid | chart
  q: '',
  dir: 'all',            // all | up | down | flat
  minScore: 0
};
try{ WSTATE.mode = localStorage.getItem(LS_WVIEW) || 'list'; }catch(e){}
let WCOL = { score:true, spark:true, turnover:true, flow:true };
try{ Object.assign(WCOL, JSON.parse(localStorage.getItem(LS_WCOL) || '{}')); }catch(e){}

function wstateSave(){ try{ localStorage.setItem(LS_WVIEW, WSTATE.mode); }catch(e){} }
function wcolSave(){ try{ localStorage.setItem(LS_WCOL, JSON.stringify(WCOL)); }catch(e){} }

/* 当前分组 + 搜索 + 筛选之后要显示的那些行 */
function watchRows(){
  const codes = wgCodesOf(WG.active);
  let rows = codes.map(c=>UNIVERSE.find(s=>s.code===c)).filter(Boolean);
  const q = (WSTATE.q || '').trim().toLowerCase();
  if(q) rows = rows.filter(s=>s.code.indexOf(q) >= 0 || String(s.name||'').toLowerCase().indexOf(q) >= 0);
  if(WSTATE.dir === 'up') rows = rows.filter(s=>s.chg > 0);
  else if(WSTATE.dir === 'down') rows = rows.filter(s=>s.chg < 0);
  else if(WSTATE.dir === 'flat') rows = rows.filter(s=>s.chg === 0);
  if(WSTATE.minScore) rows = rows.filter(s=>(s.score||0) >= WSTATE.minScore);
  return rows;
}

function renderWatch(){
  const codes = wgCodesOf(WG.active);
  const all = getWatch();
  const rows = watchRows();
  const miss = codes.length - codes.map(c=>UNIVERSE.find(s=>s.code===c)).filter(Boolean).length;

  const avg = rows.length ? rows.reduce((a,s)=>a+s.chg,0)/rows.length : 0;
  const upN = rows.filter(s=>s.chg>0).length;
  const flow = rows.reduce((a,s)=>a+(s.mainInflow||0),0);
  const noFlow = state.estFields.has('mainInflow');
  const gname = WG.active === 'all' ? '全部自选'
    : WG.active === 'ungrouped' ? '未分组'
    : ((wgGet(WG.active) || {}).name || '自选');

  $('#watchSum').innerHTML = '<span>'+esc(gname)+' <b>'+codes.length+'</b></span>'
    + (rows.length !== codes.length ? '<span>筛后 <b>'+rows.length+'</b></span>' : '')
    + '<span>今日平均 <b class="'+clsOf(avg)+'">'+pct(avg)+'</b></span>'
    + '<span>上涨 <b class="up">'+upN+'</b></span>'
    + (noFlow
        ? '<span>主力净流入 <b style="color:var(--txt-3)">—</b></span>'
        : '<span>主力净流入 <b class="'+clsOf(flow)+'">'+(flow>=0?'+':'')+flow.toFixed(2)+' 亿</b></span>')
    + (miss ? '<span style="color:var(--txt-3)">'+miss+' 只不在当前样本池</span>' : '');

  renderWgTabs();
  document.querySelectorAll('#watchView button').forEach(b=>b.classList.toggle('on', b.dataset.wv === WSTATE.mode));
  const fb = $('#watchFilter');
  if(fb) fb.classList.toggle('on', WSTATE.dir !== 'all' || !!WSTATE.minScore);

  if(WSTATE.mode === 'list') renderWatchList(rows, all);
  else renderWatchCards(rows);
}

function renderWatchList(rows, all){
  const cols = [{k:'name',t:'名称 / 代码',l:true},{k:'price',t:'现价'},{k:'chg',t:'涨跌幅'}];
  if(WCOL.score) cols.push({k:'score',t:'评分'});
  if(WCOL.spark) cols.push({k:'spark',t:'近30日'});
  if(WCOL.turnover) cols.push({k:'turnover',t:'换手率'});
  if(WCOL.flow) cols.push({k:'flow',t:'主力净流入'});
  cols.push({k:'act',t:''});

  const pane = $('#watchPane');
  if(!rows.length){
    const empty = !all.length
      ? '还没有自选股<br>在任意一行上点右键 → 加入自选，最快<br>也可以点右侧详情的「加入自选」，或在右上角输入 6 位代码'
      : '当前分组 / 筛选条件下没有股票<br>换个分组，或清掉搜索和筛选';
    pane.innerHTML = '<div class="empty" style="padding:56px 20px;text-align:center;color:var(--txt-3);font-size:13px;line-height:1.9">'+empty+'</div>';
    return;
  }
  pane.innerHTML = '<table class="tbl"><thead><tr>'
    + cols.map(c=>'<th class="'+(c.l?'l':'')+'">'+c.t+'</th>').join('')
    + '</tr></thead><tbody>'
    + rows.map(s=>{
        const g = gradeOf(s.score||0);
        return '<tr data-code="'+s.code+'" title="点击查看详情">'
          + '<td class="l"><div class="name-cell"><b>'+esc(nameFix(s.code, s.name))+'</b><span>'+s.code+' · '+esc(secFix(s.sector)||'—')+'</span></div></td>'
          + '<td>'+px(s.price)+'</td>'
          + '<td class="'+clsOf(s.chg)+'">'+pct(s.chg)+'</td>'
          + (WCOL.score ? '<td><span class="score-badge '+g.cls+'">'+Math.round(s.score||0)+' '+g.txt+'</span></td>' : '')
          + (WCOL.spark ? '<td>'+sparkSVG(s)+'</td>' : '')
          + (WCOL.turnover ? '<td>'+Number(s.turnover||0).toFixed(2)+'%</td>' : '')
          + (WCOL.flow ? (state.estFields.has('mainInflow')
              ? '<td style="color:var(--txt-3)">—</td>'
              : '<td class="'+((s.mainInflow||0)>=0?'up':'down')+'">'+signed(s.mainInflow||0,2)+'亿</td>') : '')
          + '<td><button class="btn sm" data-del="'+s.code+'">移除</button></td></tr>';
      }).join('')
    + '</tbody></table>';

  /* 走势图用真实日 K：补前 40 行 */
  if(WCOL.spark) ensureK(rows.slice(0,40).map(s=>s.code), ()=>{ if(VIEW==='watch') renderWatch(); });
}

function renderWatchCards(rows){
  const pane = $('#watchPane');
  if(!rows.length){
    pane.innerHTML = '<div class="empty" style="padding:56px 20px;text-align:center;color:var(--txt-3);font-size:13px;line-height:1.9">'
      + (!getWatch().length ? '还没有自选股' : '当前分组 / 筛选条件下没有股票') + '</div>';
    return;
  }
  const chart = WSTATE.mode === 'chart';
  pane.innerHTML = '<div class="wg-grid'+(chart?' chart':'')+'">'
    + rows.map(s=>{
        const g = gradeOf(s.score||0);
        return '<div class="wg-card" data-code="'+s.code+'">'
          + '<div class="c-top"><div><div class="c-nm">'+esc(nameFix(s.code, s.name))+'</div>'
          + '<div class="c-cd">'+s.code+' · '+esc(secFix(s.sector)||'—')+'</div></div>'
          + '<div class="c-px"><b class="'+clsOf(s.chg)+'">'+px(s.price)+'</b>'
          + '<span class="'+clsOf(s.chg)+'">'+pct(s.chg)+'</span></div></div>'
          + (chart
              ? '<div class="c-k">'+klineSVG(s, 244, 104)+'</div>'
              : '<div class="c-spark">'+sparkSVG(s)+'</div>')
          + '<div class="c-bot"><span class="score-badge '+g.cls+'">'+Math.round(s.score||0)+' '+g.txt+'</span>'
          + '<span>换手 '+Number(s.turnover||0).toFixed(2)+'%</span>'
          + '<button class="c-del" data-del="'+s.code+'">移除</button></div>'
          + '</div>';
      }).join('')
    + '</div>';
  ensureK(rows.map(s=>s.code), ()=>{ if(VIEW==='watch') renderWatch(); });
}

/* ---------- 导出 ---------- */
function watchExport(){
  const rows = watchRows();
  if(!rows.length){ toast('当前没有可导出的自选'); return; }
  const gname = WG.active === 'all' ? '全部' : (wgGet(WG.active) || {}).name || '自选';
  const head = ['代码','名称','现价','涨跌幅%','换手率%','流通市值(亿)','评分','行业'];
  const q = v=>{
    const t = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(t) ? '"' + t.replace(/"/g,'""') + '"' : t;
  };
  const lines = [head.join(',')].concat(rows.map(s=>[
    s.code, s.name, s.price, s.chg, Number(s.turnover||0).toFixed(2),
    s.floatCap ? s.floatCap.toFixed(2) : '', (s.score||0).toFixed(1), s.sector || ''
  ].map(q).join(',')));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type:'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = '自选_' + gname + '_' + new Date().toISOString().slice(0,10) + '.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  toast('已导出 ' + rows.length + ' 只');
}

/* ---------- 筛选 / 列设置浮层 ---------- */
let WBPOP = null;
function closeWbPop(){
  if(WBPOP){ WBPOP.remove(); WBPOP = null; }
  document.querySelectorAll('.wb-ico.on-pop').forEach(b=>b.classList.remove('on-pop'));
}
function openWbPop(anchor, html, onMount){
  closeWbPop();
  const pop = document.createElement('div');
  pop.className = 'wb-pop';
  pop.innerHTML = html;
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.top = (r.bottom + 6) + 'px';
  pop.style.left = Math.max(12, Math.min(r.right - pop.offsetWidth, window.innerWidth - pop.offsetWidth - 12)) + 'px';
  WBPOP = pop;
  if(onMount) onMount(pop);
  setTimeout(()=>{
    document.addEventListener('click', function off(e){
      if(WBPOP && !WBPOP.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)){
        closeWbPop();
        document.removeEventListener('click', off);
      }
    });
  }, 0);
}

function openWatchFilter(anchor){
  const dirs = [['all','全部'],['up','上涨'],['down','下跌'],['flat','平盘']];
  const scs = [[0,'不限'],[60,'≥60'],[70,'≥70'],[80,'≥80']];
  openWbPop(anchor,
    '<div class="p-lab">涨跌</div><div class="p-seg" id="wfDir">'
      + dirs.map(d=>'<button data-d="'+d[0]+'" class="'+(WSTATE.dir===d[0]?'on':'')+'">'+d[1]+'</button>').join('')
    + '</div><div class="p-lab">评分</div><div class="p-seg" id="wfScore">'
      + scs.map(s=>'<button data-s="'+s[0]+'" class="'+(WSTATE.minScore===s[0]?'on':'')+'">'+s[1]+'</button>').join('')
    + '</div>',
    pop=>{
      pop.querySelectorAll('#wfDir button').forEach(b=>b.addEventListener('click', ()=>{
        WSTATE.dir = b.dataset.d; renderWatch();
        pop.querySelectorAll('#wfDir button').forEach(x=>x.classList.toggle('on', x === b));
      }));
      pop.querySelectorAll('#wfScore button').forEach(b=>b.addEventListener('click', ()=>{
        WSTATE.minScore = Number(b.dataset.s); renderWatch();
        pop.querySelectorAll('#wfScore button').forEach(x=>x.classList.toggle('on', x === b));
      }));
    });
}

function openWatchCols(anchor){
  const items = [['score','评分'],['spark','近30日'],['turnover','换手率'],['flow','主力净流入']];
  openWbPop(anchor,
    '<div class="p-lab">显示的列</div>'
      + items.map(i=>'<div class="p-row"><label><input type="checkbox" data-c="'+i[0]+'"'
        + (WCOL[i[0]] ? ' checked' : '') + '> '+i[1]+'</label></div>').join('')
      + '<div class="p-lab" style="margin-top:8px">当前分组</div>'
      + '<div class="p-row" style="gap:10px"><button class="btn sm" id="wcClear">清空本组自选</button></div>',
    pop=>{
      pop.querySelectorAll('input[data-c]').forEach(cb=>cb.addEventListener('change', ()=>{
        WCOL[cb.dataset.c] = cb.checked;
        wcolSave();
        renderWatch();
      }));
      const b = pop.querySelector('#wcClear');
      if(b) b.addEventListener('click', ()=>{
        const codes = wgCodesOf(WG.active);
        if(!codes.length){ toast('当前分组是空的'); return; }
        if(!confirm('从自选里移除当前分组的 ' + codes.length + ' 只股票？')) return;
        setWatch(getWatch().filter(c=>codes.indexOf(c) < 0));
        WG.list.forEach(g=>{ g.codes = g.codes.filter(c=>codes.indexOf(c) < 0); });
        wgSave();
        closeWbPop();
        renderWatch();
        toast('已清空本组');
      });
    });
}

/* ================= 连板梯队 ================= */
const LS_LAD = 'alpha.ladder';
/* 板块筛选的中文名，空列表回退时要说清「是哪个板块没有票」 */
const LAD_BOARD_NAME = { all:'全部', main:'主板', gem:'创业板', star:'科创板', bj:'北交所', st:'ST' };
const LAD = {
  kind: 'zt',
  board: 'all',
  date: '',            // YYYYMMDD，空=今天
  busy: false,
  data: { zt: null, zb: null, dt: null, hist: null },
  closed: {},          // 收起的档位 { '2板': true }
  err: '',
  at: 0
};

function ladSave(){
  try{ localStorage.setItem(LS_LAD, JSON.stringify({ kind:LAD.kind, board:LAD.board, date:LAD.date, closed:LAD.closed })); }catch(e){}
}
function ladInit(){
  try{
    const o = JSON.parse(localStorage.getItem(LS_LAD) || '{}');
    if(o.kind) LAD.kind = o.kind;
    if(o.board) LAD.board = o.board;
    if(o.date) LAD.date = o.date;
    if(o.closed) LAD.closed = o.closed;
  }catch(e){}
}
function ladToday(){
  const d = new Date();
  return '' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0');
}
/* 往前退一个交易日（跳过周末）。节假日推不准，所以调用方会连续退几次，
 * 直到拿到有数据的池子为止 —— 总比对着「这天没有记录」强。 */
function ladPrevDay(from){
  const s = String(from || ladToday());
  const d = new Date(+s.slice(0,4), +s.slice(4,6) - 1, +s.slice(6,8));
  do { d.setDate(d.getDate() - 1); } while (d.getDay() === 0 || d.getDay() === 6);
  return '' + d.getFullYear() + String(d.getMonth()+1).padStart(2,'0') + String(d.getDate()).padStart(2,'0');
}
/* 盘前当天池子是空的（还没开盘），自动往前找最近一个有数据的日子。
 * 最多退 5 天，覆盖长假；用户手动选了日期就不退，那是他自己要看那天。 */
async function ztPoolFallback(kind, date){
  let d = date;
  let r = await AlphaData.ztPool(kind, d);
  if(LAD.date) return r;                      /* 手动指定日期，尊重用户 */
  for(let i = 0; i < 5 && !r.rows.length; i++){
    d = ladPrevDay(d);
    r = await AlphaData.ztPool(kind, d);
  }
  return r;
}
function ladFmtDate(d){
  return String(d).slice(0,4) + '-' + String(d).slice(4,6) + '-' + String(d).slice(6,8);
}
function ladDateText(){
  return ladFmtDate(LAD.date || ladToday());
}
/* 手里这份数据还能不能接着用。
 * 原来 ladFetch 只比日期，同一天拉过一次就永远直接复用 —— 抽屉开着不动，
 * 10:31 封的板到 10:40 也进不来，看着像「接口慢了三分钟」，其实是页面
 * 自己再没问过。这里补上时效判断：盘中 15 秒、盘前盘后 10 分钟、
 * 看历史日期永不过期（那天的数据已经定格了）。 */
function ladStale(){
  if(!LAD.at) return true;
  if(LAD.date) return false;                      /* 历史日期：定格，不用再问 */
  const meta = PHASE_META[sessionPhase()];
  if(!meta.tick) return Date.now() - LAD.at > 600000;   /* 休市：10 分钟兜一次 */
  return Date.now() - LAD.at > Math.max(15000, Math.min(meta.tick, 60000));
}
/* 板块分类：按代码前缀判断，不依赖行情源给的字段 */
function ladBoardOf(s){
  const c = s.code;
  if(/^(688|689)/.test(c)) return 'star';
  if(/^(300|301)/.test(c)) return 'gem';
  if(/^(4|8|920)/.test(c)) return 'bj';
  return 'main';
}
function ladPass(s){
  if(LAD.board === 'all') return true;
  if(LAD.board === 'st') return /ST/i.test(s.name);
  return ladBoardOf(s) === LAD.board;
}
function ladFbt(s){
  const t = s.fbt || '';
  return t.length === 6 ? t.slice(0,2) + ':' + t.slice(2,4) : '';
}
/* 首封时间：09:25 前=一字，09:30 整=秒板，其余看炸板次数（炸板池自己已经标了，不重复） */
function ladTag(s, hideZbc){
  const t = Number(s.fbt || 0);
  if(!t) return '';
  if(t <= 92500) return '<span class="tg">一字</span>';
  if(t <= 93030) return '<span class="tg">秒板</span>';
  if(s.zbc > 0 && !hideZbc) return '<span class="tg">炸' + s.zbc + '</span>';
  return '';
}

function ladStatHtml(rows){
  const cls = { 5:'lv5', 4:'lv4', 3:'lv3', 2:'lv2', 1:'lv1' };
  const cell = (label, n, c)=>'<div class="st '+c+'"><b>'+n+'</b><span>'+label+'</span></div>';
  let html = '';

  if(LAD.kind === 'zt'){
    html = [5,4,3,2,1].map(b=>{
      const n = rows.filter(s=>{
        const v = s.boards || 1;
        return b === 1 ? v <= 1 : (b === 5 ? v >= 5 : v === b);
      }).length;
      const label = b === 1 ? '首板' : (b === 5 ? '5板+' : b + '板');
      return cell(label, n, cls[b]);
    }).join('');
  } else if(LAD.kind === 'zb'){
    html = cell('炸 1 次', rows.filter(s=>s.zbc <= 1).length, 'lv2')
      + cell('炸 2 次', rows.filter(s=>s.zbc === 2).length, 'lv3')
      + cell('炸 3 次+', rows.filter(s=>s.zbc >= 3).length, 'lv4');
  } else {
    html = cell('跌 1 天', rows.filter(s=>s.days <= 1).length, 'lv2')
      + cell('连跌 2 天', rows.filter(s=>s.days === 2).length, 'lv3')
      + cell('连跌 3 天+', rows.filter(s=>s.days >= 3).length, 'lv4');
  }

  return html
    + '<div class="sep"></div>'
    + '<div class="tag-live"><i></i>' + (LAD.kind === 'zt' ? '涨停池' : LAD.kind === 'zb' ? '炸板池' : '跌停池')
    + ' · 共 ' + rows.length + ' 只</div>';
}

/* 近 4 日涨停：把最近几个交易日的涨停池合并成一张「谁涨停过、涨停几次」的名单。
 * 窗口是滚动的 —— 按「当前最新交易日」往前取，明天开盘自动滚到新的一天，
 * 不用手工改日期。 */
function renderLadderHist(d){
  const body = $('#ldBody'), foot = $('#ldFoot');
  const ds = ((d && d.dates) || []).slice().reverse();   /* 时间正序，左边最旧 */
  const cnt = ds.length;

  if(!cnt){
    body.innerHTML = '<div class="lad-empty">最近几个交易日都没拉到涨停池<br>'
      + '<span style="font-size:11.5px;opacity:.72">非交易日 / 网络不通都会这样</span></div>';
    $('#ldStat').innerHTML = '';
    foot.textContent = '';
    return;
  }

  const mmdd = v => v.slice(4, 6) + '.' + v.slice(6, 8);
  /* 今天没开盘时最新数据是上一交易日的，这里显示真实数据日，别挂着今天 */
  $('#ldDateText').textContent = '数据日 ' + ladFmtDate(d.dates[0]);
  const all = Object.keys(d.hits).map(code=>{
    const hit = d.hits[code], inf = (d.info && d.info[code]) || {};
    return {
      code,
      name: inf.name || code,
      sector: inf.sector || '',
      boards: (d.boards && d.boards[code]) || 0,
      hit,
      n: hit.length,
      last: Math.min.apply(null, hit)
    };
  }).filter(ladPass);

  /* 分档：涨停次数多的在前；同次数按「最近一次涨停」更近的在前 */
  const groups = new Map();
  all.forEach(s=>{
    if(!groups.has(s.n)) groups.set(s.n, []);
    groups.get(s.n).push(s);
  });
  const keys = Array.from(groups.keys()).sort((a, b)=>b - a);

  body.innerHTML = '<div class="ld-legend">卡片右侧四个格 = 四个交易日，从左到右 '
    + ds.map(mmdd).join(' / ') + '，<span class="zd on" style="margin:0 3px"></span> 表示当天涨停</div>'
    + keys.map(k=>{
    const arr = groups.get(k).sort((a, b)=> a.last - b.last || a.code.localeCompare(b.code));
    const cls = k >= 4 ? 'lv5' : k === 3 ? 'lv4' : k === 2 ? 'lv2' : 'lv1';
    const label = k + '次';
    const open = !LAD.closed[label];
    const cards = arr.map(s=>{
      const st = /ST/i.test(s.name) ? '<span class="tg st">ST</span>' : '';
      /* 一格一个交易日，左旧右新；涨停过的那格点亮 */
      const dots = ds.map((dt, i)=>{
        const idx = cnt - 1 - i;
        const on = s.hit.indexOf(idx) >= 0;
        return '<i class="zd' + (on ? ' on' : '') + '" title="' + mmdd(dt) + (on ? ' 涨停' : ' 未涨停') + '"></i>';
      }).join('');
      return '<button class="ld-card ' + cls + '" data-code="' + s.code + '"'
        + ' title="' + s.name + ' · 近 ' + cnt + ' 日涨停 ' + s.n + ' 次'
        + (s.sector ? ' · ' + s.sector : '') + '">'
        + '<span class="nm">' + s.name + st + '</span>'
        + '<span class="ft"><span class="cd">' + s.code + '</span>'
        + '<span class="zdots">' + dots + '</span>'
        + '<span class="bdg">' + (s.boards >= 2 ? s.boards + '板' : '') + '</span>'
        + '</span></button>';
    }).join('');
    return '<section class="ld-sec ' + cls + ' ' + (open ? 'open' : '') + '" data-lv="' + label + '">'
      + '<header class="ld-sec-h"><span class="lv ' + cls + '">' + label + '</span>'
      + '<span class="cnt">' + arr.length + '</span>'
      + '<span class="arrow">&#9660;</span></header>'
      + '<div class="ld-cards">' + cards + '</div></section>';
  }).join('');

  /* 顶部：每个交易日各几只 */
  const perDay = {};
  Object.keys(d.hits).forEach(c=>d.hits[c].forEach(i=>{ perDay[i] = (perDay[i] || 0) + 1; }));
  $('#ldStat').innerHTML = ds.map((dt, i)=>{
    const idx = cnt - 1 - i;
    return '<div class="st lv1"><b>' + (perDay[idx] || 0) + '</b><span>' + mmdd(dt) + '</span></div>';
  }).join('')
  + '<div class="sep"></div>'
  + '<div class="tag-live"><i></i>近 ' + cnt + ' 日涨停 · 去重后共 ' + all.length + ' 只</div>';

  foot.innerHTML = '窗口 <b>' + ds.map(mmdd).join(' → ') + '</b>'
    + ' · 按当前最新交易日自动往前取，明天开盘会自己滚到新的一天'
    + ' · 数据：东方财富涨停池（全市场口径）';
}

function renderLadder(){
  const body = $('#ldBody');
  const foot = $('#ldFoot');
  if(!body) return;

  /* 顶部状态：按钮高亮 + 日期 + 计数 */
  document.querySelectorAll('#ldKind button').forEach(b=>b.classList.toggle('on', b.dataset.ldKind === LAD.kind));
  document.querySelectorAll('#ldBoard button').forEach(b=>b.classList.toggle('on', b.dataset.ldBoard === LAD.board));
  const d = LAD.data[LAD.kind];
  /* 日期以数据里的真实交易日为准：今天没开盘时接口会回退到上一交易日，
   * 这时候顶部还挂着「今天」就是在骗人 */
  $('#ldDateText').textContent = (d && d.date && LAD.kind !== 'hist') ? ladFmtDate(d.date) : ladDateText();

  /* 没配置数据源：整页留空，别拿免 Key 的涨停池凑数 */
  if(!srcReady()){
    body.innerHTML = '<div class="lad-empty">还没有配置数据源'
      + '<br><span style="font-size:11.5px;opacity:.72">配置之后这里显示涨停 / 炸板 / 跌停池（免 Key，东财全市场口径）</span></div>';
    $('#ldStat').innerHTML = ladStatHtml([]);
    foot.textContent = '';
    return;
  }
  if(LAD.busy && !d){
    body.innerHTML = '<div class="lad-empty">正在拉取涨停池…</div>';
    $('#ldStat').innerHTML = ladStatHtml([]);
    foot.textContent = '';
    return;
  }
  if(!d){
    body.innerHTML = '<div class="lad-empty">还没有数据，点右上角 ↻ 拉取</div>';
    $('#ldStat').innerHTML = ladStatHtml([]);
    foot.textContent = LAD.err || '';
    return;
  }
  /* 近 4 日涨停是另一套数据结构（不是单日池），单独渲染 */
  if(LAD.kind === 'hist'){ renderLadderHist(d); return; }
  if(LAD.err && !d.rows.length){
    body.innerHTML = '<div class="lad-empty">' + LAD.err + '</div>';
    $('#ldStat').innerHTML = ladStatHtml([]);
    foot.textContent = '';
    return;
  }

  const rows = d.rows.filter(ladPass);
  $('#ldStat').innerHTML = ladStatHtml(rows);

  if(!rows.length){
    /* 板块筛选把数据全滤掉了 —— 最常见的是上次手滑点了「北交所」，
     * 而当天一只北交所的连板票都没有。这个筛选状态还会存进 localStorage，
     * 于是下次打开还是空的，看着就像「接口坏了 / 数据没了」。
     * 这里直接退回「全部」并说一句，别让人对着空列表猜。 */
    if(d.rows.length && LAD.board !== 'all'){
      const was = LAD.board;
      LAD.board = 'all';
      ladSave();
      toast('「' + (LAD_BOARD_NAME[was] || was) + '」没有连板票，已切回全部');
      renderLadder();
      return;
    }
    body.innerHTML = '<div class="lad-empty">'
      + (d.rows.length ? '当前筛选下没有标的，换个板块试试' : '这天没有' + (LAD.kind==='zt'?'涨停':LAD.kind==='zb'?'炸板':'跌停') + '记录（非交易日或数据未生成）')
      + '</div>';
    foot.textContent = '日期 ' + ladDateText() + ' · 接口共返回 ' + d.rows.length + ' 条';
    return;
  }

  /* 按连板数分档；炸板池没有连板概念，统一放一档；跌停池按连续跌停天数 */
  const keyOf = s => LAD.kind === 'zt' ? Math.max(1, s.boards)
    : LAD.kind === 'dt' ? Math.max(1, s.days)
    : 0;
  const labelOf = k => LAD.kind === 'zt'
    ? (k >= 5 ? '5板+' : k === 1 ? '首板' : k + '板')
    : LAD.kind === 'dt'
      ? (k >= 3 ? '连跌 3 天+' : '连跌 ' + k + ' 天')
      : '炸板';

  const groups = new Map();
  rows.forEach(s=>{
    const k = keyOf(s);
    if(!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  });
  const keys = Array.from(groups.keys()).sort((a,b)=>b-a);

  body.innerHTML = keys.map(k=>{
    const arr = groups.get(k).sort((a,b)=>{
      if(b.chg !== a.chg) return b.chg - a.chg;
      return a.fbt < b.fbt ? -1 : 1;
    });
    const label = labelOf(k);
    /* 档位配色：涨停按板数由金→红→橙→琥珀→冷蓝；
     * 炸板用紫灰、跌停用绿色（A 股口径），别把跌停也刷成红色 */
    const cls = LAD.kind === 'zt'
      ? (k >= 5 ? 'lv5' : k === 4 ? 'lv4' : k === 3 ? 'lv3' : k === 2 ? 'lv2' : 'lv1')
      : (LAD.kind === 'dt' ? 'dtn' : 'zbn');
    const open = !LAD.closed[label];
    const cards = arr.map(s=>{
      const st = /ST/i.test(s.name) ? '<span class="tg st">ST</span>' : '';
      const bdg = LAD.kind === 'zb'
        ? (s.zbc ? '炸' + s.zbc : '—')
        : LAD.kind === 'dt'
          ? (s.days > 1 ? s.days + '天' : '跌停')
          : (s.days > s.ct && s.days > 0 ? s.days + '天' + s.ct + '板' : k);
      /* 封单额只在涨停池有意义，顺手放在代码后面，卡片信息量更足 */
      const fund = (LAD.kind === 'zt' && s.fund)
        ? '<span class="fd">封' + (s.fund / 1e8).toFixed(2) + '亿</span>' : '';
      return '<button class="ld-card ' + cls + '"'
        + ' data-code="' + s.code + '" title="' + s.name + ' · ' + s.sector + ' · 首封 ' + (ladFbt(s)||'—')
        + ' · 封单 ' + (s.fund/1e8).toFixed(2) + '亿">'
        + '<span class="nm">' + s.name + st + ladTag(s, LAD.kind === 'zb') + '</span>'
        + '<span class="ft"><span class="cd">' + s.code + '</span>' + fund
        + '<span class="bdg">' + bdg + '</span></span>'
        + '</button>';
    }).join('');
    return '<section class="ld-sec ' + cls + ' ' + (open ? 'open' : '') + '" data-lv="' + label + '">'
      + '<header class="ld-sec-h"><span class="lv ' + cls + '">' + label + '</span>'
      + '<span class="cnt">' + arr.length + '</span>'
      + '<span class="arrow">&#9660;</span></header>'
      + '<div class="ld-cards">' + cards + '</div></section>';
  }).join('');

  const hi = rows.filter(s=>s.boards >= 2).length;
  /* 把「这份数据是几点抓的」写出来。东财自己聚合封板信息就要十几二十秒，
   * 不给时间的话，看到某只票还没进来只能靠猜是接口慢还是页面没刷。 */
  const atTxt = (LAD.at && !LAD.date)
    ? ' · 更新于 <b>' + new Date(LAD.at).toTimeString().slice(0, 8) + '</b>' : '';
  foot.innerHTML = '日期 <b>' + ladDateText() + '</b> · 共 <b>' + rows.length + '</b> 只'
    + (LAD.kind === 'zt' ? ' · 连板（≥2 板）<b>' + hi + '</b> 只' : '')
    + atTxt
    + ' · 数据：东方财富涨停池（全市场口径，不占用你的数据源额度）'
    + ' · 点击卡片可加入自选';
}

async function ladFetch(force){
  if(!srcReady()){ renderLadder(); return; }
  const date = LAD.date || ladToday();
  const kind = LAD.kind;
  const hit = LAD.data[kind];
  /* 当天已经拉过、而且还没过期 → 直接复用，不再打接口。
   * 加 ladStale() 这一道，是为了让抽屉开着的时候能自己跟上：
   * 只比日期的话，同一天第二次进来永远是旧数据。 */
  if(!force && hit && hit.date === date && !ladStale()) { renderLadder(); return; }
  /* 盘前回退到上一交易日拿到的数据，一分钟内复用；过了就重拉一次，
   * 这样 09:25 开盘后不用手动刷新也能自己切到当天。 */
  if(!force && hit && hit.rows && hit.rows.length && !LAD.date
     && Date.now() - (LAD.at || 0) < 60000) { renderLadder(); return; }
  if(LAD.busy) return;
  LAD.busy = true; LAD.err = '';
  const btn = $('#ldReload');
  if(btn) btn.classList.add('busy');
  renderLadder();
  try{
    if(kind === 'hist'){
      /* 近 4 日：拉最近 4 个交易日的池子再合并。窗口跟着日期走，
       * 不用手工维护「今天该看哪四天」。 */
      const h = await AlphaData.ztHist(4, date);
      LAD.data.hist = { date, dates:h.dates, hits:h.hits, boards:h.boards, info:h.info, ok:h.ok };
      LAD.at = Date.now();
    }else{
      const r = await ztPoolFallback(kind, date);
      LAD.data[kind] = r;
      LAD.at = Date.now();
      /* 顺手把另外两个池的数量也刷出来，标签上的数字才有意义 */
      ['zt','zb','dt'].forEach(k=>{
        if(k !== kind) LAD.data[k] = LAD.data[k] && LAD.data[k].date === date ? LAD.data[k] : null;
      });
    }
  }catch(e){
    LAD.err = '拉取失败：' + e.message;
    LAD.data[kind] = null;
    LAD.failAt = Date.now();          /* 给下面的定时器一个退避依据 */
  }finally{
    LAD.busy = false;
    if(btn) btn.classList.remove('busy');
    renderLadder();
    ladCounts();
  }
}

/* 连板抽屉的盘中自动刷新。
 * 之前只有切视图和手动点刷新才会重拉，抽屉开着就一直挂着进场那一刻的池子 ——
 * 新封的板进不来，看着像「接口慢了几分钟」。这里补上：在看连板、看的是今天、
 * 盘中有行情在变，就按 ladStale() 的节奏自己再问一次。 */
setInterval(()=>{
  if(document.hidden) return;
  if(typeof VIEW === 'undefined' || VIEW !== 'ladder') return;
  if(LAD.busy || LAD.kind === 'hist') return;   /* 近 4 日合并重算一次挺贵，不跟 */
  if(LAD.date) return;                          /* 用户在翻某一天的历史，别刷回今天 */
  if(!srcReady()) return;
  if(LAD.failAt && Date.now() - LAD.failAt < 20000) return;   /* 刚失败过，别追着打 */
  const meta = PHASE_META[sessionPhase()];
  if(!meta.tick) return;                        /* 休市 / 周末：池子不会变 */
  if(!ladStale()) return;
  ladFetch(true);
}, 5000);

/* 三个池的只数（顶部标签用），并发拉一遍，失败就留「—」 */
async function ladCounts(){
  if(!srcReady()){
    ['#ldNzt','#ldNzb','#ldNdt'].forEach(id=>{ const el = $(id); if(el) el.textContent = '—'; });
    return;
  }
  const date = LAD.date || ladToday();
  const set = (id, n)=>{ const el = $(id); if(el) el.textContent = n === null || n === undefined ? '—' : n; };
  await Promise.all(['zt','zb','dt'].map(async k=>{
    const cur = LAD.data[k];
    if(cur && cur.date === date){ set({ zt:'#ldNzt', zb:'#ldNzb', dt:'#ldNdt' }[k], cur.rows.length); return; }
    /* 盘前回退到的上一交易日数据，直接复用，别再多打三个请求 */
    if(cur && cur.rows && cur.rows.length && !LAD.date
       && Date.now() - (LAD.at || 0) < 60000){ set({ zt:'#ldNzt', zb:'#ldNzb', dt:'#ldNdt' }[k], cur.rows.length); return; }
    try{
      const r = await AlphaData.ztPool(k, date);
      LAD.data[k] = r;
      set({ zt:'#ldNzt', zb:'#ldNzb', dt:'#ldNdt' }[k], r.rows.length);
    }catch(e){ set({ zt:'#ldNzt', zb:'#ldNzb', dt:'#ldNdt' }[k], null); }
  }));
  /* 近 4 日的只数只在点过之后才有，不在这里额外打 4 个请求 */
  const h = LAD.data.hist;
  const el = $('#ldNhist');
  if(el) el.textContent = (h && h.date === date) ? Object.keys(h.hits || {}).length : '—';
}

/* ================= 板块 ================= */
const BOARD = {
  cache: {},        /* kind -> { rows, at } */
  busy: {},         /* kind -> true */
  failed: {},       /* kind -> 失败时间戳，冷却期内不再自动重试 */
  ttl: 60 * 1000,   /* 板块榜一分钟内不重复拉：它本来就按分钟级更新 */
  retry: 90 * 1000  /* 失败之后隔 90 秒才允许再试，否则「拉失败→重画→再拉」会转死 */
};

function boardCache(kind){
  const c = BOARD.cache[kind];
  return (c && c.rows && c.rows.length) ? c : null;
}

/* 现在能不能自动发起一次加载：没在拉、没在冷却，才算可以 */
function boardIdle(kind){
  if(BOARD.busy[kind]) return false;
  const f = BOARD.failed[kind];
  return !f || (Date.now() - f > BOARD.retry);
}

async function boardLoad(kind){
  if(BOARD.busy[kind]) return;
  if(!(window.AlphaData && AlphaData.boards)) return;
  BOARD.busy[kind] = true;
  try{
    const r = await AlphaData.boards(kind);
    const rows = (r && r.rows) || [];
    if(!rows.length){ BOARD.failed[kind] = Date.now(); boardErr(kind, '接口没返回板块'); return; }
    BOARD.cache[kind] = { rows, at: Date.now(), src: (r && r.src) || '' };
    delete BOARD.failed[kind];
    paintBoards(kind, rows);
  }catch(e){
    BOARD.failed[kind] = Date.now();
    boardErr(kind, String((e && e.message) || e).slice(0, 56));
  }finally{
    BOARD.busy[kind] = false;
  }
}

function boardErr(kind, msg){
  if(!$('#bdBody') || kind !== BD.kind) return;
  $('#bdBody').innerHTML = '<div class="bd-empty"><b>板块接口没拉到</b>' + esc(msg)
    + '<br>同花顺 / 东财 / 新浪都是免 Key 的，多半是网络或本机服务断了 —— 点右上角「刷新」重试</div>';
  const f = $('#bdFoot');
  if(f) f.innerHTML = '加载失败 · ' + esc(msg);
}

/* 角标数字用缓存同步，不用等接口回来 */
function bdSyncCounts(){
  [['industry', '#bdNInd'], ['concept', '#bdNCon'], ['region', '#bdNReg']].forEach(([k, sel]) => {
    const c = boardCache(k), el = $(sel);
    if(el) el.textContent = c ? c.rows.length : '—';
  });
}

function renderBoards(kind){
  const k = kind === 'industry' ? 'industry' : (kind === 'region' ? 'region' : 'concept');
  const c = boardCache(k);
  bdSyncCounts();
  if(c) bdPaint(k, c.rows);
  else if(BD.kind === k && $('#bdBody')) $('#bdBody').innerHTML = '<div class="bd-empty">正在拉取板块榜…</div>';
  /* 有缓存但过期了也顺手刷一次，界面先用旧的顶着，不闪 */
  if((!c || Date.now() - c.at > BOARD.ttl) && boardIdle(k)) boardLoad(k);
  /* 另外两个分类也顺手预拉一次：切过去就是现成的，角标不会一直挂着「—」。
     拉失败不会影响这一页 —— boardErr 只认当前分类。 */
  ['industry', 'concept', 'region'].forEach(kk => {
    if(kk === k) return;
    const oc = boardCache(kk);
    if((!oc || Date.now() - oc.at > BOARD.ttl) && boardIdle(kk)) boardLoad(kk);
  });
}

function paintBoards(kind, rows){
  bdPaint(kind === 'industry' ? 'industry' : 'concept', rows);
}

/* 兜底：拿个股的 sector 字段自己聚合。只在板块接口拉不到时用。
 * 这个字段只有 TdxQuant 会给、且只补关注列表 80 只，聚合出来常常只有三四个组，
 * 所以它永远只是备胎，不能当主数据源。 */
function sectorAgg(){
  const m = new Map();
  UNIVERSE.forEach(s=>{
    /* 没有行业字段的票不进聚合：否则会冒出一个「—」或「其他」的假板块 */
    const k = (s.sector && s.sector !== '—' && s.sector !== '-' && s.sector !== '未知') ? s.sector : null;
    if(!k) return;
    let o = m.get(k);
    if(!o){ o = { name:k, n:0, up:0, down:0, sum:0, flow:0, stocks:[] }; m.set(k, o); }
    o.n++; o.sum += s.chg; o.flow += (s.mainInflow||0);
    if(s.chg>0) o.up++; else if(s.chg<0) o.down++;
    o.stocks.push(s);
  });
  return Array.from(m.values()).map(o=>{
    o.avg = o.sum / o.n;
    o.stocks.sort((a,b)=>b.chg-a.chg);
    return o;
  });
}

/* 三颗切换只绑一次（它们写在静态 HTML 里，renderMarket 重建的是下面的列表） */
(function boardTabsBind(){
  const box = $('#mkSectorTabs');
  if(!box) return;
  box.addEventListener('click', e=>{
    const b = e.target.closest('[data-bk]');
    if(b) boardThsSwitch(b.dataset.bk);
  });
})();

/* 板块榜给「看盘」页的板块热度用：有真数据就用真的，没有返回 null 让调用方走兜底 */
/* 同花顺行业表（/api/board）：50 个行业，比新浪那份 49 个更全，
 * 而且带**净流入**和**领涨股** —— 新浪只给涨跌幅。
 * 拿到就优先用它；拿不到退回新浪，再退回「按个股 sector 自己聚合」。 */
/* 同花顺三张表：行业 / 概念 / 地域。BOARD_THS 永远放「当前这一类」的数据，
 * 其余的留在 BOARD_DATA 里，切回去不用重新拉。 */
let BOARD_THS = null, BOARD_THS_TRY = 0;
let BOARD_KIND = 'hy';
const BOARD_DATA = { hy: null, gn: null, dy: null };
const BOARD_NAME = { hy: '行业', gn: '概念', dy: '地域' };

async function boardThsLoad(kind){
  const k = kind || BOARD_KIND;
  try{
    const r = await fetch('/api/board?kind=' + k, { cache: 'no-store' });
    const j = await r.json();
    if(j && j.ok && Array.isArray(j.rows) && j.rows.length){
      BOARD_DATA[k] = j;
      if(k === BOARD_KIND) BOARD_THS = j;
      return true;
    }
  }catch(e){ /* 抓不到就走新浪那条老路 */ }
  return false;
}

function boardThsSwitch(k){
  if(!BOARD_NAME[k] || k === BOARD_KIND) return;
  BOARD_KIND = k;
  document.querySelectorAll('#mkSectorTabs button').forEach(b=>{
    b.classList.toggle('on', b.dataset.bk === k);
  });
  if(BOARD_DATA[k]){ BOARD_THS = BOARD_DATA[k]; renderMarket(); return; }
  /* 这一类还没拉过：先把标题改成「加载中」，拉到再重绘 */
  const n = $('#mkSectorNote');
  if(n) n.textContent = '同花顺' + BOARD_NAME[k] + ' · 加载中…';
  boardThsLoad(k).then(ok=>{ if(ok) renderMarket(); else renderMarket(); });
}

function boardMini(){
  if(BOARD_THS && BOARD_THS.rows.length){
    return BOARD_THS.rows.slice().sort((a,b)=>(b.chg||0)-(a.chg||0))
      .map(o=>({
        name: o.name, avg: o.chg, n: (o.up||0) + (o.down||0),
        lead: o.lead, leadChg: o.leadChg, inflow: o.inflow
      }));
  }
  const c = boardCache('industry');
  if(!c) return null;
  return c.rows.map(o=>({ name:o.name, avg:o.chg, n:o.n }))
    .sort((a,b)=>b.avg-a.avg).slice(0,10);
}

/* ================= 板块中心 =================
 * 行业 90 个走同花顺（和 App「板块统计」同一套二级行业分类，实时），
 * 概念 170 个走东财（已滤掉「昨日连板 / 融资融券」这类交易标签）。
 * 跟「涨跌复盘」的分工：这里看**榜单** —— 全量、能排序、能搜、点开看成分股；
 * 复盘那边看**今天** —— 涨停梯队 / 跌停 / 连板 / 情绪。同一份 boards，两个视角。
 */
const BD = {
  kind: 'industry',   /* industry | concept | region */
  sort: 'chg',        /* chg | amount | breadth | n */
  flag: 'all',        /* all | up | down */
  find: '',
  node: '', name: '', chg: null,
  stk: [], busy: false, err: ''
};
const BD_LABEL = { industry: '行业', concept: '概念', region: '地域' };

function bdRowsOf(kind){
  const c = boardCache(kind);
  return (c && c.rows) ? c.rows : [];
}

/* 上涨占比：涨 / (涨+跌)。停牌的不计入分母；没有可比样本时给 -1 */
function bdBreadth(o){
  const u = Number(o.up) || 0, d = Number(o.down) || 0;
  const t = u + d;
  return t > 0 ? u / t : -1;
}

function bdYi(v){
  const n = Number(v) || 0;
  if(n >= 1e12) return (n / 1e12).toFixed(2) + ' 万亿';
  if(n >= 1e8) return Math.round(n / 1e8) + ' 亿';
  if(n >= 1e4) return Math.round(n / 1e4) + ' 万';
  return String(Math.round(n));
}

/* 当前分类 + 搜索词 + 涨跌筛选 + 排序之后要显示的那一批 */
function bdList(){
  let list = bdRowsOf(BD.kind).slice();
  const kw = BD.find.trim();
  if(kw) list = list.filter(o => String(o.name || '').indexOf(kw) >= 0);
  if(BD.flag === 'up') list = list.filter(o => o.chg > 0);
  else if(BD.flag === 'down') list = list.filter(o => o.chg < 0);
  const s = BD.sort;
  if(s === 'amount') list.sort((a, b) => (b.amount || 0) - (a.amount || 0));
  else if(s === 'n') list.sort((a, b) => (b.n || 0) - (a.n || 0));
  else if(s === 'breadth') list.sort((a, b) => bdBreadth(b) - bdBreadth(a));
  else list.sort((a, b) => b.chg - a.chg);
  return list;
}

function bdPaint(kind, rows){
  /* 三个分类的总数角标都更新：切过去就是现成的，不用等再拉一次 */
  const tag = { industry: '#bdNInd', concept: '#bdNCon', region: '#bdNReg' }[kind];
  if(tag){ const el = $(tag); if(el) el.textContent = rows.length; }
  if(!$('#bdBody')) return;
  /* 拉回来的不是当前正在看的分类：只更新角标，不抢这一页 */
  if(kind !== BD.kind) return;

  const all = rows.slice().sort((a, b) => b.chg - a.chg);
  bdCards(all);
  bdRows();
  const c = BOARD.cache[BD.kind];
  const at = c && c.at ? new Date(c.at) : null;
  /* 数据源照实写：同花顺挂了会退东财、再退新浪，这时候还写「同花顺」就是骗人 */
  const src = (c && c.src) || '板块榜';
  const upN = all.filter(o => o.chg > 0).length;
  const dnN = all.filter(o => o.chg < 0).length;
  $('#bdFoot').innerHTML = '<b>' + BD_LABEL[BD.kind] + ' ' + all.length + ' 个</b>'
    + '<span>上涨 ' + upN + ' · 下跌 ' + dnN + '</span>'
    + '<span class="spacer"></span>'
    + '<span>' + esc(src) + '</span>'
    + (at ? '<span>' + at.toTimeString().slice(0, 8) + ' 更新</span>' : '');
}

function bdCards(all){
  const box = $('#bdCards');
  if(!box) return;
  if(!all.length){
    box.innerHTML = '<div class="mk-card"><div class="mk-k">板块</div>'
      + '<div class="mk-v">—</div><div class="mk-s">还没有数据</div></div>';
    return;
  }
  const best = all[0], worst = all[all.length - 1];
  const upN = all.filter(o => o.chg > 0).length;
  const dnN = all.filter(o => o.chg < 0).length;
  const amt = all.reduce((a, o) => a + (o.amount || 0), 0);
  /* 中位涨跌：90 个行业里排中间那个。普涨普跌的日子，它比平均数更能代表「今天什么体感」 */
  const chgs = all.map(o => o.chg).sort((a, b) => a - b);
  const half = chgs.length >> 1;
  const mid = chgs.length
    ? (chgs.length % 2 ? chgs[half] : (chgs[half - 1] + chgs[half]) / 2)
    : 0;
  const lead = o => (o.lead && o.lead.name) ? ' · 领涨 ' + esc(o.lead.name) : '';
  box.innerHTML =
    '<div class="mk-card"><div class="mk-k">最强板块</div>'
    + '<div class="mk-v up" style="font-size:17px">' + esc(best.name) + '</div>'
    + '<div class="mk-s">' + pct(best.chg) + lead(best) + '</div></div>'
    + '<div class="mk-card"><div class="mk-k">最弱板块</div>'
    + '<div class="mk-v down" style="font-size:17px">' + esc(worst.name) + '</div>'
    + '<div class="mk-s">' + pct(worst.chg) + lead(worst) + '</div></div>'
    + '<div class="mk-card"><div class="mk-k">板块红绿</div>'
    + '<div class="mk-v"><span class="up">' + upN + '</span>'
    + '<span style="color:var(--txt-3);font-size:15px;margin:0 6px">/</span>'
    + '<span class="down">' + dnN + '</span></div>'
    + '<div class="mk-s">上涨 / 下跌</div></div>'
    + '<div class="mk-card"><div class="mk-k">板块成交额</div>'
    + '<div class="mk-v">' + bdYi(amt) + '</div>'
    + '<div class="mk-s">' + all.length + ' 个板块合计 · 有重叠</div></div>'
    + '<div class="mk-card"><div class="mk-k">中位涨跌</div>'
    + '<div class="mk-v ' + clsOf(mid) + '">' + pct(mid) + '</div>'
    + '<div class="mk-s">中位数 · 比平均数抗极端</div></div>';
}

function bdRows(){
  const box = $('#bdBody');
  if(!box) return;
  const list = bdList();
  const total = bdRowsOf(BD.kind).length;
  if(!list.length){
    box.innerHTML = '<div class="bd-empty"><b>'
      + (total ? '没有符合条件的板块' : '还没拉到板块数据') + '</b>'
      + (total ? '换个关键词，或把「只看涨 / 只看跌」切回全部' : '点右上角「刷新」重试') + '</div>';
    return;
  }
  const max = Math.max.apply(null, list.map(o => Math.abs(o.chg))) || 1;
  box.innerHTML = list.map((o, i) => {
    const lead = o.lead || {};
    /* 只有东财的板块榜给涨跌家数；同花顺给了，新浪没给（它只有总家数）。
       新浪兜底的时候这一列必须显示「—」，不能画一条 0/0 的假占比。 */
    const hasBr = typeof o.up === 'number' && typeof o.down === 'number';
    const u = hasBr ? o.up : 0, d = hasBr ? o.down : 0, t = u + d;
    const w = Math.max(2, Math.abs(o.chg) / max * 100);
    const upW = t > 0 ? (u / t * 100) : 0;
    return '<button class="bd-row ' + clsOf(o.chg) + '" data-bdn="' + esc(o.node || '') + '"'
      + ' data-bdname="' + esc(o.name) + '" data-bdchg="' + (o.chg == null ? '' : o.chg) + '"'
      + ' title="' + esc(o.name + ' ' + pct(o.chg) + ' · 点开看成分股') + '">'
      + '<i class="bar" style="width:' + w.toFixed(1) + '%"></i>'
      + '<span class="rk">' + (i + 1) + '</span>'
      + '<span class="nm"><b>' + esc(o.name) + '</b><em>' + (o.n || 0) + ' 只</em></span>'
      + '<span class="chg ' + clsOf(o.chg) + '">' + pct(o.chg) + '</span>'
      + '<span class="amt">' + bdYi(o.amount) + '</span>'
      + '<span class="br">' + (hasBr
        ? '<span class="num"><i>' + u + '</i> / <u>' + d + '</u>'
          + (t > 0 ? ' <span style="opacity:.7">' + (u / t * 100).toFixed(0) + '%</span>' : '')
          + '</span><span class="track"><i style="width:' + upW.toFixed(1) + '%"></i><u></u></span>'
        : '<span class="num" style="opacity:.45" title="这个数据源不提供涨跌家数">—</span>')
      + '</span>'
      + '<span class="ld"><b>' + esc(lead.name || '—') + '</b>'
      + '<em class="' + clsOf(lead.chg || 0) + '">' + (lead.name ? pct(lead.chg) : '') + '</em></span>'
      + '</button>';
  }).join('');
}

/* ---------- 成分股抽屉 ---------- */
function bdOpenBoard(node, name, chg){
  BD.node = node || '';
  BD.name = name || '板块';
  BD.chg = (chg === '' || chg == null) ? null : Number(chg);
  BD.stk = []; BD.busy = true; BD.err = '';

  const d = $('#bdDrawer'), m = $('#bdMask');
  if(!d || !m) return;
  m.hidden = false; d.hidden = false;
  $('#bdDName').textContent = BD.name;
  $('#bdDSub').textContent = BD_LABEL[BD.kind] + '板块 · 按涨跌幅排序 · 最多 100 只';
  const ce = $('#bdDChg');
  ce.textContent = pct(BD.chg);
  ce.className = 'rv-dchg ' + clsOf(BD.chg);

  const row = bdRowsOf(BD.kind).find(o => String(o.node) === String(node)) || {};

  /* 同花顺的地域榜只给板块整体涨跌，不给板块代码，也就没有成分股可拉 */
  if(!node){
    BD.busy = false;
    $('#bdDStats').innerHTML = '<div class="rv-dstat"><div class="k">成分股</div>'
      + '<div class="v" style="font-size:12px">这个分类不提供</div></div>';
    $('#bdDBody').innerHTML = '<div class="rv-empty"><b>「' + esc(BD.name) + '」没有成分股列表</b>'
      + '同花顺的地域榜只给板块整体的涨跌幅和领涨股，不给成分股明细。<br>'
      + '想看这个板块里具体哪几只票在涨，去「行业」或「概念」里点同名板块。</div>';
    return;
  }

  $('#bdDStats').innerHTML = '';
  $('#bdDBody').innerHTML = '<div class="rv-empty">正在拉成分股…</div>';
  const myNode = BD.node;
  AlphaData.boardStocks(node, 100).then(rows => {
    if(BD.node !== myNode) return;
    BD.busy = false;
    BD.stk = rows || [];
    bdDrawer(row);
  }).catch(e => {
    if(BD.node !== myNode) return;
    BD.busy = false;
    BD.err = String((e && e.message) || e).slice(0, 90);
    bdDrawer(row);
  });
}

function bdCloseBoard(){
  const d = $('#bdDrawer'); if(d) d.hidden = true;
  const m = $('#bdMask'); if(m) m.hidden = true;
  BD.node = ''; BD.stk = []; BD.err = '';
}

function bdDrawer(b){
  const rows = BD.stk || [];
  const up = rows.filter(s => s.chg > 0).length;
  const dn = rows.filter(s => s.chg < 0).length;
  const ztN = rows.filter(s => s.chg >= 9.8).length;
  const lead = rows[0];
  const cells = [
    ['领涨股', lead
      ? esc(lead.name) + '<small class="' + clsOf(lead.chg) + '">' + pct(lead.chg) + '</small>'
      : esc((b.lead && b.lead.name) || '—'), ''],
    ['涨 / 跌', BD.busy ? '…' : ('<span class="up">' + up + '</span>'
      + '<span style="color:var(--txt-3);margin:0 3px">/</span><span class="down">' + dn + '</span>'), ''],
    ['涨停', BD.busy ? '…' : (ztN ? ztN + ' 只' : '0 只'), ztN ? 'up' : ''],
    ['成交额', b.amount ? bdYi(b.amount) : '—', '']
  ];
  $('#bdDStats').innerHTML = cells.map(x => '<div class="rv-dstat"><div class="k">' + x[0] + '</div>'
    + '<div class="v ' + x[2] + '">' + x[1] + '</div></div>').join('');

  const box = $('#bdDBody');
  if(BD.err){
    box.innerHTML = '<div class="rv-empty"><b>拉不到成分股</b>' + esc(BD.err) + '</div>';
    return;
  }
  if(BD.busy){ box.innerHTML = '<div class="rv-empty">正在拉成分股…</div>'; return; }
  if(!rows.length){
    box.innerHTML = '<div class="rv-empty"><b>这个板块没有返回成分股</b>换个板块看看</div>';
    return;
  }
  const head = '<div class="rv-shead dn"><span>#</span><span>名称</span>'
    + '<span style="text-align:right">现价</span><span style="text-align:right">涨跌幅</span>'
    + '<span style="text-align:right">换手</span><span style="text-align:right">成交额</span></div>';
  box.innerHTML = head + rows.map((s, i) =>
    '<div class="rv-srow dn" data-bdc="' + esc(s.code) + '" title="' + esc(nameFix(s.code, s.name)) + '">'
    + '<span class="rk">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code) + '</em></span>'
    + '<span class="n">' + (s.price != null ? s.price.toFixed(2) : '—') + '</span>'
    + '<span class="chg ' + clsOf(s.chg) + '">' + pct(s.chg) + '</span>'
    + '<span class="n dim">' + (s.turnover != null ? s.turnover.toFixed(2) + '%' : '—') + '</span>'
    + '<span class="n dim">' + (s.amount != null ? s.amount.toFixed(1) + '亿' : '—') + '</span>'
    + '</div>').join('');
}

/* ---------- 板块中心事件 ---------- */
$('#bdKind').addEventListener('click', e => {
  const b = e.target.closest('[data-bdk]');
  if(!b || b.dataset.bdk === BD.kind) return;
  BD.kind = b.dataset.bdk;
  $('#bdKind').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  BD.find = '';
  const fi = $('#bdFind');
  if(fi) fi.value = '';
  bdCloseBoard();
  renderBoards(BD.kind);
});

$('#bdFlag').addEventListener('click', e => {
  const b = e.target.closest('[data-bdf]');
  if(!b || b.dataset.bdf === BD.flag) return;
  BD.flag = b.dataset.bdf;
  $('#bdFlag').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  bdRows();
});

$('#bdSort').addEventListener('click', e => {
  const b = e.target.closest('[data-bds]');
  if(!b || b.dataset.bds === BD.sort) return;
  BD.sort = b.dataset.bds;
  $('#bdSort').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
  bdRows();
});

let bdFindT = 0;
$('#bdFind').addEventListener('input', e => {
  clearTimeout(bdFindT);
  const v = e.target.value;
  bdFindT = setTimeout(() => { BD.find = v; bdRows(); }, 160);
});

$('#bdReload').addEventListener('click', () => {
  const k = BD.kind;
  BOARD.failed[k] = 0;          /* 手动刷新不看失败冷却 */
  boardLoad(k);
});

$('#bdBody').addEventListener('click', e => {
  const row = e.target.closest('[data-bdname]');
  if(!row) return;
  bdOpenBoard(row.dataset.bdn, row.dataset.bdname, row.dataset.bdchg);
});

$('#bdDClose').addEventListener('click', bdCloseBoard);
$('#bdMask').addEventListener('click', bdCloseBoard);

/* 抽屉里点成分股 = 去选股页看它，和涨跌复盘一个动作 */
$('#bdDBody').addEventListener('click', e => {
  const b = e.target.closest('[data-bdc]');
  if(!b) return;
  bdCloseBoard();
  pickStock(b.dataset.bdc);
});

/* ================= 策略池 ================= */
const LS_POOL = 'alpha.pool';
function getPool(){ try{ return JSON.parse(localStorage.getItem(LS_POOL)||'[]'); }catch(e){ return []; } }
function setPool(a){ lsSet(LS_POOL, JSON.stringify(a)); }

function evalConds(s, conds, logic){
  if(!conds || !conds.length) return true;
  return logic === 'OR' ? conds.some(c=>testCond(s,c)) : conds.every(c=>testCond(s,c));
}

/* 当前条件 + 权重落盘：关掉软件、下次打开还是这套策略 */
function saveStrategyState(){
  try{
    lsSet('alpha.strategy', JSON.stringify({
      conds:state.conds, logic:state.logic, weights:state.weights,
      stgMode:state.stgMode, expr:state.expr
    }));
  }catch(e){ /* 存储不可用就算了，不影响使用 */ }
}

/* ---------- 策略卡片 ---------- */
function condChips(p){
  if(p.mode === 'expr' && p.expr){
    const r = STG_DSL.parse(p.expr);
    const one = (r.ok && r.ast) ? STG_DSL.explain(r.ast) : '表达式有语法错误';
    return '<span class="pc-chip code" title="' + esc(p.expr) + '">' + esc(one) + '</span>';
  }
  const arr = (p.conds||[]).map(c=>{
    const f = FIELDS[c.f];
    const opTxt = {'>':'>','<':'<','>=':'≥','<=':'≤','=':'='}[c.op] || c.op;
    if(!f) return '';
    const v = c.f === 'high20' ? (c.v ? '是' : '否') : c.v;
    return '<span class="pc-chip">'+f.label+' '+opTxt+' '+v+(f.unit||'')+'</span>';
  }).filter(Boolean);
  return arr.length ? arr.join('') : '<span class="pc-chip off">无条件（全部标的）</span>';
}

function renderPool(){
  const pool = getPool();
  $('#poolCount').textContent = pool.length;
  $('#pfCondCount').textContent = state.conds.length;

  if(!pool.length){
    $('#poolWrap').classList.add('empty');
    $('#poolWrap').innerHTML = '<div class="empty-pool">'
      + '<div class="ic">◈</div>'
      + '<b>策略池还是空的</b>'
      + '<p>策略是你自己的，软件不预置任何一条。<br>'
      + '1. 在「选股」页把条件调好（或切到<b>策略表达式</b>写一行代码）；<br>'
      + '2. 回到这里点「<b>用当前条件存为策略</b>」，以后点一下就套回来。</p>'
      + '</div>';
    return;
  }

  $('#poolWrap').classList.remove('empty');
  $('#poolWrap').innerHTML = pool.map((p,i)=>{
    const pm = poolMatcher(p);
    const rows = UNIVERSE.length ? UNIVERSE.filter(pm) : [];
    const hit = rows.length;
    const avg = hit ? rows.reduce((a,s)=>a+(s.chg||0),0)/hit : 0;
    const best = rows.slice().sort((a,b)=>(b.chg||0)-(a.chg||0)).slice(0,3);
    const last = p.last;
    const scanned = last && last.at ? new Date(last.at) : null;
    return '<div class="pcard">'
      + '<div class="pc-head"><h4>'+p.name+'</h4>'
      + '<span class="pc-logic">'+(p.mode==='expr' ? '表达式' : (p.logic==='OR'?'任一满足':'全部满足'))+'</span></div>'
      + '<p class="pc-desc">'+(p.desc || '没有写说明')+'</p>'
      + '<div class="pc-conds">'+condChips(p)+'</div>'
      + '<div class="pc-stat">'
      +   '<span>当前命中 <b class="'+(hit?'up':'')+'">'+hit+'</b> 只</span>'
      +   '<span>平均 <b class="'+clsOf(avg)+'">'+signed(avg)+'%</b></span>'
      +   (p.weights ? '<span class="pc-w">权重已存</span>' : '')
      + '</div>'
      + (best.length ? '<div class="pc-best">最强：'+best.map(s=>s.name+' <b class="'+clsOf(s.chg)+'">'+signed(s.chg)+'%</b>').join(' · ')+'</div>' : '')
      + '<div class="pc-foot">'
      +   (scanned ? '<span class="pc-time">上次扫描 '+scanned.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+' · 命中 '+last.hit+' 只</span>' : '<span class="pc-time">还没扫描过</span>')
      +   '<div class="spacer"></div>'
      +   '<button class="btn sm" data-scan="'+i+'">扫描</button>'
      +   '<button class="btn sm primary" data-apply="'+i+'">应用</button>'
      +   '<button class="btn sm danger" data-del="'+i+'">删除</button>'
      + '</div>'
      + '</div>';
  }).join('');
}

/* 扫描 = 用当前行情跑一遍，把结果记进策略，形成「这条策略今天灵不灵」的痕迹 */
function scanPool(i){
  const pool = getPool();
  const p = pool[i];
  if(!p) return;
  if(!UNIVERSE.length){ toast('还没有行情数据，先去选股页加载'); return; }
  const rows = UNIVERSE.filter(s=>evalConds(s, p.conds, p.logic));
  const avg = rows.length ? rows.reduce((a,s)=>a+(s.chg||0),0)/rows.length : 0;
  p.last = { at: Date.now(), hit: rows.length, avg: +avg.toFixed(2) };
  p.history = (p.history || []).concat([{ at: Date.now(), hit: rows.length, avg: +avg.toFixed(2) }]).slice(-20);
  setPool(pool);
  renderPool();
  toast('「'+p.name+'」命中 '+rows.length+' 只，平均 '+signed(avg)+'%');
}

function applyPool(i){
  const p = getPool()[i];
  if(!p) return;
  state.conds = (p.conds||[]).map(c=>({...c}));
  state.logic = p.logic || 'AND';
  state.expr = p.mode === 'expr' ? (p.expr || '') : '';
  /* 权重也一起恢复：老版本只存条件，同一策略两次应用排名会不一样 */
  if(p.weights){
    state.weights = Object.assign({}, state.weights, p.weights);
    renderWeights();
  }
  state.selected = null;
  renderConds();
  if(p.mode === 'expr' && !(p.conds || []).length){
    toast('这条是表达式策略：表达式编辑器已从界面撤掉，它现在按「无条件」执行，建议在策略池里删掉重存为可视化条件');
  }
  const ta = $('#exInput');
  if(ta) ta.value = state.expr;
  setStgMode(p.mode === 'expr' ? 'expr' : 'visual');
  saveStrategyState();
  setView('screen');
  refresh();
  toast('已应用策略：' + p.name + (p.weights ? '（含当时权重）' : ''));
}

function savePool(name, desc, useNow){
  const pool = getPool();
  if(!name){ toast('先给策略起个名字'); return; }
  if(pool.length >= 20){ toast('策略池最多 20 条，先删一条'); return; }
  pool.unshift({
    name: name,
    desc: desc,
    mode: useNow ? state.stgMode : 'visual',
    expr: (useNow && state.stgMode === 'expr') ? state.expr : '',
    conds: useNow ? state.conds.map(c=>({...c})) : [],
    logic: useNow ? state.logic : 'AND',
    weights: useNow ? Object.assign({}, state.weights) : null,
    at: Date.now(),
    last: null
  });
  setPool(pool);
  renderPool();
  toast('策略已保存' + (useNow ? '（条件 + 权重都存了）' : ''));
}

/* ================= 异动监控 ================= */
let MON_KIND = 'signal', MON_CHIP = 'all';

/* 信号判定统一走 limitState()：按每只票自己的涨停幅度算，
 * 「涨停 / 炸板 / 跌停」三个数才对得上东财涨停池的口径。 */
const MON_SIGNALS = [
  { k:'limit', n:'涨停',     test:s=>limitState(s).up },
  { k:'open',  n:'炸板',     test:s=>{ const t = limitState(s); return !t.up && Number(s.chg) >= t.lim - 3; } },
  { k:'down',  n:'跌停',     test:s=>limitState(s).dn },
  { k:'high',  n:'20日新高', test:s=>Number(s.high20)===1 },
  { k:'vol',   n:'放量',     test:s=>(s.volRatio||0)>=2 },
  { k:'flow',  n:'大单流入', test:s=>(s.mainInflow||0)>=3 }
];

function signalsOf(s){
  const out = [];
  MON_SIGNALS.forEach(x=>{ if(x.test(s)) out.push(x); });
  return out;
}

function monList(){
  let arr = UNIVERSE.slice();
  if(MON_KIND === 'capital'){
    arr = arr.filter(s=>(s.mainInflow||0) > 0).sort((a,b)=>(b.mainInflow||0)-(a.mainInflow||0));
  }else if(MON_KIND === 'shape'){
    arr = arr.filter(s=>Number(s.high20)===1 || (s.volRatio||0)>=2).sort((a,b)=>b.chg-a.chg);
  }else{
    arr = arr.filter(s=>signalsOf(s).length > 0).sort((a,b)=>b.chg-a.chg);
  }
  if(MON_CHIP !== 'all'){
    const t = MON_SIGNALS.find(x=>x.k === MON_CHIP);
    if(t) arr = arr.filter(t.test);
  }
  return arr;
}

function renderMonitor(){
  if(!UNIVERSE.length){
    $('#monBody').innerHTML = '<tr><td colspan="7"><div class="empty">' + emptyHint() + '</div></td></tr>';
    $('#monChips').innerHTML = '';
    return;
  }

  const all = UNIVERSE;
  const counts = { all: monList().length };
  MON_SIGNALS.forEach(x=>{ counts[x.k] = all.filter(x.test).length; });

  $('#monChips').innerHTML = [{k:'all', n:'全部', c:counts.all}]
    .concat(MON_SIGNALS.map(x=>({k:x.k, n:x.n, c:counts[x.k]})))
    .map(x=>'<button class="chip-btn '+(MON_CHIP===x.k?'on':'')+'" data-chip="'+x.k+'">'
      + x.n + '<b>'+x.c+'</b></button>').join('');

  const arr = monList();
  const page = arr.slice(0, 120);

  /* 量比 / 振幅：当前数据源整列都没有就整列不显示，比一整列「—」干净。
   * 只有部分票有（比如 TdxQuant 补过的那几只）才保留列并逐行标「—」。 */
  const ampOf  = s => (s.high > 0 && s.low > 0 && s.preClose > 0)
    ? (s.high - s.low) / s.preClose * 100 : null;
  const showVR  = page.some(hasVR);
  const showAmp = page.some(s => ampOf(s) !== null);
  const colN = 5 + (showVR ? 1 : 0) + (showAmp ? 1 : 0) + 1;

  $('#monHead').innerHTML = '<th class="l">代码 / 名称</th><th>现价</th><th>今日</th>'
    + '<th>成交额</th>'
    + '<th class="l" style="text-align:left">信号</th>'
    + (showVR ? '<th>量比</th>' : '')
    + (showAmp ? '<th>振幅</th>' : '')
    + '<th>换手率</th>';
  /* 按百分比分宽：定宽会让「代码/名称」把剩余空间全吃掉，中间空一大块 */
  const colW = showVR && showAmp ? [24,10,10,11,19,8,9,9]
             : showVR || showAmp ? [26,11,11,12,21,10,9]
             : [28,13,13,14,20,12];
  $('#monCols').innerHTML = colW.map(w=>'<col style="width:'+w+'%">').join('');

  if(!arr.length){
    $('#monBody').innerHTML = '<tr><td colspan="'+colN+'"><div class="empty">当前筛选下没有命中的标的</div></td></tr>';
    return;
  }
  $('#monBody').innerHTML = page.map(s=>{
    const sigs = signalsOf(s);
    const tags = sigs.length
      ? sigs.map(x=>'<span class="sig '+(x.k==='down'?'down':'up')+'">'+x.n+'</span>').join('')
      : '<span class="sig">资金流入</span>';
    const amp = ampOf(s);
    const vr = hasVR(s);
    return '<tr data-code="'+s.code+'">'
      + '<td class="l"><div class="name-cell"><b>'+esc(nameFix(s.code, s.name))+'</b><span>'+s.code+' · '+esc(secFix(s.sector))+'</span></div></td>'
      + '<td>'+px(s.price)+'</td>'
      + '<td class="'+clsOf(s.chg)+'">'+pct(s.chg)+'</td>'
      + '<td'+(s.amount>0?'':' style="color:var(--txt-3)"')+'>'+(s.amount>0?Number(s.amount).toFixed(2)+'亿':'—')+'</td>'
      + '<td class="l" style="text-align:left">'+tags+'</td>'
      + (showVR ? '<td'+(vr?'':' style="color:var(--txt-3)"')+'>'+(vr?Number(s.volRatio).toFixed(2):'—')+'</td>' : '')
      + (showAmp ? '<td'+(amp===null?' style="color:var(--txt-3)"':'')+'>'+(amp===null?'—':amp.toFixed(2)+'%')+'</td>' : '')
      + '<td>'+Number(s.turnover||0).toFixed(2)+'%</td></tr>';
  }).join('');
}

/* ================= AI 设置 ================= */
const AI_PROVIDERS = [
  { id:'deepseek', name:'DeepSeek',     desc:'官方直连，中文行情解读稳',      base:'https://api.deepseek.com',
    models:['deepseek-chat','deepseek-reasoner'],           mode:'chat' },
  { id:'openai',   name:'OpenAI',       desc:'GPT / o 系列官方接口',          base:'https://api.openai.com',
    models:['gpt-4o-mini','gpt-4o','gpt-4.1','gpt-4.1-mini','o4-mini'], mode:'both' },
  { id:'qwen',     name:'通义千问',     desc:'阿里云百炼兼容模式',            base:'https://dashscope.aliyuncs.com/compatible-mode',
    models:['qwen-plus','qwen-max','qwen-turbo','qwen3-max'], mode:'chat' },
  { id:'glm',      name:'智谱 GLM',     desc:'open.bigmodel.cn',              base:'https://open.bigmodel.cn/api/paas/v4',
    models:['glm-4-plus','glm-4-air','glm-4-flash'],        mode:'chat' },
  { id:'kimi',     name:'Kimi',         desc:'Moonshot 长上下文',             base:'https://api.moonshot.cn',
    models:['moonshot-v1-8k','moonshot-v1-32k','moonshot-v1-128k'], mode:'chat' },
  { id:'rh',       name:'RunningHub',   desc:'聚合网关，模型名自填',          base:'https://llm.runninghub.ai',
    models:[],                                              mode:'chat' },
  { id:'local',    name:'本地 / 自建',  desc:'Ollama · vLLM · one-api',       base:'http://127.0.0.1:11434/v1',
    models:['qwen2.5:7b','llama3.1:8b','deepseek-r1:7b'],   mode:'chat' },
  { id:'custom',   name:'自定义',       desc:'手动填写地址与模型',            base:'',
    models:[],                                              mode:'both' }
];

const AI_ST = { key:'', path:'', online:false };

function aiProv(){ return AI_PROVIDERS.find(p=>p.id === SET.ai.provider) || AI_PROVIDERS[0]; }

/* base url → 完整 endpoint（按模式拼 /chat/completions 或 /responses） */
function aiEndpoint(base, mode){
  let b = (base||'').trim().replace(/\/+$/, '');
  if(!b) return '';
  if(/\/(chat\/completions|responses)$/.test(b)) return b;
  const tail = (mode === 'responses') ? '/responses' : '/chat/completions';
  if(/\/v\d+$/.test(b)) return b + tail;
  return b + '/v1' + tail;
}

function aiRoot(){
  try{ return AlphaData.apiRoot(); }catch(e){ return ''; }
}

function aiKeyOf(){
  return (($('#aiKey') && $('#aiKey').value) || '').trim() || AI_ST.key || SET.ai.key || '';
}

/* ================= AI 助手 ================= */
const AI_UI = { open:false, busy:false, msgs:[] };

const AI_SYS = [
  '你是「0-1」量化看盘工具的解读助手，服务对象是普通散户，可能不熟悉专业术语。',
  '规则：',
  '1. 只根据我给的【盘面数据】回答，数据里没有的就说"这个数据源没给，看不到"。',
  '2. 不推荐具体股票，不预测涨跌和目标价，不做买卖指令；只能解释现象、指出风险、给参数建议。',
  '3. 用大白话，短句，能用列表就用列表，总长度控制在 350 字以内。',
  '4. 如果用户要改策略，只输出一个 ```json 代码块，格式：',
  '{"name":"策略名","desc":"一句话说明","logic":"AND","conds":[{"f":"chg","op":">","v":3}]}',
  '可用字段：chg(涨跌幅%) rs(强于大盘%) secPct(行业排名0-100) turnover(换手率%) volRatio(量比)',
  'mainInflow(主力净流入亿) ma20Dev(20日乖离%) rsi(RSI6) pe(市盈率) floatCap(流通市值亿) high20(创20日新高,0/1)',
  '可用运算符：> < >= <= =',
  '5. 不要输出 json 以外的多余解释，不要输出 markdown 表格。'
].join('\n');

function aiConfigured(){
  return !!(SET.ai.base && SET.ai.model && aiKeyOf());
}

/* 盘面上下文：给模型看的「事实」 */
function aiCtxText(){
  const L = [];
  const meta = (AlphaData.meta[state.sourceCfg.type] || {}).name || state.sourceCfg.type;
  L.push('数据源：' + meta + '，样本池 ' + UNIVERSE.length + ' 只，命中 ' + state.results.length + ' 只');
  L.push('组合逻辑：' + (state.logic === 'OR' ? '任一满足' : '全部满足'));

  if(state.conds.length){
    const txt = state.conds.map(c=>{
      const f = FIELDS[c.f] || {label:c.f, unit:''};
      const op = {'>':'>','<':'<','>=':'≥','<=':'≤','=':'='}[c.op] || c.op;
      const v = c.f === 'high20' ? (c.v ? '是' : '否') : c.v;
      return f.label + ' ' + op + ' ' + v + (f.unit || '');
    }).join('；');
    L.push('当前条件：' + txt);
  } else {
    L.push('当前条件：无（全样本）');
  }

  const w = FACTORS.map(f=>f.name + ' ' + Math.round(state.weights[f.k] / (FACTORS.reduce((a,x)=>a+state.weights[x.k],0)||1) * 100) + '%').join('，');
  L.push('因子权重：' + w);

  if(state.results.length){
    const top = state.results.slice(0, 6).map(s=>
      s.name + '(' + s.code + ') 涨' + signed(s.chg) + '% 评分' + s.score.toFixed(0)
      + ' 换手' + (s.turnover||0).toFixed(1) + '% 量比' + (s.volRatio||0).toFixed(2)
      + ' 主力' + signed(s.mainInflow||0,2) + '亿'
    ).join('；');
    L.push('命中前列：' + top);
    const avg = state.results.reduce((a,s)=>a+(s.chg||0),0)/state.results.length;
    L.push('命中平均涨幅：' + signed(avg) + '%');
  }

  const s = UNIVERSE.find(x=>x.code === state.selected);
  if(s){
    L.push('当前选中：' + s.name + '(' + s.code + ') 现价' + s.price.toFixed(2) + ' 涨' + signed(s.chg) + '%'
      + ' 换手' + (s.turnover||0).toFixed(2) + '% 量比' + (s.volRatio||0).toFixed(2)
      + ' 主力' + signed(s.mainInflow||0,2) + '亿 PE' + (s.pe||0).toFixed(1)
      + ' 流通' + (s.floatCap||0).toFixed(0) + '亿 行业' + (secFix(s.sector)||'—'));
    if(s.factors){
      L.push('它的因子分：' + FACTORS.map(f=>f.name + s.factors[f.k].toFixed(0)).join('，')
        + (s.miss && Object.keys(s.miss).length ? '（其中 ' + Object.keys(s.miss).map(k=>{
            const f = FACTORS.find(x=>x.k===k); return f ? f.name : k;
          }).join('、') + ' 数据缺失，按中性分算）' : ''));
    }
    if(s.depth && s.depth.buy && s.depth.buy.length){
      L.push('五档：买一 ' + s.depth.buy[0][0] + '×' + s.depth.buy[0][1] + '手，卖一 '
        + s.depth.sell[0][0] + '×' + s.depth.sell[0][1] + '手');
    }
  }

  if(MOOD_DATA){
    L.push('市场情绪：' + MOOD_DATA.zt + ' 涨停 / ' + MOOD_DATA.dt + ' 跌停 / ' + MOOD_DATA.zb
      + ' 炸板，最高 ' + MOOD_DATA.maxBoard + ' 板，连板 ' + MOOD_DATA.lb + ' 只');
  }
  return '【盘面数据】\n' + L.join('\n');
}

function aiCtxBrief(){
  const bits = [UNIVERSE.length + ' 只样本', state.conds.length + ' 条条件', state.results.length + ' 只命中'];
  if(state.selected) bits.push('选中 ' + state.selected);
  return '已带入：' + bits.join(' · ');
}

const AI_QUICK = [
  '这套条件选出来的票有什么共性？',
  '条件是不是太严了？怎么放宽能多选几只',
  '给我 3 个改进建议',
  '解释一下选中的这只票',
  '帮我把这套策略改成更稳的版本'
];

function aiRenderCtx(){
  const el = $('#adCtx');
  if(el) el.innerHTML = aiConfigured()
    ? aiCtxBrief()
    : '<b style="color:#e6a86a">还没配置 AI</b> —— 去「设置 → AI 设置」填接口地址、模型和 Key';
  const m = $('#adModel');
  if(m) m.textContent = aiConfigured() ? (SET.ai.model + ' · ' + (SET.ai.mode === 'responses' ? 'Responses' : 'Chat')) : '未配置';
}

function aiRenderMsgs(){
  const body = $('#adBody');
  if(!body) return;
  if(!AI_UI.msgs.length){
    body.innerHTML = '<div class="ad-empty" id="adEmpty"><b>问它关于当前盘面的事</b>'
      + '<p>它会读到你现在的<b>策略条件、命中列表、选中个股</b>，再回答——不会凭空编。</p></div>';
    return;
  }
  body.innerHTML = AI_UI.msgs.map(m=>{
    const who = m.role === 'user' ? '我' : 'AI';
    const cls = m.role === 'user' ? 'ad-msg me' : 'ad-msg';
    let inner;
    if(m.streaming && !m.text) inner = '<span class="ad-think">正在读你的盘面数据…</span>';
    else inner = aiFmt(m.text, !!m.plan) + (m.streaming ? '<span class="ad-typing"></span>' : '');
    return '<div class="' + cls + '"><span class="who">' + who + '</span>'
      + '<div class="ad-bub' + (m.err ? ' ad-err' : '') + '">' + inner + '</div></div>';
  }).join('');
  body.scrollTop = body.scrollHeight;
}

/* 极简 markdown：代码块 / 标题 / 引用 / 列表 / 加粗 / 行内代码
   hasPlan=true 时说明这段 JSON 已经变成下方那张策略卡，就不再重复显示代码 */
function aiFmt(t, hasPlan){
  const blocks = [];
  let s = String(t || '').replace(/```[a-zA-Z]*[ \t]*\r?\n?([\s\S]*?)```/g, (m0, code)=>{
    blocks.push(String(code).replace(/\s+$/, ''));
    return '\u0001' + (blocks.length - 1) + '\u0001';
  });
  const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  s = esc(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  s = s.replace(/^[ \t]*#{1,4}[ \t]*(.+)$/gm, '<span class="ad-h">$1</span>');
  s = s.replace(/^[ \t]*&gt;[ \t]?(.*)$/gm, '<span class="ad-q">$1</span>');
  s = s.replace(/^[ \t]*[-*][ \t]+(.+)$/gm, '<span class="ad-li">• $1</span>');
  s = s.replace(/\u0001(\d+)\u0001/g, (m0, i)=>{
    if(hasPlan) return '\n<span class="ad-planmark">已生成策略方案 ↓ 可直接套用</span>\n';
    return '\n<pre class="ad-code">' + esc(blocks[Number(i)] || '') + '</pre>\n';
  });
  return s;
}

function aiOpen(){
  AI_UI.open = true;
  $('#aiDrawer').hidden = false;
  document.body.classList.add('ai-open');
  aiRenderCtx();
  aiRenderMsgs();
  aiRenderQuick();
  setTimeout(()=>{ const t = $('#adText'); if(t) t.focus(); }, 60);
}
function aiClose(){
  AI_UI.open = false;
  $('#aiDrawer').hidden = true;
  document.body.classList.remove('ai-open');
}

function aiRenderQuick(){
  const box = $('#adQuick');
  if(!box) return;
  box.innerHTML = AI_QUICK.map(q=>'<button data-q="' + q + '">' + q + '</button>').join('');
}

/* 从回复里挖出策略 JSON（```json 或裸 JSON 都认） */
function aiExtractPlan(text){
  let m = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/);
  let raw = m ? m[1] : null;
  if(!raw){
    const i = text.indexOf('{'), j = text.lastIndexOf('}');
    if(i >= 0 && j > i) raw = text.slice(i, j + 1);
  }
  if(!raw) return null;
  try{
    const o = JSON.parse(raw);
    if(!o || !Array.isArray(o.conds) || !o.conds.length) return null;
    const conds = o.conds.filter(c=>c && FIELDS[c.f] && ['>','<','>=','<=','='].includes(c.op) && c.v !== undefined);
    if(!conds.length) return null;
    return { name: String(o.name || 'AI 策略').slice(0, 20), desc: String(o.desc || '').slice(0, 60),
             logic: o.logic === 'OR' ? 'OR' : 'AND', conds };
  }catch(e){ return null; }
}

function aiPlanCard(plan, idx){
  const chips = plan.conds.map(c=>{
    const f = FIELDS[c.f];
    const op = {'>':'>','<':'<','>=':'≥','<=':'≤','=':'='}[c.op];
    return '<span class="pl-chip">' + f.label + ' ' + op + ' ' + (c.f==='high20'?(c.v?'是':'否'):c.v) + (f.unit||'') + '</span>';
  }).join('');
  return '<div class="ad-plan"><h5>' + plan.name + '（' + (plan.logic === 'OR' ? '任一满足' : '全部满足') + '）</h5>'
    + '<div class="pl-chips">' + chips + '</div>'
    + '<div class="pl-btns"><button class="btn sm primary" data-applyplan="' + idx + '">套用到选股</button>'
    + '<button class="btn sm" data-saveplan="' + idx + '">存进策略池</button></div></div>';
}

async function aiAsk(q){
  if(AI_UI.busy) return;
  if(!aiConfigured()){
    toast('先去「设置 → AI 设置」填接口地址、模型和 Key');
    openSettings('ai');
    return;
  }
  const question = String(q || '').trim();
  if(!question) return;

  AI_UI.msgs.push({ role:'user', text: question });
  const ans = { role:'assistant', text:'', streaming:true, plan:null };
  AI_UI.msgs.push(ans);
  AI_UI.busy = true;
  $('#adSend').disabled = true;
  $('#adText').value = '';
  $('#adText').style.height = 'auto';
  aiRenderMsgs();
  aiRenderCtx();

  const ctx = aiCtxText();
  const mode = SET.ai.mode || 'chat';
  const payload = (mode === 'responses')
    ? { model: SET.ai.model, instructions: AI_SYS, input: ctx + '\n\n【我的问题】\n' + question, stream: true,
        max_output_tokens: Math.min(4000, Number(SET.ai.maxTokens) || 2000) }
    : { model: SET.ai.model, stream: true, temperature: Number(SET.ai.temp ?? 0.3),
        messages: [{ role:'system', content: AI_SYS },
                   { role:'user', content: ctx + '\n\n【我的问题】\n' + question }] };

  const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKeyOf() };
  if(SET.ai.ua && SET.ai.uaText) headers['X-Client-UA'] = SET.ai.uaText;

  try{
    const res = await fetch(aiRoot() + '/api/ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: aiEndpoint(SET.ai.base, mode), headers: headers, body: payload, stream: true })
    });
    if(!res.body) throw new Error('没有响应体');

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let acc = '';
    let gotAny = false;

    while(true){
      const { done, value } = await reader.read();
      if(done) break;
      buf += dec.decode(value, { stream: true });

      let cut;
      while((cut = buf.indexOf('\n\n')) >= 0){
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const line = block.split('\n').find(l=>l.trim().startsWith('data:'));
        if(!line) continue;
        const data = line.slice(line.indexOf('data:') + 5).trim();
        if(!data || data === '[DONE]') continue;
        let j;
        try{ j = JSON.parse(data); }catch(e){ continue; }
        if(j.error){ throw new Error(typeof j.error === 'string' ? j.error : (j.error.message || 'AI 返回错误')); }
        const d = (j.choices && j.choices[0] && ((j.choices[0].delta || {}).content || (j.choices[0].message || {}).content))
               || (typeof j.delta === 'string' ? j.delta : '')
               || (typeof j.output_text === 'string' ? j.output_text : '');
        if(d){ acc += d; gotAny = true; ans.text = acc; aiRenderMsgs(); }
      }
    }

    /* 有些服务商不走 SSE，直接回一坨 JSON —— 兜底解析 */
    if(!gotAny){
      const tail = (buf || '').trim();
      const i = tail.indexOf('{');
      if(i >= 0){
        try{
          const j = JSON.parse(tail.slice(i));
          const txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content)
                   || j.output_text || '';
          if(txt){ acc = txt; gotAny = true; }
          else if(j.error) throw new Error(j.error.message || j.error);
        }catch(e){ if(e && e.message) throw e; }
      }
    }

    ans.text = acc || '（模型没有返回内容，检查一下模型名和 Key）';
    ans.streaming = false;
    ans.plan = aiExtractPlan(acc);
  }catch(e){
    ans.streaming = false;
    ans.err = true;
    ans.text = '出错了：' + (e.message || e) + '\n可以检查：Key 是否有效、模型名是否正确、网络能否访问该接口。';
  }finally{
    AI_UI.busy = false;
    $('#adSend').disabled = false;
    aiRenderMsgs();
    if(ans.plan){
      const body = $('#adBody');
      const i = AI_UI.msgs.length - 1;
      body.insertAdjacentHTML('beforeend', aiPlanCard(ans.plan, i));
      body.scrollTop = body.scrollHeight;
    }
  }
}

function aiApplyPlan(idx){
  const m = AI_UI.msgs[idx];
  if(!m || !m.plan) return;
  state.conds = m.plan.conds.map(c=>({ ...c }));
  state.logic = m.plan.logic;
  state.selected = null;
  renderConds();
  saveStrategyState();
  setView('screen');
  refresh();
  aiClose();
  /* 套完立刻告诉结果：选出几只，一只没中该往哪儿想 */
  setTimeout(()=>{
    const n = state.results.length;
    if(n) toast('已套用「' + m.plan.name + '」，选出 ' + n + ' 只');
    else toast('已套用「' + m.plan.name + '」，但今天一只都没中 —— 条件偏严，可以问 AI 怎么放宽');
  }, 260);
}
function aiSavePlan(idx){
  const m = AI_UI.msgs[idx];
  if(!m || !m.plan) return;
  aiApplyPlan(idx);
  savePool(m.plan.name, m.plan.desc, true);
}

/* ---------- 密钥文件 ---------- */
async function loadSecrets(silent){
  try{
    const r = await fetch(aiRoot() + '/api/secrets', { cache:'no-store' });
    const j = await r.json();
    AI_ST.path = j.path || '';
    const d = j.data || {};
    AI_ST.key = d.aiKey || '';
    AI_ST.online = true;
    if(!silent && d.aiBase) SET.ai.base = d.aiBase;
    if(!silent && d.aiModel) SET.ai.model = d.aiModel;
    if(!silent && d.aiMode) SET.ai.mode = d.aiMode;

    /* 数据源 Key 兜底：浏览器里没有时，用 data/secrets.json 里的 */
    const cfg0 = AlphaData.getConfig();
    const prov = Object.assign({}, cfg0.providers || {});
    let changed = false;
    ['tickflow','fuyao','tdx'].forEach(id=>{
      const k = d[id + 'Key'];
      if(k && prov[id] && !prov[id].key){ prov[id] = Object.assign({}, prov[id], { key:k }); changed = true; }
    });
    if(changed) AlphaData.saveConfig(Object.assign({}, cfg0, { providers: prov }));
  }catch(e){
    AI_ST.online = false;
    AI_ST.path = '（本机服务未启动，密钥暂存浏览器）';
    AI_ST.key = SET.ai.key || '';
  }
  if(!SET.ai.key && AI_ST.key) SET.ai.key = AI_ST.key;
  paintAiState();
  paintKeyHint();
}

async function saveSecrets(patch){
  if(!AI_ST.online) return false;
  try{
    const r = await fetch(aiRoot() + '/api/secrets', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify(patch || {})
    });
    const j = await r.json();
    if(j && j.path) AI_ST.path = j.path;
    return !!(j && j.ok);
  }catch(e){ return false; }
}

function paintKeyHint(){
  const hint = $('#aiKeyHint');
  if(!hint) return;
  const typed = (($('#aiKey') && $('#aiKey').value) || '').trim();
  if(typed){ hint.textContent = ''; return; }
  hint.textContent = AI_ST.key ? '••••••••' : '';
}

/* ---------- 状态灯 ---------- */
function paintAiState(kind, text){
  const box = $('#aiState');
  const txt = $('#aiStateText');
  if(!box) return;
  box.classList.remove('on','ok','err');
  if(kind){ box.classList.add(kind); txt.textContent = text || ''; return; }
  const a = SET.ai;
  if(!a.base || !a.model){ txt.textContent = '未配置'; return; }
  if(!AI_ST.key){ box.classList.add('on'); txt.textContent = '待填密钥'; return; }
  box.classList.add('ok'); txt.textContent = '已配置 · ' + (aiProv().name || '自定义');
}

/* ---------- 表单 ---------- */
function fillAiForm(){
  const a = SET.ai;
  $('#aiProviders').innerHTML = AI_PROVIDERS.map(p=>{
    return '<div class="ai-card '+(a.provider===p.id?'on':'')+'" data-p="'+p.id+'">'
      + '<span class="dotmark"></span>'
      + '<b>'+p.name+'</b><span>'+p.desc+'</span></div>';
  }).join('');

  const cur = aiProv();
  $('#aiProvNote').innerHTML = '当前服务商：<b>'+cur.name+'</b>'
    + (cur.desc ? ' · ' + cur.desc : '')
    + (cur.models && cur.models.length ? '　可用模型：' + cur.models.slice(0,3).join(' / ') : '');

  $('#aiBase').value = a.base || '';
  $('#aiModel').value = a.model || '';
  $('#aiEffort').value = a.effort || '';
  $('#aiKey').value = '';
  $('#aiTemp').value = a.temp;
  $('#aiMax').value = a.maxTokens;
  $('#aiCtx').value = a.ctx;
  $('#aiRounds').value = a.rounds;
  $('#aiTimeout').value = a.timeout;
  $('#aiRetry').value = a.retry;
  $('#aiUa').value = a.uaText || '';
  $('#aiUaSw').classList.toggle('on', !!a.ua);
  $('#aiUaRow').hidden = !a.ua;
  $('#aiPath').textContent = AI_ST.path || '—';

  paintMode();
  paintModelList();
  paintKeyHint();
  paintAiState();
}

function paintMode(){
  const m = SET.ai.mode || 'chat';
  document.querySelectorAll('#aiMode button').forEach(b=>b.classList.toggle('on', b.dataset.mode === m));
  $('#aiEffortWrap').hidden = (m !== 'responses');
}

function paintModelList(){
  const p = aiProv();
  const list = (p.models || []).slice();
  if(SET.ai.model && list.indexOf(SET.ai.model) < 0) list.unshift(SET.ai.model);
  $('#aiModelList').innerHTML = list.map(m=>'<option value="'+m+'">').join('');
}

function setAiMode(m){
  SET.ai.mode = m;
  writeSettings();
  paintMode();
}

function saveAi(){
  const a = SET.ai;
  a.base = ($('#aiBase').value||'').trim();
  a.model = ($('#aiModel').value||'').trim();
  a.effort = ($('#aiEffort').value||'').trim();
  a.mode = (document.querySelector('#aiMode button.on') || {dataset:{mode:'chat'}}).dataset.mode || 'chat';
  a.ua = $('#aiUaSw').classList.contains('on');
  a.uaText = ($('#aiUa').value||'').trim();
  a.temp = clamp(Number($('#aiTemp').value)||0.3, 0, 2);
  a.maxTokens = clamp(Number($('#aiMax').value)||16384, 128, 32768);
  a.ctx = clamp(Number($('#aiCtx').value)||128000, 1000, 1000000);
  a.rounds = clamp(Number($('#aiRounds').value)||0, 0, 999);
  a.timeout = clamp(Number($('#aiTimeout').value)||60, 10, 300);
  a.retry = clamp(Number($('#aiRetry').value)||0, 0, 5);

  const typed = ($('#aiKey').value||'').trim();
  if(typed){ AI_ST.key = typed; a.key = typed; }

  writeSettings();
  saveSecrets({ aiKey: AI_ST.key, aiBase: a.base, aiModel: a.model, aiMode: a.mode }).then(ok=>{
    if(ok){
      $('#aiPath').textContent = AI_ST.path || '—';
      toast('AI 配置已保存到本机文件');
    }else{
      toast('AI 配置已保存（密钥暂存浏览器）');
    }
  });
  $('#aiKey').value = '';
  paintKeyHint();
  paintAiState('ok', '已保存 · ' + (aiProv().name || '自定义'));
}

async function testAi(){
  const base = ($('#aiBase').value||'').trim();
  const key = aiKeyOf();
  const model = ($('#aiModel').value||'').trim();
  const mode = (document.querySelector('#aiMode button.on') || {dataset:{mode:'chat'}}).dataset.mode || 'chat';
  const btnTop = $('#aiTestTop'), btnMain = $('#aiTest');

  if(!base){ paintAiState('err','先填 API 地址'); toast('先填 API 地址'); return; }
  if(!key){ paintAiState('err','先填 API Key'); toast('先填 API Key'); return; }
  if(!model){ paintAiState('err','先填模型名'); toast('先填模型名'); return; }

  const url = aiEndpoint(base, mode);
  paintAiState('on', '正在连接…');
  btnTop.disabled = true; if(btnMain) btnMain.disabled = true;
  btnTop.textContent = '测试中';

  const headers = { 'Content-Type':'application/json', 'Authorization':'Bearer ' + key };
  if($('#aiUaSw').classList.contains('on') && $('#aiUa').value.trim()){
    headers['X-Client-UA'] = $('#aiUa').value.trim();
  }
  const body = (mode === 'responses')
    ? { model: model, input: '回复 ok 两个字', max_output_tokens: 16 }
    : { model: model, messages:[{role:'user', content:'回复 ok 两个字'}], max_tokens: 16, temperature: 0 };

  try{
    const r = await fetch(aiRoot() + '/api/ai', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body: JSON.stringify({ url: url, headers: headers, body: body }),
      signal: AbortSignal.timeout(Math.max(20, Number(SET.ai.timeout)||60) * 1000)
    });
    const j = await r.json();
    let txt = '';
    if(j && j.choices && j.choices[0] && j.choices[0].message) txt = j.choices[0].message.content || '';
    else if(j && j.output_text) txt = j.output_text;
    else if(j && j.error) txt = (j.error.message || JSON.stringify(j.error));
    else txt = JSON.stringify(j).slice(0,140);
    const ok = !!((j && j.choices) || (j && (j.output_text || j.output)));
    if(ok){
      paintAiState('ok', '连接正常 · ' + model);
      toast('连接成功：' + String(txt).trim().slice(0,20));
    }else{
      paintAiState('err', '连接失败');
      toast('失败：' + String(txt).slice(0,60));
    }
  }catch(e){
    const t = /timeout|abort/i.test(e.message) ? '请求超时' : ('失败：' + e.message);
    paintAiState('err', t);
    toast(t);
  }finally{
    btnTop.disabled = false; if(btnMain) btnMain.disabled = false;
    btnTop.textContent = '测试';
  }
}

function clearAi(){
  SET.ai.key = ''; SET.ai.model = ''; SET.ai.effort = '';
  AI_ST.key = '';
  writeSettings();
  saveSecrets({ aiKey: '' });
  $('#aiKey').value = '';
  fillAiForm();
  paintAiState();
  toast('已清空密钥与模型');
}

async function reloadAiConfig(){
  try{
    const r = await fetch(aiRoot() + '/api/secrets', { cache:'no-store' });
    const j = await r.json();
    const d = j.data || {};
    AI_ST.path = j.path || AI_ST.path;
    AI_ST.key = d.aiKey || '';
    if(d.aiBase) SET.ai.base = d.aiBase;
    if(d.aiModel) SET.ai.model = d.aiModel;
    if(d.aiMode) SET.ai.mode = d.aiMode;
    SET.ai.key = AI_ST.key;
    writeSettings();
    fillAiForm();
    toast(AI_ST.key ? '已从配置文件重新加载' : '配置文件里没有密钥');
  }catch(e){
    toast('读取失败：本机服务未启动');
  }
}

function copyAiPath(){
  const p = AI_ST.path || '';
  if(!p || /^（/.test(p)){ toast('暂无可复制的路径'); return; }
  const done = ()=>toast('路径已复制');
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(p).then(done, ()=>fallbackCopy(p, done));
  }else fallbackCopy(p, done);
}
function fallbackCopy(txt, done){
  const ta = document.createElement('textarea');
  ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try{ document.execCommand('copy'); done(); }catch(e){ toast('复制失败，请手动选择'); }
  document.body.removeChild(ta);
}

/* ================= 自选 / 策略小工具 ================= */
function addWatchByInput(){
  const inp = $('#watchInput');
  const v = (inp.value||'').trim();
  const code = v.replace(/\D/g, '').padStart(6, '0').slice(-6);
  if(!/^\d{6}$/.test(code)){ toast('请输入 6 位股票代码'); return; }
  const found = UNIVERSE.find(s=>s.code === code);
  if(!found){ toast('当前样本池里没有 ' + code); return; }
  if(isWatched(code)){ toast(found.name + ' 已在自选里'); inp.value = ''; return; }
  toggleWatch(code);
  inp.value = '';
  const gname = WG.active === 'all' || WG.active === 'ungrouped'
    ? '' : ' → ' + ((wgGet(WG.active) || {}).name || '');
  toast('已加入自选：' + found.name + gname);
  renderWatch();
}

function openPoolForm(){
  $('#poolForm').hidden = false;
  $('#pfCondCount').textContent = state.conds.length;
  $('#pfUseNow').checked = state.conds.length > 0;
  $('#pfName').focus();
}

/* ================= 因子板块 ================= */
function renderFactor(){
  if(!UNIVERSE.length){
    $('#factorWrap').innerHTML = '<div class="lad-empty">' + emptyHint() + '</div>';
    return;
  }
  const cards = FACTORS.map(f=>{
    const vals = UNIVERSE.map(s=>s.factors ? s.factors[f.k] : 0).filter(v=>typeof v === 'number');
    const sorted = vals.slice().sort((a,b)=>a-b);
    const med = sorted.length ? sorted[Math.floor(sorted.length/2)] : 0;
    const hi = sorted.length ? sorted[sorted.length-1] : 0;
    const lo = sorted.length ? sorted[0] : 0;
    const w = state.weights[f.k] || 0;
    return '<div class="fac-card">'
      + '<div class="fac-h"><span class="fac-dot" style="background:'+f.color+'"></span>'
      + '<b>'+f.name+'</b><em>'+w+'%</em></div>'
      + '<p>'+f.desc+'</p>'
      + '<input type="range" class="fac-range" data-k="'+f.k+'" min="0" max="60" value="'+w+'">'
      + '<div class="fac-stat"><span>中位 <b>'+med.toFixed(0)+'</b></span>'
      + '<span>高 <b>'+hi.toFixed(0)+'</b></span><span>低 <b>'+lo.toFixed(0)+'</b></span></div>'
      + '</div>';
  }).join('');

  const total = Object.keys(state.weights).reduce((a,k)=>a+(state.weights[k]||0),0);
  const top = state.results[0];
  let contrib = '';
  if(!top){
    /* 命中 0 只时这里原本是一片空白，看着像页面没做完 */
    contrib = '<div class="fac-contrib"><div class="fc-h">评分构成</div>'
      + '<div class="lad-empty" style="border:0;background:transparent">当前没有命中的标的<br>'
      + '<span style="font-size:11px;opacity:.7">先去「选股」页放宽条件，或者到「策略池」用你存好的策略；'
      + '这里会显示首位标的的五因子构成</span></div></div>';
  }else if(top && top.factors){
    contrib = '<div class="fac-contrib"><div class="fc-h">当前首位标的 · '+top.name+' 的评分构成</div>'
      + FACTORS.map(f=>{
          const raw = top.factors[f.k] || 0;
          const share = total ? raw * (state.weights[f.k]||0) / total : 0;
          return '<div class="fc-row"><span class="nm">'+f.name+'</span>'
            + '<span class="bar"><i style="width:'+Math.min(100,raw)+'%;background:'+f.color+'"></i></span>'
            + '<span class="vl">'+raw.toFixed(0)+' × '+(state.weights[f.k]||0)+'% = '+share.toFixed(1)+'</span></div>';
        }).join('')
      + '</div>';
  }

  $('#factorWrap').innerHTML = '<div class="fac-grid">'+cards+'</div>'
    + '<div class="hint" style="margin:12px 2px">权重合计 '+total+'%（自动归一化，不需要凑 100）。拖动滑块即时重算评分与排序。</div>'
    + contrib;
}

/* ================= 短线精灵 ================= */
const LS_SPRITE = 'alpha.sprite';
const SPRITE_DEF = { scope:'all', sector:'', interval:5000, sound:true, pop:true, rules:{} };

const SPRITE = {
  running:false, busy:false, timer:null, events:[], seq:0,
  prev:new Map(), seen:new Map(), waveSeen:new Map(),
  filter:'all', autoStarted:false, cfg:null,
  lastAt:0, lastCost:0, sample:0, err:''
};

function spriteCfg(){
  if(SPRITE.cfg) return SPRITE.cfg;
  let raw = null;
  try{ raw = JSON.parse(localStorage.getItem(LS_SPRITE) || 'null'); }catch(e){}
  const c = JSON.parse(JSON.stringify(SPRITE_DEF));
  if(raw){
    ['scope','sector','interval','sound','pop'].forEach(k=>{ if(raw[k] !== undefined) c[k] = raw[k]; });
    if(raw.rules) Object.keys(raw.rules).forEach(id=>{ c.rules[id] = raw.rules[id]; });
  }
  SPRITE.cfg = c;
  return c;
}
function spriteSave(){ try{ localStorage.setItem(LS_SPRITE, JSON.stringify(spriteCfg())); }catch(e){} }

function ruleOn(id){
  const c = spriteCfg().rules[id];
  if(c && c.on !== undefined) return !!c.on;
  const d = SPRITE_RULES.find(r=>r.id === id);
  return d ? d.on !== false : false;
}
function ruleParams(id){
  const d = SPRITE_RULES.find(r=>r.id === id) || {};
  const c = spriteCfg().rules[id] || {};
  return Object.assign({}, d.p || {}, c.p || {});
}
function setRuleOn(id, on){
  const c = spriteCfg();
  c.rules[id] = Object.assign({}, c.rules[id], { on:on });
  spriteSave();
}
function setRuleParam(id, key, val){
  const c = spriteCfg();
  const cur = c.rules[id] || {};
  cur.p = Object.assign({}, cur.p, { [key]: val });
  c.rules[id] = cur;
  spriteSave();
}

/* ---------- 涨跌停幅度 ----------
 * 顺序不能反：先看板块，再看 ST。
 * 创业板的 ST 股照样是 20%，只有**主板** ST 才降到 5%；
 * 以前 ST 判定写在最前面，把 300/688 的 ST 股当成 5%，
 * 涨 6% 就被当成封板了。 */
function boardLimitPct(s){
  const n = String(s.name || ''), c = String(s.code || '');
  if(/^(300|301|688|689)/.test(c)) return 20;
  if(/^(8|4|92)/.test(c)) return 30;
  if(/ST/i.test(n)) return 5;
  return 10;
}

/* ---------- 是否封板：全站只留这一份判定 ----------
 * 按个股自己的涨跌停价算，不再用「涨幅 ≥9.8%」一刀切 ——
 * 那种写法会把创业板涨 11% 的票标成涨停（涨停池 118 只，它能数出 365 只）。
 * 有现价就用「现价比涨跌停价」判（最准）；没有现价才退回涨跌幅阈值。 */
function limitState(s){
  const lim = boardLimitPct(s);
  const chg = Number(s && s.chg);
  const px = Number(s && s.price);
  if(px > 0 && isFinite(chg)){
    const base = px / (1 + chg / 100);
    const upPx = Math.round(base * (1 + lim / 100) * 100) / 100;
    const dnPx = Math.round(base * (1 - lim / 100) * 100) / 100;
    return { lim: lim, upPx: upPx, dnPx: dnPx, up: px >= upPx - 0.011, dn: px <= dnPx + 0.011 };
  }
  return { lim: lim, upPx: 0, dnPx: 0, up: chg >= lim - 0.2, dn: chg <= -(lim - 0.2) };
}

/* ---------- 单只标的的判定上下文 ---------- */
function spriteCtx(s, pv, sec){
  const lim = boardLimitPct(s);
  const base = s.price / (1 + s.chg / 100);
  const upPx = Math.round(base * (1 + lim / 100) * 100) / 100;
  const dnPx = Math.round(base * (1 - lim / 100) * 100) / 100;
  const isUp = s.price >= upPx - 0.011;
  const isDn = s.price <= dnPx + 0.011;
  return {
    lim: lim, upPx: upPx, dnPx: dnPx,
    isUp: isUp, isDn: isDn,
    distUp: s.price > 0 ? (upPx - s.price) / s.price * 100 : 0,
    distDn: s.price > 0 ? (s.price - dnPx) / s.price * 100 : 0,
    dPct: pv && pv.price ? (s.price - pv.price) / pv.price * 100 : 0,
    dFlow: pv && pv.mainInflow != null ? s.mainInflow - pv.mainInflow : 0,
    wasUp: !!(pv && pv.isUp),
    wasDn: !!(pv && pv.isDn),
    wasOpen: !!(pv && pv.everUp && !pv.isUp),
    prevMa: pv ? pv.ma20Dev : null,
    sec: sec
  };
}

/* ---------- 规则表 ---------- */
const SPRITE_RULES = [
  /* 涨停族 */
  { id:'limitUp', cat:'涨停', name:'封涨停板', on:true, tone:'up',
    desc:'现价触及涨停价且未打开',
    test:(s,c)=> c.isUp ? { t:'封住涨停 ' + c.upPx.toFixed(2) + ' 元' } : null },

  { id:'openBoard', cat:'涨停', name:'炸板', on:true, tone:'warn',
    desc:'上一轮还在涨停，本轮打开',
    test:(s,c)=> (c.wasUp && !c.isUp) ? { t:'涨停被打开，距涨停 ' + c.distUp.toFixed(2) + '%' } : null },

  { id:'reseal', cat:'涨停', name:'回封', on:true, tone:'up',
    desc:'炸板之后重新封上涨停',
    test:(s,c)=> (!c.wasUp && c.isUp && c.wasOpen) ? { t:'炸板后重新封回 ' + c.upPx.toFixed(2) + ' 元' } : null },

  { id:'nearLimit', cat:'涨停', name:'逼近涨停', on:true, tone:'up',
    desc:'距涨停价还差 N% 以内',
    p:{ near:1.5 }, pk:'near', unit:'%', min:0.2, max:8, step:0.1,
    test:(s,c,p)=> (!c.isUp && c.distUp > 0 && c.distUp <= p.near)
      ? { t:'距涨停 ' + c.distUp.toFixed(2) + '%，现价 ' + s.price.toFixed(2) } : null },

  { id:'limitDown', cat:'涨停', name:'封跌停板', on:true, tone:'down',
    desc:'现价触及跌停价',
    test:(s,c)=> c.isDn ? { t:'封住跌停 ' + c.dnPx.toFixed(2) + ' 元' } : null },

  { id:'nearLimitDown', cat:'涨停', name:'逼近跌停', on:false, tone:'down',
    desc:'距跌停价还差 N% 以内',
    p:{ near:1.5 }, pk:'near', unit:'%', min:0.2, max:8, step:0.1,
    test:(s,c,p)=> (!c.isDn && c.distDn > 0 && c.distDn <= p.near)
      ? { t:'距跌停 ' + c.distDn.toFixed(2) + '%，现价 ' + s.price.toFixed(2) } : null },

  /* 价格异动 */
  { id:'fastUp', cat:'价格', name:'快速拉升', on:true, tone:'up',
    desc:'一个扫描周期内涨幅超过 N%',
    p:{ pct:0.8 }, pk:'pct', unit:'%', min:0.2, max:5, step:0.1,
    test:(s,c,p)=> c.dPct >= p.pct ? { t:'本周期拉升 ' + c.dPct.toFixed(2) + '%，现价 ' + s.price.toFixed(2) } : null },

  { id:'fastDown', cat:'价格', name:'快速跳水', on:true, tone:'down',
    desc:'一个扫描周期内跌幅超过 N%',
    p:{ pct:0.8 }, pk:'pct', unit:'%', min:0.2, max:5, step:0.1,
    test:(s,c,p)=> c.dPct <= -p.pct ? { t:'本周期跳水 ' + c.dPct.toFixed(2) + '%，现价 ' + s.price.toFixed(2) } : null },

  { id:'bigMove', cat:'价格', name:'大幅异动', on:true, tone:'info',
    desc:'当日涨跌幅绝对值超过 N%',
    p:{ pct:7 }, pk:'pct', unit:'%', min:2, max:20, step:0.5,
    test:(s,c,p)=> Math.abs(s.chg) >= p.pct
      ? { t:'当日' + (s.chg > 0 ? '涨' : '跌') + '幅已达 ' + Math.abs(s.chg).toFixed(2) + '%' } : null },

  /* 量能 */
  { id:'volSurge', cat:'量能', name:'放量', on:true, tone:'info',
    desc:'量比超过 N 倍',
    p:{ vr:2.5 }, pk:'vr', unit:'倍', min:1.2, max:10, step:0.1,
    test:(s,c,p)=> s.volRatio >= p.vr ? { t:'量比 ' + s.volRatio.toFixed(2) + '，明显放量' } : null },

  { id:'turnHigh', cat:'量能', name:'高换手', on:false, tone:'info',
    desc:'换手率超过 N%',
    p:{ to:8 }, pk:'to', unit:'%', min:1, max:40, step:0.5,
    test:(s,c,p)=> s.turnover >= p.to ? { t:'换手率 ' + s.turnover.toFixed(2) + '%' } : null },

  /* 资金 */
  { id:'bigBuy', cat:'资金', name:'大笔买入', on:true, tone:'up',
    desc:'一个周期内主力净流入增加 N 亿',
    p:{ amt:0.4 }, pk:'amt', unit:'亿', min:0.05, max:10, step:0.05,
    test:(s,c,p)=> c.dFlow >= p.amt ? { t:'本周期主力净流入 +' + c.dFlow.toFixed(2) + ' 亿' } : null },

  { id:'bigSell', cat:'资金', name:'大笔卖出', on:true, tone:'down',
    desc:'一个周期内主力净流出 N 亿',
    p:{ amt:0.4 }, pk:'amt', unit:'亿', min:0.05, max:10, step:0.05,
    test:(s,c,p)=> c.dFlow <= -p.amt ? { t:'本周期主力净流出 ' + c.dFlow.toFixed(2) + ' 亿' } : null },

  { id:'amountBig', cat:'资金', name:'成交额突破', on:false, tone:'info',
    desc:'估算成交额超过 N 亿',
    p:{ amt:10 }, pk:'amt', unit:'亿', min:1, max:200, step:1,
    test:(s,c,p)=>{
      const amt = (s.floatCap || 0) * (s.turnover || 0) / 100;
      return amt >= p.amt ? { t:'成交额约 ' + amt.toFixed(1) + ' 亿（按换手估算）' } : null;
    } },

  /* 形态 */
  { id:'newHigh', cat:'形态', name:'20日新高', on:true, tone:'up',
    desc:'创 20 日新高且当日涨幅 ≥ N%',
    p:{ h:3 }, pk:'h', unit:'%', min:0, max:15, step:0.5,
    test:(s,c,p)=> (s.high20 && s.chg >= p.h) ? { t:'创 20 日新高，当日 ' + (s.chg>0?'+':'') + s.chg.toFixed(2) + '%' } : null },

  { id:'maBreak', cat:'形态', name:'站上20日线', on:false, tone:'up',
    desc:'MA20 偏离由负转正',
    test:(s,c)=> (c.prevMa !== null && c.prevMa < 0 && s.ma20Dev >= 0)
      ? { t:'上穿 20 日线，偏离 +' + s.ma20Dev.toFixed(2) + '%' } : null },

  { id:'maFall', cat:'形态', name:'跌破20日线', on:false, tone:'down',
    desc:'MA20 偏离由正转负',
    test:(s,c)=> (c.prevMa !== null && c.prevMa >= 0 && s.ma20Dev < 0)
      ? { t:'跌破 20 日线，偏离 ' + s.ma20Dev.toFixed(2) + '%' } : null },

  /* 板块 */
  { id:'sectorWave', cat:'板块', name:'板块联动', on:true, tone:'info',
    desc:'同一板块本轮触发 N 只以上',
    p:{ n:3 }, pk:'n', unit:'只', min:2, max:10, step:1,
    test:()=> null }
];

/* ---------- 冷却（同一条规则对同一只票，N 秒内只报一次） ---------- */
const SPRITE_COOL = { openBoard:20, reseal:20, maBreak:60, maFall:60, fastUp:30, fastDown:30 };
function spriteCooled(id, code, now){
  const key = id + ':' + code;
  const gap = (SPRITE_COOL[id] || 90) * 1000;
  const last = SPRITE.seen.get(key) || 0;
  if(now - last < gap) return true;
  SPRITE.seen.set(key, now);
  return false;
}

/* ---------- 作用域 ---------- */
function spriteUniverse(rows){
  const sc = spriteCfg().scope;
  if(sc === 'watch'){
    const set = new Set(getWatch());
    return rows.filter(s=>set.has(s.code));
  }
  if(sc === 'hot') return rows.filter(s=>s.chg >= 5);
  if(sc === 'sector') return rows.filter(s=>s.sector === spriteCfg().sector);
  return rows;
}

/* ---------- 一轮扫描 ---------- */
async function spriteTick(){
  if(SPRITE.busy || !SPRITE.running) return;
  if(document.hidden) return;
  SPRITE.busy = true;
  const t0 = performance.now();
  try{
    /* 每轮都拉真实快照，靠前后两轮差值判断异动；没有数据源就老实报错 */
    const loader = AlphaData.loadFresh || AlphaData.load;
    /* 第一轮经常跑在「主界面还没加载完」之前，这时 state.sourceCfg 还是 {type:''}。
     * 以前直接拿它去拉，就会报「还没有配置数据源」—— 明明配了源也这么报，
     * 而且错误一直挂在状态条上。回退到 AlphaData 里的真实配置，两边都没有才算没配。 */
    const conf = (state.sourceCfg && state.sourceCfg.type) ? state.sourceCfg : AlphaData.getConfig();
    if(!conf || !conf.type) throw new Error('还没有配置数据源：右上角「设置 → 数据源」填一个 API Key，或启用免 Key 的新浪源');
    const rows = await loader(conf);
    if(!rows || !rows.length) throw new Error('数据源返回空');

    const list = spriteUniverse(rows);
    SPRITE.sample = list.length;
    const now = Date.now();
    const batch = [];
    const wave = new Map();

    list.forEach(s=>{
      const pv = SPRITE.prev.get(s.code);
      const c = spriteCtx(s, pv, s.sector);
      for(let i = 0; i < SPRITE_RULES.length; i++){
        const r = SPRITE_RULES[i];
        if(r.id === 'sectorWave' || !ruleOn(r.id)) continue;
        let hit = null;
        try{ hit = r.test(s, c, ruleParams(r.id)); }catch(e){ hit = null; }
        if(!hit) continue;
        if(spriteCooled(r.id, s.code, now)) continue;
        batch.push({
          seq: ++SPRITE.seq, ts: now, code: s.code, name: s.name,
          price: s.price, chg: s.chg, sector: s.sector,
          ruleId: r.id, ruleName: r.name, cat: r.cat, tone: r.tone || 'info',
          msg: hit.t || ''
        });
        if(s.sector && s.sector !== '—'){
          wave.set(s.sector, (wave.get(s.sector) || 0) + 1);
        }
      }
      SPRITE.prev.set(s.code, {
        price: s.price, mainInflow: s.mainInflow, ma20Dev: s.ma20Dev,
        isUp: c.isUp, isDn: c.isDn, everUp: c.isUp || !!(pv && pv.everUp)
      });
    });

    /* 板块联动：批次级判定 */
    if(ruleOn('sectorWave')){
      const need = ruleParams('sectorWave').n || 3;
      wave.forEach((n, sec)=>{
        if(n < need) return;
        const key = 'wave:' + sec;
        if(now - (SPRITE.waveSeen.get(key) || 0) < 180000) return;
        SPRITE.waveSeen.set(key, now);
        batch.push({
          seq: ++SPRITE.seq, ts: now, code: '', name: sec, price: 0, chg: 0, sector: sec,
          ruleId: 'sectorWave', ruleName: '板块联动', cat: '板块', tone: 'info',
          msg: '「' + sec + '」本轮同时触发 ' + n + ' 只'
        });
      });
    }

    SPRITE.lastCost = Math.round(performance.now() - t0);
    SPRITE.lastAt = now;
    SPRITE.err = '';
    if(batch.length) spritePush(batch);
    paintSpriteBar();
  }catch(e){
    const m = String(e.message || '扫描失败');
    SPRITE.err = /502|503|429|HTTP 5/.test(m)
      ? '行情源限流（' + m.replace(/^.*HTTP /,'HTTP ') + '）· 把扫描间隔调大，或换一个数据源'
      : m;
    paintSpriteBar();
  }finally{
    SPRITE.busy = false;
  }
}

/* ---------- 事件入库 ---------- */
function spritePush(batch){
  batch.sort((a,b)=>b.ts - a.ts);
  SPRITE.events = batch.concat(SPRITE.events).slice(0, 600);
  if(VIEW === 'sprite') prependFeed(batch);
  paintChips();
  const top = batch.slice(0, 3);
  top.forEach((e, i)=>setTimeout(()=>{ spritePop(e); spriteBeep(e.tone); }, i * 120));
}

/* ---------- 声音 ---------- */
let SPRITE_AUDIO = null;
function spriteBeep(tone){
  if(!spriteCfg().sound) return;
  try{
    const AC = window.AudioContext || window.webkitAudioContext;
    if(!AC) return;
    SPRITE_AUDIO = SPRITE_AUDIO || new AC();
    if(SPRITE_AUDIO.state === 'suspended') SPRITE_AUDIO.resume();
    const o = SPRITE_AUDIO.createOscillator(), g = SPRITE_AUDIO.createGain();
    o.type = 'sine';
    o.frequency.value = tone === 'up' ? 900 : (tone === 'down' ? 520 : (tone === 'warn' ? 700 : 780));
    const t = SPRITE_AUDIO.currentTime;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.05, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.19);
    o.connect(g); g.connect(SPRITE_AUDIO.destination);
    o.start(t); o.stop(t + 0.21);
  }catch(e){}
}

/* ---------- 右下角弹窗 ---------- */
function spritePop(e){
  if(!spriteCfg().pop) return;
  if(VIEW === 'sprite') return;
  const box = $('#spPop');
  if(!box) return;
  const el = document.createElement('div');
  el.className = 'sp-pop-item ' + e.tone;
  el.innerHTML = '<span class="pp-tag">' + esc(e.ruleName) + '</span>'
    + '<div class="pp-body"><div class="pp-nm">' + esc(e.name) + (e.code ? ' <span style="color:var(--txt-3);font-weight:400">' + e.code + '</span>' : '') + '</div>'
    + '<div class="pp-msg">' + esc(e.msg) + '</div></div>';
  if(e.code) el.addEventListener('click', ()=>pickStock(e.code));
  box.appendChild(el);
  while(box.children.length > 3) box.removeChild(box.firstChild);
  setTimeout(()=>{ el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 4200);
  setTimeout(()=>{ if(el.parentNode) el.parentNode.removeChild(el); }, 4600);
}

/* ---------- 事件流渲染 ---------- */
const SPRITE_CATS = [
  { k:'all', n:'全部' }, { k:'涨停', n:'涨停' }, { k:'价格', n:'价格' },
  { k:'量能', n:'量能' }, { k:'资金', n:'资金' }, { k:'形态', n:'形态' }, { k:'板块', n:'板块' }
];

function esc(s){
  return String(s == null ? '' : s).replace(/[&<>"]/g, m=>({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;' }[m]));
}
function spTime(ts){
  const d = new Date(ts);
  return String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0');
}

/* 一条事件 = 5 个单元格。整行由 renderFeed 拼两组，凑成通达信那种双列流水。 */
function spriteCells(e){
  const hasPx = !!(e.code && e.price > 0);
  const cls = !hasPx ? 'flat' : (e.chg > 0 ? 'up' : (e.chg < 0 ? 'down' : 'flat'));
  const px  = hasPx ? Number(e.price).toFixed(2) : '—';
  const chg = (!hasPx || e.chg === null || e.chg === undefined) ? '—'
    : (e.chg > 0 ? '+' : '') + Number(e.chg).toFixed(2) + '%';
  /* 整条说明放进 title：表格里放不下，但鼠标一停就能看到完整口径 */
  const tip = esc(e.name + (e.code ? ' ' + e.code : '') + ' · ' + e.ruleName + '：' + (e.msg || ''));
  return '<div class="sp-g">'
    + '<span class="sp-t">' + spTime(e.ts) + '</span>'
    + '<span class="sp-nm ' + cls + '"' + (e.code ? ' data-code="' + esc(e.code) + '"' : '')
    + ' title="' + tip + '">' + esc(e.name) + '</span>'
    + '<span class="sp-tp ' + (e.tone || 'info') + '">' + esc(e.ruleName) + '</span>'
    + '<span class="sp-px">' + px + '</span>'
    + '<span class="sp-chg ' + cls + '">' + chg + '</span>'
    + '</div>';
}

const SP_EMPTY_CELLS = '<div class="sp-g"></div>';

function spriteVisible(){
  const f = SPRITE.filter;
  return f === 'all' ? SPRITE.events : SPRITE.events.filter(e=>e.cat === f);
}

function renderFeed(){
  const box = $('#spFeed');
  if(!box) return;
  const list = spriteVisible().slice(0, 400);
  if(!list.length){
    /* 三种情况要说清楚，别让人以为没启动 */
    const onRules = Object.keys(SPRITE.rules || {}).filter(k=>SPRITE.rules[k]).length;
    let tip;
    if(!SPRITE.running){
      tip = '点右上角「开始监控」，精灵会按右侧规则逐轮扫描；<br>也可以先打开几条规则试试。';
    }else if(document.hidden){
      tip = '窗口在后台时暂停扫描，切回来就会继续。<br>当前已开 ' + onRules + ' 条规则。';
    }else if(!SPRITE.sample){
      tip = '正在拉第一轮快照，马上开始比对…<br>当前已开 ' + onRules + ' 条规则。';
    }else{
      tip = '已扫 ' + SPRITE.sample + ' 只 · ' + onRules + ' 条规则在跑，本轮没有触发。<br>'
          + '异动靠前后两轮快照的差值判断，多等一两轮就会有。';
    }
    box.innerHTML = '<div class="sp-empty"><div class="big">&#9889;</div>'
      + '<div><b>' + (SPRITE.running ? '暂时没有新信号' : '还没有触发任何信号') + '</b></div>'
      + '<div>' + tip + '</div></div>';
    return;
  }
  /* 两两配对，一行两组；单数时右边补空格，保证网格对齐 */
  let html = '';
  for(let i = 0; i < list.length; i += 2){
    const a = list[i], b = list[i + 1];
    html += '<div class="sp-item' + (a._new ? ' flash' : '') + '">'
      + spriteCells(a)
      + (b ? spriteCells(b) : SP_EMPTY_CELLS)
      + '</div>';
  }
  box.innerHTML = html;
}

function prependFeed(batch){
  const box = $('#spFeed');
  if(!box) return;
  const list = batch.filter(e=>SPRITE.filter === 'all' || e.cat === SPRITE.filter);
  if(!list.length) return;
  /* 双列布局没法单独插半行，直接整表重画；400 条以内重画一次不到 5ms */
  renderFeed();
  setTimeout(()=>{ batch.forEach(e=>{ e._new = false; }); }, 1200);
}

function paintChips(){
  const box = $('#spChips');
  if(!box) return;
  const cnt = { all: SPRITE.events.length };
  SPRITE.events.forEach(e=>{ cnt[e.cat] = (cnt[e.cat] || 0) + 1; });
  box.innerHTML = SPRITE_CATS.map(c=>{
    const n = cnt[c.k] || 0;
    return '<button class="sp-chip ' + (SPRITE.filter === c.k ? 'on' : '') + '" data-cat="' + c.k + '">'
      + c.n + (n ? '<i>' + n + '</i>' : '') + '</button>';
  }).join('');
}

function paintSpriteBar(){
  const on = SPRITE.running;
  const live = $('#spLive'), st = $('#spState'), meta = $('#spMeta'), btn = $('#spToggle');
  if(!live) return;
  live.classList.toggle('on', on);
  st.textContent = on ? '监控中' : '已暂停';
  const bits = [];
  if(SPRITE.lastAt) bits.push('上次 <em>' + spTime(SPRITE.lastAt) + '</em>');
  /* 首轮要拉全市场快照（5000+ 只，约 20~40 秒），这时候样本本来就是 0。
   * 只写「样本 0 只」会让人以为坏了，所以说明在拉。 */
  if(!SPRITE.sample && on && !SPRITE.lastAt) bits.push('首轮拉取中 · 全市场约 20~40 秒');
  else bits.push('样本 <em>' + SPRITE.sample + '</em> 只');
  if(SPRITE.lastCost) bits.push('耗时 <em>' + SPRITE.lastCost + '</em> ms');
  if(SPRITE.events.length) bits.push('触发 <em>' + SPRITE.events.length + '</em> 条');
  if(SPRITE.err) bits.push('<span style="color:var(--up)">' + esc(SPRITE.err) + '</span>');
  meta.innerHTML = bits.join(' · ');
  btn.textContent = on ? '暂停监控' : '开始监控';
  btn.classList.toggle('primary', !on);

  const sc = spriteCfg();
  $('#spScope').value = sc.scope;
  $('#spSector').hidden = sc.scope !== 'sector';
  $('#spInterval').value = String(sc.interval);
  $('#spSound').textContent = '声音 ' + (sc.sound ? '开' : '关');
  $('#spPopSw').textContent = '弹窗 ' + (sc.pop ? '开' : '关');

  const note = $('#spNote');
  if(note){
    note.innerHTML = '<span>&#9679;</span> 每 ' + Math.round(sc.interval/1000) + ' 秒拉一次快照，靠前后两轮差值判断「快速拉升 / 大笔买入 / 炸板 / 回封」。逐笔和五档盘口需要 Level-2 行情，本工具不做。';
  }
}

function paintSectors(){
  const sel = $('#spSector');
  if(!sel) return;
  const set = new Set();
  /* TdxQuant 的行业字段是 GBK 原文，偶发解码失败会变成一串 ◆ 或 U+FFFD。
   * 这种值放进下拉框既看不懂也筛不出东西，直接丢掉，宁可显示「无板块数据」。 */
  const junk = /[\uFFFD\u25C6\u25C7\uFFFE]/;
  (UNIVERSE || []).forEach(s=>{ if(s.sector && s.sector !== '—' && !junk.test(s.sector)) set.add(s.sector); });
  const list = Array.from(set).sort();
  const cur = spriteCfg().sector;
  sel.innerHTML = list.length
    ? list.map(v=>'<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(v) + '</option>').join('')
    : '<option value="">（无板块数据）</option>';
  if(!cur && list.length){ spriteCfg().sector = list[0]; spriteSave(); }
}

function renderRules(){
  const box = $('#spRules');
  if(!box) return;
  const cats = [];
  SPRITE_RULES.forEach(r=>{ if(cats.indexOf(r.cat) < 0) cats.push(r.cat); });
  const total = SPRITE_RULES.length;
  const onN = SPRITE_RULES.filter(r=>ruleOn(r.id)).length;

  let html = '<div class="sp-rules-h"><b>规则引擎</b><span>' + total + ' 条 · 启用 ' + onN + '</span></div>';
  cats.forEach(cat=>{
    html += '<div class="sp-grp">' + cat + '</div>';
    SPRITE_RULES.filter(r=>r.cat === cat).forEach(r=>{
      const on = ruleOn(r.id);
      const p = r.pk ? ruleParams(r.id) : null;
      html += '<div class="sp-rule ' + (on ? '' : 'off') + '" data-r="' + r.id + '">'
        + '<div class="sw ' + (on ? 'on' : '') + '" data-sw="' + r.id + '"></div>'
        + '<div class="sp-rule-main"><b>' + r.name + '</b><span>' + r.desc + '</span></div>';
      if(r.pk){
        html += '<input class="sp-num" type="number" data-p="' + r.id + '" data-k="' + r.pk + '"'
          + ' min="' + (r.min||0) + '" max="' + (r.max||99) + '" step="' + (r.step||1) + '"'
          + ' value="' + p[r.pk] + '">'
          + '<span class="sp-unit">' + (r.unit || '') + '</span>';
      }
      html += '</div>';
    });
  });
  box.innerHTML = html;
}

function renderSprite(){
  paintSpriteBar();
  paintSectors();
  paintChips();
  renderFeed();
  renderRules();
}

/* ---------- 启停 ---------- */
function spriteStart(){
  if(SPRITE.running) return;
  SPRITE.running = true;
  const ms = Number(spriteCfg().interval) || 5000;
  spriteTick();
  SPRITE.timer = setInterval(spriteTick, ms);
  paintSpriteBar();
  toast('短线精灵已启动 · 每 ' + Math.round(ms/1000) + ' 秒扫描一次');
}
function spriteStop(){
  SPRITE.running = false;
  if(SPRITE.timer){ clearInterval(SPRITE.timer); SPRITE.timer = null; }
  paintSpriteBar();
  toast('短线精灵已暂停');
}
function spriteToggle(){ SPRITE.running ? spriteStop() : spriteStart(); }

function spriteRestart(){
  if(!SPRITE.running) return;
  if(SPRITE.timer){ clearInterval(SPRITE.timer); SPRITE.timer = null; }
  const ms = Number(spriteCfg().interval) || 5000;
  SPRITE.timer = setInterval(spriteTick, ms);
}

/* ---------- 事件绑定 ---------- */
$('#spToggle').addEventListener('click', spriteToggle);
$('#spClear').addEventListener('click', ()=>{
  SPRITE.events = []; SPRITE.seen.clear(); SPRITE.waveSeen.clear();
  paintChips(); renderFeed(); paintSpriteBar();
  toast('事件流已清空');
});
$('#spSound').addEventListener('click', ()=>{
  const c = spriteCfg(); c.sound = !c.sound; spriteSave(); paintSpriteBar();
});
$('#spPopSw').addEventListener('click', ()=>{
  const c = spriteCfg(); c.pop = !c.pop; spriteSave(); paintSpriteBar();
});
$('#spScope').addEventListener('change', e=>{
  const c = spriteCfg(); c.scope = e.target.value; spriteSave();
  SPRITE.prev.clear(); SPRITE.seen.clear();
  paintSpriteBar(); paintSectors();
});
$('#spSector').addEventListener('change', e=>{
  const c = spriteCfg(); c.sector = e.target.value; spriteSave();
  SPRITE.prev.clear(); SPRITE.seen.clear();
});
$('#spInterval').addEventListener('change', e=>{
  const c = spriteCfg(); c.interval = Number(e.target.value) || 5000; spriteSave();
  spriteRestart(); paintSpriteBar();
});
$('#spChips').addEventListener('click', e=>{
  const b = e.target.closest('[data-cat]');
  if(!b) return;
  SPRITE.filter = b.dataset.cat;
  paintChips(); renderFeed();
});
$('#spFeed').addEventListener('click', e=>{
  const row = e.target.closest('[data-code]');
  if(row && row.dataset.code) pickStock(row.dataset.code);
});
$('#spRules').addEventListener('click', e=>{
  const sw = e.target.closest('[data-sw]');
  if(!sw) return;
  const id = sw.dataset.sw;
  setRuleOn(id, !ruleOn(id));
  renderRules();
  paintSpriteBar();
});
$('#spRules').addEventListener('change', e=>{
  const inp = e.target.closest('[data-p]');
  if(!inp) return;
  const id = inp.dataset.p, k = inp.dataset.k;
  let v = Number(inp.value);
  if(isNaN(v)) return;
  const d = SPRITE_RULES.find(r=>r.id === id);
  if(d){
    v = Math.max(d.min != null ? d.min : 0, Math.min(d.max != null ? d.max : 999, v));
  }
  setRuleParam(id, k, v);
  inp.value = v;
});

/* ================= 涨跌复盘：板块榜 + 涨停 / 跌幅个股 ================= */
const LS_RV = 'alpha.review';
const RV = {
  kind:'industry', boards:[], zt:[], dt:[], losers:[], at:0, err:'', busy:false,
  filter:'all', ztFallback:false, find:'', src:'', stale:false,
  node:'', name:'', chg:null, bstk:[], bbusy:false, berr:'', lb:false
};
let RV_TICK = 0;          /* 上一次板块榜真正拉到数据的时间，自动刷新用它算间隔 */

function rvBoot(){
  try{
    const s = JSON.parse(localStorage.getItem(LS_RV) || 'null');
    if(s && (s.kind === 'industry' || s.kind === 'concept')) RV.kind = s.kind;
  }catch(e){ /* 存储不可用就用默认 */ }
  document.querySelectorAll('#rvKind button').forEach(x=>
    x.classList.toggle('on', x.dataset.rvk === RV.kind));
}

function rvSaveKind(){
  try{ localStorage.setItem(LS_RV, JSON.stringify({ kind:RV.kind })); }catch(e){}
}

/* 元 → 亿 / 万：定长，列宽不会跳 */
function rvYi(v){
  const n = Number(v) || 0;
  if(!n) return '—';
  if(n >= 1e10) return (n/1e8).toFixed(0) + '亿';
  if(n >= 1e8) return (n/1e8).toFixed(1) + '亿';
  if(n >= 1e4) return (n/1e4).toFixed(0) + '万';
  return n.toFixed(0);
}

/* 涨停判定：直接复用 boardLimitPct / limitState，别在这里再抄一份阈值。
 * 以前这里写死 9.8 / 19.5 / 29.5，且不认 ST（主板 ST 是 5%），
 * 和短线精灵、异动监控的判定对不上，同一个盘面几个页面能给出几个数。 */
function rvLimitPct(code){
  return boardLimitPct({ code: String(code || '') }) - 0.5;
}
function rvIsLimitUp(s){
  if(!s) return false;
  /* 有现价就按涨跌停价判；只有涨跌幅时退回阈值比较 */
  if(Number(s.price) > 0) return limitState(s).up;
  return Number(s.chg) >= rvLimitPct(s.code);
}

function rvErrText(r){
  return String((r && r.message) || r || '失败').slice(0, 60);
}

/* ---------- 概览卡 ----------
 * opt.tap = true 时整张卡可点（现在只有「最高连板」用它），
 * opt.tip 是悬浮说明，opt.role 是给读屏 / 键盘用的角色。 */
function rvCard(k, v, s, opt){
  opt = opt || {};
  const tap = !!opt.tap;
  return '<div class="rv-card' + (tap ? ' tap' : '') + '"'
    + (tap ? ' role="button" tabindex="0" data-rvl="1"' : '')
    + (opt.tip ? ' title="' + esc(opt.tip) + '"' : '')
    + '><div class="k">'+k+'</div><div class="v">'+v+'</div>'
    + '<div class="s">'+s+'</div></div>';
}

function rvRenderCards(){
  const best = RV.boards[0], worst = RV.boards[RV.boards.length - 1];
  const upN = RV.boards.filter(o=>o.chg > 0).length;
  const dnN = RV.boards.filter(o=>o.chg < 0).length;
  const maxBoard = RV.zt.reduce((a, s)=>Math.max(a, s.boards || 1), 0);
  const lbN = RV.zt.filter(s=>(s.boards || 1) >= 2).length;

  $('#rvCards').innerHTML =
    rvCard('涨停 / 跌停',
      '<span class="up">'+RV.zt.length+'</span><small>/</small><span class="down">'+(RV.dt.length || 0)+'</span>',
      RV.ztFallback ? '涨停池没拉到，这里按涨幅榜估算' : '全市场口径 · 东财涨停池')
    + rvCard('最强板块',
      best ? esc(best.name) : '—',
      best ? (pct(best.chg) + ' · 领涨 ' + esc((best.lead && best.lead.name) || '—')) : '暂无数据')
    + rvCard('最弱板块',
      worst && worst.chg < 0 ? esc(worst.name) : (worst ? esc(worst.name) : '—'),
      worst ? (pct(worst.chg) + ' · 领跌 ' + esc((worst.lead && worst.lead.name) || '—')) : '暂无数据')
    + rvCard('板块红绿',
      '<span class="up">'+upN+'</span><small>/</small><span class="down">'+dnN+'</span>',
      '上涨 / 下跌板块 · 共 ' + RV.boards.length + ' 个')
    + rvCard('最高连板',
      maxBoard > 1 ? maxBoard + ' 板' : (maxBoard ? '首板' : '—'),
      lbN ? '连板股 ' + lbN + ' 只<span class="go"> · 点看名单 ›</span>'
          : (maxBoard ? '今天没有 2 板以上' : '连板股 —'),
      lbN ? { tap:true, tip:'点开看这 ' + lbN + ' 只连板股分别是谁、几板、什么时候封的' } : null);
}

/* ---------- 板块列表 ---------- */
function rvBoardRows(list){
  if(!list.length) return '<div class="rv-empty"><b>'
    + (RV.find ? '没有匹配「' + esc(RV.find) + '」的板块' : '这一侧没有板块')
    + '</b>' + (RV.find ? '换个关键词，或清空筛选框' : '换个分类看看，或点右上角刷新') + '</div>';
  const max = Math.max.apply(null, list.map(o=>Math.abs(o.chg))) || 1;
  return list.map((o, i)=>{
    const lead = o.lead || {};
    const w = Math.max(8, Math.abs(o.chg) / max * 100);
    return '<button class="rv-brow ' + clsOf(o.chg) + '" data-rvn="' + esc(o.node) + '"'
      + ' data-rvname="' + esc(o.name) + '" title="' + esc(o.name) + ' · ' + pct(o.chg) + ' · 点开看成分股">'
      + '<i class="bar" style="width:' + w.toFixed(1) + '%"></i>'
      + '<span class="rk">' + (i + 1) + '</span>'
      + '<span class="nm"><b>' + esc(o.name) + '</b><em>' + o.n + ' 只 · 成交 ' + rvYi(o.amount) + '</em></span>'
      + '<span class="chg ' + clsOf(o.chg) + '">' + pct(o.chg) + '</span>'
      + '<span class="ld"><b>' + esc(lead.name || '—') + '</b>'
      + '<em class="' + clsOf(lead.chg) + '">' + pct(lead.chg) + '</em></span>'
      + '</button>';
  }).join('');
}

function rvRenderBoards(){
  /* 全量排：不截断。行业 49 个、概念 175 个，全列出来才看得出今天哪条线最强 */
  const kw = String(RV.find || '').trim();
  const all = kw ? RV.boards.filter(o=>o.name.indexOf(kw) >= 0) : RV.boards;
  const list = all.slice().sort((a, b)=>b.chg - a.chg);
  const up = list.filter(o=>o.chg > 0);
  const dn = list.filter(o=>o.chg < 0).slice().reverse();   /* 跌得最狠的排最前 */
  /* 普涨 / 普跌的日子总有一侧只剩一两行，空着难看，补一句人话解释 */
  const upTip = up.length >= 5 ? '' : '<div class="rv-tip">'
    + (up.length ? '今天只有 ' + up.length + ' 个板块上涨 —— 普跌行情，先看跌幅榜里谁跌得最少。'
                 : '今天没有一个板块上涨 —— 普跌行情，先看跌幅榜里谁跌得最少。') + '</div>';
  const dnTip = dn.length >= 5 ? '' : '<div class="rv-tip">'
    + (dn.length ? '今天只有 ' + dn.length + ' 个板块下跌 —— 普涨行情，主线就在左边这几行里。'
                 : '今天没有一个板块下跌 —— 普涨行情，主线就在左边这几行里。') + '</div>';
  /* 新浪那份是静态快照：盘中会明显滞后，涨跌家数看着「不符合逻辑」多半就是它。
   * 与其让人猜，不如在榜上直说数据是哪来的、为什么慢。 */
  const snapTip = (RV.src && RV.src.indexOf('新浪') >= 0)
    ? '<div class="rv-tip">这份板块榜来自<b>新浪静态快照</b>，几分钟才刷一次，'
      + '盘中的涨跌幅 / 涨跌家数会明显滞后。东财这会儿连不上（或被网络拦），'
      + '恢复后点右上角刷新就回到实时榜。</div>'
    : '';
  $('#rvUpList').innerHTML = snapTip + rvBoardRows(up) + upTip;
  $('#rvDnList').innerHTML = rvBoardRows(dn) + dnTip;
  $('#rvUpSub').textContent = '全部 ' + up.length + ' 个';
  $('#rvDnSub').textContent = '全部 ' + dn.length + ' 个';
}

/* ---------- 涨停个股 ---------- */
function rvZtFiltered(){
  let arr = RV.zt.slice();
  if(RV.filter === 'first') arr = arr.filter(s=>(s.boards || 1) === 1);
  else if(RV.filter === 'cont') arr = arr.filter(s=>(s.boards || 1) >= 2);
  else if(RV.filter === 'one') arr = arr.filter(s=>{
    const t = Number(s.fbt || 0);
    return t > 0 && t <= 93030;          /* 09:30:30 之前封上的，算一字 / 秒板 */
  });
  /* 先按连板高度，再按首封时间：板高的、封得早的排前面 */
  arr.sort((a, b)=>(b.boards || 1) - (a.boards || 1)
    || String(a.fbt || '999999').localeCompare(String(b.fbt || '999999')));
  return arr;
}

function rvRenderZt(){
  const arr = rvZtFiltered();
  const all = RV.zt.length;
  $('#rvZtSub').textContent = all ? (arr.length === all ? all + ' 只' : arr.length + ' / ' + all + ' 只') : '—';
  if(!arr.length){
    $('#rvZtList').innerHTML = '<div class="rv-empty"><b>' + (all ? '这个筛选下没有票' : '没拉到涨停池') + '</b>'
      + (all ? '换个筛选条件试试' : '非交易日、或者东财涨停池这会儿不通，点右上角刷新重试') + '</div>';
    return;
  }
  const head = '<div class="rv-shead zt"><span>#</span><span>名称</span><span>板</span>'
    + '<span style="text-align:right">涨幅</span><span style="text-align:right">首封</span>'
    + '<span style="text-align:right">封单</span></div>';
  $('#rvZtList').innerHTML = head + arr.map((s, i)=>{
    const b = s.boards || 1;
    const cls = b >= 5 ? 'lv5' : b === 4 ? 'lv4' : b === 3 ? 'lv3' : b === 2 ? 'lv2' : 'lv1';
    const t = Number(s.fbt || 0);
    const tg = (t > 0 && t <= 92500) ? '<span class="rv-tg">一字</span>'
      : (t > 0 && t <= 93030) ? '<span class="rv-tg">秒板</span>' : '';
    const ft = t > 0 ? (String(t).padStart(6, '0').slice(0, 2) + ':' + String(t).padStart(6, '0').slice(2, 4)) : '—';
    return '<div class="rv-srow zt" data-rvc="' + esc(s.code) + '"'
      + ' title="' + esc(s.name + (s.sector ? ' · ' + s.sector : '')) + ' · 点开看详情">'
      + '<span class="rk">' + (i + 1) + '</span>'
      + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code) + '</em>' + tg
      + (s.sector ? '<i class="rv-sec">' + esc(secFix(s.sector)) + '</i>' : '') + '</span>'
      + '<span class="n"><span class="rv-bdg ' + cls + '">' + (b >= 2 ? b + '板' : '首板') + '</span></span>'
      + '<span class="chg up">' + pct(s.chg) + '</span>'
      + '<span class="n dim">' + ft + '</span>'
      + '<span class="n dim">' + (s.fund ? rvYi(s.fund) : '—') + '</span>'
      + '</div>';
  }).join('');
}

/* ---------- 跌幅个股 ---------- */
function rvRenderLosers(){
  const arr = (RV.losers || []).filter(s=>s.chg < 0).slice(0, 30);
  $('#rvDnStkSub').textContent = arr.length ? 'Top ' + arr.length : '—';
  if(!arr.length){
    $('#rvDnStk').innerHTML = '<div class="rv-empty"><b>没拉到跌幅榜</b>可能是非交易日，或新浪这会儿被限流，点右上角刷新重试</div>';
    return;
  }
  const head = '<div class="rv-shead dn"><span>#</span><span>名称</span>'
    + '<span style="text-align:right">现价</span><span style="text-align:right">跌幅</span>'
    + '<span style="text-align:right">换手</span><span style="text-align:right">成交额</span></div>';
  $('#rvDnStk').innerHTML = head + arr.map((s, i)=>
    '<div class="rv-srow dn" data-rvc="' + esc(s.code) + '" title="' + esc(nameFix(s.code, s.name)) + ' · 点开看详情">'
    + '<span class="rk">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code) + '</em></span>'
    + '<span class="n">' + (s.price != null ? s.price.toFixed(2) : '—') + '</span>'
    + '<span class="chg down">' + pct(s.chg) + '</span>'
    + '<span class="n dim">' + (s.turnover != null ? s.turnover.toFixed(2) + '%' : '—') + '</span>'
    + '<span class="n dim">' + (s.amount != null ? s.amount.toFixed(1) + '亿' : '—') + '</span>'
    + '</div>').join('');
}

function rvStatus(){
  const live = $('#rvLive');
  if(live) live.className = 'rv-live' + (RV.busy ? ' busy' : (RV.err ? ' err' : (RV.at ? ' on' : '')));
  const st = $('#rvState');
  if(st) st.textContent = RV.busy ? '拉取中…'
    : (RV.at ? (RV.kind === 'concept' ? '概念板块' : '行业板块') + ' · 涨停 ' + RV.zt.length + ' 家' : '未加载');
  const meta = $('#rvMeta');
  if(meta) meta.textContent = RV.err ? RV.err
    : (RV.at ? '更新 ' + new Date(RV.at).toTimeString().slice(0, 8)
        + ' · ' + (RV.src || '板块') + ' 实时榜 · 板块 ' + RV.boards.length + ' 个'
        + (RV.stale
            ? (RV.src && RV.src.indexOf('新浪') >= 0
                ? ' · 新浪快照，盘中滞后'
                : ' · 同花顺限流，暂时显示上次拉到的数据')
            : '')
        + (PHASE_META[sessionPhase()].tick ? ' · 盘中自动刷新' : '')
        : '行业板块走同花顺、概念板块走东财、涨停池走东财，都不需要 Key');
}

function rvRender(){
  if(!$('#rvCards')) return;
  rvStatus();
  rvRenderCards();
  rvRenderBoards();
  rvRenderZt();
  rvRenderLosers();
  rvLbSync();
}

/* 自动刷新落到 RV.zt 之后，抽屉若正开着就连内容一起更新 ——
 * 不然卡片说「连板股 12 只」、抽屉里还停在 10 只。滚动位置留着，别把人弹回顶部。 */
function rvLbSync(){
  const d = $('#rvDrawer');
  const box = $('#rvDBody');
  if(!RV.lb || !d || d.hidden || !box) return;
  const top = box.scrollTop;
  rvLbPaint();
  box.scrollTop = top;
}

/* ---------- 拉数：四路并发，谁挂了都不影响其它三块 ---------- */
async function rvLoad(force){
  if(RV.busy) return;
  if(!force && RV.at && (Date.now() - RV.at) < 15000 && RV.boards.length){ rvRender(); return; }
  RV.busy = true; RV.err = ''; rvStatus();

  const today = ladToday();
  const [bd, zt, dt, mv] = await Promise.allSettled([
    AlphaData.boards(RV.kind),
    AlphaData.ztPool('zt', today),
    AlphaData.ztPool('dt', today),
    AlphaData.movers(1, 40)
  ]);

  const errs = [];

  if(bd.status === 'fulfilled'){
    RV.boards = (bd.value.rows || []).slice().sort((a, b)=>b.chg - a.chg);
    RV.src = bd.value.src || '';
    RV.stale = !!bd.value.stale;
  }else{
    RV.boards = [];
    RV.stale = false;
    errs.push('板块榜 ' + rvErrText(bd.reason));
  }

  RV.ztFallback = false;
  if(zt.status === 'fulfilled'){
    RV.zt = (zt.value.rows || []).slice();
  }else{
    RV.zt = [];
    errs.push('涨停池 ' + rvErrText(zt.reason));
  }

  if(dt.status === 'fulfilled'){
    RV.dt = (dt.value.rows || []).slice();
  }else{
    RV.dt = [];
  }

  if(mv.status === 'fulfilled') RV.losers = mv.value || [];
  else { RV.losers = []; errs.push('跌幅榜 ' + rvErrText(mv.reason)); }

  /* 东财涨停池不通时退一步：用涨幅榜里 ≥9.7% 的票顶上，至少有名单可看 */
  if(!RV.zt.length){
    try{
      const g = await AlphaData.movers(0, 40);
      const guess = g.filter(rvIsLimitUp).map(s=>({
        code:s.code, name:s.name, price:s.price, chg:s.chg, boards:1,
        sector:'', fbt:'', fund:0, zbc:0
      }));
      if(guess.length){ RV.zt = guess; RV.ztFallback = true; }
    }catch(e){ /* 兜底也失败就空着 */ }
  }

  RV.err = errs.length ? errs.join(' · ') : '';
  RV.at = Date.now();
  RV_TICK = RV.at;
  RV.busy = false;
  rvRender();
}

/* 盘中自动刷新：跟顶栏那个「交易中」的节奏走（开盘 30 秒、午休 3 分钟、收盘 10 分钟），
 * 休市 / 周末不刷（数据不会变），窗口在后台也不刷，别白耗同花顺的额度。 */
setInterval(()=>{
  if(document.hidden || RV.busy) return;
  const view = document.querySelector('.main-col > [data-view="review"]');
  if(!view || view.hidden) return;
  const meta = PHASE_META[sessionPhase()];
  if(!meta.tick) return;
  if(Date.now() - RV_TICK < Math.max(20000, meta.tick)) return;
  RV_TICK = Date.now();
  rvLoad(true);
}, 5000);

/* ---------- 连板梯队抽屉：卡片上「连板股 N 只」点开就是这 N 只 ----------
 * 数据直接取 RV.zt 的 boards（东财涨停池 lbc），不另发请求 ——
 * 卡片写几只、抽屉里就得是几只，两个来源一定会对不上。
 * 排序：连板数降序 → 封单额降序（同板数时封单厚的接力意愿更强）→ 代码。
 * 分档显示，一眼看出 5 板几只、4 板几只。 */
function rvLbList(){
  return (RV.zt || []).filter(s=>(s.boards || 1) >= 2)
    .slice()
    .sort((a, b)=>((b.boards || 1) - (a.boards || 1))
      || ((b.fund || 0) - (a.fund || 0))
      || String(a.code).localeCompare(String(b.code)));
}

function rvOpenLb(){
  const list = rvLbList();
  if(!list.length) return;
  RV.node = ''; RV.bstk = []; RV.bbusy = false; RV.berr = ''; RV.lb = true;

  const maxB = list[0].boards || 1;
  $('#rvMask').hidden = false;
  $('#rvDrawer').hidden = false;
  $('#rvDName').textContent = '连板梯队';
  $('#rvDSub').textContent = '连板股 ' + list.length + ' 只 · 最高 ' + maxB + ' 板'
    + ' · 按连板数排序，同板数看封单';
  const ce = $('#rvDChg');
  ce.textContent = maxB + ' 板';
  ce.className = 'rv-dchg up';
  /* AI 解读是按板块写「为什么涨」，连板名单没这个语境，先收起来 */
  $('#rvDAi').hidden = true;

  rvLbPaint();
}

/* 抽屉内容重画：首屏和「5 秒自动刷新后又封上两只」都走这里，
 * 保证统计格与名单永远同一份 RV.zt，不会一格说 10 只、下面列 11 只 */
function rvLbPaint(){
  const list = rvLbList();
  const maxB = list.length ? (list[0].boards || 1) : 0;
  const ge3 = list.filter(s=>(s.boards || 1) >= 3).length;
  const fundSum = list.reduce((a, s)=>a + (s.fund || 0), 0);
  const cells = [
    ['最高连板', maxB ? maxB + ' 板' : '—', maxB ? 'up' : ''],
    ['连板股', list.length + ' 只', ''],
    ['3 板以上', ge3 ? ge3 + ' 只' : '没有', ge3 ? 'up' : ''],
    ['封单合计', fundSum ? rvYi(fundSum) : '—', '']
  ];
  $('#rvDStats').innerHTML = cells.map(x=>'<div class="rv-dstat"><div class="k">' + x[0] + '</div>'
    + '<div class="v ' + x[2] + '">' + x[1] + '</div></div>').join('');
  rvLbBody();
}

function rvLbBody(){
  const box = $('#rvDBody');
  const list = rvLbList();
  const yzN = list.filter(s=>{ const t = Number(s.fbt || 0); return t > 0 && t <= 93030; }).length;
  if(!list.length){
    box.innerHTML = '<div class="rv-empty"><b>这会儿没有连板股</b>涨停池里没有 2 板以上的票，可能还在陆续封板，点右上角刷新再看看</div>';
    return;
  }
  const head = '<div class="rv-shead zt"><span>#</span><span>名称</span><span>板</span>'
    + '<span style="text-align:right">涨幅</span><span style="text-align:right">首封</span>'
    + '<span style="text-align:right">封单</span></div>';
  let html = head, lastB = 0, idx = 0;
  list.forEach(s=>{
    const b = s.boards || 1;
    if(b !== lastB){
      const cnt = list.filter(x=>(x.boards || 1) === b).length;
      html += '<div class="rv-lbh"><b>' + b + ' 板</b><i>' + cnt + ' 只</i></div>';
      lastB = b;
    }
    idx++;
    const cls = b >= 5 ? 'lv5' : b === 4 ? 'lv4' : b === 3 ? 'lv3' : b === 2 ? 'lv2' : 'lv1';
    const t = Number(s.fbt || 0);
    const tg = (t > 0 && t <= 92500) ? '<span class="rv-tg">一字</span>'
      : (t > 0 && t <= 93030) ? '<span class="rv-tg">秒板</span>' : '';
    const ft = t > 0 ? (String(t).padStart(6, '0').slice(0, 2) + ':' + String(t).padStart(6, '0').slice(2, 4)) : '—';
    /* 「N 天 M 板」只在 days 真比板数多时才写，否则等于重复一遍板数 */
    const span = (s.days && s.days > b) ? s.days + ' 天 ' + b + ' 板' : '';
    const tip = [s.name, s.sector ? secFix(s.sector) : '', b + ' 板',
      span, '首封 ' + ft, '封单 ' + (s.fund ? rvYi(s.fund) : '—'),
      '成交 ' + (s.amount ? rvYi(s.amount) : '—'),
      s.turnover != null ? '换手 ' + s.turnover.toFixed(2) + '%' : '',
      s.zbc ? '炸板 ' + s.zbc + ' 次' : '没炸板', '点开看详情'].filter(Boolean).join(' · ');
    html += '<div class="rv-srow zt" data-rvc="' + esc(s.code) + '" title="' + esc(tip) + '">'
      + '<span class="rk">' + idx + '</span>'
      + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code) + '</em>' + tg
      + (s.sector ? '<i class="rv-sec">' + esc(secFix(s.sector)) + '</i>' : '') + '</span>'
      + '<span class="n"><span class="rv-bdg ' + cls + '">' + (b >= 2 ? b + '板' : '首板') + '</span></span>'
      + '<span class="chg up">' + pct(s.chg) + '</span>'
      + '<span class="n dim">' + ft + '</span>'
      + '<span class="n dim">' + (s.fund ? rvYi(s.fund) : '—') + '</span>'
      + '</div>';
  });
  html += '<div class="rv-tip">' + (yzN ? '其中 ' + yzN + ' 只是开盘半小时内封上的（一字 / 秒板），接力意愿最强。' : '')
    + '「板」= 东财涨停池的连板数，只认封住的板，炸板不算。点任意一行看这只票的详情。</div>';
  box.innerHTML = html;
}

/* ---------- 板块抽屉：这个板块里的个股排行 ---------- */
function rvOpenBoard(node, name){
  const b = RV.boards.find(o=>o.node === node) || {};
  RV.node = node;
  RV.lb = false;
  RV.name = name || b.name || '板块';
  RV.chg = (b.chg != null) ? b.chg : null;
  RV.bstk = []; RV.bbusy = true; RV.berr = '';

  $('#rvMask').hidden = false;
  $('#rvDrawer').hidden = false;
  $('#rvDAi').hidden = false;
  $('#rvDName').textContent = RV.name;
  $('#rvDSub').textContent = (RV.kind === 'concept' ? '概念板块' : '行业板块')
    + (b.n ? ' · ' + b.n + ' 只成分股' : '') + ' · 按涨跌幅排序';
  const ce = $('#rvDChg');
  ce.textContent = pct(RV.chg);
  ce.className = 'rv-dchg ' + clsOf(RV.chg);
  rvDrawerStats(b);
  $('#rvDBody').innerHTML = '<div class="rv-empty">正在拉成分股…</div>';

  AlphaData.boardStocks(node, 100).then(rows=>{
    if(RV.node !== node) return;
    RV.bbusy = false;
    RV.bstk = rows || [];
    rvDrawerStats(b);
    rvDrawerBody();
  }).catch(e=>{
    if(RV.node !== node) return;
    RV.bbusy = false;
    RV.berr = rvErrText(e);
    rvDrawerBody();
  });
}

function rvCloseBoard(){
  const d = $('#rvDrawer');
  if(d) d.hidden = true;
  const m = $('#rvMask');
  if(m) m.hidden = true;
  const ai = $('#rvDAi');
  if(ai) ai.hidden = false;
  RV.node = ''; RV.bstk = []; RV.berr = ''; RV.lb = false;
}

function rvDrawerStats(b){
  const rows = RV.bstk || [];
  const up = rows.filter(s=>s.chg > 0).length;
  const dn = rows.filter(s=>s.chg < 0).length;
  const ztN = rows.filter(rvIsLimitUp).length;
  const lead = rows[0];
  const cells = [
    ['领涨股', lead
      ? esc(lead.name) + '<small class="' + clsOf(lead.chg) + '">' + pct(lead.chg) + '</small>'
      : esc((b.lead && b.lead.name) || '—'), lead ? 'up' : ''],
    ['涨 / 跌', RV.bbusy ? '…' : ('<span class="up">' + up + '</span>'
      + '<span style="color:var(--txt-3);margin:0 3px">/</span><span class="down">' + dn + '</span>'), ''],
    ['涨停', RV.bbusy ? '…' : (ztN ? ztN + ' 只' : '0 只'), ztN ? 'up' : ''],
    ['成交额', b.amount ? rvYi(b.amount) : '—', '']
  ];
  $('#rvDStats').innerHTML = cells.map(x=>'<div class="rv-dstat"><div class="k">' + x[0] + '</div>'
    + '<div class="v ' + x[2] + '">' + x[1] + '</div></div>').join('');
}

function rvDrawerBody(){
  const box = $('#rvDBody');
  if(RV.berr){
    box.innerHTML = '<div class="rv-empty"><b>拉不到成分股</b>' + esc(RV.berr) + '</div>';
    return;
  }
  const rows = RV.bstk || [];
  if(!rows.length){
    box.innerHTML = '<div class="rv-empty"><b>这个板块没有返回成分股</b>换一个板块看看，或点右上角刷新</div>';
    return;
  }
  const head = '<div class="rv-shead dn"><span>#</span><span>名称</span>'
    + '<span style="text-align:right">现价</span><span style="text-align:right">涨跌幅</span>'
    + '<span style="text-align:right">换手</span><span style="text-align:right">成交额</span></div>';
  box.innerHTML = head + rows.map((s, i)=>
    '<div class="rv-srow dn" data-rvc="' + esc(s.code) + '" title="' + esc(nameFix(s.code, s.name)) + ' · 点开看详情">'
    + '<span class="rk">' + (i + 1) + '</span>'
    + '<span class="nm"><b>' + esc(nameFix(s.code, s.name)) + '</b><em>' + esc(s.code) + '</em>'
    + (rvIsLimitUp(s) ? '<span class="rv-tg">涨停</span>' : '') + '</span>'
    + '<span class="n">' + (s.price != null ? s.price.toFixed(2) : '—') + '</span>'
    + '<span class="chg ' + clsOf(s.chg) + '">' + pct(s.chg) + '</span>'
    + '<span class="n dim">' + (s.turnover != null ? s.turnover.toFixed(2) + '%' : '—') + '</span>'
    + '<span class="n dim">' + (s.amount != null ? s.amount.toFixed(1) + '亿' : '—') + '</span>'
    + '</div>').join('')
    + (rows.length >= 100 ? '<div class="rv-empty" style="padding:10px 0 0">只取涨幅前 100 只</div>' : '');
}

/* ---------- 事件 ---------- */
$('#rvKind').addEventListener('click', e=>{
  const b = e.target.closest('[data-rvk]');
  if(!b || b.dataset.rvk === RV.kind) return;
  RV.kind = b.dataset.rvk;
  rvSaveKind();
  document.querySelectorAll('#rvKind button').forEach(x=>
    x.classList.toggle('on', x.dataset.rvk === RV.kind));
  RV.at = 0;
  rvLoad(true);
});
$('#rvReload').addEventListener('click', ()=>rvLoad(true));

/* 板块筛选：只过滤已拉下来的板块，不重新请求 */
$('#rvFind').addEventListener('input', e=>{
  RV.find = e.target.value;
  rvRenderBoards();
});
$('#rvFind').addEventListener('keydown', e=>{
  if(e.key === 'Escape'){ e.target.value = ''; RV.find = ''; rvRenderBoards(); e.target.blur(); }
});

$('#rvZtChips').addEventListener('click', e=>{
  const b = e.target.closest('[data-rvf]');
  if(!b) return;
  RV.filter = b.dataset.rvf;
  document.querySelectorAll('#rvZtChips button').forEach(x=>
    x.classList.toggle('on', x.dataset.rvf === RV.filter));
  rvRenderZt();
});

function rvBindBoardList(id){
  const el = $(id);
  if(!el) return;
  el.addEventListener('click', e=>{
    const b = e.target.closest('[data-rvn]');
    if(!b) return;
    rvOpenBoard(b.dataset.rvn, b.dataset.rvname);
  });
}
rvBindBoardList('#rvUpList');
rvBindBoardList('#rvDnList');

/* 概览卡里只有「最高连板」可点：点开就是那张卡里说的那 N 只，不是另一份名单 */
(function bindLbCard(){
  const box = $('#rvCards');
  if(!box) return;
  box.addEventListener('click', e=>{
    if(e.target.closest('[data-rvl]')) rvOpenLb();
  });
  box.addEventListener('keydown', e=>{
    if(e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    if(!e.target.closest('[data-rvl]')) return;
    e.preventDefault();
    rvOpenLb();
  });
})();

function rvBindStockList(id){
  const el = $(id);
  if(!el) return;
  el.addEventListener('click', e=>{
    const b = e.target.closest('[data-rvc]');
    if(!b) return;
    pickStock(b.dataset.rvc);
  });
}
rvBindStockList('#rvZtList');
rvBindStockList('#rvDnStk');
rvBindStockList('#rvDBody');

/* ================= 板块 AI 解读：涨是为什么涨 ================= */
const RVA = { open:false, busy:false, mode:'top3', name:'', data:[], news:[], text:'', err:'', abort:null };

const RVA_SYS = [
  '你是 A 股短线复盘分析师，服务对象是普通散户。',
  '铁律：',
  '1. 只能基于我给的【盘面事实】和【消息面】说话；两边都没有的数字、个股、机构名，一律不许出现。',
  '2. 【消息面】是我刚抓下来的真实标题（东方财富新闻搜索 + 新浪 7x24 快讯），**可能不完整、也可能跟这个板块只是沾边**。',
  '   你只能引用标题里**字面出现过**的政策、部门、事件、数字；引用时带上时间和媒体名，例如「21:59 国际金融报」。',
  '   标题没写的东西，不许补充、不许联想、不许写成"某部门出台政策"这种通稿口吻。',
  '3. 如果某个板块一条相关消息都没抓到，直接写「没抓到这个板块的直接消息，以下为盘面推演」，不要硬凑。',
  '4. 不推荐股票，不给目标价，不预测指数点位，不喊买卖。',
  '5. 讲因果要具体到「谁带头、谁跟风、哪类资金在买、封板结构怎样」，不要写「受益于行业景气度提升」这种空话。',
  '6. 用大白话，短句。每个板块 200~280 字。'
].join('\n');

function rvaNum(v, d){
  const n = Number(v);
  return isFinite(n) ? n : (d === undefined ? 0 : d);
}

/* 把板块 + 它的成分股，压成给模型看的事实对象 */
function rvaFacts(board, stocks){
  const zmap = {};
  RV.zt.forEach(s=>{ zmap[s.code] = s; });
  const hits = stocks.filter(rvIsLimitUp);
  const ztRows = hits.map(s=>{
    const z = zmap[s.code];
    return {
      name: s.name,
      chg: +rvaNum(s.chg).toFixed(2),
      boards: z ? (z.boards || 1) : 1,
      fbt: (z && z.fbt) ? String(z.fbt).padStart(6, '0') : '',
      inPool: !!z
    };
  }).sort((a, b)=>b.boards - a.boards);
  const maxBoard = ztRows.reduce((a, s)=>Math.max(a, s.boards), 0);
  return {
    name: board.name,
    chg: +rvaNum(board.chg).toFixed(2),
    n: board.n,
    amountYi: +(rvaNum(board.amount) / 1e8).toFixed(1),
    limitUp: ztRows.length,
    maxBoard,
    zt: ztRows.slice(0, 10),
    top: stocks.slice(0, 8).map(s=>({ name:s.name, chg:+rvaNum(s.chg).toFixed(2),
      turnover: s.turnover != null ? +s.turnover.toFixed(1) : null })),
    weak: stocks.slice(-3).filter(s=>s.chg < 0).map(s=>({ name:s.name, chg:+rvaNum(s.chg).toFixed(2) })),
    lead: (board.lead && board.lead.name) || (stocks[0] && stocks[0].name) || ''
  };
}

function rvaPrompt(){
  const L = [];
  L.push('【盘面事实】日期 ' + (RV.at ? new Date(RV.at).toLocaleDateString('zh-CN') : ladToday())
    + '，分类：' + (RV.kind === 'concept' ? '概念板块' : '行业板块')
    + '，全市场涨停 ' + RV.zt.length + ' 家、跌停 ' + RV.dt.length + ' 家。');
  L.push('下面每个板块的成分股都按当日涨幅从高到低取前 100 只（涨停的票一定在里面，所以涨停家数是准的）。');
  L.push('');
  RVA.data.forEach((f, i)=>{
    L.push('◆ 板块' + (i + 1) + '：' + f.name + '　涨幅 ' + f.chg + '%　成交额 ' + f.amountYi + ' 亿　成分股 ' + f.n + ' 只');
    L.push('　涨停 ' + f.limitUp + ' 只' + (f.maxBoard > 1 ? '，最高 ' + f.maxBoard + ' 板' : '，全是首板'));
    if(f.zt.length){
      L.push('　涨停名单（名称 涨幅 连板 首封时间）：' + f.zt.map(z=>
        z.name + ' ' + z.chg + '%' + (z.boards > 1 ? ' ' + z.boards + '板' : ' 首板')
        + (z.fbt ? ' ' + z.fbt.slice(0, 2) + ':' + z.fbt.slice(2, 4) : '')).join('；'));
    }else{
      L.push('　涨停名单：无（这个板块没有涨停股，是普涨型上涨）');
    }
    L.push('　涨幅前 8：' + f.top.map(s=>s.name + ' ' + s.chg + '%'
      + (s.turnover != null ? '（换手' + s.turnover + '%）' : '')).join('；'));
    if(f.weak.length) L.push('　板块内下跌：' + f.weak.map(s=>s.name + ' ' + s.chg + '%').join('；'));
    const nw = (RVA.news && RVA.news.byBoard && RVA.news.byBoard[i]) || [];
    if(nw.length){
      L.push('　消息面（近 7 天，已按相关度筛过；带日期的旧闻是背景铺垫，今天的才是当日催化，引用必须带日期与媒体）：');
      nw.forEach(x=>L.push('　　· [' + (x.dd === 0 ? '今天 ' : '') + String(x.date || '').slice(5, 16) + ' '
        + (x.src || '媒体') + '] ' + x.title));
    }else{
      L.push('　消息面：近 7 天没抓到与这个板块直接相关的新闻标题');
    }
    L.push('');
  });
  const fl = (RVA.news && RVA.news.flash) || [];
  if(fl.length){
    L.push('【盘中快讯（提到上面板块关键词的那些）】');
    fl.forEach(x=>L.push('· [' + x.time + '] ' + x.text));
    L.push('');
  }
  L.push('【要你做什么】');
  L.push('按下面格式回答，板块顺序与上面一致，不要写别的开场白：');
  L.push('## 板块名 涨幅');
  L.push('**一句话**：这个板块今天为什么涨（20 字内）。');
  L.push('**上涨链条**（2~3 条，每条单独一行、用「- 」开头，必须出现涨停名单里的具体个股名与板数）：');
  L.push('**为什么是今天**：从近一周的消息面里找出铺垫（哪一天、哪条消息把预期点着的）；没有铺垫就写「消息面没有铺垫，属于纯资金行为」。');
  L.push('**封板质量**：连板高度、首封时间早晚说明什么，是真接力还是一波流。');
  L.push('**消息面**：优先用今天的标题当「当日催化」；今天没有，就从近一周标题里挑最相关的当「背景/预期」，写明是哪一天。格式「日期 + 媒体 + 它说了什么」；一条都没有就写「近一周没抓到这个板块的直接消息，以下为盘面推演」。');
  L.push('**明天盯什么**（两行，都用「- 」开头：一行看什么信号，一行最大的风险）。');
  L.push('');
  L.push('最后加一段：');
  L.push('## 三个板块之间');
  L.push('谁是真主线、谁只是跟风补涨，资金是在同一条线上扩散还是各打各的（80 字内）。');
  return L.join('\n');
}

/* 流式读 /api/ai，边收边渲染 */
async function rvaStream(prompt, onDelta){
  const mode = SET.ai.mode || 'chat';
  const payload = (mode === 'responses')
    ? { model: SET.ai.model, instructions: RVA_SYS, input: prompt, stream: true,
        max_output_tokens: Math.min(4000, Number(SET.ai.maxTokens) || 2000) }
    : { model: SET.ai.model, stream: true, temperature: 0.35,
        messages: [{ role:'system', content: RVA_SYS }, { role:'user', content: prompt }] };
  const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + aiKeyOf() };
  if(SET.ai.ua && SET.ai.uaText) headers['X-Client-UA'] = SET.ai.uaText;

  RVA.abort = new AbortController();
  const res = await fetch(aiRoot() + '/api/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: aiEndpoint(SET.ai.base, mode), headers, body: payload, stream: true }),
    signal: RVA.abort.signal
  });
  if(!res.body) throw new Error('没有响应体');

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', acc = '', gotAny = false;
  while(true){
    const { done, value } = await reader.read();
    if(done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while((cut = buf.indexOf('\n\n')) >= 0){
      const block = buf.slice(0, cut);
      buf = buf.slice(cut + 2);
      const line = block.split('\n').find(l=>l.trim().startsWith('data:'));
      if(!line) continue;
      const data = line.slice(line.indexOf('data:') + 5).trim();
      if(!data || data === '[DONE]') continue;
      let j;
      try{ j = JSON.parse(data); }catch(e){ continue; }
      if(j.error) throw new Error(typeof j.error === 'string' ? j.error : (j.error.message || 'AI 返回错误'));
      const d = (j.choices && j.choices[0] && ((j.choices[0].delta || {}).content || (j.choices[0].message || {}).content))
             || (typeof j.delta === 'string' ? j.delta : '')
             || (typeof j.output_text === 'string' ? j.output_text : '');
      if(d){ acc += d; gotAny = true; onDelta(acc); }
    }
  }
  if(!gotAny){
    const tail = (buf || '').trim();
    const i = tail.indexOf('{');
    if(i >= 0){
      try{
        const j = JSON.parse(tail.slice(i));
        const txt = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content)
                 || j.output_text || '';
        if(txt){ acc = txt; onDelta(acc); }
        else if(j.error) throw new Error(j.error.message || j.error);
      }catch(e){ if(e && e.message) throw e; }
    }
  }
  return acc;
}

function rvaNewsUrl(name){
  /* 东方财富的新闻搜索：直接给真实新闻列表，比让模型猜靠谱 */
  return 'https://so.eastmoney.com/news/s?keyword=' + encodeURIComponent(name || '');
}

/* 板块名 → 搜索关键词候选。中文板块名常是 4 个字，去掉后缀再取前两字，命中率高不少 */
function rvaDaysAgo(n){
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function rvaKwCands(name){
  const n = String(name || '').trim();
  const out = [n];
  const a = n.replace(/(概念|行业|板块|指数|设备|制造|服务|业)$/, '');
  if(a && a !== n && a.length >= 2) out.push(a);
  if(n.length >= 3 && out.indexOf(n.slice(0, 2)) < 0) out.push(n.slice(0, 2));
  return out.filter(x=>x && x.length >= 2);
}

/* 抓消息：每个板块搜一次新闻 + 拉一遍全市场快讯，按关键词筛掉不相关的 */
/* 相关度打分：把「板块级 + 政策级」的标题顶上来，把「单只个股公告」压下去。
 * 这些词表不是玄学，是复盘时真正有用的那几类：谁在买、为什么买、上面有没有动作。 */
const RVA_W_SECTOR = ['板块','行业','概念','全线','集体','普涨','爆发','拉升','涨停','大涨','走强','反弹',
  '资金','主力','净流入','抢筹','加仓','成交额','热度','龙头','轮动','补涨'];
const RVA_W_POLICY = ['政策','利好','规划','意见','通知','方案','措施','部署','试点','批复','补贴','减税',
  '降准','降息','专项债','发改委','工信部','财政部','国务院','央行','证监会','交易所','部委','发布会'];
const RVA_W_NOISE  = ['回购','权益分派','减持','增持','中标','签订','合同','董事会','股东大会','业绩预告',
  '业绩快报','分红','质押','诉讼','辞职','聘任','股权激励','限售','解禁','公告','澄清','决议','纪要','调研'];

function rvaScoreNews(x, cands, daysAgo){
  const t = String(x.title || '');
  let sc = 0;
  if(cands[0] && t.indexOf(cands[0]) >= 0) sc += 4;                 /* 板块全名直接命中 */
  if(cands.some(c=>t.indexOf(c) >= 0)) sc += 2;                      /* 核心词命中 */
  if(RVA_W_SECTOR.some(w=>t.indexOf(w) >= 0)) sc += 3;
  if(RVA_W_POLICY.some(w=>t.indexOf(w) >= 0)) sc += 4;
  if(RVA_W_NOISE.some(w=>t.indexOf(w) >= 0)) sc -= 3;                /* 个股杂事 */
  if(daysAgo === 0) sc += 3;                                         /* 今天的才是当日催化 */
  else if(daysAgo === 1) sc += 1;
  return sc;
}

function rvaDayDiff(d){
  const a = String(d || '').slice(0, 10);
  if(!a) return 99;
  const t0 = new Date(a + 'T00:00:00').getTime();
  const now = new Date(todayStr() + 'T00:00:00').getTime();
  return Math.round((now - t0) / 86400000);
}

/* 抓一个板块的新闻：先取第一页 60 条，如果还没覆盖到 3 天前，再翻一页。
 * 热板块（传媒那种）一天就几十条，一页只够两天，不翻页就"一周"变"两天"。 */
async function rvaNewsPages(kw){
  const p1 = await AlphaData.news(kw, 60, 1).catch(()=>[]);
  if(!p1.length) return [];
  const oldest = rvaDayDiff(p1[p1.length - 1].date);
  if(oldest >= 3) return p1;
  const p2 = await AlphaData.news(kw, 60, 2).catch(()=>[]);
  const seen = {};
  return p1.concat(p2).filter(x=>{
    const k = x.title || x.url;
    if(seen[k]) return false;
    seen[k] = 1;
    return true;
  });
}

async function rvaFetchNews(list){
  const today = todayStr();
  /* 搜索用最短的那个词（传媒娱乐→传媒），太长的组合词搜不出东西；命中判定用全部候选 */
  const newsTasks = list.map(o=>{
    const c = rvaKwCands(o.name);
    return rvaNewsPages(c[c.length - 1]);
  });
  const flashTask = (AlphaData.flash ? AlphaData.flash().catch(()=>[]) : Promise.resolve([]));
  const [sets, flash] = await Promise.all([Promise.all(newsTasks), flashTask]);

  const byBoard = list.map((o, i)=>{
    const cands = rvaKwCands(o.name);
    const seen = {};
    const scored = (sets[i] || [])
      .map(x=>({ x, dd: rvaDayDiff(x.date) }))
      .filter(o2=>{
        const x = o2.x;
        if(o2.dd > 7) return false;                                   /* 近 7 天 */
        if(!cands.some(c=>(x.title || '').indexOf(c) >= 0)) return false;   /* 标题必须提到 */
        if(seen[x.title]) return false;
        seen[x.title] = 1;
        return true;
      })
      .map(o2=>Object.assign({}, o2.x, { score: rvaScoreNews(o2.x, cands, o2.dd), dd: o2.dd }))
      .sort((a, b)=>b.score - a.score || String(b.date || '').localeCompare(String(a.date || '')));

    /* 今天的取 3 条（当日催化）+ 一周内的老消息取 3 条（背景铺垫）。
     * 只按分数取前 6，会全变成今天的刷屏稿，就看不出「这波是怎么起来的」。 */
    const todayArr = scored.filter(x=>x.dd === 0);
    const oldArr = scored.filter(x=>x.dd > 0);
    let picked = todayArr.slice(0, 3).concat(oldArr.slice(0, 3));
    if(picked.length < 4){                     /* 一边太少就用另一边补满 */
      const rest = scored.filter(x=>picked.indexOf(x) < 0);
      picked = picked.concat(rest.slice(0, 6 - picked.length));
    }
    return picked.sort((a, b)=>String(b.date || '').localeCompare(String(a.date || '')));
  });

  const allCands = list.reduce((a, o)=>a.concat(rvaKwCands(o.name)), []);
  const fl = (flash || [])
    .filter(x=>x.day === today)
    .filter(x=>allCands.some(c=>x.text.indexOf(c) >= 0))
    .slice(0, 5);

  return { byBoard, flash: fl };
}

function rvaRenderNews(list){
  const box = $('#rvaiNewsBox'), body = $('#rvaiNewsList');
  if(!box || !body) return;
  const nw = RVA.news;
  RVA.newsList = list;
  const total = nw ? (nw.byBoard.reduce((a, x)=>a + (x ? x.length : 0), 0) + (nw.flash || []).length) : 0;
  if(!nw || !total){ box.hidden = true; return; }
  box.hidden = false;
  const tg = $('#rvaiNwTg');
  if(tg){ tg.hidden = total <= 3; tg.textContent = RVA.newsOpen ? '收起' : ('展开全部 ' + total + ' 条'); }
  /* 折叠态只渲染前 3 条，不用 max-height 硬裁——裁出来的半行比没有还难看 */
  const limit = RVA.newsOpen ? 999 : 3;
  let used = 0, html = '';
  list.forEach((o, i)=>{
    const arr = (nw.byBoard[i] || []);
    if(!arr.length || used >= limit) return;
    const take = arr.slice(0, Math.max(0, limit - used));
    if(!take.length) return;
    html += '<div class="rvai-nw-g">' + esc(o.name) + ' · ' + arr.length + ' 条</div>';
    html += take.map(x=>'<a class="rvai-nw-i" href="' + esc(x.url || '#') + '" target="_blank" rel="noopener"'
      + ' title="' + esc(x.title) + '">'
      + '<span class="t">' + esc(String(x.date || '').slice(5, 16)) + '</span>'
      + '<span class="s">' + esc(x.src || '新闻') + '</span>'
      + '<span class="h">' + esc(x.title) + '</span></a>').join('');
    used += take.length;
  });
  if((nw.flash || []).length && used < limit){
    const take = nw.flash.slice(0, limit - used);
    html += '<div class="rvai-nw-g">盘中快讯（提到上面板块）· ' + nw.flash.length + ' 条</div>';
    html += take.map(x=>'<div class="rvai-nw-i"><span class="t">' + esc(x.time) + '</span>'
      + '<span class="s">新浪7x24</span><span class="h" title="' + esc(x.text) + '">' + esc(x.text) + '</span></div>').join('');
  }
  body.innerHTML = html || '<div class="rvai-nw-none">没抓到直接相关的消息 —— AI 会按盘面推演来答。</div>';
}

function rvaRenderFacts(){
  const box = $('#rvaiFacts');
  if(!box) return;
  box.className = 'rvai-facts' + (RVA.data.length === 1 ? ' one' : '');
  box.innerHTML = RVA.data.map(f=>
    '<div class="rvai-fact">'
    + '<div class="rvai-fact-h"><b>' + esc(f.name) + '</b><span class="' + clsOf(f.chg) + '">' + pct(f.chg) + '</span></div>'
    + '<div class="rvai-fact-g"><span>涨停 <b class="' + (f.limitUp ? 'up' : '') + '">' + f.limitUp + '</b> 只</span>'
    + '<span>' + (f.maxBoard > 1 ? '最高 <b>' + f.maxBoard + ' 板</b>' : '全是首板') + '</span>'
    + '<span>' + f.n + ' 只 · ' + f.amountYi + ' 亿</span></div>'
    + '<div class="rvai-fact-l">领涨 ' + esc(f.lead || '—') + '</div>'
    + '<button class="rvai-news" data-rva-news="' + esc(f.name) + '" title="去东方财富搜这个板块的最新消息">搜消息</button>'
    + '</div>').join('');
}

function rvaRenderBody(){
  const body = $('#rvaiBody');
  if(!body) return;
  if(RVA.err){
    body.innerHTML = '<div class="rvai-err">' + esc(RVA.err) + '</div>'
      + '<div class="rvai-tip" style="margin-top:10px">检查「设置 → AI 设置」里的接口地址、模型名和 Key；'
      + '上面的事实卡不受影响，那部分是本地数据算的。</div>';
    return;
  }
  if(!RVA.text){
    body.innerHTML = '<span class="ad-think">正在读板块数据，组织逻辑…</span>';
    return;
  }
  /* 模型经常把「封板质量」「消息面」这类小标题紧跟在上一句结尾，一句到底没法读。
   * 两步处理：加粗版优先，其次是「句末标点 + 裸标题」；只认我们自己规定的那几个词，不误伤正文。 */
  const RV_LAB = '(一句话|上涨链条|为什么是今天|封板质量|消息面|明天盯什么)';
  let txt = String(RVA.text);
  txt = txt.replace(new RegExp('([^\\n])\\s*\\*\\*' + RV_LAB + '\\*\\*\\s*[：:]?', 'g'), '$1\n**$2**');
  txt = txt.replace(new RegExp('([。！？；])\\s*(\\*\\*)?' + RV_LAB + '(\\*\\*)?(?=[：:\\s])', 'g'), '$1\n$2$3$4');
  body.innerHTML = aiFmt(txt, false) + (RVA.busy ? '<span class="ad-typing"></span>' : '');
}

async function rvaRun(){
  if(RVA.busy) return;
  if(!RVA.data.length) return;
  if(!aiConfigured()){
    RVA.err = '还没配置 AI：设置 → AI 设置，填接口地址、模型名和 Key。';
    RVA.text = '';
    rvaRenderBody();
    toast('先去「设置 → AI 设置」填模型和 Key');
    return;
  }
  RVA.busy = true;
  RVA.err = '';
  RVA.text = '';
  rvaRenderBody();
  const tip = $('#rvaiTip');
  if(tip) tip.textContent = '生成中…';
  try{
    const t0 = Date.now();
    await rvaStream(rvaPrompt(), t=>{ RVA.text = t; rvaRenderBody(); });
    if(tip) tip.textContent = '耗时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's · 仅供复盘参考';
  }catch(e){
    if(e && e.name === 'AbortError'){ if(tip) tip.textContent = '已取消'; }
    else{
      RVA.err = 'AI 出错了：' + (e.message || e);
      if(tip) tip.textContent = '';
    }
  }finally{
    RVA.busy = false;
    rvaRenderBody();
  }
}

/* 打开：先拉成分股算事实，事实摆好再问模型 */
async function rvaOpen(mode, board){
  if(!$('#rvai')) return;
  RVA.mode = mode;
  RVA.data = [];
  RVA.text = '';
  RVA.err = '';
  RVA.name = board ? board.name : '';
  $('#rvai').hidden = false;
  $('#rvaiMask').hidden = false;
  $('#rvaiTitle').textContent = mode === 'one' ? ('「' + RVA.name + '」为什么涨 · AI 解读') : '今日领涨前三 · 为什么涨';
  $('#rvaiSub').textContent = (RV.kind === 'concept' ? '概念板块' : '行业板块') + ' · 盘面推演';
  $('#rvaiFacts').innerHTML = '';
  RVA.news = { byBoard: [], flash: [] };
  const nwb = $('#rvaiNewsBox');
  if(nwb) nwb.hidden = true;
  const body0 = $('#rvaiBody');
  if(body0) body0.scrollTop = 0;
  $('#rvaiBody').innerHTML = '<span class="ad-think">正在拉这几个板块的成分股…</span>';
  const tip = $('#rvaiTip');
  if(tip) tip.textContent = '';

  const list = mode === 'one' ? [board]
    : RV.boards.filter(o=>o.chg > 0).slice(0, 3);
  if(!list.length){
    RVA.err = '今天没有上涨的板块，没什么可解读的。';
    rvaRenderBody();
    return;
  }
  const rows = await Promise.all(list.map(o=>
    AlphaData.boardStocks(o.node, 100).then(s=>({ o, s })).catch(()=>({ o, s:[] }))
  ));
  RVA.data = rows.map(r=>rvaFacts(r.o, r.s));
  rvaRenderFacts();

  /* 消息面：抓不到也不影响，AI 会明确说「没抓到」 */
  $('#rvaiBody').innerHTML = '<span class="ad-think">正在抓新闻和快讯…</span>';
  RVA.news = await rvaFetchNews(list);
  rvaRenderNews(list);
  rvaRun();
}

function rvaClose(){
  const box = $('#rvai');
  if(box) box.hidden = true;
  const m = $('#rvaiMask');
  if(m) m.hidden = true;
  if(RVA.abort){ try{ RVA.abort.abort(); }catch(e){} RVA.abort = null; }
  RVA.busy = false;
  RVA.open = false;
}

$('#rvAiTop').addEventListener('click', ()=>rvaOpen('top3'));
$('#rvDAi').addEventListener('click', ()=>{
  const b = RV.boards.find(o=>o.node === RV.node);
  if(b) rvaOpen('one', b);
});
$('#rvaiClose').addEventListener('click', rvaClose);
$('#rvaiClose2').addEventListener('click', rvaClose);
$('#rvaiMask').addEventListener('click', rvaClose);
$('#rvaiRedo').addEventListener('click', ()=>{ if(!RVA.busy) rvaRun(); });
$('#rvaiNwTg').addEventListener('click', ()=>{
  if(!RVA.news) return;
  RVA.newsOpen = !RVA.newsOpen;
  rvaRenderNews(RVA.newsList || []);
});
$('#rvaiFacts').addEventListener('click', e=>{
  const b = e.target.closest('[data-rva-news]');
  if(!b) return;
  const url = rvaNewsUrl(b.dataset.rvaNews);
  try{ window.open(url, '_blank', 'noopener'); }
  catch(err){ toast('打不开浏览器，手动搜：' + b.dataset.rvaNews); }
});

$('#rvDClose').addEventListener('click', rvCloseBoard);
$('#rvMask').addEventListener('click', rvCloseBoard);
document.addEventListener('keydown', e=>{
  if(e.key === 'Escape' && $('#rvDrawer') && !$('#rvDrawer').hidden) rvCloseBoard();
  if(e.key === 'Escape' && $('#bdDrawer') && !$('#bdDrawer').hidden) bdCloseBoard();
});

/* rvBoot() 放在 main() 里调：那时本机 store.json 的设置已经捞回来了 */

/* ================= 数据源：四家接入方（新浪 + 三家要 Key 的） ================= */
const PROVIDERS = [
  { id:'tickflow', name:'TickFlow', tag:'Free', cls:'free',
    base:'https://api.tickflow.org', freeBase:'https://free-api.tickflow.org',
    proto:'HTTP REST', auth:'x-api-key（Free 档免 Key）',
    billing:'有 Key 就能取实时快照（/v1/quotes，一次最多 5 只）；不填 Key 只能拿标的静态信息',
    desc:'按代码取数的行情源：/v1/quotes 要带 symbols=600519.SH，没有全市场列表，一次最多 5 只（软件会自动分批）。适合盯自选池，全市场扫描请用扶摇。',
    keyName:'TICKFLOW_API_KEY', keyTip:'在 tickflow.org 注册获取。免费 Key 也能取实时快照，只是单次最多 5 只。留空则只拿标的静态信息。',
    caps:{ snapshot:2, daily:2, minute:1, depth:1, full:1 } },

  { id:'fuyao', name:'fuyao', tag:'同花顺官方', cls:'paid',
    base:'https://fuyao.aicubes.cn',
    proto:'HTTP REST', auth:'X-api-key',
    billing:'免费档已含快照 / 日K / 竞价 / 龙虎榜 / 日历 / 估值；财务需更高档位',
    desc:'同花顺扶摇官方接口。实时快照、指数、日K、交易日历、竞价风向标、龙虎榜、估值快照。无逐笔与五档。',
    keyName:'FUYAO_API_KEY', keyTip:'在 fuyao.aicubes.cn 的「API Key 管理」里创建。',
    caps:{ snapshot:2, index:2, daily:2, calendar:2, auction:2, dragon:2, valuation:2, finance:1 } },

  { id:'tdx', name:'TdxQuant', tag:'通达信', cls:'paid',
    base:'', proto:'原生 TCP（私有二进制）', auth:'包内 ini 的 [Token] token=<key>',
    billing:'按积分计费，五档 / 分钟 / 全量分钟都要积分',
    desc:'通达信 TdxAiData。地址硬编码在 libTdxAiData.dll，不用填；比扶摇多五档盘口、分钟 K、全量分钟。',
    keyName:'TDXQUANT_API_KEY', keyTip:'在 vip.tdx.com.cn 申请，按积分计费。',
    caps:{ snapshot:2, daily:2, factor:2, minute:2, depth:2, full:2, finance:1 } }
];

const CAPS = [
  { id:'snapshot',  name:'实时快照',   d:'全市场当日行情快照',   icon:'&#9670;' },
  { id:'index',     name:'指数快照',   d:'上证/深证等指数行情',  icon:'&#9678;' },
  { id:'daily',     name:'日 K 历史',  d:'历史行情与复权',        icon:'&#9636;' },
  { id:'factor',    name:'除权因子',   d:'前复权因子计算',        icon:'&#8801;' },
  { id:'minute',    name:'分钟 K',     d:'分时图与分钟线',        icon:'&#9776;' },
  { id:'depth',     name:'五档盘口',   d:'盘口深度与逐笔成交',    icon:'&#9638;' },
  { id:'auction',   name:'竞价风向标', d:'盘前竞价筛选名单',      icon:'&#10022;' },
  { id:'dragon',    name:'龙虎榜',     d:'每日上榜个股与席位',    icon:'&#9873;' },
  { id:'calendar',  name:'交易日历',   d:'开市日与节假日',        icon:'&#9783;' },
  { id:'valuation', name:'估值快照',   d:'PE/PB/市值等',          icon:'&#8919;' },
  { id:'finance',   name:'财务数据',   d:'财报与三大报表',        icon:'&#9645;' },
  { id:'full',      name:'全量分钟',   d:'全市场分钟级数据',      icon:'&#9635;' }
];

const PROV = { cur:'fuyao', eye:false, capRoute:{} };

function provDef(id){ return PROVIDERS.find(p=>p.id === id) || PROVIDERS[1]; }
function provCfg(id){
  const cfg = AlphaData.getConfig();
  const all = cfg.providers || {};
  return Object.assign({ url:'', key:'' }, all[id] || {});
}
function provReady(id, cfg){
  const c = cfg || AlphaData.getConfig();
  const p = (c.providers || {})[id] || {};
  if(id === 'tickflow') return true;      // Free 档免 Key
  return !!p.key;
}
/* 表单里已经打了字但还没保存：用于给即时反馈，避免「明明填了却显示未配置」 */
function typedKey(){
  const el = $('#provKey');
  return el ? String(el.value || '').trim() : '';
}
function provStatusText(id){
  const p = provCfg(id);
  if(id === 'tickflow') return p.key ? '已配置 · 付费档' : 'Free 档 · 免 Key';
  return p.key ? '已配置' : '未配置';
}
function capOwners(capId){
  return PROVIDERS.filter(p=>p.caps[capId] != null).map(p=>p.id);
}
/* 该源对这个能力是「当前档可用(2)」还是「需更高档位(1)」 */
function capLevel(id, capId){
  const p = provDef(id);
  const v = p.caps[capId];
  return v == null ? 0 : v;
}

/* ---------- 能力路由 ---------- */
function renderCapGrid(){
  const box = $('#capGrid');
  if(!box) return;
  const cfg = AlphaData.getConfig();
  box.innerHTML = CAPS.map(c=>{
    const owners = capOwners(c.id);
    const none = !owners.length;
    const cur = none ? null
      : (owners.indexOf(cfg.type) >= 0 ? cfg.type
        : (owners.indexOf(PROV.capRoute[c.id]) >= 0 ? PROV.capRoute[c.id]
          : (owners.indexOf('fuyao') >= 0 ? 'fuyao' : owners[0])));
    const chips = none
      ? '<span class="cap-chip dis">三家都提供不了</span>'
      : owners.map(id=>'<button class="cap-chip ' + (id === cur ? 'on' : '') + (capLevel(id, c.id) === 1 ? ' lk' : '')
          + '" data-cap="' + c.id + '" data-prov="' + id + '" title="'
          + (capLevel(id, c.id) === 1 ? '需更高档位 / 积分' : '当前档可用') + '">' + provDef(id).name + '</button>').join('');
    return '<div class="cap-card ' + (none ? 'off' : '') + '">'
      + '<div class="cap-h"><i>' + c.icon + '</i><b>' + c.name + '</b></div>'
      + '<div class="cap-d">' + c.d + '</div>'
      + (none
          ? '<div class="cap-now none"><span class="dot"></span>能力不可用</div>'
          : '<div class="cap-now"><span class="dot"></span>当前<b style="color:var(--txt);margin-left:3px">'
            + provDef(cur).name + '</b></div>')
      + '<div class="cap-chips">' + chips + '</div></div>';
  }).join('');
}

/* ---------- 数据源卡 ---------- */
function renderSrcGrid(){
  const box = $('#srcGrid');
  if(!box) return;
  const cfg = AlphaData.getConfig();
  box.innerHTML = PROVIDERS.map(p=>{
    const on = cfg.type === p.id;
    const ready = provReady(p.id);
    const cls = on ? 'ok' : (ready ? 'ready' : '');
    const txt = on ? '服务中' : (ready ? '已适配' : '未配置');
    const caps = Object.keys(p.caps).map(c=>{
      const d = CAPS.find(x=>x.id === c);
      const lv = p.caps[c];
      return '<span class="' + (lv === 2 ? '' : 'lock') + '">' + (d ? d.name : c) + '</span>';
    }).join('');
    const n2 = Object.keys(p.caps).filter(c=>p.caps[c] === 2).length;
    return '<div class="src-card ' + (on ? 'on' : '') + '" data-prov-card="' + p.id + '">'
      + '<div class="src-card-h"><b>' + p.name + '</b>'
      + '<span class="tag ' + (p.cls || '') + '">' + p.tag + '</span></div>'
      + '<div class="d">' + p.desc + '</div>'
      + '<div class="src-caps">' + caps + '</div>'
      + '<div class="src-foot"><span class="src-state ' + cls + '"><span class="dot"></span>' + txt + '</span>'
      + '<span style="font-size:11px;color:var(--txt-3)">' + n2 + ' 项可用</span>'
      + '<div class="spacer"></div>'
      + '<button class="src-act ' + (on ? 'on' : '') + '" data-prov-enable="' + p.id + '">'
      + (on ? '使用中' : '启用') + '</button></div>'
      + '</div>';
  }).join('')
  + '<button class="src-add" data-src-add="1">＋ 新增数据源</button>';
}

/* ---------- 详情面板 ---------- */
function renderProvDetail(){
  const p = provDef(PROV.cur);
  const c = provCfg(p.id);
  const cfg = AlphaData.getConfig();
  const on = cfg.type === p.id;
  const ready = provReady(p.id);

  $('#provName').textContent = p.name;
  $('#provDesc').textContent = p.desc;
  $('#provKeyName').textContent = p.keyName;
  $('#provKey').placeholder = '粘贴新 Key 替换当前';
  $('#provKey').value = '';
  $('#provKey').type = PROV.eye ? 'text' : 'password';
  $('#provKeyEye').classList.toggle('on', PROV.eye);
  $('#provKeyHint').textContent = c.key ? '••••••••' : '';
  $('#provKeyTip').innerHTML = p.keyTip
    + ' Key 只写进本机 <code style="font-family:ui-monospace,Consolas,monospace">data/secrets.json</code>，不上传任何第三方。';

  const st = $('#provState');
  st.className = 'src-state ' + (on ? 'ok' : (ready ? 'ready' : ''));
  st.innerHTML = '<span class="dot"></span>' + (on ? '服务中' : (ready ? '已适配' : '未配置'));

  const statusRow = $('#provStatus') && $('#provStatus').parentNode;
  if(statusRow){
    statusRow.classList.toggle('on', !!c.key || p.id === 'tickflow');
    $('#provStatus').innerHTML = '<span class="dot"></span>' + provStatusText(p.id)
      + (c.key ? ' <em style="font-style:normal;color:var(--txt-3);font-family:ui-monospace,Consolas,monospace">'
          + p.keyName.toLowerCase().replace(/_api_key/, '') + '-' + '••••' + String(c.key).slice(-4) + '</em>' : '');
  }

  const en = $('#provEnable');
  if(en){
    en.textContent = on ? '使用中' : '启用';
    en.disabled = on;
    en.style.opacity = on ? '.55' : '';
  }

  /* 接口地址 / 协议 / 认证 / 计费：只读展示 */
  const meta = $('#provMeta');
  if(meta){
    const addr = p.id === 'tdx'
      ? '内置 · 由 <code>libTdxAiData.dll</code> 决定，不用填'
      : (p.id === 'tickflow'
          ? '<code>' + p.base + '</code>' + (c.key ? '' : ' · 免 Key 时自动走 <code>' + p.freeBase + '</code>')
          : '<code>' + p.base + '</code>');
    meta.innerHTML =
        '<div class="pm-row"><span class="pm-k">接口地址</span><span class="pm-v">' + addr + '</span></div>'
      + '<div class="pm-row"><span class="pm-k">协议</span><span class="pm-v">' + p.proto + '</span></div>'
      + '<div class="pm-row"><span class="pm-k">认证</span><span class="pm-v"><code>' + p.auth + '</code></span></div>'
      + '<div class="pm-row"><span class="pm-k">档位</span><span class="pm-v">' + p.billing + '</span></div>';
  }

  $('#provCaps').innerHTML = CAPS.map(cap=>{
    const lv = capLevel(p.id, cap.id);
    const s = lv === 0 ? '不支持'
      : (lv === 1 ? '需更高档位'
        : (ready ? '可用' : '待配置'));
    return '<div class="prov-cap ' + (lv === 0 ? 'no' : '') + '">'
      + '<span class="pc-n">' + cap.name + '</span>'
      + '<span class="pc-s" style="' + (lv === 1 ? 'color:#d8a33a' : '') + '">' + s + '</span></div>';
  }).join('');

  $('#provMsg').textContent = '';
  $('#provMsg').className = 'test-msg';
  const rawBox = $('#provRaw');
  if(rawBox){ rawBox.hidden = true; rawBox.textContent = ''; }
  const rawBtn = $('#provRawBtn');
  if(rawBtn) rawBtn.hidden = p.id !== 'fuyao';
}

function renderSourcePane(){
  renderCapGrid();
  renderSrcGrid();
  renderProvDetail();
  renderSinaRow();
  renderComboRow();
}

/* 内置免 Key 源（新浪）那一行：显示当前是不是在用 */
function renderSinaRow(){
  const row = $('#sinaRow');
  if(!row) return;
  const cfg = AlphaData.getConfig();
  const on = cfg.type === 'sina';
  row.classList.toggle('on', on);
  const tag = $('#sinaTag');
  if(tag) tag.textContent = on ? '使用中' : '免 Key · 可选';
  const b = $('#sinaUse');
  if(b){
    b.textContent = on ? '使用中' : '启用';
    b.disabled = on;
    b.style.opacity = on ? '.55' : '';
  }
}

$('#sinaUse').addEventListener('click', async ()=>{
  const cfg = AlphaData.getConfig();
  AlphaData.saveConfig(Object.assign({}, cfg, { type:'sina' }));
  renderSourcePane();
  const ok = await applySource(AlphaData.getConfig(), false);
  if(ok){ toast('已切到新浪全市场实时行情'); closeSettings(); }
});

/* 组合模式那一行：显示已接了几家、当前是否在用，以及每家具体补什么 */
/* 六家在组合里的分工。写死在这里而不是从 caps 推 —— 能力清单讲的是
 * 「这个源能干什么」，这里讲的是「组合模式下它实际负责哪一段」。
 * 顺序 = 优先级：前三家争主源（东财 → 扶摇 → 新浪），
 * 后三家按代码补细节（同花顺 → TdxQuant → TickFlow）。 */
const COMBO_ROLE = [
  { id:'em',       n:'东财',      d:'全市场 + 行业分类 · 主源第一顺位（免 Key）' },
  { id:'fuyao',    n:'扶摇',      d:'同花顺全市场快照 · 东财不通时顶上' },
  { id:'sina',     n:'新浪',      d:'免 Key 兜底 · 前两家都不通时才用' },
  { id:'ths',      n:'同花顺',    d:'按代码补 · 换手 / 量比 / 主力流向（优先覆盖）' },
  { id:'tdx',      n:'TdxQuant',  d:'行业 / 五档盘口 / 内外盘（按代码补）' },
  { id:'tickflow', n:'TickFlow',  d:'涨跌停价 / 总股本 / 流通股本（按代码补）' }
];
function renderComboRow(){
  const row = $('#comboRow');
  if(!row) return;
  const cfg = AlphaData.getConfig();
  const on = cfg.type === 'multi';
  const p = cfg.providers || {};
  const hasKey = id => !!(p[id] && p[id].key);

  /* 每家「算不算接上了」：
   *   新浪      —— 免 Key，永远在岗，前两家都不通时打底
   *   东财      —— 免 Key，主源第一顺位（带行业分类）
   *   同花顺    —— 要 refresh_token / access_token，按代码补细节
   *   扶摇      —— 要 Key，同花顺官方全市场快照
   *   TdxQuant  —— 要 Key，五档 / 分钟 / 内外盘
   *   TickFlow  —— 有免费档（免 Key），但免费档只有标的静态信息，
   *                涨跌停价 / 股本这些要现价的字段它补不了。
   *                所以它「能连」但不算「已接」—— 标「免 Key」而不是「未配」，
   *                不然看着像这家坏了。 */
  const stOf = id => {
    if(id === 'sina') return 'base';
    if(id === 'em') return 'em';                    // 免 Key
    if(id === 'ths') return (cfg.thsToken || cfg.refreshToken) ? 'key' : 'off';
    if(id === 'tickflow') return hasKey(id) ? 'key' : 'free';
    return hasKey(id) ? 'key' : 'off';
  };
  const nKey = ['fuyao', 'tdx', 'tickflow'].filter(hasKey).length
    + (cfg.thsToken || cfg.refreshToken ? 1 : 0);   // 真能补细节的家数
  row.classList.toggle('on', on);

  const map = $('#comboMap');
  if(map){
    map.innerHTML = COMBO_ROLE.map(m=>{
      const st = stOf(m.id);
      const ok = st !== 'off';
      const em = st === 'base' ? '兜底'
        : st === 'em' ? '免 Key'
          : (st === 'key' ? '已接' : (st === 'free' ? '免 Key' : '未配'));
      return '<div class="cm-row' + (ok ? ' on' : '') + '" data-prov="' + m.id + '"'
        + ' title="' + esc(m.n + '：' + m.d) + '｜点一下看配置"'
        + ' style="cursor:pointer">'
        + '<i class="cm-dot"></i><b>' + m.n + '</b><span>' + m.d + '</span>'
        + '<em>' + em + '</em></div>';
    }).join('');
  }

  /* TickFlow 没 Key 时补一句，说明它不是坏了、以及怎么补上 */
  const hint = $('#comboHint');
  if(hint){
    const tfFree = !hasKey('tickflow');
    hint.hidden = !tfFree;
    hint.innerHTML = tfFree
      ? 'TickFlow 免 Key 也能连（免费档），但免费档只有标的静态信息，'
        + '补不了<b>涨跌停价 / 总股本 / 流通股本</b> —— 想让它补这几项，'
        + '点上面那行 TickFlow 去填付费 Key。其余三家不受影响。'
      : '';
  }

  const tag = $('#comboTag');
  if(tag){
    tag.textContent = on
      ? (nKey ? '使用中 · ' + nKey + ' 家补细节' : '使用中 · 东财/新浪打底')
      : '随时可启用';
    tag.style.color = on ? '#8fd0ff' : '#7ee0a8';
  }
  const b = $('#comboUse');
  if(b){
    b.textContent = on ? '使用中' : '启用';
    b.disabled = on;
    b.style.opacity = on ? '.55' : '';
  }
}

$('#comboUse').addEventListener('click', async ()=>{
  /* 一个 Key 都没填也能启用：新浪打底，其余两段等配了 Key 自己就补上。
   * 以前这里直接拦下来报「先填 Key」，等于把免 Key 的用法堵死了。 */
  const cfg = AlphaData.getConfig();
  AlphaData.saveConfig(Object.assign({}, cfg, { type:'multi' }));
  renderSourcePane();
  const ok = await applySource(AlphaData.getConfig(), false);
  if(ok){
    const s = AlphaData.comboStat ? AlphaData.comboStat() : null;
    const main = s ? ({ em:'东财', fuyao:'扶摇', sina:'新浪' }[s.main] || s.main) : '东财';
    toast('组合模式已启用 · ' + main + ' 打底'
      + (s && (s.ths || s.tdx || s.tf)
        ? (s.ths ? ' · 同花顺补 ' + s.ths : '') + ' · Tdx 补 ' + s.tdx + ' · TF 补 ' + s.tf
        : ''));
    closeSettings();
  }
});

/* ---------- 覆盖：数据源表单 ---------- */
function readForm(activate){
  const cfg = AlphaData.getConfig();
  const id = PROV.cur;
  const def = provDef(id);
  const key = (($('#provKey') && $('#provKey').value) || '').trim();
  const providers = Object.assign({}, cfg.providers || {});
  const cur = Object.assign({}, providers[id] || {});
  cur.url = def.base || '';            // 地址内置，不再由用户填
  if(key) cur.key = key;
  providers[id] = cur;
  return Object.assign({}, cfg, { type: activate ? id : cfg.type, providers: providers });
}

async function testConn(){
  const msg = $('#provMsg') || $('#testMsg');
  if(!msg) return;
  const id = PROV.cur;
  const cfg = readForm(false);
  const p = cfg.providers[id] || {};
  if(!p.key && id !== 'tickflow'){ msg.className = 'test-msg err'; msg.textContent = '先填 API Key'; return; }

  /* 先落盘再检测。按钮上写的是「保存并检测」，原来只有检测通过才走到 applyConn 去保存，
   * 检测一失败 Key 就白填了 —— 关掉设置面板再打开，输入框是空的，用户只能重粘一遍。
   * 检测结果只影响提示，不影响保存。 */
  try{
    AlphaData.saveConfig(cfg);
    if(p.key) saveSecrets({ [id + 'Key']: p.key });
  }catch(e){ /* 存不下也不该挡住检测 */ }

  msg.className = 'test-msg'; msg.textContent = '已保存，正在检测…';
  const t0 = performance.now();
  try{
    const rows = await AlphaData.load(Object.assign({}, cfg, { type:id }));
    const ms = Math.round(performance.now() - t0);
    msg.className = 'test-msg ok';
    msg.textContent = '已保存 · 通了 · ' + rows.length + ' 只 · ' + ms + ' ms';
  }catch(e){
    msg.className = 'test-msg err';
    msg.textContent = '已保存 · 检测未通过：' + e.message;
  }finally{
    const b = $('#btnTest');
    if(b) b.disabled = false;
  }
}

/* 启用：保存并让该源接管行情 */
async function applyConn(){
  const cfg = readForm(true);
  const p = cfg.providers[cfg.type] || {};
  const msg = $('#provMsg');
  if(!p.key && cfg.type !== 'tickflow'){
    if(msg){ msg.className = 'test-msg err'; msg.textContent = '先填 API Key'; }
    else toast('先填 API Key');
    return;
  }
  if(cfg.type === 'tickflow' && !p.key){
    if(msg){ msg.className = 'test-msg err'; msg.textContent = 'TickFlow 要填 Key 才能取实时快照（不填只有静态信息）'; }
    toast('TickFlow 要填 Key 才能取实时快照；只想看行情的话用扶摇更省事');
    return;
  }

  syncProxy();
  AlphaData.saveConfig(cfg);
  if(p.key) saveSecrets({ [cfg.type + 'Key']: p.key });
  state.tradeDate = '';
  closeSettings();
  await applySource(cfg, false);
}

function setTab(type){
  PROV.cur = type;
  renderSrcGrid();
  renderProvDetail();
}

/* ---------- 详情面板交互 ---------- */
$('#srcGrid').addEventListener('click', e=>{
  const en = e.target.closest('[data-prov-enable]');
  if(en){
    PROV.cur = en.dataset.provEnable;
    renderSourcePane();
    applyConn();
    return;
  }
  const add = e.target.closest('[data-src-add]');
  if(add){
    toast('自定义适配器还没开放；内置四家（新浪 / 扶摇 / TdxQuant / TickFlow）已覆盖 快照 / 日K / 竞价 / 龙虎榜 / 五档');
    return;
  }
  const card = e.target.closest('[data-prov-card]');
  if(!card) return;
  setTab(card.dataset.provCard);
});

/* 组合模式里那四行：点哪家就跳到哪家的配置卡。
 * 之前那几行只是展示，看到「未配」也不知道该去哪儿填 —— 现在点一下就到。 */
$('#comboMap').addEventListener('click', e=>{
  const r = e.target.closest('.cm-row[data-prov]');
  if(!r) return;
  const id = r.dataset.prov;
  if(id === 'sina'){ toast('新浪是免 Key 打底源，不用配；点右边「启用」可以让它单独接管'); return; }
  /* 东财 / 同花顺不在 PROVIDERS 里（它们不走 Key 表单）：
   * 东财免 Key 自动当主源；同花顺要 token，没配就一直空着 */
  if(id === 'em'){ toast('东财免 Key，组合模式下自动当主源（一次给全市场 + 行业分类），不用配'); return; }
  if(id === 'ths'){ toast('同花顺按代码补细节，要填 refresh_token 或 access_token 才会启用；没填就跳过这一家'); return; }
  setTab(id);
  /* 详情卡在列表下面，不滚过去的话 Key 输入框还在屏幕外 —— 点了像没反应。
   * 这里**不能**用 scrollIntoView：安卓 WebView 里设置页的滚动容器是 .set-main，
   * 内层元素 scrollIntoView 不动（实测点了页面纹丝不动）。改成自己算偏移。 */
  const card = $('#provKey');
  if(card) setTimeout(()=>{
    try{
      const sm = document.querySelector('.set-main');
      const tgt = card.closest('.card') || card;
      if(sm){
        const top = tgt.getBoundingClientRect().top - sm.getBoundingClientRect().top + sm.scrollTop;
        sm.scrollTop = Math.max(0, top - 10);
      }
      card.focus();
    }catch(err){}
  }, 140);
});
$('#capGrid').addEventListener('click', e=>{
  const b = e.target.closest('[data-prov]');
  if(!b) return;
  PROV.capRoute[b.dataset.cap] = b.dataset.prov;
  setTab(b.dataset.prov);
  renderCapGrid();
  toast('「' + provDef(b.dataset.prov).name + '」可提供该能力；填好 Key 后点「启用」生效');
});
$('#capReset').addEventListener('click', ()=>{
  PROV.capRoute = {};
  renderCapGrid();
  toast('能力路由已恢复默认');
});
$('#provEnable').addEventListener('click', applyConn);
$('#provKeyEye').addEventListener('click', ()=>{
  PROV.eye = !PROV.eye;
  const el = $('#provKey');
  el.type = PROV.eye ? 'text' : 'password';
  $('#provKeyEye').classList.toggle('on', PROV.eye);
});
/* 一键从剪贴板粘贴：Key 很长，手抄最容易漏字符 */
$('#provPaste').addEventListener('click', async ()=>{
  const el = $('#provKey');
  try{
    const txt = await navigator.clipboard.readText();
    const v = String(txt || '').trim();
    if(!v){ toast('剪贴板是空的'); el.focus(); return; }
    el.value = v;
    el.dispatchEvent(new Event('input', { bubbles:true }));
    toast('已粘贴 ' + v.length + ' 个字符，点「保存并检测」');
  }catch(e){
    el.focus();
    toast('浏览器不让读剪贴板：点一下输入框，按 Ctrl+V');
  }
});
$('#provKey').addEventListener('input', ()=>{
  const typed = typedKey();
  $('#provKeyHint').textContent = typed ? '' : (provCfg(PROV.cur).key ? '••••••••' : '');

  /* 边打字边给反馈：别让人以为「填了却还是未配置」 */
  const st = $('#provStatus');
  if(!st) return;
  const row = st.parentNode;
  if(typed){
    st.innerHTML = '<span class="dot"></span>已输入 · 点「保存并检测」生效';
    if(row) row.classList.add('on');
  }else{
    st.innerHTML = '<span class="dot"></span>' + provStatusText(PROV.cur);
    if(row) row.classList.toggle('on', !!provCfg(PROV.cur).key || PROV.cur === 'tickflow');
  }
});
$('#provClear').addEventListener('click', ()=>{
  const cfg = AlphaData.getConfig();
  const providers = Object.assign({}, cfg.providers || {});
  providers[PROV.cur] = Object.assign({}, providers[PROV.cur] || {}, { key:'' });
  AlphaData.saveConfig(Object.assign({}, cfg, { providers: providers }));
  $('#provKey').value = '';
  renderSourcePane();
  toast('已清除 ' + provDef(PROV.cur).name + ' 的 Key');
});
$('#provSave').addEventListener('click', async ()=>{
  const msg = $('#provMsg');
  const id = PROV.cur;
  const cfg = readForm(false);
  const p = cfg.providers[id] || {};
  if(!p.key && id !== 'tickflow'){ msg.className = 'test-msg err'; msg.textContent = '先填 API Key'; return; }
  msg.className = 'test-msg'; msg.textContent = '正在检测…';
  $('#provSave').disabled = true;
  const t0 = performance.now();
  let txt = '', ok = false;
  try{
    const rows = await AlphaData.load(Object.assign({}, cfg, { type:id }));
    const ms = Math.round(performance.now() - t0);
    AlphaData.saveConfig(cfg);
    if(p.key) saveSecrets({ [id + 'Key']: p.key });
    state.tradeDate = '';
    ok = true;
    txt = '通了 · ' + rows.length + ' 只 · ' + ms + ' ms';
    renderSourcePane();
    if(cfg.type === id) await applySource(cfg, true);
  }catch(e){
    txt = '失败：' + e.message;
    /* 失败时保留输入框内容，方便改一下再试；只把状态刷成「已输入 · 未通过」 */
    const st = $('#provStatus');
    if(st) st.innerHTML = '<span class="dot"></span>已输入 · 检测未通过';
    const row = st && st.parentNode;
    if(row) row.classList.remove('on');
  }finally{
    $('#provSave').disabled = false;
  }
  const m = $('#provMsg');
  m.className = 'test-msg ' + (ok ? 'ok' : 'err');
  m.textContent = txt;
});

$('#provRawBtn').addEventListener('click', async ()=>{
  const box = $('#provRaw');
  const msg = $('#provMsg');
  const cfg = readForm(false);
  const p = cfg.providers.fuyao || {};
  if(!p.key){ msg.className = 'test-msg err'; msg.textContent = '先填 API Key'; return; }
  box.hidden = false;
  box.textContent = '正在请求快照 1 条…';
  msg.className = 'test-msg';
  msg.textContent = '';
  try{
    const d = await AlphaData.fuyao.raw(cfg, AlphaData.fuyao.paths.snapshot, { limit:1, offset:0 });
    const list = (function(x){
      if(!x) return [];
      if(Array.isArray(x)) return x;
      const ks = ['item','items','list','rows','records'];
      for(let i=0;i<ks.length;i++){ if(Array.isArray(x[ks[i]])) return x[ks[i]]; }
      return [];
    })(d);
    const one = list[0] || d;
    box.textContent = JSON.stringify(one, null, 2).slice(0, 2400);
    msg.className = 'test-msg ok';
    msg.textContent = '共 ' + list.length + ' 条样本 · 字段 ' + Object.keys(one||{}).length + ' 个';
  }catch(e){
    box.textContent = '失败：' + e.message;
    msg.className = 'test-msg err';
    msg.textContent = '拿不到原始返回';
  }
});

/* ---------- 顶栏：交易日 / 延迟 / 实时 ---------- */
function todayStr(){
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

/* 「延迟」量的是这一轮拉数花了多久，不是行情本身滞后。
 * 新浪全市场要翻 56 页，2~3 秒是正常的，别动不动就标「延时」吓人。 */
const LAT_SLOW = 3000;

function paintMktBar(){
  if(!$('#mktLive')) return;
  const cfg = state.sourceCfg || { type:'' };
  const meta = (window.AlphaData && AlphaData.meta[cfg.type]) || { name:'未配置' };
  const noData = !UNIVERSE.length;      // 没数据就是没数据，不拿假数据凑

  $('#srcName').textContent = meta.name;
  $('#mktDot').classList.toggle('off', noData);
  /* 看历史日期时显示那一天；否则显示「最近的交易日」，不是「今天」 */
  $('#mktDateText').textContent = state.tradeDate || latestTradeDayStr();

  const lat = state.latency;
  const latBox = $('#mktLat');
  if(latBox){
    latBox.classList.toggle('off', noData || lat == null);
    latBox.classList.toggle('slow', !noData && lat != null && lat > LAT_SLOW);
    latBox.querySelector('b').textContent = (noData || lat == null) ? '—' : String(Math.round(lat));
  }

  const live = $('#mktLive');
  if(live){
    live.className = 'mkt-live';
    if(noData){ live.classList.add('off'); live.textContent = '无数据'; }
    else if(lat == null || lat <= LAT_SLOW){ live.textContent = '实时'; }
    else { live.classList.add('warn'); live.textContent = '偏慢'; }
  }
}

function srcSupportsDate(id){ return id === 'tdx'; }

$('#mktDateBtn').addEventListener('click', ()=>{
  const inp = $('#mktDateInput');
  inp.value = state.tradeDate || todayStr();
  if(inp.showPicker){ try{ inp.showPicker(); return; }catch(e){} }
  inp.click();
});
$('#mktDateInput').addEventListener('change', e=>{
  const v = e.target.value;
  if(!v) return;
  const cur = state.sourceCfg || { type:'' };
  if(!srcSupportsDate(cur.type) && v !== todayStr()){
    toast('当前数据源只提供当日快照；要按日期回看，去「连板梯队 / 涨跌复盘」用免 Key 的东财涨停池，或换 TdxQuant');
    state.tradeDate = '';
    paintMktBar();
    return;
  }
  state.tradeDate = (v === todayStr()) ? '' : v;
  paintMktBar();
  applySource(Object.assign({}, cur, { date: state.tradeDate || undefined }), false);
});
$('#mktReload').addEventListener('click', ()=>{
  const b = $('#mktReload');
  b.classList.add('spin');
  applySource(state.sourceCfg || AlphaData.getConfig(), false)
    .finally(()=>b.classList.remove('spin'));
});

/* ---------- 看盘：数据来源条 ---------- */
function renderMkSrc(){
  const box = $('#mkSrc');
  if(!box) return;
  const cfg = state.sourceCfg || { type:'' };
  const meta = (window.AlphaData && AlphaData.meta[cfg.type]) || { name:'未配置' };
  const noData = !UNIVERSE.length;
  const t = state.loadedAt ? new Date(state.loadedAt) : null;
  const hhmm = t
    ? String(t.getHours()).padStart(2,'0') + ':' + String(t.getMinutes()).padStart(2,'0') + ':' + String(t.getSeconds()).padStart(2,'0')
    : '—';
  const lat = state.latency;
  box.innerHTML =
      '<span>数据来源 <b>' + meta.name + '</b></span>'
    + '<span class="sep"></span><span>交易日 <b>' + (state.tradeDate || todayStr()) + '</b></span>'
    + '<span class="sep"></span><span>更新 <b>' + hhmm + '</b></span>'
    + '<span class="sep"></span><span>样本 <b>' + (UNIVERSE.length || 0) + '</b> 只</span>'
    + '<span class="sep"></span><span>延迟 <b>' + (noData || lat == null ? '—' : Math.round(lat) + ' ms') + '</b></span>'
    + '<span class="live ' + (noData ? 'off' : '') + '">'
    + (noData ? '无数据' : (lat == null || lat <= LAT_SLOW ? '实时' : '偏慢')) + '</span>';
}

/* ---------- 赞赏码兜底 ----------
 * 那张码是 media/reward.png，正常会内嵌进 exe。
 * 但老版本的包（图片加进资源清单之前打的）里没有它，页面上就留一块破图；
 * 所以这里接一次 error：加载不出来就把这块换成联系方式，别让人对着破图发呆。 */
(function(){
  const img = document.querySelector('.tip-qr img');
  if(!img) return;
  const miss = ()=>{
    if(img.dataset.miss) return;
    img.dataset.miss = '1';
    const box = img.parentElement;
    if(!box) return;
    img.remove();
    const d = document.createElement('div');
    d.className = 'tip-qr-miss';
    d.innerHTML = '赞赏码暂未加载<br><span>QQ / 微信 1974147300</span>';
    box.insertBefore(d, box.firstChild);
  };
  img.addEventListener('error', miss);
  if(img.complete && img.naturalWidth === 0) miss();
})();

/* ---------- 退出程序 ---------- */
$('#btnQuit').addEventListener('click', async ()=>{
  if(!confirm('确定退出 0-1？关掉窗口后程序会自动退出，这里可以立刻结束。')) return;
  try{ await fetch(aiRoot() + '/api/quit', { cache:'no-store' }); }catch(e){}
  document.body.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;'
    + 'height:100vh;color:#8a99ad;font-size:14px">0-1 已退出，可以关掉这个窗口了</div>';
});

/* ================= 回测 ================= */
const BT_FEE = 0.15;        // 双边合计手续费 + 印花税，%
const BT_UNSUPPORTED = ['pe','floatCap','mainInflow','rs','secPct','score'];
const BT = { running:false, result:null };

function btStrategies(){
  const list = [];
  if(state.stgMode === 'expr'){
    if(state.expr && STG_EXPR.ok && STG_EXPR.ast){
      list.push({ name:'当前表达式', mode:'expr', expr: state.expr, conds: [], logic:'AND' });
    }
  }else if(state.conds && state.conds.length){
    list.push({ name:'当前选股条件', conds: state.conds, logic: state.logic });
  }
  getPool().forEach(p=>{
    if(!p) return;
    if(p.mode === 'expr' && p.expr){
      list.push({ name: p.name || '未命名策略', mode:'expr', expr: p.expr, conds: [], logic:'AND' });
    }else if(Array.isArray(p.conds) && p.conds.length){
      list.push({ name: p.name || '未命名策略', conds: p.conds, logic: p.logic || 'AND' });
    }
  });
  return list;
}

function btInit(){
  const sel = $('#btStrategy');
  if(!sel) return;
  const list = btStrategies();
  const keep = sel.value;
  sel.innerHTML = list.length
    ? list.map((s,i)=>'<option value="'+i+'">'+s.name+'（'
        + (s.mode==='expr' ? '表达式' : s.conds.length+' 条') + '）</option>').join('')
    : '<option value="-1">还没有任何条件</option>';
  if(keep !== '' && Number(keep) < list.length) sel.value = keep;
  btNote();
  btRender();          /* 首次进来也要有内容（空状态），不能留两块纯白 */
}

function btNote(){
  const el = $('#btNote');
  if(!el) return;
  const list = btStrategies();
  const s = list[Number($('#btStrategy').value) || 0];
  if(!s){
    el.innerHTML = '还没有可回测的条件 —— 先去「选股」页设几条，或者到「策略池」用你存好的策略。';
    return;
  }
  if(s.mode === 'expr'){
    const r = STG_DSL.parse(s.expr);
    let h = '';
    if(!r.ok){
      h = '<span class="warn">这个表达式有语法错误：' + esc(r.err.msg) + '</span>，改好才能回测。';
    }else{
      h = '表达式策略：<code>' + esc(s.expr) + '</code><br>';
      if(r.cross){
        h += '<span class="warn">里面用了 pct()/rank()/z() —— 这类函数要拿全市场做分母，'
           + '回测是一根一根 K 线往后推的，算不出当天的横截面，所以这些项会恒不成立，回测结果会是 0 笔。'
           + '想回测就把它换成绝对值阈值（比如 pct(chg) > 90 换成 chg > 6）。</span><br>';
      }else{
        h += '用到的字段都能用历史日K还原，回测结果有效。';
      }
    }
    h += '<br>规则：条件命中后<b>次日开盘买入</b>，持有 N 个交易日收盘卖出，双边扣 ' + BT_FEE + '%；样本为当前池子前 60 只。';
    el.innerHTML = h;
    return;
  }
  const bad = s.conds.filter(c=>BT_UNSUPPORTED.indexOf(c.f) >= 0);
  const ok  = s.conds.filter(c=>BT_UNSUPPORTED.indexOf(c.f) < 0);
  let h = '';
  if(bad.length){
    h += '这套策略里有 <b>'+bad.length+'</b> 条用的是<b>当日快照字段</b>（<span class="warn">'
      + bad.map(c=>(FIELDS[c.f]||{}).label||c.f).join('、')
      + '</span>），历史日K里没有这些数据，回测时会跳过，结果只反映剩下 '+ok.length+' 条条件的效果。';
  }else{
    h += '这套策略的 <b>'+s.conds.length+'</b> 条条件都能用历史日K还原，回测结果有效。';
  }
  h += '<br>规则：条件命中后<b>次日开盘买入</b>，持有 N 个交易日收盘卖出，双边扣 '+BT_FEE+'%；样本为当前池子前 60 只。';
  el.innerHTML = h;
}

/* 第 i 根 K 线上的指标（只用 i 及之前的数据，不偷看未来） */
function btInd(bars, i, shares){
  const close = bars[i][2];
  const prev = i > 0 ? bars[i-1][2] : close;
  const chg = prev > 0 ? (close/prev - 1) * 100 : 0;
  const vol = bars[i][5] || 0;

  let v5 = 0, n5 = 0;
  for(let k = Math.max(0, i-5); k < i; k++){ v5 += bars[k][5] || 0; n5++; }
  const volRatio = (n5 && v5 > 0) ? vol / (v5/n5) : 0;

  let m20 = 0, n20 = 0;
  for(let k = Math.max(0, i-19); k <= i; k++){ m20 += bars[k][2]; n20++; }
  const ma20 = n20 ? m20/n20 : close;
  const ma20Dev = ma20 > 0 ? (close/ma20 - 1) * 100 : 0;

  let high20 = true;
  for(let k = Math.max(0, i-19); k < i; k++){ if(bars[k][2] > close){ high20 = false; break; } }

  /* RSI(6)，和界面上「RSI(6)」字段口径一致 */
  let up = 0, dn = 0;
  for(let k = Math.max(1, i-5); k <= i; k++){
    const d = bars[k][2] - bars[k-1][2];
    if(d > 0) up += d; else dn -= d;
  }
  const rsi = (up+dn) > 0 ? up/(up+dn)*100 : 50;

  const amount = vol * 100 * close / 1e8;              // 亿元（近似）
  const turnover = shares > 0 ? vol*100/shares*100 : 0;

  return { price:close, chg, volRatio, ma20Dev, high20, rsi, amount, turnover };
}

function btHitStrategy(s, ind){
  if(s.mode === 'expr' && s.expr){
    if(!s._bt) s._bt = STG_DSL.parse(s.expr);
    const r = s._bt;
    if(!r.ok || !r.ast) return false;
    /* 回测没有横截面，pct/rank/z 会返回 null → 比较恒不成立，这是有意的 */
    return STG_DSL.evalAst(r.ast, ind, null);
  }
  return btHit(s.conds, s.logic, ind);
}

function btHit(conds, logic, ind){
  let used = 0;
  for(const c of conds){
    if(BT_UNSUPPORTED.indexOf(c.f) >= 0) continue;     // 快照字段直接跳过
    const v = ind[c.f];
    if(v === null || v === undefined) continue;
    used++;
    let ok;
    if(c.f === 'high20'){
      ok = (!!Number(c.v)) === (!!v);
    }else{
      const t = Number(c.v);
      if(Number.isNaN(t)) continue;
      switch(c.op){
        case '>':  ok = v >  t; break;
        case '<':  ok = v <  t; break;
        case '>=': ok = v >= t; break;
        case '<=': ok = v <= t; break;
        case '=':  ok = Math.abs(v - t) < 1e-6; break;
        default:   ok = false;
      }
    }
    if(logic === 'OR'){ if(ok) return true; }
    else if(!ok) return false;
  }
  return logic === 'OR' ? false : used > 0;
}

async function btRun(){
  if(BT.running) return;
  const list = btStrategies();
  const s = list[Number($('#btStrategy').value) || 0];
  if(!s){ toast('还没有可回测的条件'); return; }

  const days = Number($('#btDays').value) || 120;
  const hold = Number($('#btHold').value) || 3;
  const pool = (UNIVERSE || []).slice(0, 60);
  if(!pool.length){ toast('当前没有行情样本，先加载数据源'); return; }

  BT.running = true;
  const btn = $('#btRun');
  btn.disabled = true; btn.textContent = '回测中…';
  $('#btNote').innerHTML = '正在拉取 ' + pool.length + ' 只股票的历史日K —— 首次要等十几秒，之后走本地缓存。';

  try{
    const kl = await AlphaData.kline(pool.map(x=>x.code), days + 30);

    const trades = [];
    let skipped = 0;
    for(const st of pool){
      const bars = kl[st.code] || [];
      if(bars.length < 30){ skipped++; continue; }
      const shares = (st.floatCap > 0 && st.price > 0) ? st.floatCap*1e8/st.price : 0;
      const start = Math.max(25, bars.length - days);
      for(let i = start; i < bars.length - 1; i++){
        const ind = btInd(bars, i, shares);
        if(!btHitStrategy(s, ind)) continue;

        const bi = i + 1;                       // 次日开盘买
        const buy = bars[bi][1];
        if(!(buy > 0)) continue;
        const si = Math.min(bi + hold, bars.length - 1);
        const sell = bars[si][2];
        if(!(sell > 0)) continue;

        const ret = (sell/buy - 1) * 100 - BT_FEE;
        trades.push({
          code: st.code, name: st.name, sector: st.sector || '',
          buyDate: bars[bi][0], sellDate: bars[si][0],
          buy, sell, hold: si - bi, ret: +ret.toFixed(2)
        });
      }
    }
    trades.sort((a,b)=> a.buyDate === b.buyDate ? 0 : (a.buyDate < b.buyDate ? -1 : 1));

    BT.result = { name:s.name, days, hold, trades, skipped, poolSize:pool.length };
    btRender();
  }catch(e){
    $('#btNote').innerHTML = '<span class="warn">回测失败：' + (e.message || e) + '</span>';
  }finally{
    BT.running = false;
    btn.disabled = false; btn.textContent = '开始回测';
  }
}

function btStats(trades){
  const n = trades.length;
  if(!n) return null;
  const win = trades.filter(t=>t.ret > 0);
  const lose = trades.filter(t=>t.ret <= 0);
  const avg = trades.reduce((a,t)=>a+t.ret, 0) / n;
  const avgWin = win.length ? win.reduce((a,t)=>a+t.ret, 0)/win.length : 0;
  const avgLose = lose.length ? Math.abs(lose.reduce((a,t)=>a+t.ret, 0)/lose.length) : 0;

  /* 组合口径：同一时间往往持有多笔，不能把它们当成「一笔接一笔复利」，
   * 否则 300 笔会把收益放大十倍。这里按「平均同时持仓数」等权分摊。 */
  const dates = Array.from(new Set(
    trades.map(t=>t.buyDate).concat(trades.map(t=>t.sellDate))
  )).sort();
  const span = Math.max(1, dates.length);
  const heldDays = trades.reduce((a,t)=>a + (t.hold + 1), 0);
  const avgPos = Math.max(1, heldDays / span);

  let eq = 1, peak = 1, mdd = 0;
  const curve = [1];
  trades.forEach(t=>{
    eq += t.ret / 100 / avgPos;
    if(eq > peak) peak = eq;
    const dd = peak > 0 ? (peak - eq)/peak * 100 : 0;
    if(dd > mdd) mdd = dd;
    curve.push(eq);
  });

  return {
    n, winRate: win.length/n*100, avg, avgWin, avgLose,
    pf: avgLose > 0 ? avgWin/avgLose : (avgWin > 0 ? 99 : 0),
    total: (eq - 1) * 100, mdd, curve, avgPos,
    sumRet: trades.reduce((a,t)=>a+t.ret, 0)
  };
}

function btCurveSvg(curve){
  const W = 1000, H = 200, pad = 10;
  const min = Math.min.apply(null, curve);
  const max = Math.max.apply(null, curve);
  const span = (max - min) || 1;
  const xOf = i => pad + (W - 2*pad) * (curve.length > 1 ? i/(curve.length-1) : 0);
  const yOf = v => H - pad - (H - 2*pad) * ((v - min)/span);

  const pts = curve.map((v,i)=> xOf(i).toFixed(1) + ',' + yOf(v).toFixed(1)).join(' ');
  const last = curve[curve.length-1];
  const col = last >= 1 ? '#f0455a' : '#0fb87f';
  const y1 = yOf(1);

  return '<svg viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none">'
    + '<defs><linearGradient id="btg" x1="0" y1="0" x2="0" y2="1">'
    + '<stop offset="0%" stop-color="'+col+'" stop-opacity=".26"/>'
    + '<stop offset="100%" stop-color="'+col+'" stop-opacity="0"/></linearGradient></defs>'
    + '<line x1="'+pad+'" y1="'+y1+'" x2="'+(W-pad)+'" y2="'+y1+'" stroke="'+cssv('--grid','#2a3444')+'" stroke-dasharray="5 5"/>'
    + '<polygon points="'+pad+','+(H-pad)+' '+pts+' '+(W-pad)+','+(H-pad)+'" fill="url(#btg)"/>'
    + '<polyline points="'+pts+'" fill="none" stroke="'+col+'" stroke-width="2"'
    + ' vector-effect="non-scaling-stroke" stroke-linejoin="round"/>'
    + '</svg>';
}

function btRender(){
  const r = BT.result;
  const box = $('#btCards');
  const tradesEl = $('#btTrades');
  const curveEl = $('#btCurve');
  if(!r){
    box.innerHTML = '';
    $('#btTradeCount').textContent = '';
    curveEl.innerHTML = '<div class="bt-empty"><b>还没有跑过回测</b>'
      + '选好条件、区间和持有天数，点右上角「开始回测」。历史日 K 会现拉现算，第一次要等几秒。</div>';
    tradesEl.innerHTML = '<div class="bt-empty">跑完之后，每一笔买入 / 卖出都会列在这里。</div>';
    return;
  }
  if(!r.trades.length){
    box.innerHTML = '';
    curveEl.innerHTML = '';
    $('#btTradeCount').textContent = '';
    tradesEl.innerHTML = '<div class="bt-empty"><b>这段时间没有产生信号</b>'
      + '条件可能偏严，或者区间太短。把阈值放宽一点，或者把区间拉长到 1 年再试。</div>';
    return;
  }

  const st = btStats(r.trades);
  const cls = st.total >= 0 ? 'up' : 'down';

  const cards = [
    { k:'组合收益', v:(st.total>=0?'+':'')+st.total.toFixed(1)+'%',
      s:'按同时持 '+st.avgPos.toFixed(1)+' 只等权分摊', cls },
    { k:'胜率', v:st.winRate.toFixed(1)+'%', s:st.n+' 笔里赚 ' + Math.round(st.n*st.winRate/100) + ' 笔', cls:'' },
    { k:'平均单笔', v:(st.avg>=0?'+':'')+st.avg.toFixed(2)+'%', s:'含 '+BT_FEE+'% 费用', cls: st.avg>=0?'up':'down' },
    { k:'盈亏比', v:st.pf.toFixed(2), s:'平均赚 ' + st.avgWin.toFixed(2) + ' / 亏 ' + st.avgLose.toFixed(2), cls: st.pf>=1.5?'up':'' },
    { k:'最大回撤', v:'-'+st.mdd.toFixed(1)+'%', s:'资金曲线最深处', cls:'down' },
    { k:'交易笔数', v:String(st.n), s:'样本 ' + r.poolSize + ' 只 · ' + r.days + ' 天', cls:'' }
  ];
  box.innerHTML = cards.map(c=>
    '<div class="bt-card"><div class="k">'+c.k+'</div>'
    + '<div class="v '+c.cls+'">'+c.v+'</div>'
    + '<div class="s">'+c.s+'</div></div>'
  ).join('');

  curveEl.innerHTML = btCurveSvg(st.curve);
  $('#btTradeCount').textContent = '最近 200 笔 / 共 ' + st.n + ' 笔';

  const rows = r.trades.slice(0, 200).reverse();
  tradesEl.innerHTML = '<table><thead><tr>'
    + '<th>买入日</th><th>卖出日</th><th>代码</th><th>名称</th>'
    + '<th class="num">买入</th><th class="num">卖出</th><th class="num">持有</th><th class="num">收益</th>'
    + '</tr></thead><tbody>'
    + rows.map(t=>'<tr>'
        + '<td>'+t.buyDate.slice(5)+'</td>'
        + '<td>'+t.sellDate.slice(5)+'</td>'
        + '<td>'+t.code+'</td>'
        + '<td>'+esc(t.name)+'</td>'
        + '<td class="num">'+t.buy.toFixed(2)+'</td>'
        + '<td class="num">'+t.sell.toFixed(2)+'</td>'
        + '<td class="num">'+t.hold+' 天</td>'
        + '<td class="num '+(t.ret>=0?'up':'down')+'">'+(t.ret>=0?'+':'')+t.ret.toFixed(2)+'%</td>'
        + '</tr>').join('')
    + '</tbody></table>';
}

/* 回测页已下线（1.5.20）：这段绑定保留成「有元素才挂」，免得 DOM 删掉后这里直接空指针 */
if($('#btRun')) $('#btRun').addEventListener('click', btRun);
if($('#btStrategy')) $('#btStrategy').addEventListener('change', btNote);
if($('#btDays')) $('#btDays').addEventListener('change', btNote);

/* ================= 策略前瞻：玄学一日榜前三 × T+3 胜率 =================
 * 口径（用户定的）：
 *   1) 五个策略池各取「玄学一日榜」前 3 只 —— 只用一日，不掺 3 天 / 5 天的综合值；
 *   2) 买入价 = 记录日收盘价，卖出价 = 第 3 个交易日收盘价（T+3），涨=胜；
 *   3) 每 3 个交易日一期，**不重叠**：上一期结算完才开下一期。
 * 只存 15 行/期，是因为胜率只需要这 15 只；存「五个池子全量」一天就几百行，攒不了几天。
 * 结算一律用日 K 重算收盘价，不信记下来的快照 —— 中途停牌、复权、记的时候是盘中价，
 * 这些都不该污染统计。
 */
const LS_XP = 'alpha.xprobe';
const XP_MAX = 120;
const XP_HOLD = 3;
const XP_TOP = 3;
const XP_KEYS = [1, 2, 3, 4, 5];
const XP = { list: [], loaded: false, busy: false, tried: '' };

function xpLoad(){
  if(XP.loaded) return;
  XP.loaded = true;
  try{
    const o = JSON.parse(localStorage.getItem(LS_XP) || 'null');
    XP.list = (o && Array.isArray(o.list)) ? o.list.filter(p => p && p.date && p.pools) : [];
  }catch(e){ XP.list = []; }
}
function xpSave(){
  try{ lsSet(LS_XP, JSON.stringify({ v: 1, list: XP.list.slice(-XP_MAX) })); }catch(e){}
}
/* 这一期记在哪天：盘前 / 周末记的是上一交易日，跟「策略历史」同一个口径 */
function xpDay(){ return histTradeDay(); }
/* 只有「那一天的收盘价已经定了」才记账：
 * 收盘后、盘前、周末都算 —— 盘前和周末记的是上一交易日（xpDay 已经这么给了），
 * 那一天的收盘价是确定的；盘中（开盘/午休/集合竞价）记下来的不是收盘价，不记。 */
function xpClosed(){
  const ph = sessionPhase();
  return ph === 'closed' || ph === 'pre' || ph === 'weekend';
}
function xpPoolItem(k){ return ZTP_LIST.concat([B2_ITEM]).filter(x => x.d === k)[0] || { d: k, no: '·', n: '池' + k }; }

/* 池子成员：这里不能走 poolMembers()，它会被搜索框的关键词过滤 —— 记账不认搜索 */
function xpScope(k){
  if(k === 5) return b2Members('');
  return UNIVERSE.filter(s => s.ztLast === k);
}

/* 一个池子的玄学一日榜前 3。
 * 会临时改写 XY 的日期上下文（起卦日 / 目标日 / 连算），算完必须在 finally 里还原 ——
 * 用户可能正开着玄学面板，不能因为记账把人家那屏改了。 */
function xpTop3(k){
  const list = xpScope(k);
  if(!list.length) return [];
  const bak = { at: XY.at, sz: XY.sz, dayList: XY.dayList, target: XY.target, days: XY.days, offset: XY.offset };
  try{
    xyApplyTpl();
    XY.at = new Date();
    XY.sz = xySiZhu(XY.at);
    XY.days = 1;
    XY.offset = 0;
    XY.dayList = xyDayList(XY.at, 1);
    XY.target = XY.dayList[0];
    /* 固定用六爻：五组要横向比胜率，榜单口径必须一以贯之。
     * 面板上切到梅花/周易只影响面板本身，不改记账口径 ——
     * 否则「前三只」的来源一变，前后几期的胜率就不可比了。 */
    const build = xyLiuRow;
    const rows = list.map(s => build(s));
    rows.sort((a, b) => (b.agg.up - a.agg.up) || (b.agg.zt - a.agg.zt));
    return rows.slice(0, XP_TOP).map(r => ({
      code: r.s.code,
      name: r.s.name,
      chg: (r.s.chg === null || r.s.chg === undefined) ? null : +Number(r.s.chg).toFixed(2),
      px: (r.s.price === null || r.s.price === undefined) ? null : +Number(r.s.price).toFixed(2),
      pred: r.agg.up
    }));
  } finally {
    Object.assign(XY, bak);
  }
}

/* 记一期。silent = 自动记（不弹 toast，免得每天开软件都被打扰） */
function xpSnapshot(force, silent){
  xpLoad();
  if(!UNIVERSE.length){ if(!silent) toast('还没拉到行情，等界面加载完再记'); return false; }
  if(!force && !xpClosed()){ if(!silent) toast('收盘后再记 —— 现在记的是盘中价，不是收盘价'); return false; }
  /* ⑤ B+2 要等均线铺完才算得出来。没算完就记，这一期会缺一组 ——
   * 自动记账时直接跳过，下一轮刷新会重试；手动点「记今天」则照记，但会说清楚缺了谁。 */
  if(!B2.ready && !B2.busy){ try{ ensureB2(); }catch(e){} }
  const b2ok = B2.ready || b2Members('').length > 0;
  if(!b2ok && !force){ return false; }
  const date = xpDay();
  if(!date) return false;
  if(XP.list.some(p => p.date === date)){ if(!silent) toast(date + ' 这一期已经记过了'); return false; }
  const pools = {};
  let total = 0;
  XP_KEYS.forEach(k => {
    pools[k] = xpTop3(k);
    total += pools[k].length;
  });
  if(!total){ if(!silent) toast('五个池子都是空的，没东西可记'); return false; }
  XP.list.push({ date: date, at: Date.now(), sys: 'liu', tpl: XY.tpl, pools: pools, settledAt: '' });
  XP.list.sort((a, b) => a.date < b.date ? -1 : 1);
  if(XP.list.length > XP_MAX) XP.list = XP.list.slice(-XP_MAX);
  xpSave();
  renderXp();
  if(!silent){
    toast(b2ok ? ('已记下 ' + date + ' 这一期 · 实得 ' + total + ' 只')
      : (date + ' 已经记下，但 B+2 还没算完均线，这一期只有 4 组'));
  }
  return true;
}

/* 在日 K 里找「记录日那根」，往后数 HOLD 根。
 * 数的是 K 线根数，不是自然日 —— 节假日、停牌都不用自己推。 */
function xpExit(bars, date){
  if(!Array.isArray(bars) || bars.length < XP_HOLD + 1) return null;
  let i = -1;
  for(let k = bars.length - 1; k >= 0; k--){
    if(String(bars[k][0]).slice(0, 10) === date){ i = k; break; }
  }
  if(i < 0 || i + XP_HOLD >= bars.length) return null;
  const c0 = Number(bars[i][2]), c1 = Number(bars[i + XP_HOLD][2]);
  if(!(c0 > 0) || !(c1 > 0)) return null;
  return { ret: +(((c1 / c0) - 1) * 100).toFixed(2), day: String(bars[i + XP_HOLD][0]).slice(0, 10) };
}

/* 结算：一期一次请求，新的先算（网络断了也只影响后面几期） */
async function xpSettle(force){
  xpLoad();
  if(XP.busy) return 0;
  const pend = XP.list.filter(p => force || !p.settledAt);
  if(!pend.length) return 0;
  if(!(window.AlphaData && AlphaData.kline)){ if(force) toast('行情接口还没就绪'); return 0; }
  XP.busy = true;
  const note = $('#xpNote');
  if(note) note.textContent = '正在用日 K 结算…';
  let settled = 0, failed = false;
  for(let i = pend.length - 1; i >= 0; i--){
    const p = pend[i];
    const codes = [];
    XP_KEYS.forEach(k => (p.pools[k] || []).forEach(x => { if(codes.indexOf(x.code) < 0) codes.push(x.code); }));
    if(!codes.length) continue;
    let kl = null;
    try{ kl = await AlphaData.kline(codes, 120) || {}; }
    catch(e){ failed = true; break; }
    let done = 0, all = 0;
    XP_KEYS.forEach(k => (p.pools[k] || []).forEach(x => {
      all++;
      const r = xpExit(kl[x.code], p.date);
      if(r){ x.ret = r.ret; x.exit = r.day; done++; }
      else if(force){ x.ret = null; x.exit = ''; }
    }));
    /* 停牌 / 次新没足够 K 线都算正常，过半能算就认这一期 */
    if(done && done * 2 >= all){ p.settledAt = todayStr(); settled++; }
  }
  XP.busy = false;
  if(settled) xpSave();
  renderXp();
  if(note) note.textContent = '';
  if(failed) toast('日 K 没取到，这一期先挂着');
  else if(!settled && force) toast('还没满 3 个交易日，等 T+' + XP_HOLD + ' 收盘再结算');
  return settled;
}

/* 每天最多走一次：
 * 没有未结算的期 → 收盘后记新一期；有未结算的 → 只结算，不开重叠的新期。 */
async function xpMaybe(){
  xpLoad();
  if(XP.busy) return;
  const today = xpDay();
  if(!today || XP.tried === today) return;
  if(XP.list.some(p => p.date === today)) return;         /* 今天记过 */
  const pend = XP.list.filter(p => !p.settledAt);
  if(pend.length){
    XP.tried = today;
    await xpSettle(false);
    /* 刚结算完、今天还没记 → 这一期就算今天开的（3 天一段，正好接上） */
    if(!XP.list.some(p => !p.settledAt) && !XP.list.some(p => p.date === today) && xpClosed()){
      xpSnapshot(false, true);
    }
    return;
  }
  if(!xpClosed()) return;
  XP.tried = today;
  xpSnapshot(false, true);
}

function xpAgg(){
  xpLoad();
  const per = {};
  XP_KEYS.forEach(k => { per[k] = { n: 0, win: 0, sum: 0, periods: 0, best: null, worst: null }; });
  XP.list.forEach(p => {
    if(!p.settledAt) return;
    XP_KEYS.forEach(k => {
      const arr = (p.pools[k] || []).filter(x => x.ret !== null && x.ret !== undefined);
      if(!arr.length) return;
      const o = per[k];
      o.periods++;
      arr.forEach(x => {
        o.n++; o.sum += x.ret;
        if(x.ret > 0) o.win++;
        if(o.best === null || x.ret > o.best) o.best = x.ret;
        if(o.worst === null || x.ret < o.worst) o.worst = x.ret;
      });
    });
  });
  return per;
}

function renderXp(){
  xpLoad();
  const sum = $('#xpSum'), list = $('#xpList'), note = $('#xpNote');
  if(!sum || !list) return;
  const per = xpAgg();
  const settledN = XP.list.filter(p => p.settledAt).length;

  if(note){
    note.innerHTML = XP.list.length
      ? ('共 <b>' + XP.list.length + '</b> 期 · 已结算 <b>' + settledN + '</b> 期 · 每期 15 只 · 玄学一日榜 · T+' + XP_HOLD + ' 收盘算')
      : '';
  }

  sum.innerHTML = XP_KEYS.map(k => {
    const it = xpPoolItem(k);
    const o = per[k];
    const rate = o.n ? Math.round(o.win / o.n * 100) : null;
    const avg = o.n ? o.sum / o.n : null;
    return '<div class="xp-card">'
      + '<div class="hd"><b>' + esc(it.no + ' ' + it.n) + '</b><em>' + o.periods + ' 期 / ' + o.n + ' 只</em></div>'
      + '<div class="rate">' + (rate === null ? '—' : rate + '<i>% 上涨</i>') + '</div>'
      + '<div class="sub">三日均涨 ' + (avg === null ? '—'
          : '<span class="' + clsOf(avg) + '">' + pct(avg) + '</span>')
        + (o.n ? ' · 最好 ' + pct(o.best) + ' / 最差 ' + pct(o.worst) : '') + '</div>'
      + '</div>';
  }).join('');

  if(!XP.list.length){
    list.innerHTML = '<div class="hist-empty"><b>还没有样本</b>'
      + '口径：每天收盘后把五个策略池的「玄学一日榜」前三名记下来（5×3 = 15 只），'
      + '买入价用记录日收盘价，持有 3 个交易日再结算，每 3 个交易日一期、不重叠。<br>'
      + '榜单固定用<b>六爻</b>（面板上切周易 / 梅花不影响记账口径），这样前后几期才可比。<br>'
      + '今天是第 1 期的起点，第 3 个交易日收盘后这里才会出现胜负；之后每满 3 个交易日开新的一期。<br>'
      + '<span style="opacity:.72">只留最近 ' + XP_MAX + ' 期 · 存在本机 · 不上传</span></div>';
    return;
  }

  list.innerHTML = XP.list.slice().reverse().map((p, idx) => {
    const no = XP.list.length - idx;
    const done = !!p.settledAt;
    const finAll = [];
    XP_KEYS.forEach(k => (p.pools[k] || []).forEach(x => { if(x.ret !== null && x.ret !== undefined) finAll.push(x); }));
    const winAll = finAll.filter(x => x.ret > 0).length;
    const avgAll = finAll.length ? finAll.reduce((a, x) => a + x.ret, 0) / finAll.length : null;

    const head = '<div class="xp-per-h">'
      + '<b>第 ' + no + ' 期</b>'
      + '<span>' + esc(p.date) + ' 收盘买入' + (done ? ' → T+' + XP_HOLD + ' 收盘结算' : '') + '</span>'
      + '<span class="tag ' + (done ? 'done' : 'wait') + '">'
        + (done ? '已结算 ' + winAll + '/' + finAll.length + (avgAll === null ? '' : ' · 均 ' + pct(avgAll)) : '等 T+' + XP_HOLD) + '</span>'
      + '<span style="margin-left:auto;opacity:.55">' + esc(XY_SYS_NAME[p.sys || 'liu'] || '六爻')
        + ' · 每组前 ' + XP_TOP + '</span>'
      + '</div>';

    const cols = XP_KEYS.map(k => {
      const it = xpPoolItem(k);
      const arr = p.pools[k] || [];
      const fin = arr.filter(x => x.ret !== null && x.ret !== undefined);
      const win = fin.filter(x => x.ret > 0).length;
      const body = arr.length ? arr.map(x => '<div class="xp-row" title="'
          + esc(x.name + ' ' + x.code + ' · 玄学一日上涨概率 ' + (x.pred == null ? '—' : x.pred + '%')
              + (x.ret == null ? '' : ' · T+' + XP_HOLD + ' 收盘 ' + pct(x.ret) + (x.exit ? '（' + x.exit + '）' : '')))
          + '"><span class="nm">' + esc(nameFix(x.code, x.name)) + '<em>' + esc(x.code) + '</em></span>'
          + '<span class="pred">' + (x.pred == null ? '—' : x.pred + '%') + '</span>'
          + '<span class="v ' + (x.ret == null ? 'wait' : clsOf(x.ret)) + '">'
          + (x.ret == null ? '—' : pct(x.ret)) + '</span></div>').join('')
        : '<div class="xp-row"><span class="nm" style="opacity:.5">这一期这池是空的</span></div>';
      return '<div class="xp-col"><h5><span>' + esc(it.no + ' ' + it.n) + '</span>'
        + '<i>' + (fin.length ? win + '/' + fin.length : '—') + '</i></h5>' + body + '</div>';
    }).join('');

    return '<div class="xp-per">' + head + '<div class="xp-cols">' + cols + '</div></div>';
  }).join('');
}

function xpInit(){
  const a = $('#xpSnap'), b = $('#xpSettle');
  if(a) a.addEventListener('click', () => xpSnapshot(true));
  if(b) b.addEventListener('click', () => xpSettle(true));
}

/* ---------------- 悬浮提示：不用原生 title ----------------
 * 原生 tooltip 在深色界面里是系统画的白底黑字 —— 那个框由系统画，CSS 改不了。
 * 所以整个主界面（.app）都改用自己画的 #xyTip，颜色跟面板一致。
 *
 * 做法：鼠标一碰到就把 title 摘掉存进 data-tip。
 * 浏览器要悬停约 1 秒才弹原生框，这一下在它前面，白框根本来不及出现。
 * 摘是惰性的（碰到哪条摘哪条），所以动态渲染出来的行也自动覆盖，不用每处都改。
 * 片头与免责弹层在 .app 外面，不受影响。
 */
const XYTIP = { el: null };

function xyTipBox(){
  if(XYTIP.el) return XYTIP.el;
  const d = document.createElement('div');
  d.id = 'xyTip';
  document.body.appendChild(d);
  XYTIP.el = d;
  return d;
}

function xyTipShow(el, x, y){
  const txt = el.dataset.tip || '';
  if(!txt){ xyTipHide(); return; }
  const b = xyTipBox();
  b.textContent = txt;
  b.classList.add('on');
  /* 先归零再量：否则上一次的位置会参与这一轮的尺寸判断 */
  b.style.left = '0px';
  b.style.top = '0px';
  const r = b.getBoundingClientRect();
  const pad = 14;
  let lx = x + pad, ly = y + pad;
  if(lx + r.width > innerWidth - 8) lx = Math.max(8, x - r.width - pad);
  if(ly + r.height > innerHeight - 8) ly = Math.max(8, y - r.height - pad);
  b.style.left = Math.round(lx) + 'px';
  b.style.top = Math.round(ly) + 'px';
}

function xyTipHide(){
  if(XYTIP.el) XYTIP.el.classList.remove('on');
}

if(!window.__xyTipBound){
  window.__xyTipBound = 1;
  document.addEventListener('mouseover', e => {
    const t = e.target;
    if(!t || !t.closest) return;
    /* 还在带 title 的元素上：先把它摘下来 */
    const raw = t.closest('.app [title]');
    if(raw){
      raw.dataset.tip = raw.getAttribute('title');
      raw.removeAttribute('title');
    }
    const el = t.closest('.app [data-tip]');
    if(el) xyTipShow(el, e.clientX, e.clientY);
    else xyTipHide();
  }, true);

  /* 同一行内部移动也会冒 mouseout，用 relatedTarget 挡掉，免得一直闪 */
  document.addEventListener('mouseout', e => {
    const t = e.target;
    if(!t || !t.closest) return;
    const el = t.closest('.app [data-tip]');
    if(!el) return;
    const to = e.relatedTarget;
    if(to && el.contains(to)) return;
    xyTipHide();
  }, true);

  /* 滚动 / 点击 / 面板关掉时立刻收起，别让它悬在那儿挡路 */
  document.addEventListener('scroll', xyTipHide, true);
  document.addEventListener('mousedown', xyTipHide, true);
  window.addEventListener('resize', xyTipHide);
}

/* ---------------- 联系方式：点一下复制 ----------------
 * 「关于」和免责弹层里那串号码带 data-copy。桌面窗口里选中复制不算顺手，
 * 点一下直接进剪贴板，加好友时不用手抄。
 * 优先用 clipboard API（127.0.0.1 是安全上下文，能用）；
 * 万一被拒（老内核 / 权限策略），退回 textarea + execCommand。
 */
function cnLegacyCopy(v){
  try{
    const ta = document.createElement('textarea');
    ta.value = v;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    return true;
  }catch(e){ return false; }
}

if(!window.__cnCopyBound){
  window.__cnCopyBound = 1;
  /* 用捕获阶段：设置层里有几处会 stopPropagation，冒泡收不到 */
  document.addEventListener('click', e => {
    const c = e.target && e.target.closest ? e.target.closest('[data-copy]') : null;
    if(!c) return;
    const v = c.dataset.copy;
    if(!v) return;
    e.preventDefault();

    /* clipboard 的 Promise 在某些环境（无焦点窗口、权限策略）会一直不 resolve，
     * 所以给个 300ms 的兜底：没等到结果就直接走 execCommand，别让点击像没反应。 */
    let done = false;
    const finish = viaApi => {
      if(done) return;
      done = true;
      if(!viaApi) cnLegacyCopy(v);
      if(typeof toast === 'function') toast('已复制：' + v);
    };
    if(navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(v).then(() => finish(true), () => finish(false));
      setTimeout(() => finish(false), 300);
    }else{
      finish(false);
    }
  }, true);
}

/* ================= 启动 ================= */
/* 主题要在第一帧之前定下来，否则浅色主题的用户每次打开都会先闪一下黑屏。
 * 主脚本还在几百行后面，这里只能自己读一次 localStorage（键名和 LS_SET 一致）。 */
(function themeFirstPaint(){
  try{
    const raw = JSON.parse(localStorage.getItem('alpha.settings') || 'null');
    const t = (raw && raw.ui && raw.ui.theme) || 'dark';
    if(t !== 'dark'){
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = 'light';
    }
  }catch(e){}
})();

(async function init(){
  /* A 版先问一次授权状态（一次本地请求，两个闸门共用）：
   *   · 版本截止日 —— 服务端按 exe 文件时间 + 3 天算，不走 VER_TTL 表；
   *   · 兑换码是否激活、还剩几天。
   * 非 A 版 licState() 直接返回 null，下面两个闸门都按老路走。 */
  const LICST = await licState();

  /* 第一道：版本闸门。不过就停在这儿，片头都不播，别让人以为还能用 */
  const GATE = verGate(LICST);
  if(!GATE.ok){ verGateShow(GATE); return; }

  /* 第二道：兑换码。A 版没激活就停在激活页，不进主界面、不播片头 */
  if(isEdA() && !(LICST && LICST.active)){
    licShow(LICST || { offline: true });
    return;
  }

  if(GATE.left !== null && GATE.left <= 7){
    setTimeout(()=>toast('这个包还剩 ' + GATE.left + ' 天，到期会自动停用，记得换新版'), 6000);
  }
  /* 兑换码剩余天数单独提醒：它跟版本到期不是同一天，容易混 */
  if(LICST && LICST.active && LICST.left > 0 && LICST.left <= 2){
    setTimeout(()=>toast('兑换码还剩 ' + LICST.left + ' 天，到期前找作者换新码'), 9000);
  }

  /* 片头先跑起来：不依赖任何网络请求，越早起播越好。
   * 后面的数据加载在它播的同时进行，播完正好能进界面。 */
  introInit();

  /* 新窗口（独立配置目录）第一次打开时，先把本机 store.json 里的设置捞回来，
   * 必须放在 readSettings / rvBoot / ladInit 之前，否则它们读到的还是空值 */
  const restored = await storeHydrate();
  if(restored){
    SET = readSettings();
    setTimeout(()=>toast('已从本机配置恢复自选与策略'), 600);
  }

  /* 内置名称表要在第一批行情渲染之前灌进去：扶摇不带名称，
   * 晚一步就是满屏「920085 920085」。读的是本地文件，几十毫秒。 */
  try{ await builtinNames(); }catch(e){}

  /* 同花顺板块在后台拉，不挡启动：它要出网、可能要一两秒，
   * 而看盘页切过去的时候往往已经好了。拉到了再顺手重绘一次。 */
  boardThsLoad().then(ok=>{
    if(ok && typeof VIEW !== 'undefined' && VIEW === 'market'){ try{ renderMarket(); }catch(e){} }
  });
  storeStart();
  applyScale(getUiScale());
  applyTheme(SET.ui.theme);
  applySettings();
  try{
    /* 启动一律回到「分池」：四个策略四列并排、同时展示，不用先点哪一条才出结果。
     * 之前这里会从 localStorage 恢复上次选的模式，只要点过一次「列表」，
     * 之后每次打开都停在列表，四列视图就被藏起来 —— 看着像功能丢了。
     * 「列表」仍然可以点，但只对当次有效，不再记忆。 */
    state.resMode = 'pool';
    try{ localStorage.removeItem(RM_KEY); }catch(e){}
    applyResMode();
  }catch(e){ /* 界面还没就绪就用默认值 */ }
  rvBoot();
  ladInit();
  histInit();          /* 策略历史：日期条切换、点票跳详情、手动重算 */
  xpInit();            /* 策略前瞻：记今天 / 手动结算 */
  wgLoad();            /* 自选分组：老数据没有这个键也能正常起来 */
  renderWatch();
  aiRenderCtx();
  aiRenderQuick();
  aiRenderMsgs();
  /* 等密钥读完再决定用哪个源：secrets.json 里有 Key 的源才算「已配置」 */
  await loadSecrets(true);

  /* 心跳：窗口开着就一直打；顺便探测本机服务还在不在。
     URL 上的 w 是开窗时服务端塞的标记，原样带回，服务端才认得出
     「是我刚开的那个窗口在打心跳」，而不是别处残留的标签页。 */
  const WIN_TOKEN = new URLSearchParams(location.search).get('w') || '';
  let svcDown = false;
  const beat = async ()=>{
    try{
      const r = await fetch(aiRoot() + '/api/ping?hb=1' + (WIN_TOKEN ? '&w=' + encodeURIComponent(WIN_TOKEN) : ''), { cache:'no-store' });
      if(!r.ok) throw new Error('bad');
      const j = await r.json().catch(()=>null);
      if(j && (j.edition || '') !== EDITION){ EDITION = j.edition || ''; applyEdition(); }
      if(svcDown){ svcDown = false; const el = $('#svcDown'); if(el) el.remove(); }
    }catch(e){
      if(svcDown) return;
      svcDown = true;
      if($('#svcDown')) return;
      const el = document.createElement('div');
      el.id = 'svcDown';
      el.style.cssText = 'position:fixed;left:50%;bottom:22px;transform:translateX(-50%);z-index:99;'
        + 'display:flex;align-items:center;gap:10px;padding:9px 14px;border-radius:9px;'
        + 'background:rgba(30,16,18,.96);border:1px solid rgba(240,69,90,.45);color:#ffb3bb;'
        + 'font-size:12.5px;box-shadow:0 8px 26px rgba(0,0,0,.5)';
      el.innerHTML = '<span>本机服务已断开，行情和接口都拿不到</span>'
        + '<button style="border:1px solid rgba(240,69,90,.5);background:rgba(240,69,90,.16);'
        + 'color:#ffd7dc;border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer">重新连接</button>';
      el.querySelector('button').addEventListener('click', ()=>location.reload());
      document.body.appendChild(el);
    }
  };
  beat();
  setInterval(beat, 20000);
  startAutoRefresh();
  try{
    const saved = JSON.parse(localStorage.getItem('alpha.strategy')||'null');
    if(saved && Array.isArray(saved.conds)){
      /* 同一个条件写两遍不会让结果更准，只会让人看不懂自己在筛什么。
       * 老版本手滑加重复的情况挺常见，读进来先并一遍。 */
      state.conds = dedupeConds(saved.conds);
      state.logic = saved.logic || 'AND';
      state.weights = Object.assign(state.weights, saved.weights||{});
      state.stgMode = saved.stgMode === 'expr' ? 'expr' : 'visual';
      state.expr = typeof saved.expr === 'string' ? saved.expr : '';
    }
  }catch(err){}
  renderConds();
  renderWeights();
  STG_EXPR = STG_DSL.parse(state.expr || '');
  setStgMode(state.stgMode);          /* 恢复上次用的模式（可视化 / 表达式） */

  /* 启动：没配置就老老实实空着，不自动接任何源、也不放内置假数据。
   * 「已配置」= 这个源有 Key。有 Key 就自动接管，用户不用再点一次。 */
  const cfg = AlphaData.getConfig();
  if(!cfg.type){
    const auto = autoPickSource(cfg);
    if(auto){ cfg.type = auto; AlphaData.saveConfig(cfg); }
  }
  if(!cfg.type){
    failSource(cfg, null);
    showSrcNotice('打开「设置 → 数据源」填一个 API Key（扶摇 / TdxQuant / TickFlow），或者手动启用免 Key 的新浪源，之后才会有行情。');
  }else{
    paintSrcBadge(cfg);
    await applySource(cfg, true);
  }

  const h = location.hash || '';
  if(h.indexOf('#v=') === 0){
    setView(h.slice(3));
  }else if(h.indexOf('#settings') === 0){
    openSettings((h.split('=')[1] || 'net').split('&')[0]);
    if(h.indexOf('adv') > 0){
      $('#aiAdvBody').hidden = false;
      $('#aiAdvHead').classList.add('open');
    }
  }else if(h.indexOf('#source') === 0){
    openSettings('source');
    const t = h.split('=')[1];
    if(t && AlphaData.meta[t]) setTab(t);
  }
})();

/* ============================================================
   手机端外壳（1.5.20）：底部 5 格 + 全部功能抽屉 + 条件摘要条
   桌面不走这条路：这些元素被 CSS 藏掉，函数里也有 matchMedia 兜底。
   ============================================================ */
const MOB_MAIN = ['screen','market','watch','review'];

/* 底部 5 格跟着当前页高亮；二级页（精灵/板块/策略池…）算在「更多」里 */
function mobSync(v){
  const bar = $('#mobBar');
  if(!bar) return;
  const key = MOB_MAIN.indexOf(v) >= 0 ? v : 'more';
  bar.querySelectorAll('button[data-mob]').forEach(b=>{
    b.classList.toggle('on', b.dataset.mob === key);
  });
  const more = $('#mobMore');
  if(more) more.querySelectorAll('.mm-grid button[data-mob]').forEach(b=>{
    b.classList.toggle('on', b.dataset.mob === v);
  });
  /* 选股页在手机上用「策略交互」顶掉「执行筛选」：
   * 分池视图里没有条件面板，重新筛选本来也无事可做；
   * 别的页面（行情/自选/复盘）照旧留着执行筛选。 */
  const narrow = window.matchMedia('(max-width:900px)').matches;
  const swap = narrow && v === 'screen';
  const run = $('#btnRun'), txy = $('#topXy');
  if(run) run.style.display = swap ? 'none' : '';
  if(txy) txy.style.display = swap ? '' : 'none';
}

/* 条件摘要：收起时也要能一眼看出「几条、什么逻辑」。
 * 选股页走的是「分池视图」，条件面板本来就被 applyResMode() 藏了 ——
 * 这时候摘要条没有可展开的东西，直接一起藏掉，把 42px 还给票列表。 */
function cfSync(){
  const box = document.querySelector('.cond-top');
  const v = $('#cfVal'), lg = $('#cfLogic'), btn = $('#cfToggle');
  const fold = $('#condFold');
  if(!box || !v) return;
  const pane = $('#paneCond');
  if(fold) fold.style.display = (pane && !pane.hidden) ? '' : 'none';
  const n = (state.conds || []).length;
  v.textContent = n ? (n + ' 条') : '全市场';
  if(lg){
    lg.textContent = state.logic === 'OR' ? '任一满足' : '全部满足';
    lg.style.display = n ? '' : 'none';
  }
  if(btn){
    const folded = box.classList.contains('fold');
    btn.innerHTML = (folded ? '展开' : '收起') + '<i class="cf-ar">&#9662;</i>';
  }
}

(function mobShell(){
  const bar = $('#mobBar'), more = $('#mobMore');
  if(!bar || !more) return;
  const wide = () => !window.matchMedia('(max-width:900px)').matches;
  const closeMore = () => more.classList.remove('on');

  bar.addEventListener('click', e=>{
    const b = e.target.closest('button[data-mob]');
    if(!b) return;
    if(b.dataset.mob === 'more'){ more.classList.add('on'); mobSync(VIEW); return; }
    setView(b.dataset.mob);
  });

  more.addEventListener('click', e=>{
    if(e.target.closest('[data-mm="close"]')){ closeMore(); return; }
    const mb = e.target.closest('button[data-mob]');
    if(mb){ closeMore(); setView(mb.dataset.mob); return; }
    const ac = e.target.closest('button[data-act]');
    if(!ac) return;
    closeMore();
    if(ac.dataset.act === 'settings') openSettings('net');
    else if(ac.dataset.act === 'guide'){ const g = $('#btnGuide'); if(g) g.click(); }
    else if(ac.dataset.act === 'xy'){
      /* 玄学面板是贴着 .main 定位的：在别的页面上点会算出 0×0 的矩形，
       * 所以先回选股页，等一帧再起卦。 */
      setView('screen');
      setTimeout(()=>{ const x = $('#xyBtn'); if(x) x.click(); }, 80);
    }
  });

  /* 条件区：手机上默认收起，把第一屏让给结果表；桌面永远展开 */
  const box = document.querySelector('.cond-top');
  const tg = $('#cfToggle');
  if(tg && box){
    tg.addEventListener('click', ()=>{
      box.dataset.touched = '1';
      box.classList.toggle('fold');
      cfSync();
    });
  }
  if(box){
    if(wide()) box.classList.remove('fold');
    else if(!box.dataset.touched) box.classList.add('fold');
    cfSync();
  }
  window.addEventListener('resize', ()=>{
    if(box && wide()) box.classList.remove('fold');
    mobSync(VIEW);            /* 窗口拉宽/收窄时，顶栏那颗按钮要跟着换回来 */
  });

  /* 策略池 chip 条：桌面不建，手机上一屏一个池 + 5 个 chip 直达 */
  const poolBox = $('#pools');
  if(poolBox){
    poolBox.addEventListener('scroll', ()=>{ mobChipSync(); }, {passive:true});
    document.addEventListener('click', e=>{
      const b = e.target.closest('.pool-chips button');
      if(!b || !poolBox) return;
      const first = poolBox.querySelector('.pool');
      if(!first) return;
      const step = first.getBoundingClientRect().width;
      try{ poolBox.scrollTo({left:Number(b.dataset.pi) * step, behavior:'smooth'}); }
      catch(err){ poolBox.scrollLeft = Number(b.dataset.pi) * step; }
    });
  }

  mobSync(VIEW);
})();

/* ============ 市场快讯条（金十 + 财联社） ============
 * 选股页顶部那条。左半边金十（flash_newest.js），右半边财联社电报
 * （get_roll_list，接口要签名，见 server.js 的 /api/cls），两边都走本地代理、免 Key。
 * 顶栏那一行是两家混在一起按北京时间倒序轮播，每 5.2 秒换一条；
 * 鼠标移上去展开成两栏，面板开着的时候不换。
 * 某一家挂了不影响另一家：那边空就只显示这一边，顶栏也不会整条消失。
 */
const J10 = { jin: [], cls: [], mix: [], i: 0, tick: null, poll: null, open: false, busy: false };

/* 两家的消息合成一条流给顶栏用。at 是「YYYY-MM-DD HH:mm」，
 * 字典序就是时间序，不用再解析成 Date。 */
function j10Mix(){
  J10.jin.forEach(x => { x.src = 'jin'; });
  J10.cls.forEach(x => { x.src = 'cls'; });
  /* 只取最新的 24 条轮播：两家合起来 40 多条，一圈要转四分钟，
   * 轮到一半消息已经过期了。24 条 × 5.2 秒 ≈ 两分钟一圈。 */
  J10.mix = J10.jin.concat(J10.cls)
    .sort((p, q) => String(q.at || '').localeCompare(String(p.at || '')))
    .slice(0, 24);
  J10.i = 0;
}

function j10Paint(){
  const line = $('#j10Line'), tm = $('#j10Time'), tag = $('#j10Src');
  if(!line || !J10.mix.length) return;
  const it = J10.mix[J10.i % J10.mix.length];
  if(tm) tm.textContent = it.time || '';
  if(tag){
    const isCls = it.src === 'cls';
    tag.textContent = isCls ? '财联社' : '金十';
    tag.classList.toggle('cls', isCls);
  }
  /* 先淡出再换字：直接换会像闪了一下 */
  line.classList.add('fade');
  setTimeout(()=>{
    /* 财联社那条正文开头都是「财联社11月7日电，…」，顶栏只有一行，
     * 用标题比用正文省字，也更像一条消息。 */
    const t = (it.src === 'cls' && it.title) ? it.title : it.text;
    line.innerHTML = it.hot ? '<b>' + esc(t) + '</b>' : esc(t);
    line.classList.remove('fade');
  }, 170);
}

function j10Items(list, empty){
  if(!list.length) return '<div class="j10-empty">' + empty + '</div>';
  return list.map(x =>
    '<div class="j10-item' + (x.hot ? ' hot' : '') + '" title="' + esc(x.title || x.text) + '">'
    + '<span class="t">' + esc(x.time) + '</span>'
    + '<span class="c">' + (x.title ? '<b>' + esc(x.title) + '</b>' + esc(x.text) : esc(x.text)) + '</span>'
    + '</div>').join('');
}

function j10Panel(){
  const a = $('#j10List'), b = $('#j10List2');
  if(a){ a.innerHTML = j10Items(J10.jin, '金十暂时没取到'); a.scrollTop = 0; }
  if(b){ b.innerHTML = j10Items(J10.cls, '财联社暂时没取到'); b.scrollTop = 0; }
  const n1 = $('#j10N1'), n2 = $('#j10N2');
  if(n1) n1.textContent = J10.jin.length ? J10.jin.length + ' 条' : '—';
  if(n2) n2.textContent = J10.cls.length ? J10.cls.length + ' 条' : '—';
}

async function j10Get(url){
  try{
    const r = await fetch(url, { cache: 'no-store' });
    const j = await r.json();
    return (j && j.ok && Array.isArray(j.items)) ? j.items : null;
  }catch(e){ return null; }
}

async function j10Load(){
  if(J10.busy) return;
  J10.busy = true;
  try{
    /* 并发拉，谁都拖不住谁；某一路失败就保留上一次的内容，不清空 */
    const got = await Promise.all([ j10Get('/api/jin10?n=24'), j10Get('/api/cls?n=20') ]);
    if(got[0] && got[0].length) J10.jin = got[0];
    if(got[1] && got[1].length) J10.cls = got[1];
    if(!J10.jin.length && !J10.cls.length) return;

    j10Mix();
    const bar = $('#j10Bar');
    if(bar){
      bar.hidden = false;
      /* 条子接管了这行的空位，把 .stg-head 里那个 .spacer 收掉，
         否则两个 flex 平分，「策略交互」会漂到中间 */
      const head = bar.closest('.stg-head');
      if(head) head.classList.add('has-j10');
    }
    const st = $('#j10Stamp');
    if(st){
      /* 快讯里的时间是北京时间。设备不在东八区（模拟器默认 UTC）时，
       * 直接取本地时间会得到「更新 08:13」配「16:13 的消息」，像坏了。
       * 这里先折算成 UTC 再固定 +8。 */
      const n = new Date();
      const bj = new Date(n.getTime() + (n.getTimezoneOffset() + 480) * 60000);
      st.textContent = '更新 ' + ('0' + bj.getHours()).slice(-2) + ':' + ('0' + bj.getMinutes()).slice(-2);
    }
    j10Paint();
    j10Panel();
  }catch(e){ /* 取不到就保持原样，别弹提示打断看盘 */ }
  finally { J10.busy = false; }
}

(function j10Boot(){
  const bar = $('#j10Bar');
  if(!bar) return;
  /* 手机没有真 hover：安卓点一下会先补一个 mouseenter 再派 click，
   * 两个一起绑就会「开了又被自己点掉」。触屏只认 click。 */
  const TOUCH = window.matchMedia && window.matchMedia('(hover:none)').matches;
  if(!TOUCH){
    bar.addEventListener('mouseenter', ()=>{ J10.open = true; j10Panel(); });
    bar.addEventListener('mouseleave', ()=>{ J10.open = false; });
  }
  /* 点一下把面板钉住：桌面不想一直压着鼠标的时候用；手机就是唯一的开合方式 */
  bar.addEventListener('click', e=>{
    if(e.target.closest('.j10-pop')) return;
    const on = bar.classList.toggle('open');
    J10.open = on;
    if(on) j10Panel();
  });
  j10Load();
  J10.tick = setInterval(()=>{
    if(J10.open || J10.mix.length < 2) return;
    J10.i = (J10.i + 1) % J10.mix.length;
    j10Paint();
  }, 5200);
  J10.poll = setInterval(j10Load, 60000);
})();

/* ============ 从左往右划 = 返回（安卓 / iOS PWA 通用） ============
 * WebView 里没有浏览器的「后退」按钮，安卓的返回键也只在原生侧有 ——
 * 手指从左边往右划一下就能退出当前这一层，是手机上最省事的那个动作。
 *
 * 顺序按「谁盖在最上面」来：临时菜单 → 设置 → 排名弹层 → 玄学 → AI →
 * 精灵规则抽屉 → 全部功能抽屉 → 个股详情 → 二级页回选股。
 * 一个都没开就不拦，让这一下白划。
 */
function appBack(){
  const q = s => document.querySelector(s);
  if(q('#rankBox')){ closeRank(); return true; }
  const st = q('#settings');
  if(st && st.classList.contains('show')){ closeSettings(); return true; }
  if(typeof XY !== 'undefined' && XY.open){ xyClose(); return true; }
  if(typeof AI_UI !== 'undefined' && AI_UI.open){ aiClose(); return true; }
  if(q('.sp-rules.open')){ spClose(); return true; }
  const mm = q('#mobMore');
  if(mm && mm.classList.contains('on')){ mm.classList.remove('on'); return true; }
  const j10 = q('#j10Bar');
  if(j10 && j10.classList.contains('open')){ j10.classList.remove('open'); J10.open = false; return true; }
  const sd = q('#sdDrawer');
  if(sd && !sd.hidden){ sdClose(); return true; }
  /* 二级页（策略历史 / 板块 / 精灵 / 策略池…）一律回选股。
   * 选股本身是首页，回不去 —— 这时候不动作。 */
  if(typeof VIEW !== 'undefined' && VIEW !== 'screen'){ setView('screen'); return true; }
  return false;
}

(function backGesture(){
  /* 起手区给到 56px：安卓的全面屏手势会吃掉最外侧 20dp 左右，
   * 只认 24px 的话手指常常刚起手就被系统接走了。
   * 另外整屏右划超过 110px 也认 —— 卡片上划一下同样能返回。 */
  const EDGE = 56, MIN_X = 80, FAR_X = 110;
  /* 这些容器自己吃横滑，不能拿来当返回手势 */
  const HSCROLL = '.hist-seg,.xy-pick,.xy-pan-h,.xy-pan-r,.xy-sys,.pool-chips,.set-nav,.seg,.tabs,.src-tabs,.sp-chips';
  let sx = 0, sy = 0, armed = false, fired = false;

  const narrow = () => window.matchMedia('(max-width:900px)').matches;

  document.addEventListener('touchstart', e=>{
    fired = false;
    armed = false;
    if(!narrow() || e.touches.length !== 1) return;
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY;
    /* 从左边沿起手，或者干脆整屏都能起手（位移门槛更高） */
    armed = t.clientX <= EDGE ? 1 : 2;
    const el = e.target;
    if(armed && el && el.closest && el.closest(HSCROLL)) armed = 0;
  }, {passive:true});

  document.addEventListener('touchmove', e=>{
    if(!armed || fired || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if(dx <= 0) return;
    /* 竖着划就交还给页面滚动，别跟列表抢 */
    if(Math.abs(dy) > Math.abs(dx) + 14){ armed = 0; return; }
    const need = armed === 1 ? MIN_X : FAR_X;
    if(dx >= need && Math.abs(dy) < 72){
      fired = true; armed = 0;
      appBack();
    }
  }, {passive:true});

  document.addEventListener('touchend', ()=>{ armed = 0; }, {passive:true});
})();

/* 短线精灵的手机外壳：⚙ 展开扫描设置、规则栏改成底部抽屉。
 * 桌面上这两颗按钮是 display:none、抽屉的 .open 也没有对应样式，
 * 所以这里在桌面等于一段空转，不用再写 matchMedia 分支。 */
(function spShell(){
  const gear = $('#spGear'), opts = $('#spOpts');
  if(gear && opts) gear.addEventListener('click', ()=>{
    gear.classList.toggle('on', opts.classList.toggle('on'));
  });

  const rb = $('#spRuleBtn'), rules = $('#spRules'), mask = $('#spMask');
  if(rb && rules) rb.addEventListener('click', ()=>{
    const on = rules.classList.toggle('open');
    rb.classList.toggle('on', on);
    if(mask) mask.classList.toggle('on', on);
  });
  if(mask) mask.addEventListener('click', ()=>spClose());
})();

/* 顶栏那颗「☯ 策略交互」（手机）：和条件区那颗同一个动作，只是换了个位置 */
(function topXyBind(){
  const b = $('#topXy');
  if(!b) return;
  b.addEventListener('click', ()=>{ const x = $('#xyBtn'); if(x) x.click(); });
})();

/* 历史页右上角那颗「策略交互」：同样借 #xyBtn 的动作。
 * 但玄学面板（#xy）是贴在选股页结果区上的（位置由 xyFit 算），
 * 它跟着 .view-screen 一起被藏 —— 在历史页直接点，只会亮个灯、面板看不见。
 * 所以先切回选股页，等布局落定再起卦。80ms 是给 setView 的。 */
(function histXy2Bind(){
  const b = $('#histXy2');
  if(!b) return;
  b.addEventListener('click', ()=>{
    const x = $('#xyBtn');
    if(!x) return;
    const opening = !(typeof XY !== 'undefined' && XY.open);
    if(!opening){ x.click(); b.classList.remove('on'); return; }
    const away = typeof VIEW !== 'undefined' && VIEW !== 'screen';
    if(away) setView('screen');
    setTimeout(()=>{ x.click(); b.classList.add('on'); }, away ? 80 : 0);
  });
})();

/* 收掉精灵页的两个浮层（切页时由 setView 调） */
function spClose(){
  const rules = $('#spRules'), mask = $('#spMask'), rb = $('#spRuleBtn');
  if(rules) rules.classList.remove('open');
  if(mask) mask.classList.remove('on');
  if(rb) rb.classList.remove('on');
}

/* 把 5 个池名做成 chip，挂在 #poolBar 里（桌面直接删掉，不留垃圾节点） */
function mobPoolChips(){
  const bar = $('#poolBar'), box = $('#pools');
  if(!bar || !box) return;
  let chips = bar.querySelector('.pool-chips');
  if(window.innerWidth > 900){ if(chips) chips.remove(); return; }
  const pools = [].slice.call(box.querySelectorAll('.pool'));
  if(!pools.length){ if(chips) chips.remove(); return; }
  if(!chips){
    chips = document.createElement('div');
    chips.className = 'pool-chips';
    bar.insertBefore(chips, bar.firstChild);
  }
  chips.innerHTML = pools.map((p, i)=>{
    const t = p.querySelector('.pool-h b');
    const n = p.querySelector('.pool-h em');
    return '<button data-pi="' + i + '">' + (t ? t.textContent.trim() : ('池 ' + (i + 1)))
      + (n ? '<em>' + n.textContent.trim() + '</em>' : '') + '</button>';
  }).join('');
  mobChipSync();
}

function mobChipSync(){
  const box = $('#pools'), chips = document.querySelector('.pool-chips');
  if(!box || !chips) return;
  const first = box.querySelector('.pool');
  if(!first) return;
  const step = first.getBoundingClientRect().width;
  if(!step) return;
  const i = Math.round(box.scrollLeft / step);
  chips.querySelectorAll('button').forEach((b, k)=>b.classList.toggle('on', k === i));
}
