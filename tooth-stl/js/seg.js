// 半自動牙齒分割：範圍框內門檻 → 侵蝕斷開相鄰結構 → 從選定的牙（紅點）長出 → 有限膨脹還原 → 閉合 / 填洞
// 遮罩只存在範圍框（ROI）內，索引 i = x + w*(y + h*z)
window.Seg = (() => {
  'use strict';

  function makeRoi(vol, center, sizeMm) {
    const n = [vol.nx, vol.ny, vol.nz], sp = [vol.sx, vol.sy, vol.sz];
    const lo = [], size = [];
    for (let a = 0; a < 3; a++) {
      const half = Math.round(sizeMm[a] / sp[a] / 2);
      const l = Math.max(0, center[a] - half);
      const h = Math.min(n[a] - 1, center[a] + half);
      lo.push(l); size.push(h - l + 1);
    }
    return { lo, size };
  }

  function threshold(vol, roi, lo, hi, allowed) {
    const [x0, y0, z0] = roi.lo, [w, h, d] = roi.size;
    const m = new Uint8Array(w * h * d);
    const { nx, ny, data } = vol;
    let i = 0;
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
      const src = x0 + nx * (y0 + y + ny * (z0 + z));
      for (let x = 0; x < w; x++, i++) { const v = data[src + x]; m[i] = (allowed[i] && v >= lo && v <= hi) ? 1 : 0; }
    }
    return m;
  }

  function erode(m, w, h, d) {
    const o = new Uint8Array(m.length), wh = w * h;
    for (let z = 1; z < d - 1; z++) for (let y = 1; y < h - 1; y++) {
      let i = 1 + w * (y + h * z);
      for (let x = 1; x < w - 1; x++, i++) {
        if (m[i] && m[i - 1] && m[i + 1] && m[i - w] && m[i + w] && m[i - wh] && m[i + wh]) o[i] = 1;
      }
    }
    return o;
  }

  function dilate(m, w, h, d) {
    const o = new Uint8Array(m), wh = w * h;
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
      let i = w * (y + h * z);
      for (let x = 0; x < w; x++, i++) {
        if (!m[i]) continue;
        if (x > 0) o[i - 1] = 1; if (x < w - 1) o[i + 1] = 1;
        if (y > 0) o[i - w] = 1; if (y < h - 1) o[i + w] = 1;
        if (z > 0) o[i - wh] = 1; if (z < d - 1) o[i + wh] = 1;
      }
    }
    return o;
  }

  // 6-連通 BFS。passable(i) 決定能否通過；stop(i) 回傳 true 時立即回傳該點
  function bfs(w, h, d, start, passable, stop, maxSteps) {
    const n = w * h * d, wh = w * h;
    const seen = new Uint8Array(n), q = new Int32Array(n);
    let head = 0, tail = 0;
    q[tail++] = start; seen[start] = 1;
    let layerEnd = tail, step = 0;
    while (head < tail) {
      const i = q[head++];
      if (stop && stop(i)) return { found: i, seen };
      const x = i % w, y = ((i / w) | 0) % h, z = (i / wh) | 0;
      const nb = [];
      if (x > 0) nb.push(i - 1); if (x < w - 1) nb.push(i + 1);
      if (y > 0) nb.push(i - w); if (y < h - 1) nb.push(i + w);
      if (z > 0) nb.push(i - wh); if (z < d - 1) nb.push(i + wh);
      for (const j of nb) if (!seen[j] && passable(j)) { seen[j] = 1; q[tail++] = j; }
      if (head === layerEnd) { step++; layerEnd = tail; if (maxSteps && step > maxSteps) break; }
    }
    return { found: -1, seen };
  }

  function component(m, w, h, d, start) {
    if (!m[start]) return new Uint8Array(m.length);
    return bfs(w, h, d, start, j => m[j] === 1, null, 0).seen;
  }

  function fillHoles2D(m, w, h, d) {
    const wh = w * h, q = new Int32Array(wh);
    for (let z = 0; z < d; z++) {
      const base = z * wh, outside = new Uint8Array(wh);
      let tail = 0;
      const push = (k) => { if (!outside[k] && !m[base + k]) { outside[k] = 1; q[tail++] = k; } };
      for (let x = 0; x < w; x++) { push(x); push(x + w * (h - 1)); }
      for (let y = 0; y < h; y++) { push(w * y); push(w - 1 + w * y); }
      for (let head = 0; head < tail; head++) {
        const k = q[head], x = k % w, y = (k / w) | 0;
        if (x > 0) push(k - 1); if (x < w - 1) push(k + 1);
        if (y > 0) push(k - w); if (y < h - 1) push(k + w);
      }
      for (let k = 0; k < wh; k++) if (!outside[k]) m[base + k] = 1;
    }
  }

  function fillHoles3D(m, w, h, d) {
    const n = m.length, wh = w * h, outside = new Uint8Array(n), q = new Int32Array(n);
    let tail = 0;
    const push = (i) => { if (!outside[i] && !m[i]) { outside[i] = 1; q[tail++] = i; } };
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (x === 0 || y === 0 || z === 0 || x === w - 1 || y === h - 1 || z === d - 1) push(x + w * (y + h * z));
    }
    for (let head = 0; head < tail; head++) {
      const i = q[head], x = i % w, y = ((i / w) | 0) % h, z = (i / wh) | 0;
      if (x > 0) push(i - 1); if (x < w - 1) push(i + 1);
      if (y > 0) push(i - w); if (y < h - 1) push(i + w);
      if (z > 0) push(i - wh); if (z < d - 1) push(i + wh);
    }
    for (let i = 0; i < n; i++) if (!outside[i]) m[i] = 1;
  }

  // 自動門檻：第一次 Otsu 分開「軟組織」與「骨＋牙」，
  // 第二次只看較亮的那群，再分開「骨」與「牙」→ 回傳牙齒的下限
  function otsu(vol, roi) {
    const { t1, t2 } = roiThresholds(vol, roi);
    // t2 通常落在琺瑯質與牙本質之間，牙根的牙本質又和骨頭接近；
    // 取 t1、t2 中點作為起始建議（實測 CBCT 牙根才不會被切短），骨頭的分離交給「分離強度」與範圍框
    return Math.round((t1 + t2) / 2);
  }

  // 範圍框內兩層 Otsu：t1 分開軟組織與骨／牙，t2 再分開較亮的那群
  function roiThresholds(vol, roi) {
    const [x0, y0, z0] = roi.lo, [w, h, d] = roi.size;
    const all = new Float32Array(w * h * d);
    const allowed = Roi.mask(vol, roi);
    let i = 0;
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
      const src = x0 + vol.nx * (y0 + y + vol.ny * (z0 + z));
      for (let x = 0; x < w; x++) if (allowed[x + w * (y + h * z)]) all[i++] = vol.data[src + x];
    }
    const values = all.subarray(0, i);
    const t1 = otsuOf(values);
    return { t1, t2: otsuOf(values.filter(v => v >= t1)) };
  }

  function otsuOf(vals) {
    if (!vals.length) return 0;
    let lo = Infinity, hi = -Infinity;
    for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const B = 256, hist = new Float64Array(B), scale = (B - 1) / (hi - lo || 1);
    for (const v of vals) hist[Math.round((v - lo) * scale)]++;
    const total = vals.length;
    let sum = 0; for (let b = 0; b < B; b++) sum += b * hist[b];
    let sumB = 0, wB = 0, best = 0, bestT = 0;
    for (let t = 0; t < B; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; bestT = t; }
    }
    return Math.round(lo + bestT / scale);
  }

  // p: {roi, seed (全域體素座標), lower, upper, erode, close, fill}
  function segment(vol, p) {
    const { roi } = p;
    const [w, h, d] = roi.size;
    const local = [p.seed[0] - roi.lo[0], p.seed[1] - roi.lo[1], p.seed[2] - roi.lo[2]];
    if (!Roi.containsVoxel(vol, roi, p.seed)) throw new Error('選定的牙（紅點）不在黃框內：請調整黃框或在框內的牙齒上重新雙擊。');
    let s = local[0] + w * (local[1] + h * local[2]);
    const allowed = Roi.mask(vol, roi);
    const m = threshold(vol, roi, p.lower, p.upper, allowed);
    const warnings = [];

    if (!m[s]) {
      const r = bfs(w, h, d, s, j => allowed[j] === 1, j => m[j] === 1, 8);
      if (r.found < 0) throw new Error('紅點附近沒有符合門檻的影像：請在牙齒上重新雙擊，或把「抓取範圍」往右。');
      s = r.found;
    }

    let core = m;
    for (let k = 0; k < p.erode; k++) core = erode(core, w, h, d);
    let cs = s;
    if (p.erode > 0 && !core[s]) {
      const r = bfs(w, h, d, s, j => m[j] === 1, j => core[j] === 1, 0);
      if (r.found < 0) { core = m; warnings.push('「分開的力道」太強，牙齒被削光了，這次改用「不分離」。請把力道調弱。'); }
      else cs = r.found;
    }
    let comp = component(core, w, h, d, cs);
    if (p.erode > 0 && core !== m) {
      for (let k = 0; k < p.erode + 1; k++) {
        comp = dilate(comp, w, h, d);
        for (let i = 0; i < comp.length; i++) comp[i] &= m[i];
      }
      comp = component(comp, w, h, d, cs);
    }
    for (let k = 0; k < p.close; k++) comp = dilate(comp, w, h, d);
    for (let k = 0; k < p.close; k++) {
      const e = erode(comp, w, h, d);
      // ROI 邊界不侵蝕，避免牙齒碰到框邊被削掉
      for (let i = 0; i < comp.length; i++) {
        const x = i % w, y = ((i / w) | 0) % h, z = (i / (w * h)) | 0;
        if (x === 0 || y === 0 || z === 0 || x === w - 1 || y === h - 1 || z === d - 1) e[i] = comp[i];
      }
      comp = e;
    }
    if (p.fill) { fillHoles2D(comp, w, h, d); fillHoles3D(comp, w, h, d); }
    // 閉合與填洞之後再次裁切，避免結果長到旋轉框外。
    for (let i = 0; i < comp.length; i++) comp[i] &= allowed[i];
    comp = component(comp, w, h, d, comp[cs] ? cs : s);

    let count = 0, touches = false;
    for (let i = 0; i < comp.length; i++) if (comp[i]) {
      count++;
      if (!touches) {
        const x = i % w, y = ((i / w) | 0) % h, z = (i / (w * h)) | 0;
        if (x === 0 || y === 0 || z === 0 || x === w - 1 || y === h - 1 || z === d - 1 ||
          !allowed[i - 1] || !allowed[i + 1] || !allowed[i - w] || !allowed[i + w] || !allowed[i - w * h] || !allowed[i + w * h]) touches = true;
      }
    }
    if (count < 200) throw new Error('抓到的部分太小：把「抓取範圍」往右或把「分開的力道」調弱，並確認紅點在牙齒上。');
    return { roi, mask: comp, allowed, seedLocal: cs, count, warnings, touches };
  }

  // 筆刷：單層、毫米厚度、球形或沿目前視圖貫穿整個 ROI。
  // axis: 0/1/2 為視圖法線方向；center: 全域體素座標；value: 0 擦除、1 補畫
  function paint(vol, seg, axis, center, radiusMm, scope, value) {
    const sp = [vol.sx, vol.sy, vol.sz];
    const { lo, size } = seg.roi;
    const [w, h] = size;
    const a1 = (axis + 1) % 3, a2 = (axis + 2) % 3;
    const r1 = Math.ceil(radiusMm / sp[a1]), r2 = Math.ceil(radiusMm / sp[a2]);
    const mode = scope.mode || 'sphere';
    const depth = mode === 'sphere' ? Math.ceil(radiusMm / sp[axis]) : mode === 'slab' ? Math.floor(scope.thickness / 2 / sp[axis]) : 0;
    const start = mode === 'through' ? lo[axis] - center[axis] : Math.max(-depth, lo[axis] - center[axis]);
    const end = mode === 'through' ? lo[axis] + size[axis] - 1 - center[axis] : Math.min(depth, lo[axis] + size[axis] - 1 - center[axis]);
    if (!seg.allowed) seg.allowed = Roi.mask(vol, seg.roi);
    const p = [0, 0, 0];
    for (let k = start; k <= end; k++) {
      p[axis] = center[axis] + k - lo[axis];
      if (p[axis] < 0 || p[axis] >= size[axis]) continue;
      for (let u = -r1; u <= r1; u++) for (let v = -r2; v <= r2; v++) {
        const du = u * sp[a1], dv = v * sp[a2];
        if (du * du + dv * dv + (mode === 'sphere' ? (k * sp[axis]) ** 2 : 0) > radiusMm * radiusMm) continue;
        p[a1] = center[a1] + u - lo[a1]; p[a2] = center[a2] + v - lo[a2];
        if (p[a1] < 0 || p[a1] >= size[a1] || p[a2] < 0 || p[a2] >= size[a2]) continue;
        const i = p[0] + w * (p[1] + h * p[2]);
        if (seg.allowed[i]) seg.mask[i] = value;
      }
    }
  }

  function paintStroke(vol, seg, axis, from, to, radius, scope, value) {
    const sp = [vol.sx, vol.sy, vol.sz];
    const start = from || to;
    const distance = Math.hypot(...to.map((p, a) => (p - start[a]) * sp[a]));
    const steps = Math.max(1, Math.ceil(distance / Math.max(radius * .4, Math.min(...sp) * .5)));
    let last = null;
    for (let j = 1; j <= steps; j++) {
      const p = to.map((v, a) => Math.round(start[a] + (v - start[a]) * j / steps));
      if (!last || p.some((v, a) => v !== last[a])) paint(vol, seg, axis, p, radius, scope, value);
      last = p;
    }
  }

  function keepConnected(seg) {
    const [w, h, d] = seg.roi.size;
    let s = seg.seedLocal;
    if (!seg.mask[s]) {
      const r = bfs(w, h, d, s, () => true, j => seg.mask[j] === 1, 0);
      if (r.found < 0) return;
      s = r.found;
    }
    seg.mask = component(seg.mask, w, h, d, s);
    seg.seedLocal = s;
    seg.count = seg.mask.reduce((a, b) => a + b, 0);
  }

  // 牙冠方向：整顆牙重心 → 最亮 15%（牙冠琺瑯質）重心 的單位向量（ROI 內 mm 座標）
  function crownAxis(vol, seg) {
    const sp = [vol.sx, vol.sy, vol.sz];
    const { lo, size } = seg.roi, [w, h] = size;
    const vals = [], pts = [];
    for (let i = 0; i < seg.mask.length; i++) {
      if (!seg.mask[i]) continue;
      const x = i % w, y = ((i / w) | 0) % h, z = (i / (w * h)) | 0;
      vals.push(vol.data[(lo[0] + x) + vol.nx * ((lo[1] + y) + vol.ny * (lo[2] + z))]);
      pts.push(x * sp[0], y * sp[1], z * sp[2]);
    }
    if (vals.length < 200) return null;
    const t = vals.slice().sort((a, b) => a - b)[Math.floor(vals.length * 0.85)];
    const ca = [0, 0, 0], cb = [0, 0, 0];
    let nb = 0;
    for (let k = 0; k < vals.length; k++) for (let a = 0; a < 3; a++) {
      ca[a] += pts[k * 3 + a];
      if (vals[k] >= t) { cb[a] += pts[k * 3 + a]; if (a === 0) nb++; }
    }
    for (let a = 0; a < 3; a++) { ca[a] /= vals.length; cb[a] /= nb; }
    const dir = [cb[0] - ca[0], cb[1] - ca[1], cb[2] - ca[2]];
    const len = Math.hypot(...dir);
    if (len < 0.5) return null;
    return { dir: dir.map(v => v / len), crown: cb, center: ca, pts, sp };
  }

  // ---------- 把手（含凸字）----------
  // 把手 = 從牙冠沿牙齒長軸往外的「扁平長方體」（像一片標籤），寬面朝患者前方，可放凸字。
  // 牙冠與扁片之間可加一段稍微變薄的連接區（折斷點），印完後用手一折就能從牙冠上拔掉。
  // 回傳有號距離 sdf 與 textInside（ROI 內 mm 座標）給 Mesh.buildWithHandle 在細格點上取樣。
  // opt: {width（null = 自動：牙齒寬度的 80%）, thick, length, neck(bool), text, emboss, faceHint（字朝向，ROI mm 座標）}
  const NECK_GAP = 1.2;      // 連接區露出牙冠的長度（mm）
  const NECK_THIN = 0.7;     // 連接區厚度 = 把手厚度 × 0.7（只微微變薄，寬度不變）
  const AUTO_WIDTH = 0.8;    // 自動寬度 = 牙齒寬度 × 0.8
  function handleSpec(vol, seg, opt) {
    const ax = crownAxis(vol, seg);
    if (!ax) throw new Error('無法判斷牙冠方向，無法加把手。');
    const { dir, crown, pts } = ax;
    const warnings = [];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

    // 寬面法線 u（垂直長軸，字朝這邊），up = u × dir 為扁片寬度方向
    let u = opt.faceHint || [0, -1, 0];
    let pu = u.map((v, a) => v - dot(u, dir) * dir[a]);
    if (Math.hypot(...pu) < 0.3) { u = Math.abs(dir[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; pu = u.map((v, a) => v - dot(u, dir) * dir[a]); }
    const ul = Math.hypot(...pu); u = pu.map(v => v / ul);
    const up = cross(u, dir);

    let tip = 0, sMin = Infinity, sMax = -Infinity; // 牙冠最突出處；牙齒在把手寬度方向的範圍
    for (let k = 0; k < pts.length; k += 3) {
      const q = [pts[k] - crown[0], pts[k + 1] - crown[1], pts[k + 2] - crown[2]];
      const t = dot(q, dir), s = dot(q, up);
      if (t > tip) tip = t;
      if (s < sMin) sMin = s; if (s > sMax) sMax = s;
    }
    const toothWidth = sMax - sMin;
    const W = opt.width || Math.max(3, Math.round(toothWidth * AUTO_WIDTH * 2) / 2);
    const T = opt.thick;
    // 扁片範圍 [tabT0, endT]；有連接區時扁片從牙冠頂端再往外 NECK_GAP 才開始
    const tabT0 = opt.neck ? tip + NECK_GAP : 0;
    const endT = tip + (opt.neck ? NECK_GAP : 0) + opt.length;
    const neckT = T * NECK_THIN;

    // 文字：橫向寫在扁片上（沿寬度方向閱讀，字頭朝把手末端），從外面看是正的
    const text = (opt.text || '').trim().toUpperCase();
    let bmp = null, tMid = 0, tw = 0, ch = 0;
    const emb = opt.emboss;
    if (text) {
      bmp = textBitmap(text);
      const availH = (endT - tabT0) - 0.8, availW = W - 0.8;   // 四周各留 0.4 mm
      ch = Math.max(1.0, Math.min(5, availH, availW * bmp.h / bmp.w));
      tw = Math.min(availW, ch * bmp.w / bmp.h);
      tMid = (tabT0 + endT) / 2;
      const cjk = /[^\x00-\x7F]/.test(text);
      if (cjk && ch < 2.5) warnings.push(`字太多或把手太小，中文只能印 ${ch.toFixed(1)} mm 高，可能糊在一起：建議減少字數，或把把手加長／加寬。`);
      else if (ch < 1.5) warnings.push(`字太多或把手太小，字只能印 ${ch.toFixed(1)} mm 高，可能印不清楚：建議減少字數，或把把手加長／加寬。`);
    }

    // 長方體的有號距離（內部為負），讓平面在細格點上也平整、不會有階梯紋
    // 局部座標 (t 沿長軸, hgt 沿厚度, s 沿寬度)；box: t ∈ [a, b]，半厚 ht、半寬 hw
    function boxSd(t, hgt, s, a, b, ht, hw) {
      const qx = Math.abs(t - (a + b) / 2) - (b - a) / 2, qy = Math.abs(hgt) - ht, qz = Math.abs(s) - hw;
      const ox = Math.max(qx, 0), oy = Math.max(qy, 0), oz = Math.max(qz, 0);
      return Math.hypot(ox, oy, oz) + Math.min(Math.max(qx, qy, qz), 0);
    }
    const local = (x, y, z) => {
      const q = [x - crown[0], y - crown[1], z - crown[2]];
      return [dot(q, dir), dot(q, u), dot(q, up)];
    };
    // 把手本體（連接區＋扁片）的有號距離，mm
    function sdf(x, y, z) {
      const [t, hgt, s] = local(x, y, z);
      let d = roundTabSd(t, hgt, s);
      // 連接區比扁片窄 2×圓角半徑，扁片靠牙冠那側的圓角才看得到
      if (tabT0 > 0) d = Math.min(d, boxSd(t, hgt, s, -0.5, tabT0 + CORNER_R, neckT / 2, W / 2 - CORNER_R));
      return d;
    }
    // 扁片：四個角是圓角的長方形（在長度 × 寬度平面），再擠出厚度
    const CORNER_R = Math.max(0.3, Math.min(1.5, 0.3 * Math.min(W, endT - tabT0)));
    function roundTabSd(t, hgt, s) {
      const c = (tabT0 + endT) / 2, hl = (endT - tabT0) / 2, r = CORNER_R;
      const qx = Math.abs(t - c) - (hl - r), qz = Math.abs(s) - (W / 2 - r);
      const d2 = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0) - r;
      const qy = Math.abs(hgt) - T / 2;
      return Math.hypot(Math.max(d2, 0), Math.max(qy, 0)) + Math.min(Math.max(d2, qy), 0);
    }
    // 凸字（在朝前的寬面上）：閱讀方向 = -up，字頭朝 +dir
    function textInside(x, y, z) {
      if (!bmp) return false;
      const [t, hgt, s] = local(x, y, z);
      if (hgt <= T / 2 - 0.05 || hgt > T / 2 + emb) return false;
      const row = Math.floor((tMid + ch / 2 - t) / ch * bmp.h);
      const col = Math.floor((-s + tw / 2) / tw * bmp.w);
      return row >= 0 && row < bmp.h && col >= 0 && col < bmp.w && bmp.ink[col + bmp.w * row] === 1;
    }

    const start = crown.map((c, a) => c - dir[a] * 0.5);
    const end = crown.map((c, a) => c + dir[a] * endT);
    const m = Math.hypot(W / 2, T / 2 + emb) + 0.2;
    const bbox = {
      lo: [0, 1, 2].map(a => Math.min(start[a], end[a]) - m),
      hi: [0, 1, 2].map(a => Math.max(start[a], end[a]) + m),
    };
    return { sdf, textInside, hasText: !!bmp, bbox, warnings, text, width: W, toothWidth, charH: ch };
  }

  // 文字 → 黑白點陣（裁到筆畫外框）
  function textBitmap(text) {
    const fs = 160, cv = document.createElement('canvas');
    cv.width = Math.ceil(fs * text.length * 1.1 + 40); cv.height = Math.ceil(fs * 1.6);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#000'; ctx.textBaseline = 'alphabetic';
    // 英數用 Arial Black；中文自動改用系統的粗黑體（macOS 蘋方、Windows 微軟正黑體）
    ctx.font = `900 ${fs}px "Arial Black", "PingFang TC", "Heiti TC", "Microsoft JhengHei", "Noto Sans TC", sans-serif`;
    ctx.fillText(text, 20, fs * 1.25);
    const img = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let x0 = cv.width, x1 = -1, y0 = cv.height, y1 = -1;
    for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) {
      if (img[(x + cv.width * y) * 4 + 3] > 127) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < 0) throw new Error('無法產生文字。');
    const w = x1 - x0 + 1, h = y1 - y0 + 1, ink = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) ink[x + w * y] = img[((x + x0) + cv.width * (y + y0)) * 4 + 3] > 127 ? 1 : 0;
    return { w, h, ink };
  }

  return { makeRoi, segment, otsu, otsuOf, roiThresholds, paint, paintStroke, keepConnected, crownAxis, handleSpec };
})();
