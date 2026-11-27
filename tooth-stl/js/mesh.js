// 遮罩 → 封閉三角網格（Surface Nets）→ Taubin 平滑 → STL
// 座標單位為 mm，並把模型中心移到原點方便列印。
window.Mesh = (() => {
  'use strict';

  function gaussianBlur(f, W, H, D, sigma) {
    if (!(sigma > 0)) return f;
    const r = Math.ceil(sigma * 3), k = new Float32Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    const strides = [1, W, W * H], dims = [W, H, D];
    let src = f, dst = new Float32Array(f.length);
    for (let a = 0; a < 3; a++) {
      const st = strides[a], n = dims[a];
      for (let i = 0; i < f.length; i++) {
        const c = Math.floor(i / st) % n;
        let acc = 0;
        for (let j = -r; j <= r; j++) {
          const cc = c + j;
          if (cc < 0 || cc >= n) continue;
          acc += src[i + j * st] * k[j + r];
        }
        dst[i] = acc;
      }
      const t = src; src = dst; dst = (t === f) ? new Float32Array(f.length) : t;
    }
    return src;
  }

  // 遮罩 → 補邊後模糊的浮點場（格點 g 對應 ROI 內體素 g-P）
  function maskField(seg, sigma) {
    const [w, h, d] = seg.roi.size;
    const P = 2 + Math.ceil(sigma * 3);
    const W = w + 2 * P, H = h + 2 * P, D = d + 2 * P;
    let f = new Float32Array(W * H * D);
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
      const src = w * (y + h * z), dst = P + W * (y + P + H * (z + P));
      for (let x = 0; x < w; x++) f[dst + x] = seg.mask[src + x];
    }
    return { f: gaussianBlur(f, W, H, D, sigma), W, H, D, P };
  }

  // seg: {roi, mask}; spacing: [sx,sy,sz]
  function build(seg, spacing, opts) {
    const { f, W, H, D, P } = maskField(seg, opts.sigma ?? 0.8);
    const origin = [0, 1, 2].map(a => (seg.roi.lo[a] - P + 0.5) * spacing[a]);
    return meshFromField(f, W, H, D, spacing, origin, opts);
  }

  // 有把手時：牙齒用 CT 解析度的平滑場（三線性內插到細格點），
  // 把手與文字在細格點（預設 CT 體素的 1/2）上產生，兩者取最大值 = 聯集
  // spec: Seg.handleSpec() 的結果（座標為 ROI 內 mm，體素中心在 i*sp）
  function buildWithHandle(seg, spacing, spec, opts) {
    const sigma = opts.sigma ?? 0.8, k = opts.refine || 2;
    const cf = maskField(seg, sigma);
    const [w, h] = seg.roi.size;
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < seg.mask.length; i++) {
      if (!seg.mask[i]) continue;
      const p = [i % w, ((i / w) | 0) % h, (i / (w * h)) | 0];
      for (let a = 0; a < 3; a++) { if (p[a] < mn[a]) mn[a] = p[a]; if (p[a] > mx[a]) mx[a] = p[a]; }
    }
    const cell = spacing.map(s => s / k);
    const lo = [], N = [];
    for (let a = 0; a < 3; a++) {
      const l = Math.min((mn[a] - cf.P) * spacing[a], spec.bbox.lo[a] - 3 * cell[a]);
      const hh = Math.max((mx[a] + cf.P) * spacing[a], spec.bbox.hi[a] + 3 * cell[a]);
      lo.push(l); N.push(Math.ceil((hh - l) / cell[a]) + 1);
    }
    const [NX, NY, NZ] = N;
    if (NX * NY * NZ > 60e6) throw new Error('範圍太大，無法產生細網格；請縮小範圍框。');
    const F = new Float32Array(NX * NY * NZ);
    // 牙齒：三線性內插
    const { f, W, H, D, P } = cf;
    const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= W || y >= H || z >= D) ? 0 : f[x + W * (y + H * z)];
    for (let z = 0; z < NZ; z++) {
      const gz = (lo[2] + z * cell[2]) / spacing[2] + P, z0 = Math.floor(gz), tz = gz - z0;
      for (let y = 0; y < NY; y++) {
        const gy = (lo[1] + y * cell[1]) / spacing[1] + P, y0 = Math.floor(gy), ty = gy - y0;
        let o = NX * (y + NY * z);
        for (let x = 0; x < NX; x++, o++) {
          const gx = (lo[0] + x * cell[0]) / spacing[0] + P, x0 = Math.floor(gx), tx = gx - x0;
          const c00 = at(x0, y0, z0) * (1 - tx) + at(x0 + 1, y0, z0) * tx;
          const c10 = at(x0, y0 + 1, z0) * (1 - tx) + at(x0 + 1, y0 + 1, z0) * tx;
          const c01 = at(x0, y0, z0 + 1) * (1 - tx) + at(x0 + 1, y0, z0 + 1) * tx;
          const c11 = at(x0, y0 + 1, z0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1, z0 + 1) * tx;
          F[o] = (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
        }
      }
    }
    // 把手＋文字：在子區塊內取樣、輕微模糊（保留字的筆畫）後與牙齒聯集
    const s0 = [], s1 = [];
    for (let a = 0; a < 3; a++) {
      s0.push(Math.max(0, Math.floor((spec.bbox.lo[a] - lo[a]) / cell[a]) - 3));
      s1.push(Math.min(N[a] - 1, Math.ceil((spec.bbox.hi[a] - lo[a]) / cell[a]) + 3));
    }
    const SW = s1[0] - s0[0] + 1, SH = s1[1] - s0[1] + 1, SD = s1[2] - s0[2] + 1;
    // 把手本體用有號距離換成 0–1 的場（平面精準、無階梯紋）；文字用點陣取樣後輕微模糊
    const cmin = Math.min(...cell);
    const body = new Float32Array(SW * SH * SD);
    let txt = spec.hasText ? new Float32Array(SW * SH * SD) : null;
    for (let z = 0; z < SD; z++) for (let y = 0; y < SH; y++) for (let x = 0; x < SW; x++) {
      const px = lo[0] + (x + s0[0]) * cell[0], py = lo[1] + (y + s0[1]) * cell[1], pz = lo[2] + (z + s0[2]) * cell[2];
      const i = x + SW * (y + SH * z);
      body[i] = Math.min(1, Math.max(0, 0.5 - spec.sdf(px, py, pz) / cmin));
      if (txt && spec.textInside(px, py, pz)) txt[i] = 1;
    }
    if (txt) txt = gaussianBlur(txt, SW, SH, SD, 0.6);
    for (let z = 0; z < SD; z++) for (let y = 0; y < SH; y++) {
      let o = s0[0] + NX * (y + s0[1] + NY * (z + s0[2])), q = SW * (y + SH * z);
      for (let x = 0; x < SW; x++, o++, q++) {
        const v = txt ? Math.max(body[q], txt[q]) : body[q];
        if (v > F[o]) F[o] = v;
      }
    }
    const origin = [0, 1, 2].map(a => lo[a] + (seg.roi.lo[a] + 0.5) * spacing[a]);
    return meshFromField(F, NX, NY, NZ, cell, origin, opts);
  }

  // 等值面 0.5 → 網格。cell: 每格 mm；origin: 格點 (0,0,0) 的全域 mm 座標
  function meshFromField(f, W, H, D, cellMm, origin, opts) {
    const iters = opts.taubin ?? 10;
    const iso = 0.5;

    // Surface Nets：每個跨越等值面的格子放一個頂點
    const CW = W - 1, CH = H - 1, CD = D - 1;
    const cellVert = new Int32Array(CW * CH * CD).fill(-1);
    const pos = [];
    const corner = new Float32Array(8);
    const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const coff = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    for (let z = 0; z < CD; z++) for (let y = 0; y < CH; y++) for (let x = 0; x < CW; x++) {
      let mask = 0;
      for (let c = 0; c < 8; c++) {
        const v = f[(x + coff[c][0]) + W * ((y + coff[c][1]) + H * (z + coff[c][2]))];
        corner[c] = v; if (v > iso) mask |= 1 << c;
      }
      if (mask === 0 || mask === 255) continue;
      let px = 0, py = 0, pz = 0, cnt = 0;
      for (const [a, b] of EDGES) {
        const va = corner[a], vb = corner[b];
        if ((va > iso) === (vb > iso)) continue;
        const t = (iso - va) / (vb - va);
        px += coff[a][0] + t * (coff[b][0] - coff[a][0]);
        py += coff[a][1] + t * (coff[b][1] - coff[a][1]);
        pz += coff[a][2] + t * (coff[b][2] - coff[a][2]);
        cnt++;
      }
      cellVert[x + CW * (y + CH * z)] = pos.length / 3;
      pos.push(x + px / cnt, y + py / cnt, z + pz / cnt);
    }

    // 每條跨越的格點邊 → 一個四邊形（兩個三角形）
    const tris = [];
    const cell = (x, y, z) => cellVert[x + CW * (y + CH * z)];
    for (let z = 1; z < D - 1; z++) for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const v0 = f[x + W * (y + H * z)] > iso;
      for (let a = 0; a < 3; a++) {
        const nx = x + (a === 0), ny = y + (a === 1), nz = z + (a === 2);
        if (nx >= W || ny >= H || nz >= D) continue;
        const v1 = f[nx + W * (ny + H * nz)] > iso;
        if (v0 === v1) continue;
        let q;
        if (a === 0) q = [cell(x, y, z), cell(x, y - 1, z), cell(x, y - 1, z - 1), cell(x, y, z - 1)];
        else if (a === 1) q = [cell(x, y, z), cell(x, y, z - 1), cell(x - 1, y, z - 1), cell(x - 1, y, z)];
        else q = [cell(x, y, z), cell(x - 1, y, z), cell(x - 1, y - 1, z), cell(x, y - 1, z)];
        if (q.some(i => i < 0)) continue;
        if (v0) tris.push(q[0], q[1], q[2], q[0], q[2], q[3]);
        else tris.push(q[0], q[2], q[1], q[0], q[3], q[2]);
      }
    }

    // 轉成 mm
    const nv = pos.length / 3;
    if (!nv) return { positions: new Float32Array(0), indices: new Uint32Array(0), volume: 0, size: [0, 0, 0], triangles: 0 };
    const P3 = new Float32Array(pos.length);
    for (let i = 0; i < nv; i++) for (let a = 0; a < 3; a++) {
      P3[i * 3 + a] = origin[a] + pos[i * 3 + a] * cellMm[a];
    }
    const idx = new Uint32Array(tris);
    taubin(P3, idx, nv, iters);

    // 法線方向：體積應為正，否則整體翻轉
    let vol = signedVolume(P3, idx);
    if (vol < 0) { for (let t = 0; t < idx.length; t += 3) { const tmp = idx[t + 1]; idx[t + 1] = idx[t + 2]; idx[t + 2] = tmp; } vol = -vol; }

    // 置中
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < nv; i++) for (let a = 0; a < 3; a++) {
      const v = P3[i * 3 + a]; if (v < mn[a]) mn[a] = v; if (v > mx[a]) mx[a] = v;
    }
    // 置中：可指定固定中心（例如牙齒本身的中心），加減把手時模型才不會位移
    const c = opts.center || [0, 1, 2].map(a => (mn[a] + mx[a]) / 2);
    for (let i = 0; i < nv; i++) for (let a = 0; a < 3; a++) P3[i * 3 + a] -= c[a];

    return { positions: P3, indices: idx, volume: vol, size: [0, 1, 2].map(a => mx[a] - mn[a]), triangles: idx.length / 3 };
  }

  function taubin(P, idx, nv, iters) {
    if (!iters) return;
    // 鄰接表（CSR）
    const deg = new Uint32Array(nv);
    const edges = new Set();
    const pairs = [];
    for (let t = 0; t < idx.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + (e + 1) % 3];
      const key = a < b ? a * nv + b : b * nv + a;
      if (edges.has(key)) continue;
      edges.add(key); pairs.push(a, b); deg[a]++; deg[b]++;
    }
    const start = new Uint32Array(nv + 1);
    for (let i = 0; i < nv; i++) start[i + 1] = start[i] + deg[i];
    const nb = new Uint32Array(start[nv]), fill = start.slice(0, nv);
    for (let k = 0; k < pairs.length; k += 2) { const a = pairs[k], b = pairs[k + 1]; nb[fill[a]++] = b; nb[fill[b]++] = a; }
    const tmp = new Float32Array(P.length);
    const step = (lam) => {
      for (let i = 0; i < nv; i++) {
        const s = start[i], e = start[i + 1];
        if (e === s) { tmp[i * 3] = P[i * 3]; tmp[i * 3 + 1] = P[i * 3 + 1]; tmp[i * 3 + 2] = P[i * 3 + 2]; continue; }
        let ax = 0, ay = 0, az = 0;
        for (let k = s; k < e; k++) { const j = nb[k]; ax += P[j * 3]; ay += P[j * 3 + 1]; az += P[j * 3 + 2]; }
        const n = e - s;
        tmp[i * 3] = P[i * 3] + lam * (ax / n - P[i * 3]);
        tmp[i * 3 + 1] = P[i * 3 + 1] + lam * (ay / n - P[i * 3 + 1]);
        tmp[i * 3 + 2] = P[i * 3 + 2] + lam * (az / n - P[i * 3 + 2]);
      }
      P.set(tmp);
    };
    for (let k = 0; k < iters; k++) { step(0.5); step(-0.53); }
  }

  function signedVolume(P, idx) {
    let v = 0;
    for (let t = 0; t < idx.length; t += 3) {
      const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
      v += P[a] * (P[b + 1] * P[c + 2] - P[b + 2] * P[c + 1])
         - P[a + 1] * (P[b] * P[c + 2] - P[b + 2] * P[c])
         + P[a + 2] * (P[b] * P[c + 1] - P[b + 1] * P[c]);
    }
    return v / 6;
  }

  function toSTL(mesh, name) {
    const { positions: P, indices: I } = mesh;
    const nt = I.length / 3;
    const buf = new ArrayBuffer(84 + nt * 50), dv = new DataView(buf);
    const header = (`binary STL - ${name || 'tooth'} - units mm`).slice(0, 80);
    for (let i = 0; i < header.length; i++) dv.setUint8(i, header.charCodeAt(i) & 0x7f);
    dv.setUint32(80, nt, true);
    let o = 84;
    for (let t = 0; t < nt; t++) {
      const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      dv.setFloat32(o, nx / l, true); dv.setFloat32(o + 4, ny / l, true); dv.setFloat32(o + 8, nz / l, true);
      o += 12;
      for (const k of [a, b, c]) { dv.setFloat32(o, P[k], true); dv.setFloat32(o + 4, P[k + 1], true); dv.setFloat32(o + 8, P[k + 2], true); o += 12; }
      dv.setUint16(o, 0, true); o += 2;
    }
    return new Blob([buf], { type: 'model/stl' });
  }

  return { build, buildWithHandle, toSTL };
})();
