// Checks every locked package version against OSV (osv.dev), the public
// database that holds both known holes and known malware. Installs nothing and
// needs no packages itself.
//
// Fails when a locked version is known malware, or when the check itself isn't
// working. Known holes are listed, but don't fail it: Dependabot raises those.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function lockedPackages(file, text) {
  const out = [];
  const add = (ecosystem, name, version) => { if (name && /^\d/.test(version ?? '')) out.push({ ecosystem, name, version }); };
  if (/(package-lock|npm-shrinkwrap)\.json$/.test(file)) {
    for (const [path, p] of Object.entries(JSON.parse(text).packages ?? {})) {
      if (path.includes('node_modules/') && !p.link) add('npm', p.name ?? path.split('node_modules/').pop(), p.version);
    }
  } else if (/pnpm-lock\.yaml$/.test(file)) {
    const body = text.split(/^packages:$/m)[1]?.split(/^snapshots:$/m)[0] ?? '';
    for (const m of body.matchAll(/^ {2}'?((?:@[^/\s]+\/)?[^@\s'/]+)@([^:'(\s]+)[^\n]*:$/gm)) add('npm', m[1], m[2]);
  } else if (/Pipfile\.lock$/.test(file)) {
    const lock = JSON.parse(text);
    for (const [name, p] of Object.entries({ ...lock.default, ...lock.develop })) add('PyPI', name, p.version?.replace(/^==/, ''));
  }
  return out;
}

// chalk 5.6.1 was a real malicious release. If OSV doesn't flag it, a clean
// result would mean nothing.
const CANARY = { ecosystem: 'npm', name: 'chalk', version: '5.6.1' };

export async function check(packages, post) {
  const list = [CANARY, ...packages];
  const found = [];
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    const { results } = await post({ queries: part.map(p => ({ package: { ecosystem: p.ecosystem, name: p.name }, version: p.version })) });
    if (results?.length !== part.length) throw new Error('OSV answered for a different number of packages than asked');
    results.forEach((r, n) => { if (r.vulns?.length) found.push({ ...part[n], ids: r.vulns.map(v => v.id), canary: part[n] === CANARY }); });
  }
  const isMalware = f => f.ids.some(id => id.startsWith('MAL-'));
  if (!found.some(f => f.canary && isMalware(f))) throw new Error('The known malicious test package was not flagged, so this check cannot be trusted right now');
  const real = found.filter(f => !f.canary);
  return { malware: real.filter(isMalware), holes: real.filter(f => !isMalware(f)) };
}

async function post(body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch('https://api.osv.dev/v1/querybatch', { method: 'POST', body: JSON.stringify(body) }).catch(e => ({ ok: false, status: e.message }));
    if (res.ok) return res.json();
    if (attempt === 3) throw new Error(`OSV did not answer: ${res.status}`);
    await new Promise(r => setTimeout(r, attempt * 5000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n')
    .filter(f => /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|Pipfile\.lock)$/.test(f));
  const seen = new Map();
  for (const f of files) {
    const packages = lockedPackages(f, readFileSync(f, 'utf8'));
    console.log(`${f}: ${packages.length} packages`);
    for (const p of packages) seen.set(`${p.ecosystem} ${p.name} ${p.version}`, p);
  }
  if (seen.size === 0) throw new Error('No locked packages found to check');
  const { malware, holes } = await check([...seen.values()], post);
  for (const h of holes) console.log(`::warning::${h.name} ${h.version} has known holes: ${h.ids.join(', ')}`);
  for (const m of malware) console.log(`::error::${m.name} ${m.version} is known malware: ${m.ids.join(', ')}`);
  console.log(`Checked ${seen.size} package versions: ${malware.length} known malware, ${holes.length} with known holes.`);
  if (malware.length) process.exit(1);
}
