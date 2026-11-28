// dsp.js — 笛膜分析 DSP 核心。纯函数，无 DOM 依赖。
// 同一份代码被 Node 测试直接 import，也被 build.mjs 内联进 Web Worker。

// ---------- 基础：FFT ----------

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// 原地迭代 radix-2 FFT（逆变换设 inverse=true）
export function fft(re, im, inverse) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = i + k + half;
        const vr = re[b] * cwr - im[b] * cwi;
        const vi = re[b] * cwi + im[b] * cwr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] += vr; im[a] += vi;
        const t = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr;
        cwr = t;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

// 实序列自相关（经 FFT），返回 r[0..N-1]
function autocorr(x) {
  const N = x.length;
  const size = nextPow2(2 * N);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(x);
  fft(re, im, false);
  for (let i = 0; i < size; i++) {
    re[i] = re[i] * re[i] + im[i] * im[i];
    im[i] = 0;
  }
  fft(re, im, true);
  return re.subarray(0, N);
}

// ---------- 音高：YIN（FFT 加速） ----------

const YIN_THRESHOLD = 0.15;

function yinFrame(frame, sr, minF, maxF) {
  const N = frame.length;
  const r = autocorr(frame);
  const maxTau = Math.min(N - 2, Math.floor(sr / minF));
  const minTau = Math.max(2, Math.floor(sr / maxF));
  if (maxTau <= minTau) return { f0: 0, conf: 0 };
  // 差分函数 d(tau) ≈ 2*(r[0]-r[tau])（稳态信号近似）
  const d = new Float64Array(maxTau + 1);
  for (let tau = 1; tau <= maxTau; tau++) d[tau] = 2 * (r[0] - r[tau]);
  // 累积均值归一化
  const cmnd = new Float64Array(maxTau + 1);
  cmnd[0] = 1;
  let run = 0;
  for (let tau = 1; tau <= maxTau; tau++) {
    run += d[tau];
    cmnd[tau] = run > 0 ? (d[tau] * tau) / run : 1;
  }
  // 第一个低于阈值且为局部最小的 tau
  let tau = -1;
  for (let t = minTau; t <= maxTau; t++) {
    if (cmnd[t] < YIN_THRESHOLD) {
      while (t + 1 <= maxTau && cmnd[t + 1] < cmnd[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) { // 退化为全局最小
    let best = Infinity;
    for (let t = minTau; t <= maxTau; t++) {
      if (cmnd[t] < best) { best = cmnd[t]; tau = t; }
    }
  }
  // 抛物线插值
  let tauEst = tau;
  if (tau > 1 && tau < maxTau) {
    const s0 = cmnd[tau - 1], s1 = cmnd[tau], s2 = cmnd[tau + 1];
    const denom = s0 - 2 * s1 + s2;
    if (Math.abs(denom) > 1e-12) tauEst = tau + 0.5 * (s0 - s2) / denom;
  }
  const conf = Math.max(0, Math.min(1, 1 - cmnd[tau]));
  return { f0: tauEst > 0 ? sr / tauEst : 0, conf };
}

// ---------- 帧级音高/能量轨迹 ----------

export function pitchTrack(samples, sr, opts) {
  const win = (opts && opts.win) || 4096;
  const hop = (opts && opts.hop) || 1024;
  const minF = (opts && opts.minF) || 70;
  const maxF = (opts && opts.maxF) || 2000;
  const nFrames = Math.max(0, Math.floor((samples.length - win) / hop) + 1);
  // 第一遍：RMS
  const rms = new Float64Array(nFrames);
  let maxRms = 0;
  for (let i = 0; i < nFrames; i++) {
    let s = 0;
    const off = i * hop;
    for (let j = 0; j < win; j++) { const v = samples[off + j]; s += v * v; }
    rms[i] = Math.sqrt(s / win);
    if (rms[i] > maxRms) maxRms = rms[i];
  }
  const rmsThresh = Math.max(1e-5, maxRms * 0.06);
  // Hann 窗
  const hann = new Float64Array(win);
  for (let j = 0; j < win; j++) hann[j] = 0.5 - 0.5 * Math.cos(2 * Math.PI * j / (win - 1));
  const frame = new Float64Array(win);
  const frames = [];
  const onProg = opts && opts.onProgress;
  for (let i = 0; i < nFrames; i++) {
    if (onProg && (i & 63) === 0) onProg(0.05 + 0.45 * (i / Math.max(1, nFrames)));
    const voicedEnough = rms[i] > rmsThresh;
    let f0 = 0, conf = 0;
    if (voicedEnough) {
      const off = i * hop;
      for (let j = 0; j < win; j++) frame[j] = samples[off + j] * hann[j];
      const r = yinFrame(frame, sr, minF, maxF);
      f0 = r.f0; conf = r.conf;
    }
    frames.push({ t: (i * hop + win / 2) / sr, f0, conf, rms: rms[i], voiced: voicedEnough && conf > 0.55 && f0 > 0 });
  }
  return { frames, hop: hop / sr, maxRms };
}

// ---------- 音符切分 ----------

export function freqToMidi(f) { return 69 + 12 * Math.log2(f / 440); }
export function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function midiToName(m) {
  const r = ((m % 12) + 12) % 12;
  return NOTE_NAMES[r] + (Math.floor(m / 12) - 1);
}

export function segmentNotes(frames, hopSec, maxRms) {
  const events = [];
  let cur = null;       // {midi, startIdx, lastIdx, frames:[]}
  let pending = null;   // 候选新音（去抖）
  let gap = 0;
  const MAX_GAP = 3;    // 允许音内短暂无声帧
  const DEBOUNCE = 2;   // 音高变化需连续确认的帧数
  const minRms = Math.max(1e-5, (maxRms || 1) * 0.18); // 事件峰值能量下限，滤掉噪声伪音

  function closeCur(endIdx) {
    if (!cur) return;
    const dur = (endIdx - cur.startIdx + 1) * hopSec;
    let peak = 0, confSum = 0;
    for (const f of cur.frames) {
      if (f.rms > peak) peak = f.rms;
      confSum += f.conf;
    }
    const meanConf = confSum / cur.frames.length;
    if (dur >= 0.15 && cur.frames.length >= 3 && peak >= minRms && meanConf >= 0.55) {
      events.push({ midi: cur.midi, startIdx: cur.startIdx, endIdx, frames: cur.frames });
    }
    cur = null;
  }

  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    if (!fr.voiced) {
      if (cur) {
        gap++;
        if (gap > MAX_GAP) { closeCur(cur.lastIdx); pending = null; }
      }
      continue;
    }
    gap = 0;
    const m = Math.round(freqToMidi(fr.f0));
    if (!cur) {
      cur = { midi: m, startIdx: i, lastIdx: i, frames: [fr] };
      pending = null;
    } else if (m === cur.midi) {
      cur.lastIdx = i;
      cur.frames.push(fr);
      pending = null;
    } else {
      if (pending && pending.midi === m) {
        pending.count++;
        pending.frames.push(fr);
      } else {
        pending = { midi: m, count: 1, firstIdx: i, frames: [fr] };
      }
      if (pending.count >= DEBOUNCE) {
        closeCur(pending.firstIdx - 1);
        cur = { midi: m, startIdx: pending.firstIdx, lastIdx: i, frames: pending.frames.slice() };
        pending = null;
      } else {
        // 未确认的变化帧暂归入当前音（边界在确认时回退）
        cur.lastIdx = i;
      }
    }
  }
  if (cur) closeCur(cur.lastIdx);
  return events;
}

// ---------- 单音分析 ----------

function median(arr) {
  if (!arr.length) return 0;
  const a = Float64Array.from(arr).sort();
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : 0.5 * (a[mid - 1] + a[mid]);
}

// Welch 平均幅度谱
export function welchSpectrum(samples, s0, s1, sr, win) {
  const hop = win >> 1;
  const hann = new Float64Array(win);
  for (let j = 0; j < win; j++) hann[j] = 0.5 - 0.5 * Math.cos(2 * Math.PI * j / (win - 1));
  const nBins = win / 2 + 1;
  const acc = new Float64Array(nBins);
  let count = 0;
  const re = new Float64Array(win);
  const im = new Float64Array(win);
  for (let off = s0; off + win <= s1; off += hop) {
    for (let j = 0; j < win; j++) re[j] = samples[off + j] * hann[j];
    im.fill(0);
    fft(re, im, false);
    for (let k = 0; k < nBins; k++) acc[k] += Math.hypot(re[k], im[k]);
    count++;
  }
  if (count === 0) return null;
  for (let k = 0; k < nBins; k++) acc[k] /= count;
  return acc;
}

// 谐波峰值拾取：在 n*f0 附近搜索局部峰，抛物线插值幅度
export function pickHarmonics(mag, sr, f0, fMax) {
  const win = (mag.length - 1) * 2;
  const binHz = sr / win;
  const harmonics = [];
  for (let n = 1; n * f0 <= fMax; n++) {
    const fc = n * f0;
    const half = Math.min(0.35 * f0, Math.max(0.02 * fc, 2 * binHz));
    const b0 = Math.max(1, Math.round((fc - half) / binHz));
    const b1 = Math.min(mag.length - 2, Math.round((fc + half) / binHz));
    let bi = b0, bv = -1;
    for (let b = b0; b <= b1; b++) {
      if (mag[b] > bv) { bv = mag[b]; bi = b; }
    }
    // 抛物线插值（对数幅度）定位峰
    let amp = mag[bi];
    if (bi > 0 && bi < mag.length - 1) {
      const y0 = Math.log(mag[bi - 1] + 1e-12);
      const y1 = Math.log(mag[bi] + 1e-12);
      const y2 = Math.log(mag[bi + 1] + 1e-12);
      const denom = y0 - 2 * y1 + y2;
      if (Math.abs(denom) > 1e-9) {
        const d = 0.5 * (y0 - y2) / denom;
        if (Math.abs(d) < 1) amp = Math.exp(y1 - 0.5 * denom * d * d);
      }
    }
    harmonics.push({ n, freq: fc, amp, peakBin: bi });
  }
  return harmonics;
}

// 谐波间中点的噪声底剖面 → 返回 floorAt(f)（对数域线性插值）
export function noiseFloorProfile(mag, sr, f0, fMax) {
  const win = (mag.length - 1) * 2;
  const binHz = sr / win;
  const pts = [];
  for (let n = 0; (n + 0.5) * f0 <= fMax; n++) {
    const mf = (n + 0.5) * f0;
    const mb = Math.round(mf / binHz);
    if (mb > 1 && mb < mag.length - 1) {
      pts.push({ f: mf, v: (mag[mb - 1] + mag[mb] + mag[mb + 1]) / 3 });
    }
  }
  if (!pts.length) return { floorAt: () => 0, pts };
  const floorAt = (f) => {
    if (f <= pts[0].f) return pts[0].v;
    if (f >= pts[pts.length - 1].f) return pts[pts.length - 1].v;
    for (let i = 0; i < pts.length - 1; i++) {
      if (f >= pts[i].f && f <= pts[i + 1].f) {
        const t = (f - pts[i].f) / (pts[i + 1].f - pts[i].f);
        const l0 = Math.log(pts[i].v + 1e-12), l1 = Math.log(pts[i + 1].v + 1e-12);
        return Math.exp(l0 + (l1 - l0) * t);
      }
    }
    return pts[pts.length - 1].v;
  };
  return { floorAt, pts };
}

// 管体频谱形状先验：n^-0.9 衰减 + 两个固定共振峰（1.2k / 3kHz）。
// 形状固定、每音只拟合一个增益 → 不存在跨频带外推，逐音一致。
// （若用户录制了无膜参考音阶，可用实测形状替换此先验。）
export function bodyShape(f) {
  return 1
    + 0.30 * Math.exp(-Math.pow((f - 1200) / 600, 2))
    + 0.20 * Math.exp(-Math.pow((f - 3000) / 900, 2));
}

// 无膜基线：B(n,f) = C · n^-0.9 · bodyShape(f)。
// C 取膜隆起频带（1.4k–6kHz）之外各谐波"实测/模型"比值的中位数，抗混响染色。
export function fitBaseline(harmonics) {
  const hs = harmonics.filter(h => h.amp > 0);
  if (hs.length === 0) return () => 0;
  const ratio = (h) => h.amp / (Math.pow(h.n, -0.9) * bodyShape(h.freq));
  let out = hs.filter(h => h.freq <= 1400 || h.freq >= 6000);
  if (out.length < 2) out = hs;
  const C = median(out.map(ratio));
  return (n, f) => C * Math.pow(n, -0.9) * bodyShape(f);
}

// 膜频带
const MEMB_LO = 1500, MEMB_HI = 8000;

// 用谐波和在 YIN 粗估附近精化基频（亚音分级，抗噪声裙干扰）
export function refineF0(mag, sr, f0rough) {
  const win = (mag.length - 1) * 2;
  const binHz = sr / win;
  function logMagAt(f) {
    const b = f / binHz;
    const i = Math.floor(b);
    if (i < 1 || i >= mag.length - 1) return -27.6; // log(1e-12)
    const l0 = Math.log(mag[i] + 1e-12), l1 = Math.log(mag[i + 1] + 1e-12);
    return l0 + (l1 - l0) * (b - i);
  }
  let best = f0rough, bestScore = -Infinity;
  for (let k = -60; k <= 60; k++) {          // ±0.6%（约 ±10 音分），步长 ~0.17 音分
    const f0 = f0rough * (1 + k * 0.0001);
    let score = 0, w = 0;
    for (let n = 1; n * f0 < 6000 && n <= 16; n++) {
      score += logMagAt(n * f0) / n;
      w += 1 / n;
    }
    score /= w;
    if (score > bestScore) { bestScore = score; best = f0; }
  }
  return best;
}

function analyzeNote(samples, sr, event, allFrames, hopSec) {
  const fr = event.frames;
  // 稳态帧：去掉首尾 30%/20%，且能量不低于峰值的 30%
  let peak = 0;
  for (const f of fr) if (f.rms > peak) peak = f.rms;
  const i0 = Math.floor(fr.length * 0.3);
  const i1 = Math.max(i0 + 1, Math.ceil(fr.length * 0.8));
  const steady = fr.slice(i0, i1).filter(f => f.rms > 0.3 * peak && f.f0 > 0);
  if (steady.length === 0) return null;

  const f0s = steady.map(f => f.f0);
  const f0rough = median(f0s);
  // 音高稳定度（基于帧轨迹）
  const devs = f0s.map(f => 1200 * Math.log2(f / f0rough));
  const meanDev = devs.reduce((a, b) => a + b, 0) / devs.length;
  const pitchStd = Math.sqrt(devs.reduce((a, b) => a + (b - meanDev) * (b - meanDev), 0) / devs.length);
  const maxDev = Math.max(...devs.map(Math.abs));

  // 稳态区样本范围（用于 Welch 谱）
  const firstIdx = event.startIdx + i0;
  const lastIdx = Math.min(event.endIdx, event.startIdx + i1);
  const hopSamp = Math.round(hopSec * sr);
  const s0 = Math.max(0, firstIdx * hopSamp);
  const s1 = Math.min(samples.length, (lastIdx + 1) * hopSamp + 4096);
  const mag = welchSpectrum(samples, s0, s1, sr, 4096);
  if (!mag) return null;

  // 谱上精化基频（供谐波拾取定位；颤音会让谱峰偏向极值，音分不用它）
  const f0spec = refineF0(mag, sr, f0rough);
  // 音分：帧轨迹中位数附近的几何均值（颤音中心无偏）
  const keep = f0s.filter(f => Math.abs(1200 * Math.log2(f / f0rough)) <= 25);
  const f0 = Math.exp(keep.reduce((a, f) => a + Math.log(f), 0) / keep.length);
  const midi = Math.round(freqToMidi(f0));
  const cents = 1200 * Math.log2(f0 / midiToFreq(midi));

  const fMax = Math.min(9000, sr / 2 - 200);
  const rawHarm = pickHarmonics(mag, sr, f0spec, fMax);
  const { floorAt, pts: floorPts } = noiseFloorProfile(mag, sr, f0spec, fMax);
  const binHz = sr / 4096;
  // 谐波幅度：峰值附近 ±0.9% 频带内积分能量（收回颤音调频边带），
  // 扣除等宽噪声底，避免膜噪声裙/混响把积分窗垫高
  const harmonics = rawHarm.map(h => {
    const w = Math.max(1, Math.round(0.009 * h.freq / binHz));
    const fl = floorAt(h.freq);
    let e = 0;
    for (let b = Math.max(1, h.peakBin - w); b <= Math.min(mag.length - 2, h.peakBin + w); b++) {
      e += mag[b] * mag[b];
    }
    e -= (2 * w + 1) * fl * fl;
    return { n: h.n, freq: h.freq, amp: Math.sqrt(Math.max(e, 1e-24)), ampPeak: h.amp };
  });
  const baseline = fitBaseline(harmonics);

  // 膜频带谐波超出量：带内积分能量对比（混响染色是逐频率随机起伏，
  // 积分后相互抵消；若逐谐波截断再求和会被起伏顶高）
  let eMeas = 0, eBase = 0, nBand = 0;
  const bandPeaks = [], bandMids = [];
  for (const h of harmonics) {
    if (h.freq < MEMB_LO || h.freq > MEMB_HI) continue;
    const b = 1.08 * baseline(h.n, h.freq);
    eMeas += h.amp * h.amp;
    eBase += b * b;
    nBand++;
    bandPeaks.push(h.ampPeak);
  }
  for (const p of floorPts) {
    if (p.f >= MEMB_LO && p.f <= MEMB_HI) bandMids.push(p.v);
  }
  const harmExcess = eBase > 0 ? Math.max(0, Math.sqrt(eMeas / eBase) - 1) : 0;
  const skirt = bandPeaks.length && bandMids.length
    ? median(bandMids) / (median(bandPeaks) + 1e-12) : 0;

  // 嗡音强度 0..100：谐波超出 + 谐波间噪声裙
  const buzzRaw = 0.60 * Math.tanh(harmExcess / 0.90) + 0.40 * Math.tanh(skirt / 0.045);
  const buzz = Math.round(100 * Math.max(0, Math.min(1, buzzRaw)));

  // 状态判定
  let status = 'ok';
  if (pitchStd > 25 || maxDev > 70) status = 'broken';       // 破音/炸膜
  else if (buzz < 20) status = 'dead';                        // 膜没振起来
  else if (buzz > 88) status = 'harsh';                       // 过响发炸

  return {
    midi, name: midiToName(midi), f0, cents,
    pitchStd, maxDev, buzz, harmExcess, skirt,
    nBandHarmonics: nBand,
    startSec: event.startIdx * hopSec,
    endSec: (event.endIdx + 1) * hopSec,
    status,
  };
}

// ---------- 整体分析入口 ----------

export function analyzeAudio(samples, sr, opts) {
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const { frames, hop, maxRms } = pitchTrack(samples, sr, opts);
  const events = segmentNotes(frames, hop, maxRms);
  const notes = [];
  const onProg = opts && opts.onProgress;
  for (let ei = 0; ei < events.length; ei++) {
    const r = analyzeNote(samples, sr, events[ei], frames, hop);
    if (r) notes.push(r);
    if (onProg) onProg(0.5 + 0.5 * ((ei + 1) / Math.max(1, events.length)));
  }
  // 音区分组（按音高排序三等分）
  const sorted = notes.slice().sort((a, b) => a.midi - b.midi);
  const third = Math.ceil(sorted.length / 3);
  const regs = { low: sorted.slice(0, third), mid: sorted.slice(third, 2 * third), high: sorted.slice(2 * third) };
  const regBuzz = {};
  for (const k of ['low', 'mid', 'high']) {
    regBuzz[k] = regs[k].length ? regs[k].reduce((a, n) => a + n.buzz, 0) / regs[k].length : 0;
  }
  const meanBuzz = notes.length ? notes.reduce((a, n) => a + n.buzz, 0) / notes.length : 0;
  const nonzero = ['low', 'mid', 'high'].map(k => regBuzz[k]).filter(v => v > 3);
  const uniformity = nonzero.length > 1 ? Math.max(...nonzero) / Math.min(...nonzero) : 1;

  let verdict;
  if (meanBuzz < 35) verdict = 'tight';        // 偏紧：发闷
  else if (meanBuzz > 75) verdict = 'loose';   // 偏松：发炸
  else verdict = 'good';

  const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
  return {
    notes, regBuzz, meanBuzz, uniformity, verdict,
    brokenNotes: notes.filter(n => n.status === 'broken'),
    deadNotes: notes.filter(n => n.status === 'dead'),
    harshNotes: notes.filter(n => n.status === 'harsh'),
    elapsedMs: elapsed,
  };
}
