// synth.js — 竹笛声音合成器：用于生成测试音频（不同调门 / 膜松紧 / 力度 / 混响）。
// 物理近似模型：
//   管体 = 谐波叠加（1/n 衰减 + 两个共振峰）
//   笛膜 = 高频谐波增强（~3.2kHz 隆起）+ 与基音波形相乘的带通噪声（产生谐波周围的"嗡嗡"噪声裙）
//   太紧 = 增强与噪声裙都弱（发闷，低音区膜振不起来）；太松 = 噪声裙过强 + 高音区破音
// 纯函数，无 DOM 依赖；Node 测试与浏览器共用。

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

// 与 dsp.js 相同的 FFT（synth 独立携带，便于单独内联）
function fft(re, im, inverse) {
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
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

// 带通/低通噪声：频域整形
function shapedNoise(len, sr, lo, hi, rand) {
  const size = nextPow2(len);
  const re = new Float64Array(size), im = new Float64Array(size);
  for (let i = 0; i < len; i++) re[i] = rand() * 2 - 1;
  fft(re, im, false);
  const binHz = sr / size;
  for (let k = 0; k <= size / 2; k++) {
    const f = k * binHz;
    const keep = f >= lo && f <= hi ? 1 : 0;
    re[k] *= keep; im[k] *= keep;
    if (k > 0 && k < size / 2) { re[size - k] *= keep; im[size - k] *= keep; }
  }
  fft(re, im, true);
  // 归一化到 RMS≈0.5
  let s = 0;
  for (let i = 0; i < len; i++) s += re[i] * re[i];
  const rms = Math.sqrt(s / len) || 1;
  const out = new Float64Array(len);
  for (let i = 0; i < len; i++) out[i] = (re[i] / rms) * 0.5;
  return out;
}

export const MEMBRANE_PRESETS = {
  tight:     { boost: 0.70, skirt: 0.0025, deadLow: true,  brokenHigh: false, label: '太紧（发闷）' },
  good:      { boost: 1.00, skirt: 0.0040, deadLow: false, brokenHigh: false, label: '合适' },
  loose:     { boost: 1.60, skirt: 0.0120, deadLow: false, brokenHigh: false, label: '偏松' },
  veryloose: { boost: 1.80, skirt: 0.0200, deadLow: false, brokenHigh: true,  label: '太松（炸/破音）' },
};

export const DIZI_KEYS = {
  C: { midi: 60, label: 'C调曲笛' },
  D: { midi: 62, label: 'D调曲笛' },
  F: { midi: 65, label: 'F调笛' },
  G: { midi: 67, label: 'G调梆笛' },
  A: { midi: 69, label: 'A调笛' },
};

// 两个八度的自然音阶（筒音起 15 音）
const SCALE_STEPS = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16, 17, 19, 21, 23, 24];

function midiToFreq(m) { return 440 * Math.pow(2, (m - 69) / 12); }

// 管体谐波幅度
function bodyAmp(n, f) {
  const formant = 1
    + 0.30 * Math.exp(-Math.pow((f - 1200) / 600, 2))
    + 0.20 * Math.exp(-Math.pow((f - 3000) / 900, 2));
  return Math.pow(n, -0.9) * formant;
}

// 膜的高频增强形状（~3.0kHz 隆起）
function membBump(f) {
  if (f < 1200) return 0.03;
  return Math.exp(-Math.pow((f - 3000) / 1500, 2));
}

function renderNote(out, sr, startSamp, f0, dur, gain, preset, opts) {
  const N = Math.floor(dur * sr);
  const rand = opts.rand;
  const boost = opts.dead ? preset.boost * 0.06 : preset.boost;
  const skirt = opts.dead ? preset.skirt * 0.15 : preset.skirt;
  // 该音的谐波表
  const harmonics = [];
  for (let n = 1; n * f0 < 9500 && n <= 64; n++) {
    const f = n * f0;
    const a = bodyAmp(n, f) * (1 + boost * membBump(f));
    harmonics.push({ f, a, phase: rand() * 2 * Math.PI });
  }
  // 膜噪声裙：与基音波形逐点相乘的带通噪声
  const bandNoise = shapedNoise(N, sr, 1500, 8000, rand);
  const breath = shapedNoise(N, sr, 100, 1100, rand);
  const broken = opts.broken;
  const vibDepth = broken ? 0.035 : 0.0046;   // 破音：大幅音高晃动；正常：±8 音分颤音
  const vibRate = broken ? 6.8 : 5.5;
  const vibPhase = rand() * 2 * Math.PI;
  const att = Math.floor(0.03 * sr), rel = Math.floor(0.06 * sr);
  let maxAbs = 0;
  const tmp = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const vib = 1 + vibDepth * Math.sin(2 * Math.PI * vibRate * t + vibPhase);
    let env = 1;
    if (i < att) env = 0.5 - 0.5 * Math.cos(Math.PI * i / att);
    else if (i > N - rel) env = 0.5 + 0.5 * Math.cos(Math.PI * (i - (N - rel)) / rel);
    let tone = 0;
    for (const h of harmonics) {
      h.phase += 2 * Math.PI * h.f * vib / sr;
      tone += h.a * Math.sin(h.phase);
    }
    let sample = tone + skirt * 14 * tone * bandNoise[i] + 0.030 * breath[i];
    if (broken) {
      // 破音：振幅塌陷 + 额外噪声喷发
      const w = Math.sin(2 * Math.PI * vibRate * t + 1.0);
      sample = sample * (0.55 + 0.45 * w * w) + 0.35 * (rand() * 2 - 1) * env;
    }
    sample *= env * gain;
    tmp[i] = sample;
    if (Math.abs(sample) > maxAbs) maxAbs = Math.abs(sample);
  }
  // 归一化到统一峰值后写入
  const scale = maxAbs > 0 ? (0.55 * gain) / maxAbs : 0;
  for (let i = 0; i < N; i++) {
    const idx = startSamp + i;
    if (idx < out.length) out[idx] += tmp[i] * scale;
  }
}

// 指数衰减混响（FFT 卷积）
function applyReverb(samples, sr, rt60, wet, rand) {
  if (rt60 <= 0.01) return samples;
  const irLen = Math.floor(rt60 * sr);
  const ir = new Float64Array(irLen);
  for (let i = 0; i < irLen; i++) {
    ir[i] = (rand() * 2 - 1) * Math.exp(-6.9078 * i / irLen);
  }
  let e = 0;
  for (let i = 0; i < irLen; i++) e += ir[i] * ir[i];
  const norm = 1 / Math.sqrt(e || 1);
  const size = nextPow2(samples.length + irLen);
  const re = new Float64Array(size), im = new Float64Array(size);
  const hre = new Float64Array(size), him = new Float64Array(size);
  re.set(samples); hre.set(ir);
  fft(re, im, false); fft(hre, him, false);
  for (let i = 0; i < size; i++) {
    const a = re[i], b = im[i], c = hre[i] * norm, d = him[i] * norm;
    re[i] = a * c - b * d;
    im[i] = a * d + b * c;
  }
  fft(re, im, true);
  const out = new Float64Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] + wet * re[i];
  return out;
}

/**
 * 合成一段两个八度的音阶。
 * opts: { key='D', membrane='good', rt60=0, gain=1, sr=44100, seed=1234, noteDur=0.7, gap=0.15 }
 * 返回 { samples: Float32Array, sr, midis }
 */
export function synthScale(opts) {
  const o = opts || {};
  const sr = o.sr || 44100;
  const key = DIZI_KEYS[o.key || 'D'];
  const preset = MEMBRANE_PRESETS[o.membrane || 'good'];
  const gain = o.gain == null ? 1 : o.gain;
  const rt60 = o.rt60 || 0;
  const noteDur = o.noteDur || 0.7;
  const gap = o.gap == null ? 0.15 : o.gap;
  const rand = mulberry32(o.seed || 1234);

  const midis = SCALE_STEPS.map(s => key.midi + s);
  const total = Math.ceil((midis.length * (noteDur + gap) + rt60 + 0.5) * sr);
  const out = new Float64Array(total);
  const nNotes = midis.length;
  midis.forEach((midi, idx) => {
    const f0 = midiToFreq(midi);
    const startSamp = Math.floor(idx * (noteDur + gap) * sr);
    // 低音区（最低 3 音）膜振不起来；高音区（最高 3 音）太松时破音
    const dead = preset.deadLow && idx < 3;
    const broken = preset.brokenHigh && idx >= nNotes - 3;
    renderNote(out, sr, startSamp, f0, noteDur, gain, preset, { rand, dead, broken });
  });
  const wet = rt60 > 0.01 ? 0.35 : 0;
  const wet_sig = applyReverb(out, sr, rt60, wet, rand);
  // 整体峰值归一（保留相对力度：gain 已体现在各音内）
  let peak = 0;
  for (let i = 0; i < wet_sig.length; i++) if (Math.abs(wet_sig[i]) > peak) peak = Math.abs(wet_sig[i]);
  const samples = new Float32Array(wet_sig.length);
  const sc = peak > 0 ? 0.85 / peak : 1;
  for (let i = 0; i < wet_sig.length; i++) samples[i] = wet_sig[i] * sc * Math.min(1, 0.35 + 0.65 * gain);
  return { samples, sr, midis };
}
