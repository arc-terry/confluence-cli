// Inert framed test process: no config, HTTP, or mutation adapters.
const fs = require('node:fs');
const readline = require('node:readline');
const process = require('node:process');
const { Buffer } = require('node:buffer');

const scenario = process.argv[2];
const runId = process.env.PI_BULK_RUN_ID;
let seq = 0;
let digest;
function send(kind, payload = {}) {
  fs.writeSync(1, `${JSON.stringify({ v: 1, kind, runId, seq: ++seq, ...payload })}\n`);
}
function item(kind, payload) {
  send(kind, { approvalDigest: digest, index: 0, itemKey: '301', ...payload });
}

send('hello', { role: 'apply' });
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.kind === 'init_apply') {
    digest = frame.approvalDigest;
    send('configured');
    if (scenario === 'noise') {
      // Async flooding, independent of control. Never wait for a progress ACK.
      for (let i = 1; i <= 1000; i++) {
        fs.writeSync(3, `${JSON.stringify({ v: 1, kind: 'progress', runId, seq: i, phase: 'checking', count: i % 20 })}\n`);
      }
      fs.writeSync(3, Buffer.alloc(8192, 0xff));
      fs.writeSync(2, 'Authorization: Bearer fake-secret-marker\n');
    }
    send('ready', { approvalDigest: digest });
    if (scenario === 'before-intent') process.exit(0);
    item('intent', { binding: { pageId: '301' }, afterSeq: frame.seq });
  } else if (frame.kind === 'permit') {
    if (scenario === 'after-permit') process.exit(0);
    if (scenario === 'mid-evidence') {
      fs.writeSync(1, '{"v":1,"kind":"evidence"');
      process.exit(0);
    }
    item('evidence', { event: 'settled', outcome: 'trashed', permitSeq: frame.seq, httpStatus: 204 });
    if (scenario === 'after-evidence') process.exit(0);
  } else if (frame.kind === 'recorded') {
    send('done');
    process.exit(0);
  } else if (frame.kind === 'abort') {
    process.exit(0);
  }
});
