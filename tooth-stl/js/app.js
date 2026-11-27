(() => {
  'use strict';
  const $ = id => document.getElementById(id);

  // 視圖設定：axis = 法線方向；h/v = 畫面水平/垂直對應的體素軸；flipV = 垂直翻轉（讓頭側朝上）
  const VIEW_CFG = { 2: { h: 0, v: 1, flipV: false }, 1: { h: 0, v: 2, flipV: true }, 0: { h: 1, v: 2, flipV: true } };

  const S = {
    vol: null, series: [], cursor: [0, 0, 0], seed: null, roi: null, roiDrag: null,
    wl: 0, ww: 1, zoom: 1, seg: null, undo: null, mode: 'view', mesh: null, hover: null,
  };
  window.ToothApp = S; // 方便除錯

  // ---------- 狀態列 ----------
  function setStatus(el, msg, kind) { el.textContent = msg || ''; el.className = 'status' + (kind ? ' ' + kind : ''); }
  // 載入狀態：同時更新進度條與右側拖放區的文字
  // 解壓縮／解析 DICOM 佔前半段，組合 3D 體積佔後半段
  const loadStatus = (m, k) => {
    setStatus($('loadStatus'), m, k);
    const bar = $('loadProgress'), mm = /(\d+)\/(\d+)/.exec(m || '');
    const busy = !k && m && !/^已載入/.test(m);
    bar.hidden = !busy;
    if (busy) {
      let pct = 3;
      if (mm) {
        const f = +mm[1] / +mm[2];
        pct = /組合/.test(m) ? 50 + 50 * f : /解壓縮/.test(m) ? 10 * f : 10 + 40 * f;
      } else if (/組合/.test(m)) pct = 50;
      bar.firstElementChild.style.width = Math.max(3, Math.min(100, pct)) + '%';
    }
    $('dropzone').classList.toggle('loading', !!busy);
    $('dzTitle').textContent = busy ? '讀取 CT 中…' : '把 CT 資料夾拖到這裡';
    $('dzSub').textContent = busy ? m : (k === 'err' ? m : '或從左側「選擇資料夾」開啟 CT 光碟／DICOM 資料夾、ZIP 檔');
  };
  function segStatus(m, k) {
    setStatus($('segStatus'), m, k);
    setStatus($('segProgress'), k === 'err' || m === '分割中…' ? m : '', k);
  }
  const meshStatus = (m, k) => setStatus($('meshStatus'), m, k);
  // 讓畫面先更新狀態文字；背景分頁不會觸發 requestAnimationFrame，所以加計時器保底
  const nextFrame = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; setTimeout(r, 0); } }; requestAnimationFrame(go); setTimeout(go, 60); });

  // ---------- 滑桿數值顯示與填色 ----------
  document.querySelectorAll('.slider input').forEach(inp => {
    const out = inp.parentElement.querySelector('output');
    const upd = () => { if (out && !out.id) out.textContent = inp.value; };
    inp.addEventListener('input', upd); upd();
  });
  // 滑桿左側已選部分上色（--fill）；值可能被程式改動，所以每次重畫畫面時也更新
  function paintRanges() {
    document.querySelectorAll('input[type=range]').forEach(r => {
      const p = (r.value - r.min) / ((r.max - r.min) || 1) * 100;
      r.style.setProperty('--fill', p + '%');
    });
  }
  document.addEventListener('input', e => { if (e.target.type === 'range') paintRanges(); });

  // ---------- 載入 ----------
  async function loadFiles(files) {
    if (!files || !files.length) return;
    S.vol = null; S.seg = null; S.mesh = null; S.seed = null; S.roi = null; S.undo = null;
    set3DMesh(null); $('dlBtn').disabled = true; segStatus(''); meshStatus('');
    renderAll();
    goto(1);
    $("dropzone").hidden = false;
    try {
      loadStatus('讀取檔案中…');
      const r = await DicomLoader.readSeries(Array.from(files), m => loadStatus(m));
      if (!r.series.length) throw new Error(`找不到可用的 DICOM 影像（共 ${r.totalFiles} 個檔案）。`);
      S.series = r.series;
      const sel = $('seriesSelect');
      sel.innerHTML = r.series.map((s, i) => `<option value="${i}">${escapeHtml(s.desc)}</option>`).join('');
      sel.hidden = r.series.length < 2;
      await loadSeries(0);
    } catch (e) {
      console.error(e); loadStatus(e.message || String(e), 'err');
    }
  }

  async function loadSeries(i) {
    loadStatus('組合 3D 體積中…');
    S.vol = null;
    S.vol = await DicomLoader.buildVolume(S.series[i], m => loadStatus(m));
    const v = S.vol;
    S.cursor = [v.nx >> 1, v.ny >> 1, v.nz >> 1];
    S.seed = null; S.roi = null; S.seg = null;
    initWindow();
    loadStatus(`✓ 已載入：${v.info}` + (v.clipped ? `\n注意：${v.clipped} 個體素超出範圍被截斷` : ''), 'ok');
    $('dropzone').hidden = true;
    updateSideInfo(); updateRoiInfo();
    refreshSteps(); goto(2);
    $('thHi').value = Math.round(v.max);
    $('thLo').value = ''; S.thBase = null;
    resetSegmentationDefaults();
    renderAll();
  }

  function escapeHtml(s) { return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // ---------- 亮度／對比（內部仍是窗位 wl／窗寬 ww）----------
  // 亮度 0–100：越大越亮（窗位越低）；對比 0–100：越大對比越強（窗寬越窄，對數刻度）
  function winRange() { const v = S.vol; return { min: v.min, max: v.max, span: Math.max(1, v.max - v.min) }; }
  function wlToBright(wl) { const r = winRange(); return (r.max - wl) / r.span * 100; }
  function brightToWl(b) { const r = winRange(); return r.max - b / 100 * r.span; }
  const MIN_WW_RATIO = 1 / 200;
  function wwToContrast(ww) { const r = winRange(); return Math.log(r.span / ww) / Math.log(1 / MIN_WW_RATIO) * 100; }
  function contrastToWw(c) { const r = winRange(); return r.span * Math.pow(MIN_WW_RATIO, c / 100); }
  function setWindow(wl, ww) {
    const r = winRange();
    S.ww = Math.max(r.span * MIN_WW_RATIO, Math.min(r.span, ww));
    S.wl = Math.max(r.min, Math.min(r.max, wl));
    $('bright').value = wlToBright(S.wl); $('contrast').value = wwToContrast(S.ww);
    $('brightVal').textContent = Math.round(wlToBright(S.wl)) + '%';
    $('contrastVal').textContent = Math.round(wwToContrast(S.ww)) + '%';
    $('winTech').textContent = `（目前窗位 ${Math.round(S.wl)}／窗寬 ${Math.round(S.ww)}）`;
    renderAll();
  }
  function setWindowRange(lo, hi) { setWindow((lo + hi) / 2, Math.max(1, hi - lo)); }

  // 依抽樣直方圖設定預設顯示，並算出預設按鈕要用的門檻
  function initWindow() {
    const d = S.vol.data, step = Math.max(1, Math.floor(d.length / 200000));
    const sample = [];
    for (let i = 0; i < d.length; i += step) sample.push(d[i]);
    sample.sort((a, b) => a - b);
    // 整個體積的三層 Otsu：空氣｜軟組織｜骨頭｜牙齒（a1 < a2 < a3）
    const a1 = Seg.otsuOf(sample), a2 = Seg.otsuOf(sample.filter(v => v >= a1));
    const a3 = Seg.otsuOf(sample.filter(v => v >= a2));
    S.winStats = {
      p1: sample[Math.floor(sample.length * 0.01)], p999: sample[Math.floor(sample.length * 0.999)],
      bone: a2, t1: a2, t2: a3,
    };
    applyPreset('all');
  }
  function applyPreset(name) {
    if (!S.vol) return;
    const w = S.winStats;
    if (name === 'all') return setWindowRange(w.p1, w.p999);
    if (name === 'bone') return setWindowRange(w.bone, w.p999);
    // 牙根與骨頭：有範圍框時用框內的統計，較準確
    let t1 = w.t1, t2 = w.t2;
    if (S.roi) { const r = Seg.roiThresholds(S.vol, S.roi); t1 = r.t1; t2 = r.t2; }
    const dd = Math.max(1, t2 - t1);
    setWindowRange(t1 - 0.15 * dd, t2 + 0.45 * dd);
  }
  document.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));

  $('fileInput').addEventListener('change', e => loadFiles(e.target.files));
  $('dirInput').addEventListener('change', e => loadFiles(e.target.files));
  $('seriesSelect').addEventListener('change', e => loadSeries(+e.target.value).catch(err => loadStatus(err.message, 'err')));
  $('bright').addEventListener('input', e => { if (S.vol) setWindow(brightToWl(+e.target.value), S.ww); });
  $('contrast').addEventListener('input', e => { if (S.vol) setWindow(S.wl, contrastToWw(+e.target.value)); });
  // ---------- 放大／移動畫面 ----------
  const MAX_ZOOM = 20;
  function setZoom(z) {
    S.zoom = Math.max(1, Math.min(MAX_ZOOM, z));
    $('zoom').value = S.zoom; $('zoomVal').textContent = S.zoom.toFixed(1) + '×';
    if (S.zoom <= 1.001) S.viewCenter = null;
    renderAll();
  }
  // 畫面中心（mm，畫面座標）→ 連續體素座標，寫回 viewCenter
  function setCenterFromView(V, cH, cV) {
    const t = V.tf;
    const f = S.viewCenter ? S.viewCenter.slice() : S.cursor.map(v => v + 0.5);
    f[t.hi] = cH / t.sp[t.hi];
    f[t.vi] = t.flipV ? t.nv - cV / t.sp[t.vi] : cV / t.sp[t.vi];
    S.viewCenter = f;
  }
  // 以滑鼠位置為中心縮放（該點在畫面上不動）
  function zoomAt(V, mx, my, factor) {
    if (!V.tf) renderView(V);              // 畫面還沒畫過（例如分頁在背景）時先算出座標轉換
    const t = V.tf; if (!t) return;
    const cw = V.canvas.clientWidth, ch = V.canvas.clientHeight;
    const pH = (mx - t.ox) / t.s, pV = (my - t.oy) / t.s;     // 滑鼠下的位置（mm）
    const z = Math.max(1, Math.min(MAX_ZOOM, S.zoom * factor));
    const s2 = t.s / S.zoom * z;
    setCenterFromView(V, pH - (mx - cw / 2) / s2, pV - (my - ch / 2) / s2);
    setZoom(z);
  }
  // 放大到剛好看清楚黃框（三個切面都放得下），並把切面移到框內
  function zoomToRoi() {
    if (!S.vol || !S.roi) return;
    const sp = [S.vol.sx, S.vol.sy, S.vol.sz], n = [S.vol.nx, S.vol.ny, S.vol.nz];
    let z = MAX_ZOOM;
    for (const a in views) {
      const V = views[a], cfg = VIEW_CFG[a], cw = V.canvas.clientWidth, ch = V.canvas.clientHeight;
      const base = Math.min(cw / (n[cfg.h] * sp[cfg.h]), ch / (n[cfg.v] * sp[cfg.v]));
      const need = Math.min(cw * 0.8 / (S.roi.size[cfg.h] * sp[cfg.h]), ch * 0.8 / (S.roi.size[cfg.v] * sp[cfg.v]));
      z = Math.min(z, need / base);
    }
    S.viewCenter = S.roi.lo.map((l, a) => l + S.roi.size[a] / 2);
    if (!inRoi(S.cursor, S.roi)) S.cursor = S.viewCenter.map(Math.floor);
    setZoom(z);
  }
  $('zoom').addEventListener('input', e => { S.viewCenter = null; setZoom(+e.target.value); });
  $('zoomRoiBtn').addEventListener('click', zoomToRoi);
  $('zoomResetBtn').addEventListener('click', () => { S.viewCenter = null; setZoom(1); });
  // 空白鍵按住時，左鍵拖曳變成移動畫面
  window.addEventListener('keydown', e => {
    if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) { S.spaceDown = true; e.preventDefault(); }
  });
  window.addEventListener('keyup', e => { if (e.code === 'Space') S.spaceDown = false; });

  // ---------- 選定的牙（紅點，程式內稱 seed）與範圍框 ----------
  // box 儲存毫米座標的旋轉框；lo/size 是容納它的體素陣列外框。
  const DEFAULT_ROI_MM = [14, 14, 21];
  function inRoi(p, roi) { return roi && Roi.containsVoxel(S.vol, roi, p); }
  function applyRoi(roi) {
    S.roi = roi;
    // 框改變後，舊分割已不再對應目前範圍。
    if (S.seg) {
      clearTimeout(segTimer); clearTimeout(meshTimer);
      S.seg = null; S.mesh = null; S.undo = null;
      set3DMesh(null); $('dlBtn').disabled = true;
      segStatus('範圍已變更，請重新開始分割。'); meshStatus('');
      if (S.step > 3) goto(3);
    }
    updateRoiInfo(); refreshSteps(); renderAll();
  }
  function setRoiBounds(lo, hi) { // hi 為「不含」的上界
    const n = [S.vol.nx, S.vol.ny, S.vol.nz];
    const L = [], Z = [];
    for (let a = 0; a < 3; a++) {
      let l = Math.max(0, Math.min(lo[a], hi[a])), h = Math.min(n[a], Math.max(lo[a], hi[a]));
      if (h - l < 3) { h = Math.min(n[a], l + 3); l = h - 3; }
      L.push(l); Z.push(h - l);
    }
    applyRoi(Roi.fromBounds(S.vol, L, L.map((l, a) => l + Z[a])));
  }
  function updateRoiInfo() {
    if (!S.roi) return setStatus($('roiInfo'), '');
    const sp = [S.vol.sx, S.vol.sy, S.vol.sz];
    const mm = S.roi.box ? S.roi.box.half.map(h => (h * 2).toFixed(1)) : S.roi.size.map((s, a) => (s * sp[a]).toFixed(1));
    const out = S.seed && !inRoi(S.seed, S.roi);
    setStatus($('roiInfo'), `框內尺寸：寬 ${mm[0]} × 深 ${mm[1]} × 高 ${mm[2]} mm`
      + (out ? '\n⚠ 紅點（選定的牙）在框外：請在框內的牙齒上重新雙擊' : ''), out ? 'warn' : '');
  }
  function resetRoi() {
    if (!S.vol || !S.seed) return;
    const r = Seg.makeRoi(S.vol, S.seed, DEFAULT_ROI_MM);
    setRoiBounds(r.lo, r.lo.map((l, a) => l + r.size[a]));
  }
  function screenRotationSign(axis) {
    const cfg = VIEW_CFG[axis];
    return ((cfg.h + 1) % 3 === cfg.v ? 1 : -1) * (cfg.flipV ? -1 : 1);
  }
  function rotateRoiBy(degrees) {
    if (!S.roi?.box || S.step < 3) return;
    const axis = +$('rotatePlane').value;
    applyRoi(Roi.fromBox(S.vol, Roi.rotate(S.roi.box, axis, degrees * Math.PI / 180 * screenRotationSign(axis))));
  }
  $('rotateLeft').addEventListener('click', () => rotateRoiBy(-5));
  $('rotateRight').addEventListener('click', () => rotateRoiBy(5));
  $('rotateReset').addEventListener('click', () => {
    if (S.roi?.box) applyRoi(Roi.fromBox(S.vol, { ...S.roi.box, axes: Roi.identity() }));
  });
  function setSeed() {
    if (!S.vol) return;
    S.seed = S.cursor.slice();
    // 已經調好的框若包含新選的位置就保留，否則放一個預設框
    if (!inRoi(S.seed, S.roi)) resetRoi(); else updateRoiInfo();
    autoThreshold();
    S.seg = null;
    segStatus('');
    set3DMesh(null); S.mesh = null; $('dlBtn').disabled = true;
    updateSideInfo();
    refreshSteps();
  }

  // ---------- 患者側別（左右 / 上下顎）----------
  // 左右：選定位置相對影像左右中線（CBCT 通常以患者為中心拍攝）
  // 上下顎：分割後比較最亮部分（牙冠琺瑯質）與整顆牙的重心，牙冠朝頭側 → 下顎
  function majorAxis(dirs, comp) {
    let best = 0;
    for (let a = 1; a < 3; a++) if (Math.abs(dirs[a][comp]) > Math.abs(dirs[best][comp])) best = a;
    return best;
  }
  function patientSide() {
    const v = S.vol, dirs = axisDirs(v), n = [v.nx, v.ny, v.nz], sp = [v.sx, v.sy, v.sz];
    const ax = majorAxis(dirs, 0);
    const off = (S.seed[ax] - (n[ax] - 1) / 2) * sp[ax] * Math.sign(dirs[ax][0]); // > 0 = 患者左（LPS +x）
    return { side: Math.abs(off) < 3 ? null : (off > 0 ? '左' : '右'), dist: Math.abs(off) };
  }
  function jawFromSeg() {
    const ax = Seg.crownAxis(S.vol, S.seg);
    if (!ax) return null;
    const dirs = axisDirs(S.vol);
    // 牙冠方向在病患頭腳軸（LPS z）上的分量；> 0 = 牙冠朝頭側 = 下顎
    const up = ax.dir[0] * dirs[0][2] + ax.dir[1] * dirs[1][2] + ax.dir[2] * dirs[2][2];
    if (Math.abs(up) < 0.4) return null;
    return up > 0 ? '下顎' : '上顎';
  }
  function updateSideInfo() {
    const el = $('sideInfo');
    if (!S.vol || !S.seed) return setStatus(el, '');
    const { side, dist } = patientSide();
    const jaw = S.seg ? jawFromSeg() : null;
    let msg = side ? `所選的牙：患者${side}側` : '所選的牙：在中線附近（門牙區），請自行確認左右';
    if (jaw) msg += `・${jaw}`;
    msg += side ? `（距影像中線 ${dist.toFixed(0)} mm）` : '';
    msg += S.seg ? (jaw ? '' : '\n上顎／下顎無法從牙冠方向判斷，請自行確認') : '\n分割後會依牙冠方向判斷上顎／下顎';
    // 與輸入的 FDI 牙位比對
    const no = $('toothNo').value.trim();
    let kind = '';
    if (/^[1-8][1-8]$/.test(no)) {
      const q = +no[0];
      const fSide = [1, 4, 5, 8].includes(q) ? '右' : '左';
      const fJaw = [1, 2, 5, 6].includes(q) ? '上顎' : '下顎';
      const bad = [];
      if (side && side !== fSide) bad.push(`左右（牙位是${fSide}側）`);
      if (jaw && jaw !== fJaw) bad.push(`上下顎（牙位是${fJaw}）`);
      if (bad.length) { msg += `\n⚠ 牙位 ${no} 與所選位置不符：${bad.join('、')}`; kind = 'warn'; }
      else if (side && jaw) { msg += `\n✓ 與牙位 ${no} 相符`; kind = 'ok'; }
    }
    setStatus(el, msg, kind);
  }
  function sanitizeToothNo(e) {
    if (e.isComposing) return;
    const input = e.target, raw = input.value;
    const digitsOnly = text => text.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[^0-9]/g, '');
    const clean = digitsOnly(raw);
    if (clean !== raw) {
      const caret = digitsOnly(raw.slice(0, input.selectionStart ?? raw.length)).length;
      input.value = clean;
      input.setSelectionRange(caret, caret);
    }
    updateSideInfo();
  }
  $('toothNo').addEventListener('input', sanitizeToothNo);
  $('toothNo').addEventListener('compositionend', sanitizeToothNo);
  // ---------- 抓取範圍（取代直接設定下限）----------
  // 選牙時依黃框內影像算出建議下限 base，以及可調幅度 spread；
  // 滑桿 -50（只抓牙齒）… 0（建議值）… +50（多抓一點）對應 下限 = base − grab/50 × spread
  function autoThreshold() {
    if (!S.roi) return;
    const { t1, t2 } = Seg.roiThresholds(S.vol, S.roi);
    S.thBase = Math.round((t1 + t2) / 2);
    S.thSpread = Math.max(50, (t2 - t1) * 0.6);
    $('grab').value = $('grab').defaultValue;
    $('thHi').value = Math.round(S.vol.max);
    applyGrab();
  }
  function applyGrab() {
    const g = +$('grab').value;
    if (S.thBase != null) $('thLo').value = Math.round(S.thBase - g / 50 * S.thSpread);
    updateGrabLabel();
  }
  function updateGrabLabel() {
    const g = +$('grab').value;
    $('grabVal').textContent = g === 0 ? '建議值' : g < 0 ? `較少（${-g}）` : `較多（+${g}）`;
    $('erodeVal').textContent = ['不分離', '弱', '中', '強', '最強'][+$('erode').value];
  }
  // 進階設定直接改下限時，滑桿跟著移到對應位置
  $('thLo').addEventListener('change', () => {
    if (S.thBase != null) $('grab').value = Math.max(-50, Math.min(50, Math.round((S.thBase - +$('thLo').value) / S.thSpread * 50)));
    updateGrabLabel(); scheduleSegment();
  });
  $('thHi').addEventListener('change', scheduleSegment);
  $('grab').addEventListener('input', () => { applyGrab(); scheduleSegment(); });
  $('erode').addEventListener('input', () => { updateGrabLabel(); scheduleSegment(); });
  ['close', 'fill'].forEach(id => $(id).addEventListener('change', scheduleSegment));
  function resetSegmentationDefaults() {
    $('erode').value = $('erode').defaultValue;
    if (S.roi) autoThreshold();
    else {
      $('grab').value = $('grab').defaultValue;
      updateGrabLabel();
    }
  }
  $('grabReset').addEventListener('click', () => { resetSegmentationDefaults(); scheduleSegment(); });
  $('setSeedBtn').addEventListener('click', setSeed);
  updateGrabLabel();

  // ---------- 分割 ----------
  // 第一次按「開始分割」之後，調整滑桿會自動重新分割（2D 立即更新，3D 稍後更新）
  let segTimer = null;
  function scheduleSegment() {
    if (!S.seg) return;
    const seg = S.seg;
    seg.needsUpdate = true;
    invalidateMesh();
    clearTimeout(segTimer);
    segTimer = setTimeout(() => { if (S.seg === seg) runSegment(true); }, 120);
  }
  async function runSegment(live) {
    invalidateMesh();
    if (S.seg) S.seg.needsUpdate = true;
    if (!S.vol) return segStatus('請先載入影像。', 'err');
    if (!S.seed || !S.roi) return segStatus('請先在牙齒上雙擊，選定要擷取的牙。', 'err');
    const lower = +$('thLo').value, upper = +$('thHi').value;
    if (!$('thLo').value || !(upper > lower)) return segStatus('進階設定的「最低密度」要小於「最高密度」。', 'err');
    if (!live) { segStatus('分割中…'); await nextFrame(); }
    try {
      const seg = Seg.segment(S.vol, {
        roi: S.roi, seed: S.seed, lower, upper,
        erode: +$('erode').value, close: +$('close').value, fill: $('fill').checked,
      });
      S.seg = seg; S.undo = null;
      const mm3 = seg.count * S.vol.sx * S.vol.sy * S.vol.sz;
      const tips = resultTips(seg, mm3);
      segStatus(`牙齒體積約 ${mm3.toFixed(0)} mm³` + (tips.length ? '\n' + tips.join('\n') : ''), tips.some(t => t.startsWith('⚠')) ? 'warn' : 'ok');
      renderAll();
      updateSideInfo();
      refreshSteps();
      if (!live) goto(4);
      if (live) scheduleMesh(); else await updateMesh();
    } catch (e) { console.error(e); segStatus(e.message, 'err'); }
  }
  // 依結果給白話建議（一般恆牙約 200–1500 mm³）
  function resultTips(seg, mm3) {
    const t = [];
    if (mm3 > 2000) t.push('⚠ 結果比一顆牙大很多，可能黏到骨頭或鄰牙：把「抓取範圍」往左，或把「分開的力道」調強。');
    else if (seg.touches) t.push('⚠ 橘色碰到黃框邊緣：如果是你刻意切開上下牙的地方可以忽略；否則可能黏到骨頭或鄰牙（抓取範圍往左、力道調強），或黃框太小切到牙根（把框拉大）。');
    if (mm3 < 150) t.push('⚠ 結果偏小，牙根可能被切短：把「抓取範圍」往右，或把「分開的力道」調弱。');
    for (const w of seg.warnings) t.push('⚠ ' + w);
    if (!t.length) t.push('✓ 看起來合理。請在三個切面捲動檢查牙根尖是否完整、沒有蓋到骨頭。');
    return t;
  }
  $('segBtn').addEventListener('click', () => runSegment(false));

  // ---------- 步驟流程 ----------
  // 每一步只顯示該步的控制項；前一步完成才能往後走，已解鎖的步驟可從上方步驟列跳回
  S.step = 1;
  function canGo(n) {
    if (n <= 1) return true;
    if (n === 2) return !!S.vol;
    if (n === 3) return !!(S.vol && S.seed);
    return !!(S.vol && S.seed && S.seg);
  }
  function goto(n) {
    if (!canGo(n)) return;
    // 離開調整步驟時收起筆刷，避免之後點畫面誤擦
    if (S.step === 4 && n !== 4 && S.mode !== 'view') {
      document.querySelector('input[name=mode][value=view]').checked = true;
      document.querySelector('input[name=mode][value=view]').dispatchEvent(new Event('change'));
    }
    S.step = n;
    S.roiDraw = null;
    document.querySelectorAll('.step').forEach(s => { s.hidden = +s.dataset.step !== n; });
    refreshSteps();
    renderAll();
    $('panel').scrollTop = 0;
  }
  function refreshSteps() {
    document.querySelectorAll('#stepper li').forEach(li => {
      const k = +li.dataset.go;
      li.classList.toggle('active', k === S.step);
      li.classList.toggle('done', k < S.step && canGo(k));
      li.classList.toggle('locked', !canGo(k));
    });
    document.querySelectorAll('.step-nav .next[data-next]').forEach(b => { b.disabled = !canGo(+b.dataset.next); });
    $('erase3dBtn').disabled = !S.seg;
    const erasing = !!S.seg && S.mode === 'erase' && S.step === 4;
    $('brush3dTools').hidden = !erasing;
    $('erase3dBtn').setAttribute('aria-pressed', String(erasing));
    $('erase3dBtn').textContent = erasing ? '完成擦除' : '3D 擦除';
    $('undo3dBtn').disabled = !S.undo || !S.seg;
  }
  document.querySelectorAll('#stepper li').forEach(li => li.addEventListener('click', () => goto(+li.dataset.go)));
  document.querySelectorAll('.step-nav [data-next]').forEach(b => b.addEventListener('click', () => {
    const n = +b.dataset.next;
    if (b.textContent.includes('再做一顆牙')) {          // 同一份 CT 選下一顆
      S.seed = null; S.seg = null; S.mesh = null; S.undo = null;
      set3DMesh(null); $('dlBtn').disabled = true; segStatus(''); meshStatus('');
      $('toothNo').value = '';
      updateSideInfo(); updateRoiInfo(); renderAll();
    }
    goto(n);
  }));

  // ---------- 修整 ----------
  document.querySelectorAll('input[name=mode]').forEach(r => r.addEventListener('change', () => {
    S.mode = document.querySelector('input[name=mode]:checked').value;
    S.hover3d = null;
    // 開始用筆刷時自動放大到黃框，方便刷細節
    if (S.mode !== 'view' && S.zoom < 1.5) zoomToRoi();
    document.body.classList.toggle('mode-erase', S.mode === 'erase');
    document.body.classList.toggle('mode-add', S.mode === 'add');
    refreshSteps();
    renderAll();
  }));
  function undoStroke() {
    if (S.seg && S.undo) { S.seg.mask = S.undo; S.undo = null; if (erasePreview) erasePreview.dirty = true; refreshSteps(); renderAll(); updateMesh(); }
  }
  $('undoBtn').addEventListener('click', undoStroke);
  $('undo3dBtn').addEventListener('click', undoStroke);
  function brushScope() { return { mode: $('brushScope').value, thickness: +$('brushThickness').value }; }
  function updateBrushHint() {
    const mode = $('brushScope').value;
    $('brushThicknessRow').hidden = mode !== 'slab';
    const hints = {
      slice: '只影響目前這一層，適合最後精修。',
      sphere: `以游標為中心，修改直徑 ${(+$('brush').value * 2).toFixed(1)} mm 的球形區域；其他切面同步顯示影響範圍。`,
      slab: `修改目前切片前後共約 ${$('brushThickness').value} mm，實際層數依 CT 層距取整。`,
      through: '沿目前視角，連同看不到的前後層一起擦／補，直到黃框邊界。適合一次切開黏連處；可按復原。',
    };
    $('brushHint').textContent = hints[mode];
    $('brushHint').dataset.through = String(mode === 'through');
    renderAll();
  }
  $('brushScope').addEventListener('change', updateBrushHint);
  $('brushThickness').addEventListener('input', updateBrushHint);
  const brush = $('brush'), brush3d = $('brush3d');
  for (const key of ['min', 'max', 'step']) brush3d[key] = brush[key];
  function syncBrushSize(value) {
    brush.value = value;
    brush3d.value = brush.value;
    $('brushValue').textContent = brush.value;
    $('brush3dValue').textContent = brush.value + ' mm';
    if (brushGhost) brushGhost.scale.setScalar(+brush.value);
    updateBrushHint();
  }
  for (const slider of [brush, brush3d]) {
    slider.addEventListener('input', () => syncBrushSize(slider.value));
  }
  $('keepBtn').addEventListener('click', () => { if (!S.seg) return; S.undo = S.seg.mask.slice(); Seg.keepConnected(S.seg); refreshSteps(); renderAll(); updateMesh(); });

  // ---------- 3D 與 STL ----------
  let meshTimer = null, meshJob = 0;
  function invalidateMesh() {
    clearTimeout(meshTimer);
    meshJob++;
    S.mesh = null;
    $('dlBtn').disabled = true;
  }
  function scheduleMesh() { invalidateMesh(); meshTimer = setTimeout(updateMesh, 500); }
  async function updateMesh() {
    invalidateMesh();
    if (!S.seg || S.seg.needsUpdate) return;
    const seg = S.seg, job = meshJob;
    meshStatus('產生 3D 網格中…'); await nextFrame();
    if (S.seg !== seg || job !== meshJob) return;
    try {
      const t0 = performance.now();
      const sp = [S.vol.sx, S.vol.sy, S.vol.sz];
      // 新的分割才重新定位；修整、平滑時沿用原本的中心與視角
      const fresh = S.meshSeg !== S.seg;
      if (fresh || !S.meshCenter) S.meshCenter = toothCenter(S.seg, sp);
      const mopt = { sigma: +$('sigma').value, taubin: +$('taubin').value, center: S.meshCenter };
      S.mesh = Mesh.build(seg, sp, mopt);
      set3DMesh(S.mesh, fresh);
      S.meshSeg = S.seg;
      $('dlBtn').disabled = !S.mesh.triangles;
      const sz = S.mesh.size.map(v => v.toFixed(1)).join(' × ');
      meshStatus(`網格：${S.mesh.triangles.toLocaleString()} 個三角形，體積 ${S.mesh.volume.toFixed(0)} mm³\n外框尺寸 ${sz} mm（${((performance.now() - t0) / 1000).toFixed(1)} 秒）`);
    } catch (e) { console.error(e); meshStatus(e.message, 'err'); }
  }
  // 牙齒（不含把手）外框中心，單位 mm
  function toothCenter(seg, sp) {
    const [w, h] = seg.roi.size, mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < seg.mask.length; i++) {
      if (!seg.mask[i]) continue;
      const p = [i % w, ((i / w) | 0) % h, (i / (w * h)) | 0];
      for (let a = 0; a < 3; a++) { if (p[a] < mn[a]) mn[a] = p[a]; if (p[a] > mx[a]) mx[a] = p[a]; }
    }
    return [0, 1, 2].map(a => ((mn[a] + mx[a]) / 2 + seg.roi.lo[a] + 0.5) * sp[a]);
  }
  $('meshBtn').addEventListener('click', updateMesh);
  ['sigma', 'taubin'].forEach(id => $(id).addEventListener('change', updateMesh));
  $('dlBtn').addEventListener('click', () => {
    if ($('dlBtn').disabled || !S.mesh?.triangles) return;
    const no = $('toothNo').value.trim().replace(/[^\w-]/g, '');
    const d = new Date(), ds = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const name = `tooth${no ? '_' + no : ''}_${ds}.stl`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(Mesh.toSTL(S.mesh, name));
    a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });

  // ---------- 2D 切面繪製 ----------
  const views = {};
  document.querySelectorAll('.view[data-axis]').forEach(el => {
    const axis = +el.dataset.axis;
    const canvas = el.querySelector('canvas');
    const off = document.createElement('canvas');
    views[axis] = { axis, el, canvas, ctx: canvas.getContext('2d'), off, offCtx: off.getContext('2d'), img: null, tf: null, idx: el.querySelector('.idx') };
    bindView(views[axis]);
  });

  let rafPending = false;
  function renderAll() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; for (const a in views) renderView(views[a]); paintRanges(); });
  }

  function renderView(V) {
    const { canvas, ctx } = V;
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
    const vol = S.vol;
    if (!vol) { V.idx.textContent = ''; V.tf = null; return; }

    const cfg = VIEW_CFG[V.axis], hi = cfg.h, vi = cfg.v, ai = V.axis;
    const n = [vol.nx, vol.ny, vol.nz], sp = [vol.sx, vol.sy, vol.sz];
    const nh = n[hi], nv = n[vi];
    if (V.off.width !== nh || V.off.height !== nv || !V.img) {
      V.off.width = nh; V.off.height = nv; V.img = V.offCtx.createImageData(nh, nv);
    }
    const img = V.img.data, c = S.cursor, data = vol.data;
    const lo = S.wl - S.ww / 2, scale = 255 / S.ww;
    const stride = [1, vol.nx, vol.nx * vol.ny];
    const seg = S.seg;
    let segInfo = null;
    if (seg) {
      const l = seg.roi.lo, sz = seg.roi.size;
      if (c[ai] >= l[ai] && c[ai] < l[ai] + sz[ai]) segInfo = { l, sz, st: [1, sz[0], sz[0] * sz[1]] };
    }
    const base = c[ai] * stride[ai];
    for (let r = 0; r < nv; r++) {
      const vv = cfg.flipV ? nv - 1 - r : r;
      const rowBase = base + vv * stride[vi];
      const segRowOk = segInfo && vv >= segInfo.l[vi] && vv < segInfo.l[vi] + segInfo.sz[vi];
      let o = r * nh * 4;
      for (let q = 0; q < nh; q++, o += 4) {
        let g = (data[rowBase + q * stride[hi]] - lo) * scale;
        g = g < 0 ? 0 : g > 255 ? 255 : g;
        let R = g, G = g, B = g;
        if (segRowOk && q >= segInfo.l[hi] && q < segInfo.l[hi] + segInfo.sz[hi]) {
          const li = (c[ai] - segInfo.l[ai]) * segInfo.st[ai] + (vv - segInfo.l[vi]) * segInfo.st[vi] + (q - segInfo.l[hi]) * segInfo.st[hi];
          if (seg.mask[li]) { R = g * 0.45 + 255 * 0.55; G = g * 0.45 + 140 * 0.55; B = g * 0.45; }
        }
        img[o] = R; img[o + 1] = G; img[o + 2] = B; img[o + 3] = 255;
      }
    }
    V.offCtx.putImageData(V.img, 0, 0);

    const totW = nh * sp[hi], totH = nv * sp[vi];
    const s = Math.min(cw / totW, ch / totH) * S.zoom;
    let cH = totW / 2, cV = totH / 2;
    if (S.zoom > 1.001) {
      // 放大時的畫面中心：有拖曳／縮放過就用 viewCenter（連續體素座標），否則跟著十字
      const f = S.viewCenter || [c[0] + 0.5, c[1] + 0.5, c[2] + 0.5];
      const fx = f[hi] * sp[hi], fy = (cfg.flipV ? nv - f[vi] : f[vi]) * sp[vi];
      const hw = cw / 2 / s, hh = ch / 2 / s;
      cH = totW * s <= cw ? totW / 2 : Math.min(Math.max(fx, hw), totW - hw);
      cV = totH * s <= ch ? totH / 2 : Math.min(Math.max(fy, hh), totH - hh);
    }
    const ox = cw / 2 - cH * s, oy = ch / 2 - cV * s;
    V.tf = { ox, oy, s, hi, vi, ai, nh, nv, sp, flipV: cfg.flipV };
    ctx.imageSmoothingEnabled = s / Math.min(sp[hi], sp[vi]) < 4;
    ctx.drawImage(V.off, ox, oy, totW * s, totH * s);

    const sx = ih => ox + ih * sp[hi] * s;                                    // 體素邊界 → 螢幕
    const sy = iv => oy + (cfg.flipV ? nv - iv : iv) * sp[vi] * s;
    // 黃框是立體旋轉框與目前切面的真實交線。
    drawRoiOutline(V);
    // Shift 拖曳畫框中的預覽
    if (S.step >= 3 && S.roiDraw && S.roiDraw.axis === V.axis) {
      const d = S.roiDraw;
      ctx.strokeStyle = '#ffd34f'; ctx.setLineDash([4, 3]); ctx.lineWidth = 1.5;
      ctx.strokeRect(Math.min(d.x0, d.x1), Math.min(d.y0, d.y1), Math.abs(d.x1 - d.x0), Math.abs(d.y1 - d.y0));
      ctx.setLineDash([]);
    }
    // 十字
    const px = sx(c[hi] + 0.5), py = sy(c[vi] + (cfg.flipV ? 0.5 : 0.5));
    const pyy = cfg.flipV ? oy + (nv - 1 - c[vi] + 0.5) * sp[vi] * s : oy + (c[vi] + 0.5) * sp[vi] * s;
    ctx.strokeStyle = 'rgba(79,179,255,.6)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(px, 0); ctx.lineTo(px, ch); ctx.moveTo(0, pyy); ctx.lineTo(cw, pyy); ctx.stroke();
    void py;
    // 選定的牙（紅點）
    if (S.seed && Math.abs(S.seed[ai] - c[ai]) <= 1) {
      const qx = ox + (S.seed[hi] + 0.5) * sp[hi] * s;
      const qy = cfg.flipV ? oy + (nv - 1 - S.seed[vi] + 0.5) * sp[vi] * s : oy + (S.seed[vi] + 0.5) * sp[vi] * s;
      ctx.fillStyle = '#ff4f7b'; ctx.beginPath(); ctx.arc(qx, qy, 4, 0, Math.PI * 2); ctx.fill();
    }
    drawBrushPreview(V);
    // 方向標記：畫面右邊／下邊各是體素軸的哪個方向
    const dirs = axisDirs(vol);
    const right = dirLabel(dirs[hi], 1);
    const down = dirLabel(dirs[vi], cfg.flipV ? -1 : 1);
    ctx.font = 'bold 14px -apple-system, sans-serif';
    ctx.fillStyle = '#ffd34f'; ctx.shadowColor = '#000'; ctx.shadowBlur = 3;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left'; ctx.fillText(dirLabel(dirs[hi], -1), 8, ch / 2);
    ctx.textAlign = 'right'; ctx.fillText(right, cw - 8, ch / 2);
    ctx.textAlign = 'center';
    ctx.fillText(dirLabel(dirs[vi], cfg.flipV ? 1 : -1), cw / 2, 14);
    ctx.fillText(down, cw / 2, ch - 12);
    ctx.shadowBlur = 0; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    V.idx.textContent = `${c[ai] + 1} / ${n[ai]}`;
  }

  // 三個體素軸（x=欄、y=列、z=層）在病患座標（DICOM LPS：+x 左、+y 後、+z 頭）中的方向
  function axisDirs(vol) {
    const o = vol.iop || [1, 0, 0, 0, 1, 0];
    const r = o.slice(0, 3), c = o.slice(3, 6);
    const nrm = [r[1] * c[2] - r[2] * c[1], r[2] * c[0] - r[0] * c[2], r[0] * c[1] - r[1] * c[0]];
    return [r, c, nrm];
  }
  // 取主要分量：R 右、L 左、A 前、P 後、S 頭側、I 腳側
  function dirLabel(v, sign) {
    const names = [['R', 'L'], ['A', 'P'], ['I', 'S']];
    let k = 0;
    for (let a = 1; a < 3; a++) if (Math.abs(v[a]) > Math.abs(v[k])) k = a;
    return names[k][v[k] * sign > 0 ? 1 : 0];
  }

  function screenToVoxel(V, x, y) {
    const t = V.tf; if (!t) return null;
    const ih = Math.floor((x - t.ox) / t.s / t.sp[t.hi]);
    let iv = Math.floor((y - t.oy) / t.s / t.sp[t.vi]);
    if (t.flipV) iv = t.nv - 1 - iv;
    if (ih < 0 || ih >= t.nh || iv < 0 || iv >= t.nv) return null;
    const p = S.cursor.slice(); p[t.hi] = ih; p[t.vi] = iv;
    return p;
  }

  // 螢幕座標 → 體素「邊界」索引（拖曳框邊用；可落在 0..n）
  function screenToBoundary(V, x, y) {
    const t = V.tf;
    const bh = Math.round((x - t.ox) / t.s / t.sp[t.hi]);
    let bv = Math.round((y - t.oy) / t.s / t.sp[t.vi]);
    if (t.flipV) bv = t.nv - bv;
    return [Math.max(0, Math.min(t.nh, bh)), Math.max(0, Math.min(t.nv, bv))];
  }
  function mmToScreen(V, p) {
    const t = V.tf;
    return [t.ox + p[t.hi] * t.s, t.oy + (t.flipV ? t.nv * t.sp[t.vi] - p[t.vi] : p[t.vi]) * t.s];
  }
  function screenToMm(V, x, y) {
    const t = V.tf, p = Roi.pointMm(S.vol, S.cursor);
    p[t.hi] = (x - t.ox) / t.s;
    p[t.vi] = t.flipV ? t.nv * t.sp[t.vi] - (y - t.oy) / t.s : (y - t.oy) / t.s;
    return p;
  }
  function polygonPath(ctx, pts) {
    ctx.beginPath(); pts.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p)); ctx.closePath();
  }
  function drawRoiOutline(V) {
    V.roiEdges = []; V.rotateHandle = null;
    if (S.step < 3 || !S.roi?.box) return;
    const box = S.roi.box, t = V.tf, ctx = V.ctx;
    const section = Roi.section(box, V.axis, (S.cursor[V.axis] + .5) * t.sp[V.axis]);
    const inside = section.length >= 3;
    const pts = inside ? section.map(p => mmToScreen(V, p)) : Roi.hull(Roi.corners(box).map(p => mmToScreen(V, p)));
    if (pts.length < 3) return;
    ctx.strokeStyle = inside ? '#ffd34f' : 'rgba(255,211,79,.45)';
    ctx.lineWidth = inside ? 1.5 : 1; ctx.setLineDash(inside ? [] : [5, 4]);
    polygonPath(ctx, pts); ctx.stroke(); ctx.setLineDash([]);
    if (inside && S.mode === 'view') {
      ctx.fillStyle = '#ffd34f';
      pts.forEach((p, i) => {
        const j = (i + 1) % pts.length, q = pts[j];
        V.roiEdges.push({ p, q, faces: Roi.edgeFaces(box, section[i], section[j]) });
        ctx.fillRect(p[0] - 3, p[1] - 3, 6, 6);
        ctx.fillRect((p[0] + q[0]) / 2 - 3, (p[1] + q[1]) / 2 - 3, 6, 6);
      });
    }
    if (S.mode !== 'view') return;
    const center = mmToScreen(V, box.center);
    const top = pts.reduce((a, p) => p[1] < a[1] ? p : a, pts[0]);
    const dx = top[0] - center[0], dy = top[1] - center[1], len = Math.hypot(dx, dy) || 1;
    const handle = [top[0] + dx / len * 28, top[1] + dy / len * 28];
    V.rotateHandle = { center, point: handle };
    ctx.strokeStyle = '#ffd34f'; ctx.beginPath(); ctx.moveTo(...top); ctx.lineTo(...handle); ctx.stroke();
    ctx.fillStyle = '#1c2430'; ctx.beginPath(); ctx.arc(...handle, 10, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#ffd34f'; ctx.font = '15px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('↻', ...handle); ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  }
  function rotationHit(V, x, y) {
    return S.step >= 3 && V.rotateHandle && Math.hypot(x - V.rotateHandle.point[0], y - V.rotateHandle.point[1]) <= 14;
  }
  function roiHit(V, x, y) {
    if (S.step < 3) return [];
    const found = [];
    for (const { p, q, faces } of V.roiEdges || []) {
      const dx = q[0] - p[0], dy = q[1] - p[1];
      const f = Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / (dx * dx + dy * dy || 1)));
      if (Math.hypot(x - p[0] - f * dx, y - p[1] - f * dy) <= 7)
        for (const face of faces) if (!found.some(a => a.axis === face.axis && a.side === face.side)) found.push(face);
    }
    return found;
  }
  function hitCursor(faces) { return faces.length ? 'move' : ''; }

  function drawBrushPreview(V) {
    if (!S.seg || S.step !== 4 || S.mode === 'view') return;
    const hover = S.hover3d || (S.hover && views[S.hover.axis]?.tf ? {
      axis: S.hover.axis, voxel: screenToVoxel(views[S.hover.axis], S.hover.x, S.hover.y), scope: brushScope(),
    } : null);
    if (!hover?.voxel) return;
    const { ctx, tf: t } = V, scope = hover.scope, center = Roi.pointMm(S.vol, hover.voxel), sp = Roi.spacing(S.vol);
    const radius = +$('brush').value, at = (S.cursor[V.axis] + .5) * sp[V.axis];
    const offset = at - center[V.axis], pos = mmToScreen(V, center);
    ctx.save();
    // 預覽裁切到實際分割框內。
    if (S.seg.roi.box) {
      const section = Roi.section(S.seg.roi.box, V.axis, at);
      if (section.length < 3) { ctx.restore(); return; }
      polygonPath(ctx, section.map(p => mmToScreen(V, p))); ctx.clip();
    }
    ctx.strokeStyle = S.mode === 'erase' ? '#ff6b6b' : '#7dff8a';
    ctx.fillStyle = S.mode === 'erase' ? 'rgba(255,107,107,.16)' : 'rgba(125,255,138,.16)';
    ctx.lineWidth = 1.5;
    if (scope.mode === 'sphere' || V.axis === hover.axis) {
      const depth = scope.mode === 'sphere' ? radius : scope.mode === 'through' ? Infinity : scope.mode === 'slab' ? scope.thickness / 2 : sp[hover.axis] / 2;
      if (Math.abs(offset) <= depth) {
        const r = scope.mode === 'sphere' ? Math.sqrt(Math.max(0, radius * radius - offset * offset)) : radius;
        ctx.beginPath(); ctx.arc(...pos, r * t.s, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    } else if (Math.abs(offset) <= radius) {
      const chord = Math.sqrt(Math.max(0, radius * radius - offset * offset));
      const depth = scope.mode === 'slice' ? sp[hover.axis] / 2 : (Math.floor(scope.thickness / 2 / sp[hover.axis]) + .5) * sp[hover.axis];
      const a = center.slice(), b = center.slice(), cross = [0, 1, 2].find(k => k !== hover.axis && k !== V.axis);
      a[cross] -= chord; b[cross] += chord;
      a[hover.axis] = scope.mode === 'through' ? S.seg.roi.lo[hover.axis] * sp[hover.axis] : center[hover.axis] - depth;
      b[hover.axis] = scope.mode === 'through' ? (S.seg.roi.lo[hover.axis] + S.seg.roi.size[hover.axis]) * sp[hover.axis] : center[hover.axis] + depth;
      const p = mmToScreen(V, a), q = mmToScreen(V, b);
      ctx.beginPath(); ctx.rect(Math.min(p[0], q[0]), Math.min(p[1], q[1]), Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1])); ctx.fill(); ctx.stroke();
    }
    ctx.restore();
  }

  function bindView(V) {
    let dragging = false, roiFaces = null, resizeStart = null, rotation = null, lastBrush = null;
    const pos = e => { const r = V.canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    const applyBrush = (p) => {
      paintBrushStroke(V.axis, lastBrush, p, +$('brush').value, brushScope(), S.mode === 'erase' ? 0 : 1);
      lastBrush = p.slice();
    };
    const dragRoi = (x, y) => {
      const p = screenToMm(V, x, y), delta = p.map((v, a) => v - resizeStart.point[a]);
      applyRoi(Roi.fromBox(S.vol, Roi.resize(resizeStart.box, roiFaces, delta, Math.min(...Roi.spacing(S.vol)) * 1.5)));
    };
    const drawRoi = (x, y) => {
      const d = S.roiDraw; d.x1 = x; d.y1 = y;
      const [ah, av] = screenToBoundary(V, d.x0, d.y0), [bh, bv] = screenToBoundary(V, x, y), t = V.tf;
      if (Math.abs(bh - ah) < 3 || Math.abs(bv - av) < 3) { renderAll(); return; }
      const sp = [S.vol.sx, S.vol.sy, S.vol.sz], n = [S.vol.nx, S.vol.ny, S.vol.nz];
      let lo, hi;
      if (S.roi) { lo = S.roi.lo.slice(); hi = S.roi.lo.map((l, a) => l + S.roi.size[a]); }
      else { // 第三軸沒有框時，以十字為中心放預設高度
        const half = Math.round(DEFAULT_ROI_MM[t.ai] / sp[t.ai] / 2);
        lo = [0, 0, 0]; hi = [0, 0, 0];
        lo[t.ai] = Math.max(0, S.cursor[t.ai] - half); hi[t.ai] = Math.min(n[t.ai], S.cursor[t.ai] + half);
      }
      lo[t.hi] = Math.min(ah, bh); hi[t.hi] = Math.max(ah, bh);
      lo[t.vi] = Math.min(av, bv); hi[t.vi] = Math.max(av, bv);
      setRoiBounds(lo, hi);
    };
    // 右鍵拖曳調亮度／對比（看片軟體慣例：左右 = 對比，上下 = 亮度）
    let winDrag = null, panDrag = null;
    V.canvas.addEventListener('contextmenu', e => e.preventDefault());
    V.canvas.addEventListener('pointerdown', e => {
      // 移動畫面：滑鼠中鍵拖曳，或按住空白鍵＋左鍵拖曳（放大後才有作用）
      if (S.vol && !V.tf) renderView(V);
      if (S.vol && V.tf && (e.button === 1 || (e.button === 0 && S.spaceDown))) {
        e.preventDefault();
        const cw = V.canvas.clientWidth, ch = V.canvas.clientHeight, t = V.tf;
        panDrag = { x: e.clientX, y: e.clientY, cH: (cw / 2 - t.ox) / t.s, cV: (ch / 2 - t.oy) / t.s };
        V.canvas.setPointerCapture(e.pointerId);
        V.canvas.style.cursor = 'grabbing';
        return;
      }
      if (S.vol && e.button === 2) {
        winDrag = { x: e.clientX, y: e.clientY, wl: S.wl, ww: S.ww };
        V.canvas.setPointerCapture(e.pointerId);
        V.canvas.style.cursor = 'move';
        return;
      }
      if (!S.vol || e.button !== 0) return;
      lastBrush = null;
      const [x, y] = pos(e), p = screenToVoxel(V, x, y);
      if (S.mode === 'view') {
        if (rotationHit(V, x, y)) {
          const center = V.rotateHandle.center;
          rotation = { box: S.roi.box, center, angle: Math.atan2(y - center[1], x - center[0]) };
          dragging = true; V.canvas.setPointerCapture(e.pointerId);
          return;
        }
        if (S.step >= 3 && e.shiftKey) {        // 框範圍步驟起才能畫新框
          dragging = true; V.canvas.setPointerCapture(e.pointerId);
          S.roiDraw = { axis: V.axis, x0: x, y0: y, x1: x, y1: y };
          return;
        }
        const faces = roiHit(V, x, y);          // 拖框邊
        if (faces.length) {
          dragging = true; roiFaces = faces; V.canvas.setPointerCapture(e.pointerId);
          resizeStart = { box: S.roi.box, point: screenToMm(V, x, y) };
          return;
        }
      }
      if (!p) return;
      dragging = true; V.canvas.setPointerCapture(e.pointerId);
      if (S.mode !== 'view' && S.seg) { S.undo = S.seg.mask.slice(); refreshSteps(); applyBrush(p); }
      else S.cursor = p;
      renderAll();
    });
    V.canvas.addEventListener('pointermove', e => {
      const [x, y] = pos(e);
      S.hover = { axis: V.axis, x, y };
      S.hover3d = null;
      if (panDrag) {
        const s = V.tf.s;
        setCenterFromView(V, panDrag.cH - (e.clientX - panDrag.x) / s, panDrag.cV - (e.clientY - panDrag.y) / s);
        renderAll();
        return;
      }
      if (S.spaceDown && !dragging) { V.canvas.style.cursor = 'grab'; }
      if (winDrag) {
        const dx = e.clientX - winDrag.x, dy = e.clientY - winDrag.y;
        // 往右 → 對比增強（窗寬變窄）；往上 → 變亮（窗位降低）
        setWindow(winDrag.wl + dy * winDrag.ww / 300, winDrag.ww * Math.exp(-dx / 200));
        return;
      }
      if (dragging && S.vol) {
        if (rotation && S.step >= 3) {
          const delta = Math.atan2(y - rotation.center[1], x - rotation.center[0]) - rotation.angle;
          applyRoi(Roi.fromBox(S.vol, Roi.rotate(rotation.box, V.axis, delta * screenRotationSign(V.axis))));
          return;
        }
        if (S.step >= 3 && roiFaces) { dragRoi(x, y); return; }
        if (S.roiDraw) { drawRoi(x, y); return; }
        const p = screenToVoxel(V, x, y);
        if (p) { if (S.mode !== 'view' && S.seg) applyBrush(p); else S.cursor = p; }
      } else if (S.vol && S.mode === 'view') {
        V.canvas.style.cursor = rotationHit(V, x, y) ? 'grab' : S.step >= 3 && e.shiftKey ? 'crosshair' : hitCursor(roiHit(V, x, y));
      }
      if (dragging || S.mode !== 'view') renderAll();
    });
    const end = () => {
      if (panDrag) { panDrag = null; V.canvas.style.cursor = ''; return; }
      if (winDrag) { winDrag = null; V.canvas.style.cursor = ''; return; }
      if (dragging && S.mode !== 'view' && S.seg) scheduleMesh();
      if (S.roiDraw) { S.roiDraw = null; renderAll(); }
      dragging = false; roiFaces = null; resizeStart = null; rotation = null; lastBrush = null;
    };
    V.canvas.addEventListener('pointerup', end);
    V.canvas.addEventListener('pointercancel', end);
    V.canvas.addEventListener('lostpointercapture', end);
    V.canvas.addEventListener('pointerleave', () => { S.hover = null; if (S.mode !== 'view') renderAll(); });
    V.canvas.addEventListener('dblclick', e => {
      if (!S.vol || S.mode !== 'view') return;
      const [x, y] = pos(e), p = screenToVoxel(V, x, y);
      if (p) { S.cursor = p; setSeed(); }
    });
    V.canvas.addEventListener('wheel', e => {
      if (!S.vol) return;
      lastBrush = null;
      e.preventDefault();
      // ⌘／Ctrl＋滾輪，或觸控板兩指捏合（瀏覽器會帶 ctrlKey）→ 以滑鼠位置為中心縮放
      if (e.ctrlKey || e.metaKey) {
        const [x, y] = pos(e);
        zoomAt(V, x, y, Math.exp(-e.deltaY * (Math.abs(e.deltaY) < 20 ? 0.02 : 0.004)));
        return;
      }
      const n = [S.vol.nx, S.vol.ny, S.vol.nz][V.axis];
      const step = Math.sign(e.deltaY) * (e.shiftKey ? 5 : 1);
      S.cursor[V.axis] = Math.min(n - 1, Math.max(0, S.cursor[V.axis] + step));
      renderAll();
    }, { passive: false });
  }

  window.addEventListener('resize', () => { renderAll(); resize3D(); });

  // ---------- 3D 預覽 ----------
  const v3 = $('view3d');
  let renderer, scene, camera, controls, meshObj = null, brushGhost = null;
  let stroke3D = null;
  let erasePreview = null;

  // 平滑後的頂點常落在兩個體素之間。將每個頂點對應到最近的牙齒體素，
  // 切面和 3D 筆刷就能從同一份實際遮罩顯示刪除範圍。
  function prepareErasePreview() {
    const geometry = meshObj.geometry;
    const positions = geometry.getAttribute('position').array;
    const { lo, size: [w, h, d] } = S.seg.roi;
    const [sx, sy, sz] = Roi.spacing(S.vol);
    const [cx, cy, cz] = S.meshCenter;
    const voxels = new Int32Array(positions.length / 3).fill(-1);
    for (let v = 0; v < voxels.length; v++) {
      const x = (positions[3 * v] + cx) / sx - lo[0] - .5;
      const y = (positions[3 * v + 1] + cy) / sy - lo[1] - .5;
      const z = (positions[3 * v + 2] + cz) / sz - lo[2] - .5;
      const ix = Math.round(x), iy = Math.round(y), iz = Math.round(z);
      let nearest = Infinity;
      for (let k = Math.max(0, iz - 1); k <= Math.min(d - 1, iz + 1); k++) {
        for (let j = Math.max(0, iy - 1); j <= Math.min(h - 1, iy + 1); j++) {
          for (let i = Math.max(0, ix - 1); i <= Math.min(w - 1, ix + 1); i++) {
            const index = i + w * (j + h * k);
            if (!S.seg.mask[index]) continue;
            const distance = ((i - x) * sx) ** 2 + ((j - y) * sy) ** 2 + ((k - z) * sz) ** 2;
            if (distance < nearest) { nearest = distance; voxels[v] = index; }
          }
        }
      }
    }
    const colors = new THREE.BufferAttribute(new Uint8Array(positions.length).fill(255), 3, true);
    colors.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('color', colors);
    meshObj.material.vertexColors = true;
    meshObj.material.needsUpdate = true;
    erasePreview = { seg: S.seg, voxels, colors, dirty: false };
  }

  function paintBrushStroke(axis, from, to, radius, scope, value) {
    if (value === 0 && !erasePreview && meshObj && S.meshSeg === S.seg) prepareErasePreview();
    invalidateMesh();
    Seg.paintStroke(S.vol, S.seg, axis, from, to, radius, scope, value);
    if (erasePreview) erasePreview.dirty = true;
  }

  function updateErasePreview() {
    if (!erasePreview?.dirty || erasePreview.seg !== S.seg) return;
    const { voxels, colors } = erasePreview;
    for (let v = 0; v < voxels.length; v++) {
      const erased = voxels[v] >= 0 && !S.seg.mask[voxels[v]];
      colors.array[3 * v + 1] = erased ? 6 : 255;
      colors.array[3 * v + 2] = erased ? 12 : 255;
    }
    colors.needsUpdate = true;
    erasePreview.dirty = false;
  }

  function canErase3D() { return S.step === 4 && S.mode === 'erase' && S.seg && meshObj; }
  function bind3DErase() {
    const canvas = renderer.domElement, raycaster = new THREE.Raycaster();
    brushGhost = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16),
      new THREE.MeshBasicMaterial({ color: 0xff5555, transparent: true, opacity: .3, depthWrite: false }));
    brushGhost.visible = false; scene.add(brushGhost);
    const hit = e => {
      if (!canErase3D()) return null;
      const r = canvas.getBoundingClientRect();
      camera.updateMatrixWorld(); meshObj.updateMatrixWorld();
      raycaster.setFromCamera(new THREE.Vector2((e.clientX - r.left) / r.width * 2 - 1, -(e.clientY - r.top) / r.height * 2 + 1), camera);
      const result = raycaster.intersectObject(meshObj, false)[0];
      if (!result || !S.meshCenter) return null;
      const sp = Roi.spacing(S.vol), p = result.point.toArray().map((x, a) => Math.round((x + S.meshCenter[a]) / sp[a] - .5));
      // 預覽與實際擦除使用相同的 CT 體素中心。
      brushGhost.position.fromArray(p.map((x, a) => (x + .5) * sp[a] - S.meshCenter[a]));
      brushGhost.scale.setScalar(+$('brush').value); brushGhost.visible = true;
      S.hover = null; S.hover3d = { axis: 2, voxel: p, scope: { mode: 'sphere' } };
      renderAll();
      return p;
    };
    const erase = p => {
      if (!stroke3D || S.seg !== stroke3D.seg) return;
      const radius = +$('brush').value, sp = Roi.spacing(S.vol);
      // 避免游標跨過空隙或跳到背面時，插值擦穿中間整顆牙。
      const from = stroke3D.last && Math.hypot(...p.map((v, a) => (v - stroke3D.last[a]) * sp[a])) <= radius * 4 ? stroke3D.last : null;
      paintBrushStroke(2, from, p, radius, { mode: 'sphere' }, 0);
      stroke3D.last = p;
      S.cursor = p.map((v, a) => Math.max(0, Math.min([S.vol.nx, S.vol.ny, S.vol.nz][a] - 1, v)));
      renderAll();
    };
    const finish = e => {
      if (!stroke3D) return;
      const valid = stroke3D.seg === S.seg;
      stroke3D = null;
      if (e && Number.isInteger(e.pointerId) && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      if (valid) updateMesh();
      refreshSteps();
    };
    canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !canErase3D() || S.spaceDown) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const p = hit(e); if (!p) return;
      S.undo = S.seg.mask.slice(); stroke3D = { seg: S.seg, last: null };
      canvas.setPointerCapture(e.pointerId); refreshSteps(); erase(p);
    }, true);
    canvas.addEventListener('pointermove', e => {
      if (!canErase3D() || S.spaceDown || (e.buttons && !stroke3D)) {
        brushGhost.visible = false; S.hover3d = null; renderAll(); return;
      }
      const p = hit(e);
      canvas.style.cursor = p ? 'crosshair' : 'default';
      if (!p) { brushGhost.visible = false; S.hover3d = null; if (stroke3D) stroke3D.last = null; renderAll(); }
      if (stroke3D) { e.preventDefault(); e.stopImmediatePropagation(); if (p) erase(p); }
    }, true);
    canvas.addEventListener('pointerup', e => { if (stroke3D) { e.stopImmediatePropagation(); finish(e); } }, true);
    canvas.addEventListener('pointercancel', finish, true);
    canvas.addEventListener('lostpointercapture', finish);
    canvas.addEventListener('pointerleave', () => { if (!stroke3D) { brushGhost.visible = false; S.hover3d = null; renderAll(); } });
    window.addEventListener('blur', finish);
  }
  function init3D() {
    if (!window.THREE) { v3.insertAdjacentHTML('beforeend', '<p class="status err" style="padding:30px">無法載入 three.js（需要網路連線）。</p>'); return; }
    renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio || 1);
    renderer.setClearColor(0x0b0e12);
    renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
    v3.prepend(renderer.domElement);
    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(35, 1, 0.1, 2000);
    camera.up.set(0, 0, 1);
    camera.position.set(0, -80, 20);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x333344, 0.7));
    const dl = new THREE.DirectionalLight(0xffffff, 0.8); dl.position.set(1, -1, 2); camera.add(dl); scene.add(camera);
    controls = new THREE.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    bind3DErase();
    resize3D();
    (function loop() {
      requestAnimationFrame(loop);
      controls.mouseButtons.RIGHT = canErase3D() ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN;
      if (!canErase3D() || S.spaceDown || !S.hover3d) brushGhost.visible = false;
      if (!stroke3D) controls.update();
      updateErasePreview();
      renderer.render(scene, camera);
    })();
  }
  function resize3D() {
    if (!renderer) return;
    const w = v3.clientWidth, h = v3.clientHeight;
    renderer.setSize(w, h, false); camera.aspect = w / h || 1; camera.updateProjectionMatrix();
  }
  function set3DMesh(m, resetCamera = true) {
    if (!scene) return;
    erasePreview = null;
    if (meshObj) { scene.remove(meshObj); meshObj.geometry.dispose(); meshObj.material.dispose(); meshObj = null; }
    if (brushGhost) brushGhost.visible = false;
    $('empty3d').hidden = !!(m && m.triangles);
    if (!m || !m.triangles) return;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
    g.setIndex(new THREE.BufferAttribute(m.indices, 1));
    g.computeVertexNormals();
    meshObj = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xf2ead8, roughness: 0.55, metalness: 0.05 }));
    scene.add(meshObj);
    if (resetCamera) resetView3D();
  }
  // 3D 視角回到正面，依模型大小決定距離
  function resetView3D() {
    if (!camera || !S.mesh) return;
    const r = Math.max(...S.mesh.size) * 0.5 || 10;
    controls.target.set(0, 0, 0);
    camera.position.set(0, -r * 4, r * 1.2);
    camera.near = r / 50; camera.far = r * 100; camera.updateProjectionMatrix();
  }
  $('reset3dBtn').addEventListener('click', resetView3D);
  $('erase3dBtn').addEventListener('click', () => {
    if (!S.seg) return;
    const active = S.mode === 'erase' && S.step === 4;
    goto(4); $('trimBox').open = true;
    const radio = document.querySelector(`input[name=mode][value=${active ? 'view' : 'erase'}]`);
    radio.checked = true; radio.dispatchEvent(new Event('change'));
    S.hover3d = null;
    $('erase3dBtn').textContent = active ? '3D 擦除' : '完成擦除';
  });
  init3D();

  // ---------- 拖放載入：把資料夾或檔案拖到右側 ----------
  // 用 webkitGetAsEntry 逐層展開資料夾，收集所有檔案再交給 loadFiles
  async function entriesToFiles(entries) {
    const files = [];
    const walk = async (entry) => {
      if (entry.isFile) { files.push(await new Promise((res, rej) => entry.file(res, rej))); return; }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        for (;;) {   // readEntries 一次最多回傳約 100 筆，要讀到空為止
          const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
          if (!batch.length) break;
          for (const e of batch) await walk(e);
        }
      }
    };
    for (const e of entries) if (e) await walk(e);
    return files;
  }
  let dragDepth = 0;
  const isFileDrag = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragenter', e => {
    if (!isFileDrag(e)) return;
    e.preventDefault(); dragDepth++;
    $('dropzone').hidden = false; $('dropzone').classList.add('over');
    $('dzTitle').textContent = '放開以載入 CT';
  });
  window.addEventListener('dragover', e => { if (isFileDrag(e)) e.preventDefault(); });
  window.addEventListener('dragleave', e => {
    if (!isFileDrag(e)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0; $('dropzone').classList.remove('over');
      if (S.vol) $('dropzone').hidden = true; else $('dzTitle').textContent = '把 CT 資料夾拖到這裡';
    }
  });
  window.addEventListener('drop', async e => {
    if (!isFileDrag(e)) return;
    e.preventDefault(); dragDepth = 0; $('dropzone').classList.remove('over');
    const entries = [...e.dataTransfer.items].map(it => it.webkitGetAsEntry && it.webkitGetAsEntry());
    loadStatus('讀取檔案中…');
    const files = entries.some(Boolean) ? await entriesToFiles(entries) : [...e.dataTransfer.files];
    if (files.length) loadFiles(files); else loadStatus('沒有讀到任何檔案。', 'err');
  });

  // 給測試 / 開發用
  S.loadFiles = loadFiles;
  S.debug = { views, zoomAt, setZoom }; // 開發除錯用
  syncBrushSize(brush.value);
  goto(1);
  renderAll();
})();
