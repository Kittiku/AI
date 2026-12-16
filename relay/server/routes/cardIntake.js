import path from 'node:path';
import { readdir, realpath, stat } from 'node:fs/promises';
import { assessCardSize, matchScopePaths, validateScope } from '../cards.js';
import { sameFolder, state } from '../runtime.js';
import { unsafeRoot } from '../pipeline.js';

// Task Card helpers shared by the jobs and chat routes. git and repository are passed in by index.js.
export function createCardIntake({ git, repository }) {
  function findCardProject(project) {
    const trimmed = project.trim();
    const name = trimmed.toLowerCase();
    return state.projects.find(item => item.name.toLowerCase() === name || sameFolder(item.path, trimmed));
  }

  async function checkCardScope(scope, repo) {
    if (!scope?.include?.length || !path.isAbsolute(repo)) return '';
    let repoRoot, entries;
    try {
      ({ root: repoRoot } = await repository(repo));
      if (unsafeRoot(repoRoot)) return '';
      entries = await git(repoRoot, 'ls-files', '-z');
    } catch {
      return '';
    }
    return validateScope(scope, entries.split('\0').filter(Boolean), directoryExists, findDirectory);

    async function directoryExists(directory) {
      const target = await realpath(path.join(repoRoot, directory)).catch(() => null);
      if (!target) return false;
      const relative = path.relative(repoRoot, target);
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
      return (await stat(target).catch(() => null))?.isDirectory() ?? false;
    }

    // Git has no entries for empty directories. Probe the filesystem for globbed parents
    // only after tracked paths and their parent directories have been ruled out.
    async function findDirectory(pattern, matches) {
      const parts = pattern.split('/');
      const firstWildcard = parts.findIndex(part => /[*?]/.test(part));
      const prefix = parts.slice(0, firstWildcard).join('/');
      if (prefix && !await directoryExists(prefix)) return false;
      const depthLimit = pattern.includes('**') ? Infinity : parts.length - firstWildcard;
      const pending = [{ directory: prefix, depth: 0 }];
      const skipped = new Set(['.git', 'node_modules', '.relay']);
      let visited = 0;
      while (pending.length) {
        const { directory, depth } = pending.pop();
        if (matches(directory)) return true;
        if (depth >= depthLimit || ++visited > 2000) continue;
        const children = await readdir(path.join(repoRoot, directory), { withFileTypes: true }).catch(() => []);
        for (const child of children) {
          if (child.isDirectory() && !skipped.has(child.name.toLowerCase())) {
            pending.push({ directory: directory ? directory + '/' + child.name : child.name, depth: depth + 1 });
          }
        }
      }
      return false;
    }
  }

  async function cardSizeWarnings(card, repo) {
    if (!card.scope?.include?.length || !path.isAbsolute(repo)) return [];
    const { root: repoRoot } = await repository(repo);
    if (unsafeRoot(repoRoot)) return [];
    const tracked = (await git(repoRoot, 'ls-files', '-z')).split('\0').filter(Boolean);
    const files = [];
    for (const name of matchScopePaths(card.scope, tracked)) {
      const info = await stat(path.join(repoRoot, name)).catch(() => null);
      if (info?.isFile()) files.push({ path: name, size: info.size });
    }
    return assessCardSize(card, files).warnings;
  }

  return { findCardProject, checkCardScope, cardSizeWarnings };
}
