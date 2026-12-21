// 図・グラフ：式の解析、標本化、TikZ 生成、SVG（プレビュー）生成。
// ソース中では次の形で保存し、ダブルクリックで再編集できるようにする。
//   % @fig {"type":"graph",...}
//   \begin{center} ... \end{center}
//   % @endfig
import katex from 'katex';
import { SCIENCE_MACROS, normalizeNumbers } from './chem.js';

// ---------------- 式の解析 ----------------
const FUNCS = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan,
  asin: Math.asin, acos: Math.acos, atan: Math.atan,
  sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
  log: Math.log, ln: Math.log, log10: Math.log10, log2: Math.log2,
  floor: Math.floor,
};
const CONSTS = { pi: Math.PI, e: Math.E };

function tokenize(src) {
  const s = src
    .replace(/[×＊]/g, '*')
    .replace(/[÷／]/g, '/')
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)) // 全角英数 → 半角.replace(/[÷／]/g, '/').replace(/[−ー－]/g, '-').replace(/＋/g, '+')
    .replace(/π/g, 'pi').replace(/√/g, 'sqrt').replace(/[（]/g, '(').replace(/[）]/g, ')')
    .replace(/²/g, '^2').replace(/³/g, '^3').replace(/\*\*/g, '^');
  const toks = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = s.slice(i).match(/^(\d+\.?\d*|\.\d+)/);
    if (num) { toks.push({ t: 'num', v: Number(num[1]) }); i += num[1].length; continue; }
    const id = s.slice(i).match(/^[a-zA-Z][a-zA-Z0-9]*/);
    if (id) {
      // "xsin" のような連結にも対応するため、既知の関数名・定数・x で分割する
      let w = id[0];
      while (w) {
        const f = Object.keys(FUNCS).sort((a, b) => b.length - a.length).find((k) => w.startsWith(k));
        const k = f || (w.startsWith('pi') ? 'pi' : w[0]);
        toks.push(FUNCS[k] ? { t: 'fn', v: k } : { t: 'id', v: k });
        w = w.slice(k.length);
      }
      i += id[0].length;
      continue;
    }
    if ('+-*/^()|,'.includes(c)) { toks.push({ t: c }); i++; continue; }
    throw new Error(`使えない文字です: 「${c}」`);
  }
  return toks;
}

/** 式を構文木に。x の 1 変数。暗黙の掛け算（2x, 3(x+1), x sin x）に対応 */
export function parseExpr(src) {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (t) => {
    if (peek()?.t !== t) throw new Error(`「${t}」が必要です`);
    p++;
  };
  const startsPrimary = (tk) => tk && (tk.t === 'num' || tk.t === 'id' || tk.t === 'fn' || tk.t === '(' || tk.t === '|');
  function expr() {
    let a = term();
    while (peek() && (peek().t === '+' || peek().t === '-')) {
      const op = toks[p++].t;
      a = { op, a, b: term() };
    }
    return a;
  }
  function term() {
    let a = unary();
    for (;;) {
      const tk = peek();
      if (tk && (tk.t === '*' || tk.t === '/')) {
        p++;
        a = { op: tk.t, a, b: unary() };
      } else if (startsPrimary(tk) && !(tk.t === '|' && inAbs > 0)) {
        a = { op: '*', a, b: power() };
      } else return a;
    }
  }
  function unary() {
    if (peek()?.t === '-') { p++; return { op: 'neg', a: unary() }; }
    if (peek()?.t === '+') { p++; return unary(); }
    return power();
  }
  function power() {
    const base = primary();
    if (peek()?.t === '^') { p++; return { op: '^', a: base, b: unary() }; }
    return base;
  }
  let inAbs = 0;
  function primary() {
    const tk = toks[p++];
    if (!tk) throw new Error('式が途中で終わっています');
    if (tk.t === 'num') return { num: tk.v };
    if (tk.t === 'id') {
      if (tk.v === 'x') return { x: true };
      if (CONSTS[tk.v] !== undefined) return { num: CONSTS[tk.v], name: tk.v };
      throw new Error(`「${tk.v}」は使えません（変数は x のみ）`);
    }
    if (tk.t === 'fn') {
      let arg;
      if (peek()?.t === '(') { p++; arg = expr(); eat(')'); }
      else arg = power(); // sin x
      // sin^2 x のような書き方は未対応（(sin x)^2 と書く）
      return { fn: tk.v, a: arg };
    }
    if (tk.t === '(') { const e = expr(); eat(')'); return e; }
    if (tk.t === '|') { inAbs++; const e = expr(); inAbs--; eat('|'); return { fn: 'abs', a: e }; }
    throw new Error(`「${tk.t}」の位置が正しくありません`);
  }
  const tree = expr();
  if (p < toks.length) throw new Error(`「${toks[p].t === 'num' ? toks[p].v : toks[p].v || toks[p].t}」の付近が読めません`);
  return tree;
}

export function evalExpr(n, x) {
  if (n.num !== undefined) return n.num;
  if (n.x) return x;
  if (n.fn) return FUNCS[n.fn](evalExpr(n.a, x));
  const a = evalExpr(n.a, x);
  switch (n.op) {
    case 'neg': return -a;
    case '+': return a + evalExpr(n.b, x);
    case '-': return a - evalExpr(n.b, x);
    case '*': return a * evalExpr(n.b, x);
    case '/': return a / evalExpr(n.b, x);
    case '^': {
      const b = evalExpr(n.b, x);
      // 負の数の分数乗（x^(1/3) など）は実数の範囲で
      if (a < 0 && !Number.isInteger(b)) {
        const inv = 1 / b;
        if (Number.isInteger(inv) && inv % 2 !== 0) return -Math.pow(-a, b);
      }
      return Math.pow(a, b);
    }
  }
  return NaN;
}

export function compileExpr(src) {
  const tree = parseExpr(src);
  return (x) => evalExpr(tree, x);
}

// ---------------- 既定値 ----------------
export function defaultGraph() {
  return {
    type: 'graph',
    xmin: -3, xmax: 4, ymin: -2, ymax: 5,
    scale: 0.8, // 1 目盛り = 0.8 cm
    grid: false, ticks: true, origin: true, axisX: 'x', axisY: 'y',
    functions: [{ expr: 'x^2-2x', from: '', to: '', dashed: false, label: '' }],
    points: [],
    area: null, // { fn: 0, from: 0, to: 2 }
  };
}
export function defaultGeo() {
  return { type: 'geo', scale: 0.8, grid: false, points: [], segments: [], circles: [] };
}
export function defaultImage() {
  return { type: 'image', file: '', width: 50, align: 'center' };
}

// ---------------- 標本化 ----------------
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 関数を標本化し、定義されない所・漸近線で区切った線分列を返す */
export function sampleFunction(fn, a, b, ymin, ymax, n = 360) {
  const span = ymax - ymin;
  const lo = ymin - span * 2;
  const hi = ymax + span * 2;
  const segs = [];
  let cur = [];
  let prev = null;
  for (let i = 0; i <= n; i++) {
    const x = a + ((b - a) * i) / n;
    let y;
    try { y = fn(x); } catch { y = NaN; }
    const ok = Number.isFinite(y) && y > lo && y < hi;
    if (ok && prev !== null && Math.abs(y - prev) > span * 1.5) {
      if (cur.length > 1) segs.push(cur);
      cur = [];
    }
    if (ok) cur.push([r3(x), r3(y)]);
    else if (cur.length) {
      if (cur.length > 1) segs.push(cur);
      cur = [];
    }
    prev = ok ? y : null;
  }
  if (cur.length > 1) segs.push(cur);
  return segs;
}

/**
 * 関数の欄の書き方を読む。「y = …」の y= は省いてよい。「x = 2」は縦の直線
 * @returns {{kind:'fn', expr:string} | {kind:'vline', x:number} | null}
 */
export function readGraphExpr(src) {
  const s = String(src || '').trim().replace(/^[yｙ]\s*[=＝]\s*/, '');
  if (!s) return null;
  const v = s.match(/^[xｘ]\s*[=＝]\s*(.+)$/);
  if (v) {
    const x = compileExpr(v[1])(0);
    if (!Number.isFinite(x)) throw new Error('x = の右側は数にしてください');
    return { kind: 'vline', x };
  }
  return { kind: 'fn', expr: s };
}

function graphCurves(g) {
  return g.functions.map((f) => {
    if (!f.expr.trim()) return { segs: [], f };
    try {
      const r = readGraphExpr(f.expr);
      if (r.kind === 'vline') {
        // 縦の直線 x = a（範囲を書けば y の範囲として使う）
        const lo = f.from !== '' && f.from != null ? Number(f.from) : g.ymin;
        const hi = f.to !== '' && f.to != null ? Number(f.to) : g.ymax;
        return { segs: [[[r3(r.x), r3(lo)], [r3(r.x), r3(hi)]]], f, vline: r.x };
      }
      const fn = compileExpr(r.expr);
      const a = f.from !== '' && f.from != null ? Number(f.from) : g.xmin;
      const b = f.to !== '' && f.to != null ? Number(f.to) : g.xmax;
      return { segs: sampleFunction(fn, a, b, g.ymin, g.ymax), f, fn };
    } catch (err) {
      return { segs: [], f, error: err.message };
    }
  });
}

/** 曲線の名前を置く位置：表示範囲内に見えている最後の点（右端寄り）。上端に近ければ右、そうでなければ右上 */
function labelPoint(g, segs) {
  let best = null;
  for (const s of segs) {
    for (const [x, y] of s) {
      if (x >= g.xmin && x <= g.xmax && y >= g.ymin && y <= g.ymax) best = { x, y };
    }
  }
  if (!best) return null;
  const nearTop = best.y > g.ymax - (g.ymax - g.ymin) * 0.12;
  return { x: best.x, y: best.y, pos: nearTop ? 'right' : 'above right' };
}

export function figureErrors(spec) {
  if (spec.type !== 'graph') return [];
  return graphCurves(spec).map((c, i) => (c.error ? `関数 ${i + 1}: ${c.error}` : null)).filter(Boolean);
}

// ---------------- グラフの補助（範囲を自動・要点を打つ） ----------------
/** 関数ごとの x の範囲 */
function fnDomain(g, f) {
  const a = f.from !== '' && f.from != null ? Number(f.from) : g.xmin;
  const b = f.to !== '' && f.to != null ? Number(f.to) : g.xmax;
  return [Math.max(a, g.xmin), Math.min(b, g.xmax)];
}
function compiledFns(g) {
  return g.functions
    .map((f, i) => {
      try {
        const r = readGraphExpr(f.expr);
        if (!r || r.kind !== 'fn') return null;
        return { i, f, fn: compileExpr(r.expr), dom: fnDomain(g, f) };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}
const safe = (fn, x) => {
  try {
    const y = fn(x);
    return Number.isFinite(y) ? y : NaN;
  } catch {
    return NaN;
  }
};

/**
 * 表示する y の範囲を、関数の形に合わせて決める（x の範囲はそのまま）。
 * 漸近線などで大きく外れる値は外して、全体の形が見えるようにする。
 * @returns {{ymin:number, ymax:number}}
 */
export function autoYRange(g) {
  const ys = [];
  for (const { fn, dom } of compiledFns(g)) {
    for (let k = 0; k <= 400; k++) {
      const y = safe(fn, dom[0] + ((dom[1] - dom[0]) * k) / 400);
      if (!Number.isNaN(y)) ys.push(y);
    }
  }
  for (const p of g.points || []) ys.push(p.y);
  if (!ys.length) return { ymin: g.ymin, ymax: g.ymax };
  ys.sort((a, b) => a - b);
  // 両端の 3% は外す（1/x などの漸近線で範囲が広がりすぎないように）
  const lo = ys[Math.floor(ys.length * 0.03)];
  const hi = ys[Math.ceil(ys.length * 0.97) - 1];
  const pad = Math.max(0.5, (hi - lo) * 0.1);
  let ymin = Math.floor(Math.min(lo - pad, 0 - 0.5)); // x 軸が見えるように 0 を含める
  let ymax = Math.ceil(Math.max(hi + pad, 0 + 0.5));
  if (ymax - ymin < 2) ymax = ymin + 2;
  return { ymin, ymax };
}

/**
 * 表示範囲をおまかせで決める。x は切片・極値・交点・縦の直線・点が収まるように（無ければ今のまま）、
 * y はその範囲での関数の形に合わせる。
 * @returns {{xmin:number, xmax:number, ymin:number, ymax:number}}
 */
export function autoRange(g) {
  const wide = { ...g, ymin: -1e6, ymax: 1e6, points: [] };
  const kps = graphKeyPoints(wide);
  const xs = kps.map((p) => p.x);
  for (const f of g.functions) {
    try {
      const r = readGraphExpr(f.expr);
      if (r?.kind === 'vline') xs.push(r.x);
    } catch {
      /* 書きかけ */
    }
  }
  for (const p of g.points || []) xs.push(p.x);
  let { xmin, xmax } = g;
  if (xs.length) {
    const lo = Math.min(...xs);
    const hi = Math.max(...xs);
    const span = Math.max(hi - lo, 4);
    xmin = Math.floor(lo - span * 0.35);
    xmax = Math.ceil(hi + span * 0.35);
    // y 軸が近ければ、端にくっつかないよう少し内側に入れる
    if (xmin >= 0 && xmin < span) xmin = -1;
    if (xmax <= 0 && -xmax < span) xmax = 1;
  }
  // y: 極値・交点・切片があればそれを中心に（3 次関数などで端の値に引っ張られて平たくならないように）
  const ys = kps.filter((p) => p.x >= xmin && p.x <= xmax).map((p) => p.y);
  for (const p of g.points || []) ys.push(p.y);
  if (ys.length >= 2 || kps.some((p) => p.kind === 'max' || p.kind === 'min')) {
    ys.push(0); // x 軸
    const lo = Math.min(...ys);
    const hi = Math.max(...ys);
    const pad = Math.max(1.5, (hi - lo) * 0.6);
    return { xmin, xmax, ymin: Math.floor(lo - pad), ymax: Math.ceil(hi + pad) };
  }
  return { xmin, xmax, ...autoYRange({ ...g, xmin, xmax }) };
}

/** 値を見やすく: 整数・1/2・1/3・1/4 の倍数ならその分数、ほかは小数第 2 位まで（LaTeX） */
export function niceNumber(v) {
  const r = Math.round(v);
  if (Math.abs(v - r) < 1e-6) return String(r === 0 ? 0 : r);
  for (const d of [2, 3, 4]) {
    const n = Math.round(v * d);
    if (Math.abs(v * d - n) < 1e-6) return `${n < 0 ? '-' : ''}\\frac{${Math.abs(n)}}{${d}}`;
  }
  return String(Math.round(v * 100) / 100);
}
const snap = (v) => {
  for (const d of [1, 2, 3, 4]) {
    const n = Math.round(v * d);
    if (Math.abs(v * d - n) < 1e-6) return n / d;
  }
  return v;
};
/** 区間 [a, b] で符号が変わる h の零点を二分法で */
function bisect(h, a, b) {
  let fa = h(a);
  for (let k = 0; k < 80; k++) {
    const m = (a + b) / 2;
    const fm = h(m);
    if (Number.isNaN(fm)) return null;
    if (fm === 0) return m;
    if (fa * fm < 0) b = m;
    else {
      a = m;
      fa = fm;
    }
  }
  return (a + b) / 2;
}
/** h の零点（符号の変わる所と、0 に接する所） */
function zerosOf(h, a, b, n = 1200) {
  const out = [];
  let px = a;
  let py = h(a);
  for (let k = 1; k <= n; k++) {
    const x = a + ((b - a) * k) / n;
    const y = h(x);
    if (!Number.isNaN(py) && !Number.isNaN(y)) {
      if (py === 0) out.push(px);
      else if (py * y < 0 && Math.abs(py - y) < 1e6) {
        const z = bisect(h, px, x);
        // 漸近線（1/x の x=0 など）での符号の変化は零点ではない
        if (z != null && Math.abs(h(z)) < 1e-6) out.push(z);
      }
    }
    px = x;
    py = y;
  }
  return out;
}

/**
 * 関数の要点（y 切片・x 切片・極大・極小・2 つの関数の交点）を点として返す
 * @returns {{x:number, y:number, label:string, pos:string, drop:boolean, kind:string}[]}
 */
export function graphKeyPoints(g) {
  const fns = compiledFns(g);
  const out = [];
  const add = (x, y, kind) => {
    x = snap(x);
    y = snap(y);
    if (!(x >= g.xmin - 1e-9 && x <= g.xmax + 1e-9 && y >= g.ymin - 1e-9 && y <= g.ymax + 1e-9)) return;
    if (out.some((p) => Math.hypot(p.x - x, p.y - y) < 1e-4)) return;
    if ((g.points || []).some((p) => Math.hypot(p.x - x, p.y - y) < 1e-4)) return;
    const onAxisX = Math.abs(y) < 1e-9;
    const onAxisY = Math.abs(x) < 1e-9;
    let label;
    let pos;
    if (onAxisX && onAxisY) return; // 原点は「O」で示す
    // 軸上の点: 整数で目盛りの数字があれば名前は付けない（目盛りと重なるので）。ほかは軸の上側に
    const tickShows = (v) => g.ticks && Math.abs(v - Math.round(v)) < 1e-9;
    if (onAxisX) [label, pos] = [tickShows(x) ? '' : `$${niceNumber(x)}$`, x < 0 ? 'above left' : 'above right'];
    else if (onAxisY && kind === 'yint') [label, pos] = [tickShows(y) ? '' : `$${niceNumber(y)}$`, 'right'];
    else [label, pos] = [`$(${niceNumber(x)},\\,${niceNumber(y)})$`, kind === 'max' ? 'above' : kind === 'min' ? 'below' : 'above right'];
    out.push({ x, y, label, pos, drop: kind === 'max' || kind === 'min' || kind === 'cross', kind });
  };
  for (const { fn, dom } of fns) {
    const [a, b] = dom;
    if (a <= 0 && 0 <= b) {
      const y0 = safe(fn, 0);
      if (!Number.isNaN(y0)) add(0, y0, 'yint');
    }
    const h = (x) => safe(fn, x);
    for (const z of zerosOf(h, a, b)) add(z, 0, 'xint');
    // 極値: 差分の符号の変化
    const n = 1200;
    const dx = (b - a) / n;
    let prevD = NaN;
    for (let k = 1; k < n; k++) {
      const x = a + dx * k;
      const d = h(x + dx / 2) - h(x - dx / 2);
      if (!Number.isNaN(prevD) && !Number.isNaN(d) && prevD * d < 0 && Math.abs(prevD) < 1e3 && Math.abs(d) < 1e3) {
        // 黄金分割で詰める
        let lo = x - dx;
        let hi = x;
        const isMax = prevD > 0;
        for (let t = 0; t < 80; t++) {
          const m1 = lo + (hi - lo) / 3;
          const m2 = hi - (hi - lo) / 3;
          if ((h(m1) < h(m2)) === isMax) lo = m1;
          else hi = m2;
        }
        const xm = (lo + hi) / 2;
        const ym = h(xm);
        if (!Number.isNaN(ym)) {
          // 極値が 0 なら x 軸に接する（重解）ので、x 切片として打つ
          if (Math.abs(ym) < 1e-7) add(xm, 0, 'xint');
          else add(xm, ym, isMax ? 'max' : 'min');
        }
      }
      prevD = d;
    }
  }
  // 2 つの関数の交点
  for (let i = 0; i < fns.length; i++) {
    for (let j = i + 1; j < fns.length; j++) {
      const a = Math.max(fns[i].dom[0], fns[j].dom[0]);
      const b = Math.min(fns[i].dom[1], fns[j].dom[1]);
      if (!(a < b)) continue;
      const h = (x) => safe(fns[i].fn, x) - safe(fns[j].fn, x);
      for (const z of zerosOf(h, a, b)) add(z, safe(fns[i].fn, z), 'cross');
    }
  }
  return out;
}

// ---------------- 図形（作図） ----------------
const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
export function geoBounds(g) {
  const xs = [];
  const ys = [];
  for (const p of g.points) { xs.push(p.x); ys.push(p.y); }
  for (const c of g.circles) {
    const ctr = g.points.find((p) => p.id === c.c);
    const on = g.points.find((p) => p.id === c.p);
    if (!ctr || !on) continue;
    const r = dist(ctr, on);
    xs.push(ctr.x - r, ctr.x + r);
    ys.push(ctr.y - r, ctr.y + r);
  }
  if (!xs.length) return { xmin: 0, xmax: 6, ymin: 0, ymax: 4 };
  return { xmin: Math.min(...xs) - 0.6, xmax: Math.max(...xs) + 0.6, ymin: Math.min(...ys) - 0.6, ymax: Math.max(...ys) + 0.6 };
}

/** 点のラベルを、図の中心から外向きに置く */
export function autoAnchor(g, p) {
  if (p.pos && p.pos !== 'auto') return p.pos;
  const n = g.points.length || 1;
  const cx = g.points.reduce((s, q) => s + q.x, 0) / n;
  const cy = g.points.reduce((s, q) => s + q.y, 0) / n;
  const dx = p.x - cx;
  const dy = p.y - cy;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return 'above right';
  const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
  const dirs = ['right', 'above right', 'above', 'above left', 'left', 'below left', 'below', 'below right'];
  return dirs[(Math.round(ang / 45) + 8) % 8];
}

// ---------------- 物理の部品（ばね・抵抗・コンデンサー・電池・力の矢印・床など） ----------------
// 2 点 a → b の間に置く部品を、線（lines）と塗り（fills: 白で塗って黒で縁取る / 黒で塗る）の図形にする。
// TikZ と SVG の両方をこの図形から作るので、プレビューと PDF の形が一致する。

/** 部品の種類（作図の道具と同じ順） */
export const PARTS = [
  { id: 'line', name: '線分' },
  { id: 'arrow', name: '矢印（力）' },
  { id: 'spring', name: 'ばね' },
  { id: 'resistor', name: '抵抗' },
  { id: 'capacitor', name: 'コンデンサー' },
  { id: 'battery', name: '電池' },
  { id: 'coil', name: 'コイル' },
  { id: 'switch', name: 'スイッチ' },
  { id: 'wall', name: '床・壁' },
  { id: 'rect', name: '物体（長方形）' },
  { id: 'dim', name: '寸法線' },
];

const P2 = (x, y) => ({ x: r3(x), y: r3(y) });

/**
 * @returns {{lines:{x:number,y:number}[][], fills:{pts:{x:number,y:number}[], black?:boolean}[], label?:{x:number,y:number}}}
 */
export function partShapes(kind, a, b, opt = {}) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1e-9;
  const ux = dx / len;
  const uy = dy / len;
  // 進む向きの左側を正とする法線（flip で反対側）
  const s = opt.flip ? -1 : 1;
  const nx = -uy * s;
  const ny = ux * s;
  const at = (t, n = 0) => P2(a.x + ux * t + nx * n, a.y + uy * t + ny * n);
  const lines = [];
  const fills = [];
  const mid = len / 2;
  // 中央に長さ w の部品を置き、両側を導線でつなぐ
  const leads = (w) => {
    const h = Math.min(w, len) / 2;
    lines.push([at(0), at(mid - h)], [at(mid + h), at(len)]);
    return [mid - h, mid + h];
  };
  const head = (tipT, back = 1) => {
    // 矢じり（黒の三角形）。tipT の位置が先端、back=-1 で逆向き
    const L = Math.min(0.26, len * 0.4);
    const W = 0.09;
    const base = tipT - L * back;
    fills.push({ pts: [at(tipT), at(base, W), at(base, -W)], black: true });
    return base;
  };
  switch (kind) {
    case 'arrow': {
      const base = head(len);
      lines.push([at(0), at(base + 0.02)]);
      break;
    }
    case 'dim': {
      const b1 = head(0, -1);
      const b2 = head(len);
      lines.push([at(b1 - 0.02), at(b2 + 0.02)]);
      break;
    }
    case 'spring': {
      const lead = Math.min(0.2, len * 0.12);
      const n = Math.max(4, Math.min(16, Math.round((len - 2 * lead) / 0.16)));
      const step = (len - 2 * lead) / n;
      const pts = [at(0), at(lead)];
      for (let i = 0; i < n; i++) pts.push(at(lead + step * (i + 0.5), i % 2 ? -0.14 : 0.14));
      pts.push(at(len - lead), at(len));
      lines.push(pts);
      break;
    }
    case 'resistor': {
      const [t0, t1] = leads(Math.min(0.8, len * 0.6));
      fills.push({ pts: [at(t0, 0.13), at(t1, 0.13), at(t1, -0.13), at(t0, -0.13)] });
      break;
    }
    case 'capacitor': {
      const [t0, t1] = leads(0.16);
      lines.push([at(t0, 0.32), at(t0, -0.32)], [at(t1, 0.32), at(t1, -0.32)]);
      break;
    }
    case 'battery': {
      // a 側が長い極板（正極）、b 側が短く太い極板（負極）
      const [t0, t1] = leads(0.16);
      lines.push([at(t0, 0.34), at(t0, -0.34)]);
      fills.push({ pts: [at(t1 - 0.025, 0.17), at(t1 + 0.025, 0.17), at(t1 + 0.025, -0.17), at(t1 - 0.025, -0.17)], black: true });
      break;
    }
    case 'coil': {
      const w = Math.min(1.2, len * 0.7);
      const [t0] = leads(w);
      const loops = 4;
      const r = w / loops / 2;
      const pts = [];
      for (let i = 0; i < loops; i++) {
        for (let k = 0; k <= 12; k++) {
          const th = Math.PI - (Math.PI * k) / 12;
          pts.push(at(t0 + r * (2 * i + 1) + r * Math.cos(th), r * 1.15 * Math.sin(th)));
        }
      }
      lines.push(pts);
      break;
    }
    case 'switch': {
      const w = Math.min(0.7, len * 0.6);
      const [t0, t1] = leads(w);
      lines.push([at(t0), at(t1 - 0.05, 0.3)]);
      // 接点（小さな白丸の代わりに短い縦線）
      lines.push([at(t1, 0.06), at(t1, -0.06)]);
      break;
    }
    case 'wall': {
      lines.push([at(0), at(len)]);
      // 斜線（法線の反対側＝進む向きの右側。左→右に引いた床なら下側）
      const step = 0.2;
      for (let t = 0.05; t <= len - 0.05 + 1e-9; t += step) lines.push([at(t, 0), at(t - 0.14, -0.16)]);
      break;
    }
    case 'rect': {
      fills.push({ pts: [P2(a.x, a.y), P2(b.x, a.y), P2(b.x, b.y), P2(a.x, b.y)] });
      return { lines, fills, label: opt.label ? P2((a.x + b.x) / 2, (a.y + b.y) / 2) : undefined, center: true };
    }
    default:
      lines.push([at(0), at(len)]);
  }
  const off = kind === 'capacitor' || kind === 'battery' ? 0.62 : kind === 'line' || kind === 'arrow' || kind === 'dim' || kind === 'wall' ? 0.3 : 0.45;
  return { lines, fills, label: opt.label ? at(mid, off) : undefined };
}

// ---------------- TikZ ----------------
const texLabel = (s) => (s || '').trim();

export function figureToTikz(spec) {
  if (spec.type === 'image') {
    const w = Math.max(5, Math.min(100, Number(spec.width) || 50)) / 100;
    // Web 版で問題集ファイルの中に入れた画像（data: URL）は TeX では読めないので、枠だけ出す
    const inc = String(spec.file || '').startsWith('data:')
      ? `\\fbox{\\parbox{${w}\\linewidth}{\\centering 画像（Web 版で入れた画像は PDF では使えません。デスクトップ版で入れ直してください）}}`
      : `\\includegraphics[width=${w}\\linewidth]{${spec.file}}`;
    if (spec.align === 'left') return `\\noindent${inc}`;
    if (spec.align === 'right') return `\\hfill${inc}`;
    return `\\begin{center}\n  ${inc}\n\\end{center}`;
  }
  const L = [];
  if (spec.type === 'graph') {
    const g = spec;
    L.push('\\begin{center}');
    L.push(`\\begin{tikzpicture}[scale=${Number(g.scale)}, >=stealth]`);
    if (g.grid) L.push(`  \\draw[gray!35, very thin, step=1] (${g.xmin},${g.ymin}) grid (${g.xmax},${g.ymax});`);
    // 面積の塗りつぶし
    const curves = graphCurves(g);
    if (g.area && curves[g.area.fn]?.fn) {
      const fn = curves[g.area.fn].fn;
      const pts = sampleFunction(fn, Number(g.area.from), Number(g.area.to), g.ymin, g.ymax, 120).flat();
      if (pts.length > 1) {
        L.push(`  \\fill[gray!25] (${r3(Number(g.area.from))},0) -- ${pts.map(([x, y]) => `(${x},${y})`).join(' -- ')} -- (${r3(Number(g.area.to))},0) -- cycle;`);
      }
    }
    // 軸
    L.push(`  \\draw[->] (${g.xmin},0) -- (${g.xmax},0) node[right] {$${g.axisX || 'x'}$};`);
    L.push(`  \\draw[->] (0,${g.ymin}) -- (0,${g.ymax}) node[above] {$${g.axisY || 'y'}$};`);
    if (g.origin) L.push('  \\node[below left] at (0,0) {O};');
    if (g.ticks) {
      for (let i = Math.ceil(g.xmin); i <= Math.floor(g.xmax) - 1; i++) {
        if (i !== 0) L.push(`  \\draw (${i},0.08) -- (${i},-0.08) node[below] {\\scriptsize $${i}$};`);
      }
      for (let j = Math.ceil(g.ymin); j <= Math.floor(g.ymax) - 1; j++) {
        if (j !== 0) L.push(`  \\draw (0.08,${j}) -- (-0.08,${j}) node[left] {\\scriptsize $${j}$};`);
      }
    }
    // 曲線（はみ出しは切り取る）
    L.push('  \\begin{scope}');
    L.push(`    \\clip (${g.xmin},${g.ymin}) rectangle (${g.xmax},${g.ymax});`);
    curves.forEach(({ segs, f }) => {
      for (const s of segs) {
        L.push(`    \\draw[thick${f.dashed ? ', dashed' : ''}] ${s.map(([x, y]) => `(${x},${y})`).join(' -- ')};`);
      }
    });
    L.push('  \\end{scope}');
    // 曲線のラベル（右端付近）
    curves.forEach(({ segs, f }) => {
      if (!f.label || !segs.length) return;
      const lp = labelPoint(g, segs);
      if (lp) L.push(`  \\node[${lp.pos}] at (${lp.x},${lp.y}) {${texLabel(f.label)}};`);
    });
    // 点
    for (const p of g.points) {
      if (p.drop) L.push(`  \\draw[dashed] (${p.x},0) -- (${p.x},${p.y}) -- (0,${p.y});`);
      L.push(`  \\fill (${p.x},${p.y}) circle (1.4pt)${p.label ? ` node[${p.pos || 'above right'}] {${texLabel(p.label)}}` : ''};`);
    }
    L.push('\\end{tikzpicture}');
    L.push('\\end{center}');
    return L.join('\n');
  }
  // 図形
  const g = spec;
  const P = (id) => g.points.find((p) => p.id === id);
  L.push('\\begin{center}');
  L.push(`\\begin{tikzpicture}[scale=${Number(g.scale)}]`);
  if (g.grid) {
    const b = geoBounds(g);
    L.push(`  \\draw[gray!35, very thin, step=1] (${Math.floor(b.xmin)},${Math.floor(b.ymin)}) grid (${Math.ceil(b.xmax)},${Math.ceil(b.ymax)});`);
  }
  for (const p of g.points) L.push(`  \\coordinate (${p.id}) at (${r3(p.x)},${r3(p.y)});`);
  const pt = (p) => `(${p.x},${p.y})`;
  for (const s of g.segments) {
    const A = P(s.a);
    const B = P(s.b);
    if (!A || !B) continue;
    if (!s.kind || s.kind === 'line') {
      L.push(`  \\draw${s.dashed ? '[dashed]' : ''} (${s.a}) -- (${s.b});`);
      if (s.label) {
        const sh = partShapes('line', A, B, { label: s.label, flip: s.flip });
        L.push(`  \\node at ${pt(sh.label)} {${texLabel(s.label)}};`);
      }
      continue;
    }
    const sh = partShapes(s.kind, A, B, { label: s.label, flip: s.flip });
    const opt = `line width=0.6pt, line join=round${s.dashed ? ', dashed' : ''}`;
    for (const ln of sh.lines) L.push(`  \\draw[${opt}] ${ln.map(pt).join(' -- ')};`);
    for (const f of sh.fills) L.push(`  ${f.black ? '\\fill' : `\\filldraw[fill=white, ${opt}]`} ${f.pts.map(pt).join(' -- ')} -- cycle;`);
    if (sh.label) L.push(`  \\node at ${pt(sh.label)} {${texLabel(s.label)}};`);
  }
  for (const c of g.circles) {
    const ctr = P(c.c);
    const on = P(c.p);
    if (ctr && on) L.push(`  \\draw${c.dashed ? '[dashed]' : ''} (${c.c}) circle (${r3(dist(ctr, on))});`);
  }
  for (const p of g.points) {
    const dot = p.dot !== false ? `\\fill (${p.id}) circle (1.2pt);` : '';
    const lab = p.label ? ` \\node[${autoAnchor(g, p)}] at (${p.id}) {${texLabel(p.label)}};` : '';
    if (dot || lab) L.push(`  ${dot}${lab}`);
  }
  L.push('\\end{tikzpicture}');
  L.push('\\end{center}');
  return L.join('\n');
}

/** ソースに入れる形（再編集用の JSON 付き） */
export function figureBlock(spec) {
  return `% @fig ${JSON.stringify(spec)}\n${figureToTikz(spec)}\n% @endfig`;
}

const FIG_RE = /% @fig (\{.*\})\n[\s\S]*?% @endfig/g;
export function findFigures(src) {
  const out = [];
  FIG_RE.lastIndex = 0;
  let m;
  while ((m = FIG_RE.exec(src))) {
    try {
      out.push({ from: m.index, to: m.index + m[0].length, spec: JSON.parse(m[1]) });
    } catch {
      /* 壊れた JSON は普通の TikZ として扱う */
    }
  }
  return out;
}

// ---------------- SVG（プレビュー） ----------------
const PX_PER_CM = 96 / 2.54;
let svgSeq = 0;
const escX = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function labelHtml(s) {
  const t = (s || '').trim();
  if (!t) return '';
  // $...$ を含めば数式、そうでなければそのまま
  return t
    .replace(/\$([^$]+)\$/g, (_m, tex) => katex.renderToString(normalizeNumbers(tex), { throwOnError: false, strict: 'ignore', macros: { ...SCIENCE_MACROS } }))
    .replace(/^([^<]*)$/, (m) => escX(m));
}

/** pos（TikZ のアンカー名）→ ラベルのずらし方 */
function anchorOffset(pos, w, h) {
  const d = 4;
  let x = -w / 2;
  let y = -h / 2;
  if (/right/.test(pos)) x = d;
  if (/left/.test(pos)) x = -w - d;
  if (/above/.test(pos)) y = -h - d;
  if (/below/.test(pos)) y = d;
  return [x, y];
}

function svgLabel(px, py, pos, html, size = 13) {
  const w = 120;
  const h = 26;
  // 幅が分からないので、foreignObject の中で寄せて配置する
  const [ox, oy] = anchorOffset(pos, w, h);
  const justify = /right/.test(pos) ? 'flex-start' : /left/.test(pos) ? 'flex-end' : 'center';
  const align = /above/.test(pos) ? 'flex-end' : /below/.test(pos) ? 'flex-start' : 'center';
  return `<foreignObject x="${px + ox}" y="${py + oy}" width="${w}" height="${h}" style="overflow:visible"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${w}px;height:${h}px;display:flex;justify-content:${justify};align-items:${align};font-size:${size}px;font-family:var(--serif);white-space:nowrap;color:#1d1d1b">${html}</div></foreignObject>`;
}

/**
 * @param {object} spec
 * @param {{imageUrl?:string, interactive?:boolean}} opts
 */
export function figureToSvg(spec, opts = {}) {
  if (spec.type === 'image') {
    const w = Math.max(5, Math.min(100, Number(spec.width) || 50));
    const just = spec.align === 'left' ? 'flex-start' : spec.align === 'right' ? 'flex-end' : 'center';
    return opts.imageUrl
      ? `<div style="display:flex;justify-content:${just}"><img src="${escX(opts.imageUrl)}" style="width:${w}%" alt="${escX(spec.file)}"></div>`
      : `<div class="pv-placeholder">画像: ${escX(spec.file || '（未選択）')}</div>`;
  }
  const g = spec;
  const u = Number(g.scale) * PX_PER_CM; // 1 単位あたりの px
  const sid = `f${++svgSeq}`; // 図ごとに id を分ける（同じページに複数あっても衝突しない）
  let b;
  if (opts.bounds) b = opts.bounds;
  else if (g.type === 'graph') b = { xmin: g.xmin, xmax: g.xmax, ymin: g.ymin, ymax: g.ymax };
  else b = geoBounds(g);
  const pad = 30;
  const W = (b.xmax - b.xmin) * u + pad * 2;
  const H = (b.ymax - b.ymin) * u + pad * 2;
  const X = (x) => r3(pad + (x - b.xmin) * u);
  const Y = (y) => r3(pad + (b.ymax - y) * u);
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" class="fig-svg" width="${r3(W)}" height="${r3(H)}" viewBox="0 0 ${r3(W)} ${r3(H)}" data-u="${u}" data-xmin="${b.xmin}" data-ymax="${b.ymax}" data-pad="${pad}">`);
  parts.push(`<defs><marker id="${sid}-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#1d1d1b"/></marker></defs>`);
  const stroke = 'stroke="#1d1d1b" fill="none"';

  if (g.grid || opts.showGrid) {
    const gx0 = Math.ceil(b.xmin);
    const gy0 = Math.ceil(b.ymin);
    for (let x = gx0; x <= b.xmax; x++) parts.push(`<line x1="${X(x)}" y1="${Y(b.ymin)}" x2="${X(x)}" y2="${Y(b.ymax)}" stroke="#ddd" stroke-width="0.6"/>`);
    for (let y = gy0; y <= b.ymax; y++) parts.push(`<line x1="${X(b.xmin)}" y1="${Y(y)}" x2="${X(b.xmax)}" y2="${Y(y)}" stroke="#ddd" stroke-width="0.6"/>`);
  }

  if (g.type === 'graph') {
    const curves = graphCurves(g);
    if (g.area && curves[g.area.fn]?.fn) {
      const pts = sampleFunction(curves[g.area.fn].fn, Number(g.area.from), Number(g.area.to), g.ymin, g.ymax, 120).flat();
      if (pts.length > 1) {
        const d = `M${X(Number(g.area.from))},${Y(0)} ` + pts.map(([x, y]) => `L${X(x)},${Y(y)}`).join(' ') + ` L${X(Number(g.area.to))},${Y(0)} Z`;
        parts.push(`<path d="${d}" fill="#d9d9d6"/>`);
      }
    }
    parts.push(`<line x1="${X(g.xmin)}" y1="${Y(0)}" x2="${X(g.xmax)}" y2="${Y(0)}" ${stroke} stroke-width="1" marker-end="url(#${sid}-arrow)"/>`);
    parts.push(`<line x1="${X(0)}" y1="${Y(g.ymin)}" x2="${X(0)}" y2="${Y(g.ymax)}" ${stroke} stroke-width="1" marker-end="url(#${sid}-arrow)"/>`);
    parts.push(svgLabel(X(g.xmax), Y(0), 'right', labelHtml(`$${g.axisX || 'x'}$`)));
    parts.push(svgLabel(X(0), Y(g.ymax), 'above', labelHtml(`$${g.axisY || 'y'}$`)));
    if (g.origin) parts.push(svgLabel(X(0), Y(0), 'below left', 'O'));
    if (g.ticks) {
      for (let i = Math.ceil(g.xmin); i <= Math.floor(g.xmax) - 1; i++) {
        if (!i) continue;
        parts.push(`<line x1="${X(i)}" y1="${Y(0) - 3}" x2="${X(i)}" y2="${Y(0) + 3}" ${stroke}/>`);
        parts.push(svgLabel(X(i), Y(0) + 3, 'below', labelHtml(`$${i}$`), 10));
      }
      for (let j = Math.ceil(g.ymin); j <= Math.floor(g.ymax) - 1; j++) {
        if (!j) continue;
        parts.push(`<line x1="${X(0) - 3}" y1="${Y(j)}" x2="${X(0) + 3}" y2="${Y(j)}" ${stroke}/>`);
        parts.push(svgLabel(X(0) - 3, Y(j), 'left', labelHtml(`$${j}$`), 10));
      }
    }
    parts.push(`<clipPath id="${sid}-clip"><rect x="${X(g.xmin)}" y="${Y(g.ymax)}" width="${(g.xmax - g.xmin) * u}" height="${(g.ymax - g.ymin) * u}"/></clipPath>`);
    curves.forEach(({ segs, f }) => {
      for (const s of segs) {
        parts.push(`<polyline clip-path="url(#${sid}-clip)" points="${s.map(([x, y]) => `${X(x)},${Y(y)}`).join(' ')}" ${stroke} stroke-width="1.6"${f.dashed ? ' stroke-dasharray="5 4"' : ''}/>`);
      }
      if (f.label && segs.length) {
        const lp = labelPoint(g, segs);
        if (lp) parts.push(svgLabel(X(lp.x), Y(lp.y), lp.pos, labelHtml(f.label)));
      }
    });
    g.points.forEach((p, i) => {
      if (p.drop) parts.push(`<polyline points="${X(p.x)},${Y(0)} ${X(p.x)},${Y(p.y)} ${X(0)},${Y(p.y)}" ${stroke} stroke-dasharray="4 3"/>`);
      parts.push(`<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${opts.interactive ? 5 : 2.6}" fill="#1d1d1b" data-pt="${i}" class="${opts.interactive ? 'fig-handle' : ''}"/>`);
      if (p.label) parts.push(svgLabel(X(p.x), Y(p.y), p.pos || 'above right', labelHtml(p.label)));
    });
  } else {
    const P = (id) => g.points.find((p) => p.id === id);
    for (const c of g.circles) {
      const ctr = P(c.c);
      const on = P(c.p);
      if (ctr && on) parts.push(`<circle cx="${X(ctr.x)}" cy="${Y(ctr.y)}" r="${r3(dist(ctr, on) * u)}" ${stroke} stroke-width="1.2"${c.dashed ? ' stroke-dasharray="5 4"' : ''} data-circle="${escX(c.c)}"/>`);
    }
    g.segments.forEach((s, i) => {
      const a = P(s.a);
      const bb = P(s.b);
      if (!a || !bb) return;
      const dash = s.dashed ? ' stroke-dasharray="5 4"' : '';
      if (!s.kind || s.kind === 'line') {
        parts.push(`<line x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(bb.x)}" y2="${Y(bb.y)}" ${stroke} stroke-width="1.2"${dash} data-seg="${i}"/>`);
        if (s.label) {
          const lp = partShapes('line', a, bb, { label: s.label, flip: s.flip }).label;
          parts.push(svgLabel(X(lp.x), Y(lp.y), 'center', labelHtml(s.label)));
        }
        return;
      }
      const sh = partShapes(s.kind, a, bb, { label: s.label, flip: s.flip });
      const pts = (arr) => arr.map((p) => `${X(p.x)},${Y(p.y)}`).join(' ');
      let gEl = `<g data-seg="${i}" class="fig-part">`;
      // 当たり判定を広げるための透明な太線（削除のクリックを拾いやすくする）
      if (opts.interactive) gEl += `<line x1="${X(a.x)}" y1="${Y(a.y)}" x2="${X(bb.x)}" y2="${Y(bb.y)}" stroke="transparent" stroke-width="12" data-seg="${i}"/>`;
      for (const ln of sh.lines) gEl += `<polyline points="${pts(ln)}" ${stroke} stroke-width="1.2" stroke-linejoin="round"${dash} data-seg="${i}"/>`;
      for (const f of sh.fills) gEl += `<polygon points="${pts(f.pts)}" fill="${f.black ? '#1d1d1b' : '#fff'}" stroke="#1d1d1b" stroke-width="${f.black ? 0.5 : 1.2}"${dash} data-seg="${i}"/>`;
      gEl += '</g>';
      parts.push(gEl);
      if (sh.label) parts.push(svgLabel(X(sh.label.x), Y(sh.label.y), 'center', labelHtml(s.label)));
    });
    for (const p of g.points) {
      if (p.dot !== false || opts.interactive) parts.push(`<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="${opts.interactive ? 5 : 2.2}" fill="${p.dot === false ? '#bbb' : '#1d1d1b'}" data-pid="${escX(p.id)}" class="${opts.interactive ? 'fig-handle' : ''}"/>`);
      if (p.label) parts.push(svgLabel(X(p.x), Y(p.y), autoAnchor(g, p), labelHtml(p.label)));
    }
  }
  parts.push('</svg>');
  return parts.join('');
}
