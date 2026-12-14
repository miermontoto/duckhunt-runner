// el git que abre una edición de codex (t#440 P7c, G13 opción b): solo un worktree enlazado sin config por worktree, y lo
// que el perfil fija se crea antes de lanzar.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { codexGitAdmin, codexGitAdmins, codexGitEntries, ensureCodexGitAdmin } from '../src/backends/codex/codex-git.js';

const ENV = { PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV });

// un checkout con un commit y un worktree enlazado.
function repo(): { root: string; checkout: string; worktree: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-git-')));
  const checkout = path.join(root, 'api');
  fs.mkdirSync(checkout);
  git(checkout, 'init', '-q', '-b', 'main');
  git(checkout, 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree = path.join(root, 'wt');
  git(checkout, 'worktree', 'add', '-q', worktree, '-b', 'feat');
  return { root, checkout, worktree };
}

test('un worktree enlazado abre su dir de admin; un checkout normal o una carpeta sin git, nada', () => {
  const { root, checkout, worktree } = repo();
  try {
    const admin = codexGitAdmin(worktree);
    assert.deepEqual(admin, { gitDir: path.join(checkout, '.git', 'worktrees', 'wt'), commonDir: path.join(checkout, '.git') });
    assert.equal(codexGitAdmin(checkout), null);
    assert.equal(codexGitAdmin(root), null);
    // repetido (el cwd y un repo adicional del mismo worktree) sale una vez.
    assert.deepEqual(codexGitAdmins([worktree, worktree, checkout]), [admin]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('con extensions.worktreeConfig no abre nada: git leería config.worktree del dir de admin', () => {
  const { root, checkout, worktree } = repo();
  try {
    git(checkout, 'config', 'extensions.worktreeConfig', 'true');
    assert.equal(codexGitAdmin(worktree), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureCodexGitAdmin crea modules y logs para poder fijarlos; las entradas son las del perfil', () => {
  const { root, worktree } = repo();
  try {
    const admin = codexGitAdmin(worktree)!;
    fs.rmSync(path.join(admin.commonDir, 'logs'), { recursive: true, force: true });
    ensureCodexGitAdmin(admin);
    assert.ok(fs.statSync(path.join(admin.gitDir, 'modules')).isDirectory());
    assert.ok(fs.statSync(path.join(admin.commonDir, 'logs')).isDirectory());
    assert.ok(codexGitEntries(admin).every(([p]) => fs.existsSync(p)), 'toda entrada existe: bwrap no monta una ruta que falta');
    assert.deepEqual(
      codexGitEntries(admin).filter(([, w]) => w).map(([p]) => path.relative(admin.commonDir, p)),
      [path.join('worktrees', 'wt'), 'objects', 'refs', 'logs'],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
