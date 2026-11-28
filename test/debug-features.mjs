// debug-features.mjs — 打印各场景的原始特征，用于标定映射
import { analyzeAudio } from '../src/dsp.js';
import { synthScale } from '../src/synth.js';

for (const scn of [
  { membrane: 'tight' }, { membrane: 'good' }, { membrane: 'loose' }, { membrane: 'veryloose' },
  { membrane: 'good', rt60: 1.0 }, { membrane: 'tight', rt60: 1.0 },
]) {
  const { samples, sr } = synthScale(scn);
  const r = analyzeAudio(samples, sr);
  const label = JSON.stringify(scn);
  console.log(`\n== ${label} == meanBuzz=${r.meanBuzz.toFixed(1)} verdict=${r.verdict}`);
  for (const n of r.notes) {
    console.log(`  ${n.name.padEnd(4)} buzz=${String(n.buzz).padStart(3)} exc=${n.harmExcess.toFixed(3)} skirt=${n.skirt.toFixed(4)} std=${n.pitchStd.toFixed(1)} ${n.status}`);
  }
}
