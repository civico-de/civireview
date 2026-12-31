import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BrowserConfigSchema } from '../src/config/schema.ts';
import { discoverAngularPages } from '../src/evidence/angular-pages.ts';
import { discoverStandaloneRoutes } from '../src/evidence/browser-routes.ts';
import { parseUnifiedDiff } from '../src/evidence/diff-filter.ts';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'civireview-angular-'));
  declare('ext/afform/admin/ang/afGuiEditor', "'basePages' => [], 'requires' => ['crmUi']");
  declare(
    'ext/afform/admin/ang/afAdmin',
    "'basePages' => ['civicrm/admin/afform'],\n  'requires' => ['api4', 'afGuiEditor'],",
  );
  declare('ext/search_kit/ang/crmSearchAdmin', "'basePages' => ['civicrm/admin/search']");
  declare('ext/civi_mail/ang/crmMailing', "'requires' => ['crmUi']");
  declare('ang/lonely', "'basePages' => []");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function declare(module: string, body: string) {
  const file = join(root, `${module}.ang.php`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `<?php\nreturn [\n  ${body}\n];\n`);
}

const changeOf = (path: string) =>
  parseUnifiedDiff(
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n a\n+b\n`,
  );

test.each([
  ['ext/search_kit/ang/crmSearchAdmin/displays/icons.html', ['civicrm/admin/search']],
  ['ext/search_kit/ang/crmSearchAdmin.module.js', ['civicrm/admin/search']],
  // No page of its own: afAdmin requires it.
  ['ext/afform/admin/ang/afGuiEditor/afGuiSearch.component.js', ['civicrm/admin/afform']],
  ['ext/afform/admin/ang/afGuiEditor.js', ['civicrm/admin/afform']],
  // Declares no basePages: core serves it on civicrm/a.
  ['ext/civi_mail/ang/crmMailing/EditMailingCtrl.js', ['civicrm/a']],
  ['ang/lonely.js', []],
  ['ang/unknown/thing.js', []],
  ['js/crm.sel.js', []],
])('%s is loaded by %j', (path, pages) => {
  expect(discoverAngularPages(changeOf(path), root)).toEqual(pages);
});

test('modules that require each other end the search', () => {
  declare('ang/one', "'basePages' => [], 'requires' => ['two']");
  declare('ang/two', "'basePages' => [], 'requires' => ['one']");
  expect(discoverAngularPages(changeOf('ang/one.js'), root)).toEqual([]);
});

test('a module page replaces the dashboard and still counts as a smoke test', () => {
  const res = discoverStandaloneRoutes({
    diffFiles: changeOf('ext/search_kit/ang/crmSearchAdmin.module.js'),
    angularPages: ['civicrm/admin/search'],
    config: { browser: BrowserConfigSchema.parse({}) },
  });
  expect(res.pages).toEqual(['civicrm/admin/search']);
  expect(res.usedFallback).toBe(true);
});

test('code placeholders and AJAX endpoints named in a diff are not probed', () => {
  const [file] = changeOf('CRM/Badge/Page/Layout.php');
  file!.rawPatch += [
    "+  'civicrm/admin/badgelayout/add?action=update&id={$badge['",
    "+  'civicrm/case/activity?reset=1&caseid=$caseId'",
    "+  'civicrm/ajax/api4/CRMAPI4ENTITY/CRMAPI4ACTION'",
    "+  'civicrm/admin/badgelayout?reset=1'",
  ].join('\n');
  const res = discoverStandaloneRoutes({
    diffFiles: [file!],
    config: { browser: BrowserConfigSchema.parse({}) },
  });
  expect(res.pages).toEqual(['civicrm/admin/badgelayout?reset=1']);
});
