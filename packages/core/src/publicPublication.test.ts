import { describe, expect, it } from 'vitest';
import { localImportClosure, publicPublicationPathProblem } from './publicPublication';

describe('publicPublicationPathProblem', () => {
	it.each([
		'.env',
		'.env.local',
		'.git/config',
		'data/.secret',
		'.venv/lib/site.py',
		'__pycache__/helpers.cpython-312.pyc',
		'pkg/__marimo__/session/app.py.json',
		'helpers.pyc',
		'node_modules/x/index.js',
		'../outside.py',
		'a/../b.py',
		'/etc/passwd',
		'a\\b.py',
		'a\u0001b.py',
		'CON',
		'data/nul.txt',
		'data/.marimohub-directory',
	])('never publishes %j', (path) => {
		expect(publicPublicationPathProblem(path)).not.toBeNull();
	});

	it.each(['data/sales.csv', 'lib/util.py', 'console.py', 'pyproject.toml'])(
		'allows %j',
		(path) => {
			expect(publicPublicationPathProblem(path)).toBeNull();
		},
	);
});

describe('localImportClosure', () => {
	it('ignores imports inside strings and comments', () => {
		const modules = new Map([
			['helpers.py', ''],
			['lib.py', ''],
		]);
		const text = 'mo.md("""\nimport helpers\n""")\n# import lib\nx = "from lib import y"\n';
		expect(localImportClosure({ path: 'notebook.py', text }, modules)).toEqual([]);
	});

	it.each([
		['LF', '\n'],
		['CRLF', '\r\n'],
	])('keeps masking a string past escaped quotes and %s line continuations', (_, eol) => {
		const modules = new Map([
			['helpers.py', ''],
			['lib.py', ''],
		]);
		const text = [
			String.raw`"""Doc with \""" inside`,
			'import helpers',
			'"""',
			"x = 'a \\",
			"import lib example'",
			'',
		].join(eol);
		expect(localImportClosure({ path: 'notebook.py', text }, modules)).toEqual([]);
	});

	it('follows absolute, relative, package, and multi-line imports recursively', () => {
		const entry = {
			path: 'app.py',
			text: [
				'import marimo',
				'app = marimo.App()',
				'@app.cell',
				'def _():',
				'    import helpers as h, os',
				'    from pkg.charts import (',
				'        bar,',
				'        line,',
				'    )',
				'    return',
			].join('\n'),
		};
		const modules = new Map([
			['helpers.py', 'from lib import util\n'],
			['lib/util.py', 'import json\n'],
			['pkg/__init__.py', ''],
			['pkg/charts.py', 'from .theme import palette\n'],
			['pkg/theme.py', ''],
			['pkg/unused.py', ''],
			['other.py', ''],
		]);
		expect(localImportClosure(entry, modules)).toEqual([
			'helpers.py',
			'lib/util.py',
			'pkg/__init__.py',
			'pkg/charts.py',
			'pkg/theme.py',
		]);
	});

	it('follows imports into a src layout package', () => {
		const modules = new Map([
			['src/store_level/__init__.py', ''],
			['src/store_level/bigquery.py', 'from .windows import AFTER\n'],
			['src/store_level/windows.py', ''],
			['src/store_level/unused.py', ''],
		]);
		const text = 'from store_level import bigquery\nfrom store_level.windows import AFTER\n';
		expect(localImportClosure({ path: 'notebooks/app.py', text }, modules)).toEqual([
			'src/store_level/__init__.py',
			'src/store_level/bigquery.py',
			'src/store_level/windows.py',
		]);
	});

	it('resolves imports beside a nested entry notebook and stops at the depth bound', () => {
		const modules = new Map(
			Array.from({ length: 12 }, (_, index) => [`apps/m${index}.py`, `import m${index + 1}\n`]),
		);
		const selected = localImportClosure({ path: 'apps/main.py', text: 'import m0' }, modules);
		expect(selected).toContain('apps/m7.py');
		expect(selected).not.toContain('apps/m8.py');
	});
});
