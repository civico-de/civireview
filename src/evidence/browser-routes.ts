import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserConfig } from '../config/schema.ts';
import type { DiffFile, SurfaceDiffReport } from './types.ts';

export interface DiscoverStandaloneRoutesInput {
  diffFiles: DiffFile[];
  surfaceDiff?: SurfaceDiffReport;
  prBody?: string;
  // Route-defining files of each touched extension, read at head.
  extensionRouteSources?: ExtensionRouteSource[];
  // Pages that load a changed Angular module; probed when the change names no route.
  angularPages?: string[];
  config: { browser: BrowserConfig };
}

export interface ExtensionRouteSource {
  // Repo-relative prefix of the extension's files ('' for an extension repo).
  repoPrefix: string;
  files: Array<{ path: string; content: string }>;
}

function changedAfformMetadata(changedPaths: Set<string>, path: string): boolean {
  return changedPaths.has(path) || changedPaths.has(path.replace(/\.(json|php)$/, '.html'));
}

/** Reads the metadata of forms whose template or metadata changed. */
export function readExtensionRouteSources(
  roots: Array<{ hostDir: string; repoPrefix: string }>,
  diffFiles: DiffFile[],
): ExtensionRouteSource[] {
  const changedPaths = new Set(diffFiles.filter((f) => f.status !== 'deleted').map((f) => f.path));
  return roots.map(({ hostDir, repoPrefix }) => {
    const files: ExtensionRouteSource['files'] = [];
    const dir = join(hostDir, 'ang');
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!entry.isFile() || !/\.aff\.(json|php)$/.test(entry.name)) continue;
        const path = `ang/${entry.name}`;
        if (changedAfformMetadata(changedPaths, repoPrefix + path))
          files.push({ path, content: readFileSync(join(dir, entry.name), 'utf8') });
      }
    }
    return { repoPrefix, files };
  });
}

export interface DiscoveredStandaloneRoutes {
  pages: string[];
  anonymousPages: string[];
  reason: string;
  // True when only the dashboard or a page that loads a changed Angular module is probed.
  usedFallback: boolean;
  // True when every probed route is only named on unchanged lines of the diff.
  contextOnly: boolean;
}

const FILE_EXT_RE =
  /\.(?:php|js|ts|tsx|jsx|css|scss|tpl|xml|json|html|md|rst|txt|yml|yaml|png|jpe?g|gif|svg|woff2?)$/i;
const ROUTE_MENTION_RE = /(?:^|[\s"'`(>])\/?(civicrm\/[^\s"'`<>()\\]+(?:\?[A-Za-z0-9_=&%+-]+)?)/g;

/**
 * Normalizes a candidate CiviCRM route string into `civicrm/...`, returning
 * `null` if it contains wildcards/placeholders (e.g. `%`, `{id}`) or looks like a file path.
 */
export function normalizeStandaloneRoute(raw: string): string | null {
  let s = raw.trim().replace(/^\/+/, '');
  // Strip trailing punctuation when extracted from prose/diff
  s = s.replace(/[.,;:)"'`\]]+$/, '');
  if (!s.toLowerCase().startsWith('civicrm/')) {
    return null;
  }
  const rest = s.slice('civicrm/'.length).replace(/\/+$/, '');
  if (!rest) return null;

  // Reject wildcards / route parameter placeholders
  const pathPart = s.split('?')[0] ?? s;
  if (/[%{}*$<>[\]]/.test(pathPart)) {
    return null;
  }
  if (FILE_EXT_RE.test(pathPart)) {
    return null;
  }

  return `civicrm/${rest}`;
}

/** A discovered route a browser can open: no code placeholder in its query and no AJAX endpoint. */
function isProbeablePage(route: string): boolean {
  return !/[${}<>[\]]/.test(route) && !/^civicrm\/ajax\//i.test(route);
}

function getActiveDiffLines(rawPatch: string): string {
  const active: string[] = [];
  for (const line of rawPatch.split(/\r?\n/)) {
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('@@ ') ||
      line.startsWith('-')
    ) {
      continue;
    }
    active.push(line.startsWith('+') || line.startsWith(' ') ? line.slice(1) : line);
  }
  return active.join('\n');
}

/** The lines a patch adds: a route named on an unchanged line says nothing about the change. */
function getAddedDiffLines(rawPatch: string): string {
  return rawPatch
    .split(/\r?\n/)
    .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
    .map((line) => line.slice(1))
    .join('\n');
}

/**
 * Discovers Standalone browser routes to probe from explicit config/CLI flags,
 * live `surface-diff.json`, static Menu XML / Afform JSON / diff / PR body,
 * metadata paired with changed Afform templates. When UI assets changed without a route, falls back to
 * the pages that load the changed Angular modules, then to `civicrm/dashboard?reset=1`.
 */
export function discoverStandaloneRoutes(
  input: DiscoverStandaloneRoutesInput,
): DiscoveredStandaloneRoutes {
  const { diffFiles, surfaceDiff, prBody, config } = input;
  const maxAuto = config.browser.maxAutoPages;

  const explicitPages: string[] = [];
  const explicitPageSet = new Set<string>();
  for (const raw of config.browser.pages) {
    const norm = normalizeStandaloneRoute(raw);
    if (norm && !explicitPageSet.has(norm)) {
      explicitPageSet.add(norm);
      explicitPages.push(norm);
    }
  }

  const explicitAnonPages: string[] = [];
  const explicitAnonSet = new Set<string>();
  for (const raw of config.browser.anonymousPages) {
    const norm = normalizeStandaloneRoute(raw);
    if (norm && !explicitAnonSet.has(norm)) {
      explicitAnonSet.add(norm);
      explicitAnonPages.push(norm);
    }
  }

  const autoPages: string[] = [];
  const autoPageSet = new Set<string>();
  const autoAnonPages: string[] = [];
  const autoAnonSet = new Set<string>();

  const addAutoPage = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const norm = normalizeStandaloneRoute(raw);
    if (norm && isProbeablePage(norm) && !explicitPageSet.has(norm) && !autoPageSet.has(norm)) {
      autoPageSet.add(norm);
      autoPages.push(norm);
    }
  };

  const addAutoAnon = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const norm = normalizeStandaloneRoute(raw);
    if (norm && !explicitAnonSet.has(norm) && !autoAnonSet.has(norm)) {
      autoAnonSet.add(norm);
      autoAnonPages.push(norm);
    }
  };

  const contextRoutes = new Set<string>();
  // Routes a changed line, a route definition or the PR description names.
  const changeRoutes = new Set<string>();
  const ofChange = (raw: unknown) => {
    const norm = typeof raw === 'string' ? normalizeStandaloneRoute(raw) : null;
    if (norm) changeRoutes.add(norm);
  };
  let liveCount = 0;
  let staticXmlAfformCount = 0;
  let mentionCount = 0;

  // 1. Live surface-diff.json routes and Afforms
  const live = surfaceDiff?.liveSurfaceDiff;
  if (live) {
    for (const bucketKey of ['added', 'changed'] as const) {
      for (const item of live.routes?.[bucketKey] ?? []) {
        const beforeLen = autoPages.length;
        addAutoPage(item.path ?? item.route);
        if (autoPages.length > beforeLen) liveCount++;
      }
    }
    for (const bucketKey of ['added', 'changed'] as const) {
      for (const item of live.afform?.[bucketKey] ?? []) {
        const route = item.server_route;
        const beforeLen = autoPages.length;
        addAutoPage(route);
        if (autoPages.length > beforeLen) liveCount++;
        if (item.is_public === true) {
          addAutoAnon(route);
        }
      }
    }
  }

  // 2. Static parsing of touched Menu XML, Afform JSON, and diff mentions
  for (const file of diffFiles) {
    if (file.status === 'deleted') continue;
    const content = getActiveDiffLines(file.rawPatch);
    const added = getAddedDiffLines(file.rawPatch);

    if (file.flags.isMenuXml) {
      const pathRe = /<path>\s*([^<]+?)\s*<\/path>/gi;
      for (const m of added.matchAll(pathRe)) {
        if (m[1]) {
          const beforeLen = autoPages.length;
          addAutoPage(m[1]);
          ofChange(m[1]);
          if (autoPages.length > beforeLen) staticXmlAfformCount++;
        }
      }
    }

    if (file.flags.isAfform || file.path.toLowerCase().endsWith('.aff.json')) {
      const routeRe = /"server_route"\s*:\s*"([^"]+)"/gi;
      const isPublic = /"is_public"\s*:\s*true\b/i.test(content);
      for (const m of content.matchAll(routeRe)) {
        if (m[1]) {
          const beforeLen = autoPages.length;
          addAutoPage(m[1]);
          ofChange(m[1]);
          if (autoPages.length > beforeLen) staticXmlAfformCount++;
          if (isPublic) {
            addAutoAnon(m[1]);
          }
        }
      }
    }

    for (const m of content.matchAll(ROUTE_MENTION_RE)) {
      if (m[1]) {
        const beforeLen = autoPages.length;
        addAutoPage(m[1]);
        if (autoPages.length > beforeLen) {
          mentionCount++;
          // A route on an unchanged line is loaded, but says little about the change.
          contextRoutes.add(autoPages.at(-1)!);
        }
      }
    }
    for (const m of added.matchAll(ROUTE_MENTION_RE)) {
      ofChange(m[1]);
    }
  }

  // 3. PR body mentions of civicrm/<route>
  if (prBody) {
    for (const m of prBody.matchAll(ROUTE_MENTION_RE)) {
      if (m[1]) {
        ofChange(m[1]);
        const beforeLen = autoPages.length;
        addAutoPage(m[1]);
        if (autoPages.length > beforeLen) mentionCount++;
      }
    }
  }

  // A changed Afform template renders at the route declared in its companion metadata.
  const changedPaths = new Set(diffFiles.filter((f) => f.status !== 'deleted').map((f) => f.path));
  let extensionRouteCount = 0;
  for (const source of input.extensionRouteSources ?? []) {
    for (const file of source.files) {
      if (!/\.aff\.(json|php)$/.test(file.path)) continue;
      if (!changedAfformMetadata(changedPaths, source.repoPrefix + file.path)) continue;
      const routeRe = /["']server_route["']\s*(?::|=>)\s*["']([^"']+)["']/gi;
      const isPublic = /["']is_public["']\s*(?::|=>)\s*true\b/i.test(file.content);
      for (const m of file.content.matchAll(routeRe)) {
        const beforeLen = autoPages.length;
        addAutoPage(m[1]);
        ofChange(m[1]);
        if (autoPages.length > beforeLen) extensionRouteCount++;
        if (isPublic) addAutoAnon(m[1]);
      }
    }
  }

  // Cap auto-discovered routes at config.browser.maxAutoPages
  const cappedAutoPages = autoPages.slice(0, maxAuto);
  const cappedAutoAnon = autoAnonPages.slice(0, maxAuto);

  let usedFallback = false;
  const fallbackPages = input.angularPages?.length
    ? input.angularPages.slice(0, maxAuto)
    : ['civicrm/dashboard?reset=1'];
  if (
    explicitPages.length === 0 &&
    explicitAnonPages.length === 0 &&
    cappedAutoPages.length === 0 &&
    cappedAutoAnon.length === 0
  ) {
    const uiTouched = diffFiles.some(
      (f) => f.flags.isFrontendAsset || f.flags.isSmartyTemplate || f.flags.isAfform,
    );
    if (uiTouched) {
      cappedAutoPages.push(...fallbackPages);
      usedFallback = true;
    }
  }

  const pages = [...explicitPages, ...cappedAutoPages];
  const anonymousPages = [...explicitAnonPages, ...cappedAutoAnon];

  const reasonParts: string[] = [];
  if (explicitPages.length > 0 || explicitAnonPages.length > 0) {
    reasonParts.push(`explicit (${explicitPages.length + explicitAnonPages.length})`);
  }
  if (liveCount > 0) reasonParts.push(`live surface (${liveCount})`);
  if (staticXmlAfformCount > 0) {
    reasonParts.push(`menu/afform (${staticXmlAfformCount})`);
  }
  if (mentionCount > 0) reasonParts.push(`diff/PR mentions (${mentionCount})`);
  if (extensionRouteCount > 0) reasonParts.push(`extension routes (${extensionRouteCount})`);
  if (usedFallback) {
    reasonParts.push(`UI asset fallback (${fallbackPages.join(', ')})`);
  }

  const reason =
    reasonParts.length > 0 ? reasonParts.join(', ') : 'no UI routes or frontend assets touched';

  return {
    pages,
    anonymousPages,
    reason,
    usedFallback,
    contextOnly:
      anonymousPages.length === 0 &&
      pages.length > 0 &&
      pages.every((p) => contextRoutes.has(p) && !changeRoutes.has(p)),
  };
}
