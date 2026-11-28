// @ts-check
// ui.js — 界面主线程逻辑（JSDoc 类型标注，可用 tsc --checkJs 校验）。
// 依赖：synth.js（同页内联，提供 synthScale / MEMBRANE_PRESETS / DIZI_KEYS）
//       WORKER_SRC（内联 Worker 源码字符串，含 dsp.js 全部内容）

/* global synthScale, MEMBRANE_PRESETS, DIZI_KEYS, WORKER_SRC */

/** @typedef {{ samples: Float32Array, sr: number, label: string }} AudioData */
/** @typedef {{ midi:number, name:string, f0:number, cents:number, pitchStd:number, buzz:number, harmExcess:number, skirt:number, startSec:number, endSec:number, status:string }} NoteResult */
/** @typedef {{ notes: NoteResult[], regBuzz: Record<string,number>, meanBuzz:number, uniformity:number, verdict:string, brokenNotes:NoteResult[], deadNotes:NoteResult[], harshNotes:NoteResult[], elapsedMs:number }} AnalysisResult */

(function () {
  'use strict';

  // ---------- 全局状态 ----------
  /** @type {AudioData|null} */
  let audio = null;
  /** @type {AnalysisResult|null} */
  let result = null;
  /** @type {AudioContext|null} */
  let actx = null;
  /** @type {AudioBufferSourceNode|null} */
  let playing = null;
  /** @type {MediaRecorder|null} */
  let recorder = null;
  let recordChunks = /** @type {Blob[]} */ ([]);

  const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

  const STATUS_TEXT = { ok: '正常', dead: '膜未振起', broken: '破音', harsh: '过炸' };
  const VERDICT_TEXT = {
    tight: { cls: 'tight', text: '膜偏紧 · 声音发闷' },
    good: { cls: 'good', text: '松紧合适 · 音色正常' },
    loose: { cls: 'loose', text: '膜偏松 · 高音发炸' },
  };

  function getCtx() {
    if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
    return actx;
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  // ---------- 标签页 ----------
  document.querySelectorAll('nav.tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.getAttribute('data-tab');
      document.querySelectorAll('nav.tabs button').forEach((b) => b.classList.toggle('active', b === btn));
      ['record', 'notes', 'curve', 'advice'].forEach((t) => {
        $('page-' + t).hidden = t !== tab;
      });
      if (tab === 'curve') drawCurve();
      if (tab === 'advice') renderAdvice();
    });
  });

  // ---------- 合成测试音频 ----------
  const synKey = /** @type {HTMLSelectElement} */ ($('syn-key'));
  const synMembrane = /** @type {HTMLSelectElement} */ ($('syn-membrane'));
  Object.keys(DIZI_KEYS).forEach((k) => {
    const o = document.createElement('option');
    o.value = k; o.textContent = DIZI_KEYS[k].label;
    synKey.appendChild(o);
  });
  synKey.value = 'D';
  Object.keys(MEMBRANE_PRESETS).forEach((k) => {
    const o = document.createElement('option');
    o.value = k; o.textContent = MEMBRANE_PRESETS[k].label;
    synMembrane.appendChild(o);
  });
  synMembrane.value = 'good';

  $('btn-synth').addEventListener('click', () => {
    const status = $('record-status');
    status.textContent = '合成中…';
    setTimeout(() => {
      try {
        const gain = parseFloat(/** @type {HTMLSelectElement} */ ($('syn-gain')).value);
        const rt60 = parseFloat(/** @type {HTMLSelectElement} */ ($('syn-reverb')).value);
        const out = synthScale({
          key: synKey.value,
          membrane: synMembrane.value,
          gain, rt60, sr: 44100,
        });
        const label = `合成：${DIZI_KEYS[synKey.value].label} · 膜${MEMBRANE_PRESETS[synMembrane.value].label}`
          + ` · 力度${gain}` + (rt60 > 0 ? ` · 混响${rt60}s` : '');
        setAudio(out.samples, out.sr, label);
        status.textContent = '已合成测试音频，可回放或直接分析。';
      } catch (e) {
        status.textContent = '合成失败：' + e;
      }
    }, 30);
  });

  // ---------- 录音 ----------
  $('btn-record').addEventListener('click', async () => {
    const btn = $('btn-record');
    if (recorder && recorder.state === 'recording') {
      recorder.stop();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordChunks = [];
      recorder = new MediaRecorder(stream);
      recorder.ondataavailable = (e) => { if (e.data.size) recordChunks.push(e.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        btn.textContent = '🎤 开始录音';
        $('record-status').textContent = '录音结束，解码中…';
        try {
          const buf = await new Blob(recordChunks).arrayBuffer();
          await decodeToAudio(buf, '麦克风录音');
        } catch (e) {
          $('record-status').textContent = '录音解码失败：' + e;
        }
      };
      recorder.start();
      btn.textContent = '⏹ 停止录音';
      $('record-status').textContent = '录音中…吹一段两个八度的音阶，每个音 0.5–1 秒。';
    } catch (e) {
      $('record-status').textContent = '无法访问麦克风（' + e + '）。可改用上传文件或合成音频。';
    }
  });

  // ---------- 上传 ----------
  $('file-input').addEventListener('change', async (e) => {
    const f = /** @type {HTMLInputElement} */ (e.target).files?.[0];
    if (!f) return;
    $('record-status').textContent = '解码中…';
    try {
      await decodeToAudio(await f.arrayBuffer(), f.name);
    } catch (err) {
      $('record-status').textContent = '文件解码失败：' + err;
    }
  });

  async function decodeToAudio(buf, label) {
    const ctx = getCtx();
    const ab = await ctx.decodeAudioData(buf);
    const ch0 = ab.getChannelData(0);
    let mono;
    if (ab.numberOfChannels > 1) {
      mono = new Float32Array(ch0.length);
      for (let c = 0; c < ab.numberOfChannels; c++) {
        const d = ab.getChannelData(c);
        for (let i = 0; i < d.length; i++) mono[i] += d[i] / ab.numberOfChannels;
      }
    } else {
      mono = new Float32Array(ch0);
    }
    setAudio(mono, ab.sampleRate, label);
    $('record-status').textContent = '已载入音频，可回放或直接分析。';
  }

  // ---------- 音频载入后的通用处理 ----------
  /** @param {Float32Array} samples @param {number} sr @param {string} label */
  function setAudio(samples, sr, label) {
    stopPlayback();
    audio = { samples, sr, label };
    result = null;
    $('audio-card').hidden = false;
    $('analyze-card').hidden = false;
    $('audio-info').textContent = `${label} · ${(samples.length / sr).toFixed(1)} 秒 · ${sr} Hz`;
    $('analyze-progress').style.width = '0%';
    $('analyze-status').textContent = '就绪。谐波与嗡音分析在 Web Worker 中进行，不卡顿界面。';
    drawWave();
    renderNotes();
    renderAdvice();
  }

  function drawWave() {
    if (!audio) return;
    const cv = /** @type {HTMLCanvasElement} */ ($('wave-canvas'));
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, W, H);
    const s = audio.samples;
    const step = Math.max(1, Math.floor(s.length / W));
    g.strokeStyle = cssVar('--accent') || '#b3541e';
    g.lineWidth = dpr;
    g.beginPath();
    for (let x = 0; x < W; x++) {
      let mn = 1, mx = -1;
      const off = x * step;
      for (let j = 0; j < step && off + j < s.length; j++) {
        const v = s[off + j];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
      }
      const y0 = (1 - (mx + 1) / 2) * H, y1 = (1 - (mn + 1) / 2) * H;
      g.moveTo(x, y0); g.lineTo(x, Math.max(y1, y0 + 1));
    }
    g.stroke();
    // 分析完成后叠加音符边界
    if (result) {
      g.strokeStyle = cssVar('--muted') || '#888';
      g.lineWidth = dpr;
      const dur = s.length / audio.sr;
      for (const n of result.notes) {
        const x = (n.startSec / dur) * W;
        g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke();
      }
    }
  }

  // ---------- 回放（Web Audio） ----------
  function stopPlayback() {
    if (playing) { try { playing.stop(); } catch (e) { /* 已停止 */ } playing = null; }
    $('btn-play').textContent = '▶ 播放';
  }

  /** @param {number} t0 @param {number} t1 */
  function playRange(t0, t1) {
    if (!audio) return;
    stopPlayback();
    const ctx = getCtx();
    const buf = ctx.createBuffer(1, audio.samples.length, audio.sr);
    buf.copyToChannel(audio.samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0, Math.max(0, t0), Math.max(0.05, t1 - t0));
    playing = src;
    src.onended = () => { if (playing === src) { playing = null; $('btn-play').textContent = '▶ 播放'; } };
  }

  $('btn-play').addEventListener('click', () => {
    if (playing) { stopPlayback(); return; }
    if (!audio) return;
    playRange(0, audio.samples.length / audio.sr);
    $('btn-play').textContent = '⏹ 停止';
  });

  // ---------- 分析（Web Worker） ----------
  $('btn-analyze').addEventListener('click', () => {
    if (!audio) return;
    const btn = /** @type {HTMLButtonElement} */ ($('btn-analyze'));
    btn.disabled = true;
    $('analyze-status').textContent = '分析中…';
    let worker;
    try {
      worker = new Worker(URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' })));
    } catch (e) {
      $('analyze-status').textContent = '无法创建 Worker：' + e;
      btn.disabled = false;
      return;
    }
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') {
        $('analyze-progress').style.width = Math.round(m.value * 100) + '%';
      } else if (m.type === 'result') {
        result = m.result;
        $('analyze-progress').style.width = '100%';
        $('analyze-status').textContent =
          `完成：检出 ${result.notes.length} 个音，耗时 ${Math.round(result.elapsedMs)} ms。见「逐音分析」「膜音曲线」「贴膜建议」。`;
        btn.disabled = false;
        worker.terminate();
        drawWave();
        renderNotes();
        drawCurve();
        renderAdvice();
      } else if (m.type === 'error') {
        $('analyze-status').textContent = '分析出错：' + m.message;
        btn.disabled = false;
        worker.terminate();
      }
    };
    const copy = new Float32Array(audio.samples); //  transferable 副本
    worker.postMessage({ samples: copy, sr: audio.sr }, [copy.buffer]);
  });

  // ---------- 页 2：逐音分析 ----------
  function renderNotes() {
    const table = $('notes-table');
    const tbody = table.querySelector('tbody');
    tbody.innerHTML = '';
    if (!result) {
      $('notes-summary').textContent = '先在「吹奏录音」页完成分析。';
      table.hidden = true;
      return;
    }
    $('notes-summary').textContent =
      `共 ${result.notes.length} 个音 · 平均嗡音强度 ${result.meanBuzz.toFixed(0)} · 分析耗时 ${Math.round(result.elapsedMs)} ms`;
    table.hidden = false;
    result.notes.forEach((n, i) => {
      const tr = document.createElement('tr');
      const centsTxt = (n.cents >= 0 ? '+' : '') + n.cents.toFixed(1);
      tr.innerHTML =
        `<td>${i + 1}</td><td>${n.name}</td><td>${n.f0.toFixed(1)} Hz</td>` +
        `<td>${centsTxt}</td>` +
        `<td><div class="buzzbar"><div style="width:${n.buzz}%"></div></div></td>` +
        `<td><span class="tag ${n.status}">${STATUS_TEXT[n.status] || n.status}</span> ${n.buzz}</td>`;
      tr.addEventListener('click', () => playRange(n.startSec, n.endSec + 0.05));
      tbody.appendChild(tr);
    });
  }

  // ---------- 页 3：膜音曲线 ----------
  function drawCurve() {
    const cv = /** @type {HTMLCanvasElement} */ ($('curve-canvas'));
    if (!cv || $('page-curve').hidden) return;
    const dpr = window.devicePixelRatio || 1;
    const W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, W, H);
    const stats = $('curve-stats');
    stats.innerHTML = '';
    if (!result || !result.notes.length) {
      g.fillStyle = cssVar('--muted');
      g.font = `${13 * dpr}px sans-serif`;
      g.fillText('先在「吹奏录音」页完成分析。', 16 * dpr, 30 * dpr);
      return;
    }
    const notes = result.notes.slice().sort((a, b) => a.midi - b.midi);
    const padL = 44 * dpr, padR = 16 * dpr, padT = 18 * dpr, padB = 34 * dpr;
    const m0 = notes[0].midi - 1, m1 = notes[notes.length - 1].midi + 1;
    const x = (/** @type {number} */ m) => padL + ((m - m0) / (m1 - m0)) * (W - padL - padR);
    const y = (/** @type {number} */ v) => padT + (1 - v / 100) * (H - padT - padB);
    // 音区底色
    const third = Math.ceil(notes.length / 3);
    const regs = [
      { a: notes[0].midi - 0.5, b: notes[third - 1].midi + 0.5, label: '低音区', c: 'rgba(21,101,192,.07)' },
      { a: notes[third - 1].midi + 0.5, b: notes[Math.min(2 * third - 1, notes.length - 1)].midi + 0.5, label: '中音区', c: 'rgba(46,125,50,.07)' },
      { a: notes[Math.min(2 * third - 1, notes.length - 1)].midi + 0.5, b: notes[notes.length - 1].midi + 0.5, label: '高音区', c: 'rgba(179,84,30,.07)' },
    ];
    for (const r of regs) {
      g.fillStyle = r.c;
      g.fillRect(x(r.a), padT, x(r.b) - x(r.a), H - padT - padB);
      g.fillStyle = cssVar('--muted');
      g.font = `${11 * dpr}px sans-serif`;
      g.fillText(r.label, x(r.a) + 6 * dpr, padT + 14 * dpr);
    }
    // 网格与阈值线
    g.font = `${10 * dpr}px sans-serif`;
    for (const v of [0, 20, 40, 60, 80, 100]) {
      g.strokeStyle = cssVar('--line');
      g.beginPath(); g.moveTo(padL, y(v)); g.lineTo(W - padR, y(v)); g.stroke();
      g.fillStyle = cssVar('--muted');
      g.fillText(String(v), 10 * dpr, y(v) + 3 * dpr);
    }
    for (const [v, label, color] of [[20, '不振阈', cssVar('--info')], [88, '过炸阈', cssVar('--bad')]]) {
      g.strokeStyle = color;
      g.setLineDash([5 * dpr, 4 * dpr]);
      g.beginPath(); g.moveTo(padL, y(v)); g.lineTo(W - padR, y(v)); g.stroke();
      g.setLineDash([]);
      g.fillStyle = color;
      g.fillText(label, W - padR - 40 * dpr, y(v) - 4 * dpr);
    }
    // 音名刻度
    g.fillStyle = cssVar('--muted');
    for (const n of notes) {
      g.fillText(n.name, x(n.midi) - 8 * dpr, H - 12 * dpr);
    }
    // 连线与数据点
    const colors = { ok: cssVar('--ok'), dead: cssVar('--info'), broken: cssVar('--bad'), harsh: cssVar('--warn') };
    g.strokeStyle = cssVar('--accent');
    g.lineWidth = 1.5 * dpr;
    g.beginPath();
    notes.forEach((n, i) => { const px = x(n.midi), py = y(n.buzz); if (i === 0) g.moveTo(px, py); else g.lineTo(px, py); });
    g.stroke();
    for (const n of notes) {
      g.fillStyle = colors[n.status] || cssVar('--accent');
      g.beginPath();
      g.arc(x(n.midi), y(n.buzz), 4.5 * dpr, 0, Math.PI * 2);
      g.fill();
    }
    // 统计
    const rb = result.regBuzz;
    stats.innerHTML =
      stat('低/中/高音区均值', `${rb.low.toFixed(0)} / ${rb.mid.toFixed(0)} / ${rb.high.toFixed(0)}`) +
      stat('平均嗡音强度', result.meanBuzz.toFixed(0)) +
      stat('音区均匀度(越小越匀)', result.uniformity.toFixed(2)) +
      stat('破音 / 未振起', `${result.brokenNotes.length} / ${result.deadNotes.length} 音`);
  }

  function stat(k, v) {
    return `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`;
  }

  // ---------- 页 4：贴膜建议 ----------
  let wrinkle = 'cross';
  document.querySelectorAll('input[name="wrinkle"]').forEach((r) => {
    r.addEventListener('change', (e) => {
      wrinkle = /** @type {HTMLInputElement} */ (e.target).value;
      renderAdvice();
    });
  });

  function renderAdvice() {
    if (!result) {
      $('advice-verdict').innerHTML = '<span class="hint">先在「吹奏录音」页完成分析。</span>';
      $('advice-stats').innerHTML = '';
      $('advice-detail-card').hidden = true;
      $('advice-wrinkle-card').hidden = true;
      return;
    }
    const v = VERDICT_TEXT[result.verdict];
    $('advice-verdict').innerHTML =
      `<span class="verdict ${v.cls}">${v.text}</span>` +
      `<div class="hint" style="margin-top:6px;">平均嗡音强度 ${result.meanBuzz.toFixed(0)} / 100` +
      `（参考：&lt;35 偏紧发闷，35–78 合适，&gt;78 偏松发炸）</div>`;
    const rb = result.regBuzz;
    $('advice-stats').innerHTML =
      stat('低音区嗡音', rb.low.toFixed(0)) +
      stat('中音区嗡音', rb.mid.toFixed(0)) +
      stat('高音区嗡音', rb.high.toFixed(0)) +
      stat('音区均匀度', result.uniformity.toFixed(2));

    // 问题定位
    const probs = [];
    if (result.deadNotes.length) {
      probs.push(`<div>🔇 <b>膜未振起</b>：${result.deadNotes.map((n) => n.name).join('、')}——这些音上笛膜没有参与振动，声音发直发干，多因膜贴得太紧。</div>`);
    }
    if (result.brokenNotes.length) {
      probs.push(`<div>💥 <b>破音</b>：${result.brokenNotes.map((n) => n.name).join('、')}——这些音上膜振动失控（音高晃动超过 ±25 音分），多因膜太松或褶皱跨过膜孔中心。</div>`);
    }
    if (result.harshNotes.length) {
      probs.push(`<div>📢 <b>嗡音过炸</b>：${result.harshNotes.map((n) => n.name).join('、')}——噪声成分过重，音色毛糙。</div>`);
    }
    if (result.uniformity > 1.8) {
      probs.push(`<div>📉 <b>各音区不均匀</b>：嗡音强度最高与最低音区相差 ${result.uniformity.toFixed(1)} 倍，膜的松紧可能沿膜孔分布不均。</div>`);
    }
    $('advice-problems').innerHTML = probs.length
      ? probs.join('')
      : '<div class="hint">未发现明显问题音。</div>';
    $('advice-detail-card').hidden = false;

    // 贴膜操作建议
    $('advice-wrinkle-card').hidden = false;
    const tips = [];
    if (result.verdict === 'tight') {
      tips.push('总体<b>偏紧</b>：把膜放松一点。用指腹蘸极少量的水，沿膜孔两侧长边轻轻按压，让膜向孔心微微松坠，揉出细密的横向皱纹，然后吹低音区试听。');
    } else if (result.verdict === 'loose') {
      tips.push('总体<b>偏松</b>：把膜绷紧一点。用阿胶（或白芨）蘸水在膜孔一端轻点，趁润把膜向该端轻拉少许，褶皱会变细变密，高音即不再发炸。');
    } else {
      tips.push('总体松紧合适，保持当前状态；若个别音仍不理想，参考下面的问题音微调。');
    }
    if (result.deadNotes.length) {
      tips.push(`${result.deadNotes.map((n) => n.name).join('、')} 膜没振起来：局部再松一点——蘸水轻压这几音对应的膜面区域，或整体松膜后重试。`);
    }
    if (result.brokenNotes.length) {
      tips.push(`${result.brokenNotes.map((n) => n.name).join('、')} 破音：局部再紧一点，并检查褶皱是否跨过膜孔正中央——中央应贴平，细纹分布在两侧。`);
    }
    if (wrinkle === 'none') {
      tips.push('膜面几乎没有褶皱：膜很难振动，音色会偏闷。贴膜时涂胶后应用两手拇指轻轻对捻，让膜起一层均匀的细横皱。');
    } else if (wrinkle === 'cross') {
      tips.push('横向细纹是理想状态，与测量结果相互印证，继续保持。');
    } else if (wrinkle === 'long') {
      tips.push('竖向纹路说明膜被纵向拉紧，嗡音通常偏弱、发音偏闷，建议揭下重贴：涂胶后让膜自然横向起皱再贴。');
    } else if (wrinkle === 'messy') {
      tips.push('褶皱杂乱会导致各音区响应忽强忽弱，建议重贴：胶要薄而匀，一次成型，不要反复挪动。');
    }
    tips.push('每次只微调一点，重新吹一遍音阶对比分析曲线，两三次即可到位。');
    $('advice-list').innerHTML = tips.map((t) => `<li>${t}</li>`).join('');
  }

  window.addEventListener('resize', () => { drawWave(); drawCurve(); });
})();
