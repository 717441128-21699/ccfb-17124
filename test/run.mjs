// test/run.mjs — 验收测试：
//  1. 松紧可区分；同膜不同力度结论不变；破音/膜不振标到具体音；音高误差 ≤5 音分
//  2. 两个八度音阶分析 < 3 秒；RT60=1s 混响下结果不明显变化
import { analyzeAudio } from '../src/dsp.js';
import { synthScale, MEMBRANE_PRESETS, DIZI_KEYS } from '../src/synth.js';

let failures = 0;
function check(name, cond, detail) {
  const mark = cond ? 'PASS' : 'FAIL';
  if (!cond) failures++;
  console.log(`  [${mark}] ${name}${detail ? ' — ' + detail : ''}`);
}
function fmt(x, d = 1) { return Number(x).toFixed(d); }

function run(scn, label) {
  const { samples, sr } = synthScale(scn);
  const r = analyzeAudio(samples, sr);
  const dur = samples.length / sr;
  console.log(`\n== ${label} == (${fmt(dur)}s 音频, 检出 ${r.notes.length} 音, 耗时 ${fmt(r.elapsedMs, 0)}ms)`);
  console.log(`   平均嗡音 ${fmt(r.meanBuzz)} | 低/中/高: ${fmt(r.regBuzz.low)}/${fmt(r.regBuzz.mid)}/${fmt(r.regBuzz.high)} | 均匀度 ${fmt(r.uniformity, 2)} | 结论: ${r.verdict}`);
  console.log('   ' + r.notes.map(n => `${n.name}:${n.buzz}${n.status !== 'ok' ? '(' + n.status + ')' : ''}`).join(' '));
  return r;
}

// ---------- 场景 ----------
console.log('--- 基准：四种膜松紧（D调，无混响，中力度） ---');
const tight = run({ membrane: 'tight' }, '太紧');
const good = run({ membrane: 'good' }, '合适');
const loose = run({ membrane: 'loose' }, '偏松');
const veryloose = run({ membrane: 'veryloose' }, '太松');

console.log('\n[指标1a] 松紧拉开差距');
check('合适 - 太紧 ≥ 20', good.meanBuzz - tight.meanBuzz >= 20, `${fmt(good.meanBuzz - tight.meanBuzz)}`);
check('偏松 - 合适 ≥ 8', loose.meanBuzz - good.meanBuzz >= 8, `${fmt(loose.meanBuzz - good.meanBuzz)}`);
check('太紧判为 tight', tight.verdict === 'tight');
check('合适判为 good', good.verdict === 'good');
check('偏松判为 loose', loose.verdict === 'loose');
check('太松判为 loose', veryloose.verdict === 'loose');

console.log('\n[指标1b] 同一张膜，吹强吹弱结论不变');
const soft = run({ membrane: 'good', gain: 0.4 }, '合适·轻吹');
const loud = run({ membrane: 'good', gain: 1.6 }, '合适·强吹');
const buzzDiffs = good.notes.map((n, i) => Math.abs(n.buzz - soft.notes[i].buzz));
check('轻吹逐音嗡音差均值 < 8', buzzDiffs.reduce((a, b) => a + b, 0) / buzzDiffs.length < 8,
  `均值 ${fmt(buzzDiffs.reduce((a, b) => a + b, 0) / buzzDiffs.length)}`);
check('轻吹结论不变', soft.verdict === good.verdict, `${soft.verdict} vs ${good.verdict}`);
check('强吹结论不变', loud.verdict === good.verdict, `${loud.verdict} vs ${good.verdict}`);

console.log('\n[指标1c] 破音 / 膜不振标到具体音');
const sortedTight = tight.notes.slice().sort((a, b) => a.midi - b.midi);
const deadIdx = sortedTight.filter(n => n.status === 'dead').map(n => n.name);
check('太紧时低音区标出膜未振起', tight.deadNotes.length >= 2, `不振音: ${deadIdx.join(',') || '无'}`);
check('不振音集中在最低 5 音',
  tight.deadNotes.every(n => n.midi <= sortedTight[4].midi));
const sortedVL = veryloose.notes.slice().sort((a, b) => a.midi - b.midi);
check('太松时高音区标出破音', veryloose.brokenNotes.length >= 2,
  `破音: ${veryloose.brokenNotes.map(n => n.name).join(',') || '无'}`);
check('破音集中在最高 5 音',
  veryloose.brokenNotes.every(n => n.midi >= sortedVL[sortedVL.length - 5].midi));

console.log('\n[指标1d] 音高误差 ≤ 5 音分（非破音音）');
for (const [r, label] of [[tight, '太紧'], [good, '合适'], [loose, '偏松']]) {
  const bad = r.notes.filter(n => n.status !== 'broken' && Math.abs(n.cents) > 5);
  check(`${label}: 全部音 |音分| ≤ 5`, bad.length === 0,
    bad.length ? bad.map(n => `${n.name}:${fmt(n.cents)}`).join(',') : `最大 ${fmt(Math.max(...r.notes.map(n => Math.abs(n.cents))))}`);
}

console.log('\n[指标2a] 分析耗时 < 3 秒');
check('基准场景 < 3000ms', good.elapsedMs < 3000, `${fmt(good.elapsedMs, 0)}ms`);

console.log('\n[指标2b] RT60=1s 混响下结果不明显变化');
const rev = run({ membrane: 'good', rt60: 1.0 }, '合适·RT60=1s');
check('平均嗡音差 < 10', Math.abs(rev.meanBuzz - good.meanBuzz) < 10,
  `${fmt(good.meanBuzz)} → ${fmt(rev.meanBuzz)}`);
check('结论不变', rev.verdict === good.verdict, `${rev.verdict}`);
const revBadPitch = rev.notes.filter(n => n.status !== 'broken' && Math.abs(n.cents) > 5);
check('混响下音高仍 ≤5 音分', revBadPitch.length === 0,
  revBadPitch.map(n => `${n.name}:${fmt(n.cents)}`).join(',') || '全部通过');
const revTight = run({ membrane: 'tight', rt60: 1.0 }, '太紧·RT60=1s');
check('混响下太紧仍判 tight', revTight.verdict === 'tight');

console.log('\n[指标2c] 多种调门');
for (const k of ['C', 'G', 'A']) {
  const r = run({ membrane: 'good', key: k }, `合适·${DIZI_KEYS[k].label}`);
  check(`${k}调判为 good`, r.verdict === 'good', `meanBuzz=${fmt(r.meanBuzz)}`);
  const bad = r.notes.filter(n => Math.abs(n.cents) > 5);
  check(`${k}调音高 ≤5 音分`, bad.length === 0, bad.map(n => `${n.name}:${fmt(n.cents)}`).join(',') || '全部通过');
}

console.log(`\n${failures === 0 ? '✅ 全部通过' : '❌ ' + failures + ' 项失败'}`);
process.exit(failures === 0 ? 0 : 1);
