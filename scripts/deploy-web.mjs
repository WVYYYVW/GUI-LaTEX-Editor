// Web 版を GitHub Pages に出す: 画面をビルドし、gh-pages ブランチに置く。
// 使い方: npm run deploy:web
// 公開先: https://wvyyyvw.github.io/GUI-LaTEX-Editor/
// （初回だけ、GitHub のリポジトリの Settings → Pages で「Deploy from a branch」→ gh-pages / (root) を選ぶ）
import { execSync } from 'node:child_process';
import { mkdtempSync, cpSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const run = (cmd, cwd) => execSync(cmd, { cwd, stdio: 'inherit' });
const root = path.resolve(import.meta.dirname, '..');
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const remote = execSync('git remote get-url origin', { cwd: root }).toString().trim();
const commit = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();

run('npx vite build', root);
const dir = mkdtempSync(path.join(tmpdir(), 'lpe-pages-'));
try {
  cpSync(path.join(root, 'dist', 'renderer'), dir, { recursive: true });
  writeFileSync(path.join(dir, '.nojekyll'), ''); // GitHub Pages の Jekyll を通さない
  run('git init -q -b gh-pages', dir);
  run('git add -A', dir);
  run(`git -c user.name="LaTeX Problem Editor" -c user.email="noreply@users.noreply.github.com" commit -q -m "Web 版 ${version}（${commit}）"`, dir);
  // gh-pages はビルドの結果だけを置くブランチなので、毎回置き換える
  run(`git push -q -f "${remote}" gh-pages`, dir);
  console.log(`公開しました: Web 版 ${version}（${commit}）`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
