// build.mjs — 把 dsp.js / synth.js / ui.js 内联进单个 HTML 文件
// 输出 dist/dizi-membrane-analyzer.html（可直接作为 artifact 发布）
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const stripExports = (code) =>
  code
    .replace(/^export\s+function\s+/gm, 'function ')
    .replace(/^export\s+const\s+/gm, 'const ');

const dsp = stripExports(readFileSync('src/dsp.js', 'utf8'));
const synth = stripExports(readFileSync('src/synth.js', 'utf8'));
const ui = readFileSync('src/ui.js', 'utf8');
const template = readFileSync('src/template.html', 'utf8');

// Worker = dsp 全部 + 消息驱动
const workerSrc = dsp + `

self.onmessage = function (e) {
  var data = e.data;
  try {
    var result = analyzeAudio(data.samples, data.sr, {
      onProgress: function (v) { self.postMessage({ type: 'progress', value: v }); },
    });
    self.postMessage({ type: 'result', result: result });
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.message) || err) });
  }
};
`;

// 简单语法检查（Node 里先解析一遍，避免把坏代码打进 HTML）
new Function(workerSrc);
new Function(synth);
new Function(ui);

const html = template
  .replace('/*__APP_SCRIPTS__*/', () =>
    `<script>\n${synth}\n</script>\n` +
    `<script>\nconst WORKER_SRC = ${JSON.stringify(workerSrc)};\n</script>\n` +
    `<script>\n${ui}\n</script>`);

mkdirSync('dist', { recursive: true });
writeFileSync('dist/dizi-membrane-analyzer.html', html);
console.log('built dist/dizi-membrane-analyzer.html', (html.length / 1024).toFixed(1) + 'KB');
