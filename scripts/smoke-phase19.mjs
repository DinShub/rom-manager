// Phase 19 (PrimeNG → Spartan) smoke gate. Fails loudly if any PrimeNG residue
// remains in the renderer. Run after the migration: `node scripts/smoke-phase19.mjs`.
//
// It is a static grep gate (the project convention, see scripts/smoke-*.mjs): no
// build, no browser — just proof the surface is gone. The packaged CDP render
// check (§10.2 step 4) reuses the Phase 11.7 harness separately.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcApp = path.join(root, 'src', 'app');

/** Every *.ts/*.html/*.scss under src/app, minus the copied helm sources (src/app/ui). */
function rendererFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (full === path.join(srcApp, 'ui')) continue; // helm is our code now, not PrimeNG
      out.push(...rendererFiles(full));
    } else if (/\.(ts|html|scss)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

// [label, regex, allowlist predicate]. A match that passes the allowlist is ignored.
const forbidden = [
  ["from 'primeng", /from ['"]primeng/],
  ['@primeuix', /@primeuix/],
  ['<p- component', /<p-[a-z]/],
  // A real primeicon class always has a glyph name after `pi-`; this skips prose
  // like the `pi pi-*` mapping note in icons.ts.
  ['pi pi- icon', /\bpi pi-[a-z]/],
  ['pInputText', /\bpInputText\b/],
  ['pTooltip', /\bpTooltip\b/],
  ['PRIMENG_LICENSE', /PRIMENG_LICENSE/],
  // `p-*` also appears in Tailwind padding utilities and the `app-*` selectors;
  // the `<p-` and `pi pi-` patterns above are the load-bearing ones.
];

const files = rendererFiles(srcApp);
let failures = 0;

for (const [label, regex] of forbidden) {
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    text.split(/\r?\n/).forEach((line, i) => {
      if (regex.test(line)) hits.push(`${path.relative(root, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  if (hits.length > 0) {
    failures += hits.length;
    console.error(`\n✘ ${label} — ${hits.length} hit(s):`);
    for (const hit of hits.slice(0, 20)) console.error(`   ${hit}`);
    if (hits.length > 20) console.error(`   …and ${hits.length - 20} more`);
  } else {
    console.log(`✔ ${label}: 0`);
  }
}

if (failures > 0) {
  console.error(
    `\nPhase 19 smoke gate FAILED: ${failures} PrimeNG residue(s) across ${files.length} files.`,
  );
  process.exit(1);
}
console.log(
  `\n✔ Phase 19 smoke gate passed — no PrimeNG residue across ${files.length} renderer files.`,
);
