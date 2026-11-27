// 旋轉範圍框以毫米計算；lo/size 只用作包住旋轉框的體素陣列範圍。
window.Roi = (() => {
  'use strict';
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const identity = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const spacing = v => [v.sx, v.sy, v.sz];
  const pointMm = (v, p) => p.map((x, a) => (x + 0.5) * spacing(v)[a]);
  function corners(box) {
    return Array.from({ length: 8 }, (_, k) => box.center.map((c, a) =>
      c + box.axes.reduce((sum, axis, j) => sum + axis[a] * box.half[j] * (k & (1 << j) ? 1 : -1), 0)));
  }
  function fromBox(vol, box) {
    const sp = spacing(vol), n = [vol.nx, vol.ny, vol.nz], pts = corners(box);
    const lo = sp.map((s, a) => Math.max(0, Math.min(n[a] - 1, Math.floor(Math.min(...pts.map(p => p[a])) / s + 1e-9))));
    const hi = sp.map((s, a) => Math.min(n[a], Math.max(lo[a] + 1, Math.ceil(Math.max(...pts.map(p => p[a])) / s - 1e-9))));
    return { lo, size: hi.map((h, a) => h - lo[a]), box };
  }
  function fromBounds(vol, lo, hi) {
    const sp = spacing(vol);
    return fromBox(vol, { center: lo.map((l, a) => (l + hi[a]) * sp[a] / 2),
      half: lo.map((l, a) => (hi[a] - l) * sp[a] / 2), axes: identity() });
  }
  function containsMm(box, p, margin = 0) {
    const d = p.map((x, a) => x - box.center[a]);
    return box.axes.every((axis, a) => Math.abs(dot(d, axis)) <= box.half[a] + margin + 1e-7);
  }
  function containsVoxel(vol, roi, p) {
    if (p.some((x, a) => x < roi.lo[a] || x >= roi.lo[a] + roi.size[a])) return false;
    return !roi.box || containsMm(roi.box, pointMm(vol, p));
  }
  function mask(vol, roi) {
    const [w, h, d] = roi.size, out = new Uint8Array(w * h * d), sp = spacing(vol);
    if (!roi.box) { out.fill(1); return out; }
    let i = 0;
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
      const p = [(x + roi.lo[0] + .5) * sp[0], (y + roi.lo[1] + .5) * sp[1], (z + roi.lo[2] + .5) * sp[2]];
      out[i] = containsMm(roi.box, p) ? 1 : 0;
    }
    return out;
  }
  function rotate(box, axis, angle) {
    const c = Math.cos(angle), s = Math.sin(angle), u = (axis + 1) % 3, v = (axis + 2) % 3;
    return { center: box.center.slice(), half: box.half.slice(), axes: box.axes.map(a => {
      const b = a.slice(); b[u] = c * a[u] - s * a[v]; b[v] = s * a[u] + c * a[v]; return b;
    }) };
  }
  function resize(box, faces, delta, minHalf) {
    const center = box.center.slice(), half = box.half.slice();
    for (const { axis, side } of faces) {
      const next = Math.max(minHalf, half[axis] + side * dot(delta, box.axes[axis]) / 2);
      const shift = side * (next - half[axis]);
      for (let a = 0; a < 3; a++) center[a] += shift * box.axes[axis][a];
      half[axis] = next;
    }
    return { center, half, axes: box.axes.map(a => a.slice()) };
  }
  // 旋轉長方體與目前 CT 切面的真實交線，可能是三到六邊形。
  function section(box, axis, position) {
    const pts = corners(box), hits = [];
    const add = p => { if (!hits.some(q => Math.hypot(...p.map((x, a) => x - q[a])) < 1e-6)) hits.push(p); };
    for (let i = 0; i < 8; i++) for (let a = 0; a < 3; a++) {
      if (i & (1 << a)) continue;
      const p = pts[i], q = pts[i | (1 << a)], d0 = p[axis] - position, d1 = q[axis] - position;
      if (Math.abs(d0) < 1e-7) add(p);
      if (Math.abs(d1) < 1e-7) add(q);
      if (d0 * d1 < 0) { const t = d0 / (d0 - d1); add(p.map((x, k) => x + t * (q[k] - x))); }
    }
    if (hits.length < 3) return [];
    const u = (axis + 1) % 3, v = (axis + 2) % 3;
    const c = [0, 1, 2].map(a => hits.reduce((s, p) => s + p[a], 0) / hits.length);
    hits.sort((p, q) => Math.atan2(p[v] - c[v], p[u] - c[u]) - Math.atan2(q[v] - c[v], q[u] - c[u]));
    return hits;
  }
  function edgeFaces(box, p, q) {
    const a = p.map((x, i) => x - box.center[i]), b = q.map((x, i) => x - box.center[i]), faces = [];
    box.axes.forEach((normal, axis) => {
      for (const side of [-1, 1]) if (Math.abs(dot(a, normal) - side * box.half[axis]) < 1e-5 &&
        Math.abs(dot(b, normal) - side * box.half[axis]) < 1e-5) faces.push({ axis, side });
    });
    return faces;
  }
  function hull(points) {
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const a of p) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), a) <= 1e-8) lower.pop(); lower.push(a); }
    for (const a of p.slice().reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), a) <= 1e-8) upper.pop(); upper.push(a); }
    return lower.slice(0, -1).concat(upper.slice(0, -1));
  }
  return { identity, spacing, pointMm, corners, fromBox, fromBounds, containsMm, containsVoxel, mask, rotate, resize, section, edgeFaces, hull };
})();
