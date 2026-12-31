import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DiffFile } from './types.ts';

interface AngularModule {
  // Undefined when the declaration names none; core then serves the module on `civicrm/a`.
  basePages?: string[];
  requires: string[];
}

const DEFAULT_BASE_PAGE = 'civicrm/a';

function subdirectories(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name))
    .toSorted();
}

function readList(source: string, key: string): string[] | undefined {
  const list = source.match(new RegExp(`['"]${key}['"]\\s*=>\\s*(?:\\[|array\\()([^\\])]*)[\\])]`));
  return list ? Array.from(list[1]!.matchAll(/['"]([^'"]+)['"]/g), (m) => m[1]!) : undefined;
}

/** The Angular modules declared in `ang/`, `ext/<name>/ang/` and `ext/<name>/<part>/ang/`. */
function readAngularModules(root: string): Map<string, AngularModule> {
  const extensions = subdirectories(join(root, 'ext'));
  const dirs = [root, ...extensions, ...extensions.flatMap(subdirectories)];
  const modules = new Map<string, AngularModule>();
  for (const dir of dirs.map((d) => join(d, 'ang')).filter((d) => existsSync(d))) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ang.php'))) {
      const source = readFileSync(join(dir, file), 'utf8');
      modules.set(basename(file, '.ang.php'), {
        basePages: readList(source, 'basePages'),
        requires: readList(source, 'requires') ?? [],
      });
    }
  }
  return modules;
}

/**
 * Pages that load the Angular modules a diff changes. A module without a page of its
 * own is loaded by the nearest modules that require it.
 */
export function discoverAngularPages(diffFiles: DiffFile[], root: string): string[] {
  const changed = new Set<string>();
  for (const f of diffFiles) {
    if (f.status === 'deleted' || f.flags.isTest || /\.aff\.\w+$/.test(f.path)) continue;
    const name = f.path.match(/^(?:ext\/[^/]+\/(?:[^/]+\/)?)?ang\/([^/]+)/)?.[1];
    if (name) changed.add(name.replace(/(?:\.(?:module|ang))?\.(?:js|css|php|html)$/, ''));
  }
  if (changed.size === 0) return [];

  const modules = readAngularModules(root);
  const pages = new Set<string>();
  for (const start of changed) {
    const seen = new Set([start]);
    let level = [start].filter((name) => modules.has(name));
    while (level.length > 0) {
      const found = level.flatMap((name) => modules.get(name)!.basePages ?? [DEFAULT_BASE_PAGE]);
      if (found.length > 0) {
        found.forEach((page) => pages.add(page));
        break;
      }
      const dependents = Array.from(modules)
        .filter(([name, m]) => !seen.has(name) && m.requires.some((r) => level.includes(r)))
        .map(([name]) => name);
      dependents.forEach((name) => seen.add(name));
      level = dependents;
    }
  }
  return Array.from(pages);
}
