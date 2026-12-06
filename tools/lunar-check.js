/* 农历验证脚本：独立跑，确认 2026-09-24 = 八月十四 */
function xySunLon(jd){
  const T  = (jd - 2451545) / 36525;
  const L0 = 280.46646 + 36000.76983 * T + 0.0003032 * T * T;
  const M  = (357.52911 + 35999.05029 * T - 0.0001537 * T * T) * Math.PI / 180;
  const C  = (1.914602 - 0.004817 * T - 0.000014 * T * T) * Math.sin(M)
           + (0.019993 - 0.000101 * T) * Math.sin(2 * M)
           + 0.000289 * Math.sin(3 * M);
  return (((L0 + C) % 360) + 360) % 360;
}
const xyJD = ms => ms / 86400000 + 2440587.5;
const xyFromJD = jd => new Date((jd - 2440587.5) * 86400000);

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
/* 朔所在的北京日期（当天 0 点的 JD，北京时） */
function xyNewMoonDay(k){
  const jdUT = xyNewMoonJDE(k) - 0.0008;      /* 力学时 → UT，ΔT 约 69 秒 */
  const jdBJ = jdUT + 8 / 24;
  return Math.floor(jdBJ - 0.5) + 0.5;
}
/* 太阳视黄经到达 lon 的北京时刻（JD，北京时） */
function xySunLonTime(year, lon){
  let lo = xyJD(new Date(year, 11, 15).getTime()) + 8 / 24 - 20;
  let hi = lo + 40;
  const f = jd => { let d = xySunLon(jd - 8 / 24) - lon; while(d > 180) d -= 360; while(d < -180) d += 360; return d; };
  /* 先粗扫找跨零点，再二分 */
  let prev = f(lo), a = lo, b = hi;
  for(let t = lo + 0.5; t <= hi; t += 0.5){
    const cur = f(t);
    if(prev < 0 && cur >= 0){ a = t - 0.5; b = t; break; }
    prev = cur;
  }
  for(let i = 0; i < 60; i++){ const mid = (a + b) / 2; if(f(mid) < 0) a = mid; else b = mid; }
  return (a + b) / 2;
}
function xyHasZhongQi(k){
  const a = xyNewMoonDay(k), b = xyNewMoonDay(k + 1);
  let L0 = xySunLon(a - 8 / 24), L1 = xySunLon(b - 8 / 24);
  if(L1 < L0) L1 += 360;
  /* 中气在 330°、0°、30°… 每 30° 一个；区间内是否存在 30° 的整数倍 */
  return Math.floor(L1 / 30) >= Math.ceil(L0 / 30);
}
function xyLunar(date){
  const jdBJ = xyJD(date.getTime()) + 8 / 24;
  let k = Math.round((jdBJ - 2451550.09766) / 29.530588861);
  while(xyNewMoonDay(k + 1) <= jdBJ) k++;
  while(xyNewMoonDay(k) > jdBJ) k--;
  const start = xyNewMoonDay(k);
  const day = Math.floor(jdBJ - start) + 1;

  /* 找含冬至的月（十一月）：从 k 往前找，冬至落在 [朔, 下一朔) 内 */
  let wsK = -1, wsYear = 0;
  for(let i = 0; i <= 15; i++){
    const kk = k - i;
    const a = xyNewMoonDay(kk), b = xyNewMoonDay(kk + 1);
    const gyr = xyFromJD(a + 8 / 24).getUTCFullYear();
    for(const y of [gyr - 1, gyr, gyr + 1]){
      const ws = xySunLonTime(y, 270) + 8 / 24;   /* 冬至 = 太阳黄经 270° */
      if(ws >= a && ws < b){ wsK = kk; wsYear = y; break; }
    }
    if(wsK >= 0) break;
  }
  /* 下一个冬至月 */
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
  let eff = idx;
  if(leapIdx >= 0 && idx > leapIdx) eff = idx - 1;
  const monthNo = ((11 + eff - 1) % 12) + 1;
  const leap = leapIdx >= 0 && idx === leapIdx;
  const lunarYear = wsYear + (monthNo >= 11 ? 0 : 1);
  return { month: monthNo, day: day, leap: leap, lunarYear: lunarYear,
           k: k, idx: idx, n: n, leapIdx: leapIdx };
}
const XY_GAN = '甲乙丙丁戊己庚辛壬癸', XY_ZHI = '子丑寅卯辰巳午未申酉戌亥';
function xyGZ(i){ return XY_GAN[i % 10] + XY_ZHI[i % 12]; }

/* 验证 */
const cases = [
  ['2026-09-24', 8, 14],   /* 用户诺德股份范例：农历八月十四 */
  ['2026-09-25', 8, 15],
  ['2026-09-11', 8, 1],
  ['2026-02-17', 1, 1],    /* 2026 春节 */
  ['2026-06-19', 5, 5],    /* 端午 */
  ['2026-10-01', 8, 21],
  ['2026-09-10', 7, 29],
  ['2025-01-29', 1, 1],    /* 2025 春节 */
  ['2024-02-10', 1, 1],    /* 2024 春节 */
  ['2026-08-13', 7, 1]
];
for(const [d, em, ed] of cases){
  const [y, m, dd] = d.split('-').map(Number);
  const r = xyLunar(new Date(y, m - 1, dd, 12));
  console.log(d, '→ 农历', (r.leap ? '闰' : '') + r.month + '月' + r.day + '日',
    xyGZ(r.lunarYear - 4) + '年',
    '期望', em + '月' + ed + '日', (r.month === em && r.day === ed) ? '✓' : '✗');
}
