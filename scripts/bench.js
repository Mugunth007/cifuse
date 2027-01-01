// Synthetic 10MB+ CI log benchmark (Node stdlib only, zero external deps).
import { performance } from 'node:perf_hooks';
import { analyze } from '../src/engine.js';

const TARGET_BYTES = Number(process.argv[2]) || 10 * 1024 * 1024;
const CHUNK_LIMIT = 4 * 1024 * 1024; // stays under engine.js 5 MiB per-call limit
const NOISE_LINE = '[2027-01-01T12:00:00Z] info runner: compiling module src/app/worker.js (ok)\n';
const FAILURE_CHUNK = [
  'ERROR in ./src/index.js:12:5',
  "Module not found: Error: Can't resolve './missing-helper' in '/repo/src'",
  'FAIL test/sample.test.js',
  '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
  '  + actual - expected',
  '  + 1',
  '  - 2',
  '',
].join('\n');

const chunks = [];
let bytes = 0;
let i = 0;
while (bytes < TARGET_BYTES) {
  const chunk = i % 500 === 0 ? FAILURE_CHUNK : NOISE_LINE;
  chunks.push(chunk);
  bytes += Buffer.byteLength(chunk, 'utf8');
  i++;
}
const text = chunks.join('');
const totalBytes = Buffer.byteLength(text, 'utf8');
const inputMB = Number((totalBytes / (1024 * 1024)).toFixed(2));

const sliceTexts = [];
for (let offset = 0; offset < text.length; offset += CHUNK_LIMIT) {
  sliceTexts.push(text.slice(offset, offset + CHUNK_LIMIT));
}

const start = performance.now();
let totalFindings = 0;
for (let idx = 0; idx < sliceTexts.length; idx++) {
  const report = analyze([{ name: `synthetic-part-${idx + 1}.log`, text: sliceTexts[idx] }]);
  totalFindings += report.findings.length;
}
const elapsedMs = Number((performance.now() - start).toFixed(2));
const peakRssMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

console.log(
  JSON.stringify(
    {
      inputMB,
      chunks: sliceTexts.length,
      lines: i,
      findings: totalFindings,
      elapsedMs,
      rssMB: peakRssMB,
    },
    null,
    2
  )
);
