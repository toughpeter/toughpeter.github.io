// DICOM 讀取：ZIP / 多檔 / 資料夾 → 依 Series 分組 → 組成 3D 體積
// 全部在瀏覽器內完成，不上傳任何資料。
// 為了處理數百 MB 的 CBCT，檔案內容採「需要時再讀、讀完即丟」的方式，記憶體高峰 ≈ 體積本身。
window.DicomLoader = (() => {
  'use strict';

  const UNCOMPRESSED = new Set([
    '1.2.840.10008.1.2',     // Implicit VR Little Endian
    '1.2.840.10008.1.2.1',   // Explicit VR Little Endian
  ]);
  const TS_NAMES = {
    '1.2.840.10008.1.2.2': 'Explicit VR Big Endian',
    '1.2.840.10008.1.2.1.99': 'Deflated',
    '1.2.840.10008.1.2.4.50': 'JPEG Baseline',
    '1.2.840.10008.1.2.4.51': 'JPEG Extended',
    '1.2.840.10008.1.2.4.57': 'JPEG Lossless',
    '1.2.840.10008.1.2.4.70': 'JPEG Lossless SV1',
    '1.2.840.10008.1.2.4.80': 'JPEG-LS Lossless',
    '1.2.840.10008.1.2.4.81': 'JPEG-LS Near-lossless',
    '1.2.840.10008.1.2.4.90': 'JPEG 2000 Lossless',
    '1.2.840.10008.1.2.4.91': 'JPEG 2000',
    '1.2.840.10008.1.2.5': 'RLE Lossless',
  };

  // 讓出主執行緒以更新進度；用 MessageChannel 而非 setTimeout，切到背景分頁時才不會被瀏覽器降速
  const yieldUI = () => new Promise(r => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); });

  function hasDicmMagic(u8) {
    return u8.length >= 132 && u8[128] === 0x44 && u8[129] === 0x49 && u8[130] === 0x43 && u8[131] === 0x4d;
  }
  function isZip(u8) { return u8.length >= 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04; }

  // 把輸入（含 ZIP）展開成 {name, head?, read()} 清單，不一次讀進全部內容
  async function expandSources(files, progress) {
    const out = [];
    for (const f of files) {
      const name = f.webkitRelativePath || f.name;
      const head = new Uint8Array(await f.slice(0, 132).arrayBuffer());
      if (isZip(head)) {
        progress && progress(`開啟壓縮檔 ${f.name}…`);
        const zip = await JSZip.loadAsync(f);
        Object.values(zip.files).forEach(e => {
          if (e.dir || /(^|\/)__MACOSX\//.test(e.name)) return;
          out.push({ name: e.name, read: () => e.async('uint8array') });
        });
      } else {
        out.push({ name, head, read: async () => new Uint8Array(await f.arrayBuffer()) });
      }
    }
    return out;
  }

  function splitNums(s) { return s ? s.split('\\').map(Number) : null; }

  function parseMeta(u8, src) {
    let ds;
    try { ds = dicomParser.parseDicom(u8); } catch (e) { return null; }
    if (ds.string('x00020002') === '1.2.840.10008.1.3.10') return null; // DICOMDIR
    const pix = ds.elements.x7fe00010;
    if (!pix) return null;
    const ts = ds.string('x00020010') || '1.2.840.10008.1.2';
    const meta = {
      src, ts,
      compressed: !!pix.encapsulatedPixelData || !UNCOMPRESSED.has(ts),
      pixOffset: pix.dataOffset,
      rows: ds.uint16('x00280010'), cols: ds.uint16('x00280011'),
      bits: ds.uint16('x00280100') || 16,
      signed: ds.uint16('x00280103') === 1,
      spp: ds.uint16('x00280002') || 1,
      slope: ds.floatString('x00281053') || 1,
      intercept: ds.floatString('x00281052') || 0,
      ps: splitNums(ds.string('x00280030')),
      ipp: splitNums(ds.string('x00200032')),
      iop: splitNums(ds.string('x00200037')),
      inst: ds.intString('x00200013') || 0,
      frames: ds.intString('x00280008') || 1,
      thickness: ds.floatString('x00180050'),
      sbs: ds.floatString('x00180088'),
      seriesUID: ds.string('x0020000e') || 'unknown',
      seriesDesc: ds.string('x0008103e') || '',
      modality: ds.string('x00080060') || '',
    };
    if (meta.frames > 1) meta.mfSpacing = multiFrameSpacing(ds, meta);
    return meta;
  }

  // 回傳依體積大小排序的 series 清單
  async function readSeries(files, progress) {
    const sources = await expandSources(files, progress);
    const groups = new Map();
    let skipped = 0;
    for (let i = 0; i < sources.length; i++) {
      const s = sources[i];
      if (s.head && !hasDicmMagic(s.head) && !s.name.toLowerCase().endsWith('.dcm')) { skipped++; continue; }
      const u8 = await s.read();
      if (!s.head && !hasDicmMagic(u8) && !s.name.toLowerCase().endsWith('.dcm')) { skipped++; continue; }
      const m = parseMeta(u8, s);
      if (!m) { skipped++; continue; }
      if (!groups.has(m.seriesUID)) groups.set(m.seriesUID, []);
      groups.get(m.seriesUID).push(m);
      if (i % 20 === 0) { progress && progress(`解析 DICOM ${i + 1}/${sources.length}`); await yieldUI(); }
    }
    const list = [...groups.entries()].map(([uid, slices]) => {
      const s0 = slices[0];
      const nz = slices.length === 1 ? s0.frames : slices.length;
      return { uid, slices, nz, desc: `${s0.modality} ${s0.seriesDesc} ${s0.cols}×${s0.rows}×${nz}`.replace(/\s+/g, ' ').trim() };
    });
    list.sort((a, b) => (b.nz * b.slices[0].rows * b.slices[0].cols) - (a.nz * a.slices[0].rows * a.slices[0].cols));
    return { series: list, totalFiles: sources.length, skipped };
  }

  function rawFrame(u8, m, frame) {
    const n = m.rows * m.cols;
    const bpp = m.bits / 8;
    const off = u8.byteOffset + m.pixOffset + frame * n * bpp;
    const Ctor = m.bits === 8 ? (m.signed ? Int8Array : Uint8Array)
      : m.bits === 16 ? (m.signed ? Int16Array : Uint16Array)
      : m.bits === 32 ? (m.signed ? Int32Array : Uint32Array) : null;
    if (!Ctor) throw new Error(`不支援的位元深度：${m.bits}`);
    if (off % bpp === 0) return new Ctor(u8.buffer, off, n);
    return new Ctor(u8.buffer.slice(off, off + n * bpp));
  }

  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

  function multiFrameSpacing(ds, meta) {
    // Enhanced CT/CBCT：嘗試從 Functional Groups 取得層距
    try {
      const pf = ds.elements.x52009230;
      if (pf && pf.items && pf.items.length > 1) {
        const pos = i => splitNums(pf.items[i].dataSet.elements.x00209113.items[0].dataSet.string('x00200032'));
        const a = pos(0), b = pos(1);
        const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        if (d > 0) return d;
      }
    } catch (e) { /* ignore */ }
    try {
      const sh = ds.elements.x52009229.items[0].dataSet.elements.x00289110.items[0].dataSet;
      if (!meta.ps) meta.ps = splitNums(sh.string('x00280030'));
      const sbs = sh.floatString('x00180088') || sh.floatString('x00180050');
      if (sbs) return sbs;
    } catch (e) { /* ignore */ }
    return null;
  }

  async function buildVolume(series, progress) {
    let slices = series.slices.slice();
    const s0 = slices[0];
    if (s0.compressed) {
      throw new Error(`這組影像是壓縮格式（${TS_NAMES[s0.ts] || s0.ts}），目前版本尚未支援解壓縮。`);
    }
    if (s0.spp !== 1) throw new Error('不支援彩色影像（SamplesPerPixel ≠ 1）。');

    let frames; // [{m, frame}]
    let sz = null;
    if (slices.length === 1 && s0.frames > 1) {
      frames = Array.from({ length: s0.frames }, (_, f) => ({ m: s0, frame: f }));
      sz = s0.mfSpacing;
    } else {
      slices = slices.filter(s => s.rows === s0.rows && s.cols === s0.cols);
      if (s0.iop && s0.ipp && slices.every(s => s.ipp)) {
        const nrm = cross(s0.iop.slice(0, 3), s0.iop.slice(3, 6));
        slices.forEach(s => { s._d = dot(s.ipp, nrm); });
        slices.sort((a, b) => a._d - b._d);
        slices = slices.filter((s, i) => i === 0 || Math.abs(s._d - slices[i - 1]._d) > 1e-4);
        const diffs = [];
        for (let i = 1; i < slices.length; i++) diffs.push(slices[i]._d - slices[i - 1]._d);
        diffs.sort((a, b) => a - b);
        sz = diffs.length ? diffs[diffs.length >> 1] : null;
      } else {
        slices.sort((a, b) => a.inst - b.inst);
      }
      frames = slices.map(m => ({ m, frame: 0 }));
    }
    if (!sz || !(sz > 0)) sz = s0.sbs || s0.thickness || (s0.ps ? s0.ps[0] : 1);
    const ps = s0.ps || [1, 1];
    const nx = s0.cols, ny = s0.rows, nz = frames.length, n = nx * ny;

    // 以 Int16 儲存（CBCT 數值範圍足夠），超出範圍者截斷並記錄
    let data;
    try { data = new Int16Array(n * nz); }
    catch (e) { throw new Error(`影像太大（${nx}×${ny}×${nz}），瀏覽器記憶體不足。`); }
    let min = Infinity, max = -Infinity, clipped = 0;
    let cachedU8 = null, cachedSrc = null;
    for (let z = 0; z < nz; z++) {
      const { m, frame } = frames[z];
      if (cachedSrc !== m.src) { cachedU8 = await m.src.read(); cachedSrc = m.src; }
      const r = rawFrame(cachedU8, m, frame);
      const base = z * n, k = m.slope, b = m.intercept;
      for (let i = 0; i < n; i++) {
        let v = r[i] * k + b;
        if (v < min) min = v; if (v > max) max = v;
        if (v > 32767) { v = 32767; clipped++; } else if (v < -32768) { v = -32768; clipped++; }
        data[base + i] = v;
      }
      if (z % 10 === 0) { progress && progress(`組合體積 ${z + 1}/${nz}`); await yieldUI(); }
    }
    cachedU8 = null;
    min = Math.max(min, -32768); max = Math.min(max, 32767);

    return {
      nx, ny, nz, sx: ps[1], sy: ps[0], sz, data, min, max, clipped,
      iop: s0.iop && s0.iop.length === 6 ? s0.iop : null, // 影像方向（病患 LPS 座標），用來標示 R/L/A/P/S/I
      info: `${nx}×${ny}×${nz}，體素 ${ps[1].toFixed(3)}×${ps[0].toFixed(3)}×${sz.toFixed(3)} mm`,
    };
  }

  return { readSeries, buildVolume };
})();
