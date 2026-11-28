// smoke-built.mjs — 端到端验证打包后 HTML 里的 Worker 代码
import { readFileSync } from 'node:fs';
import { synthScale } from '../src/synth.js';

const html = readFileSync('dist/dizi-membrane-analyzer.html', 'utf8');
const start = html.indexOf('const WORKER_SRC = ');
if (start < 0) { console.error('WORKER_SRC not found'); process.exit(1); }
const jsonStart = html.indexOf('"', start);
// JSON 字符串一直延伸到 ";\n</script>" 之前
const end = html.indexOf(';\n</script>', jsonStart);
const workerSrc = JSON.parse(html.slice(jsonStart, end));

const posted = [];
const self = { postMessage: (msg) => posted.push(msg) };
new Function('self', workerSrc)(self);

let fail = 0;
for (const membrane of ['tight', 'good', 'loose', 'veryloose']) {
  posted.length = 0;
  const { samples, sr } = synthScale({ membrane, rt60: 0.4 });
  self.onmessage({ data: { samples, sr } });
  const err = posted.find((p) => p.type === 'error');
  if (err) { console.error(membrane, 'worker error:', err.message); fail++; continue; }
  const res = posted.find((p) => p.type === 'result').result;
  const expect = membrane === 'good' ? 'good' : membrane === 'tight' ? 'tight' : 'loose';
  const ok = res.verdict === expect;
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${membrane}: verdict=${res.verdict} meanBuzz=${res.meanBuzz.toFixed(1)} notes=${res.notes.length} elapsed=${Math.round(res.elapsedMs)}ms`);
}
console.log(fail === 0 ? '✅ 打包产物冒烟测试通过' : '❌ 失败 ' + fail);
process.exit(fail ? 1 : 0);
