import { decodeTime } from 'ulidx';
import { z } from 'zod';
import { MAX_WORKSPACE_BYTES, MAX_WORKSPACE_FILE_BYTES, MAX_WORKSPACE_FILES } from './constants';
import { isSafeWorkspacePath, isWorkspaceInternalPath } from './integrations/remoteWorkspace';
import { IntegrationIdSchema, NotebookIdSchema, UserIdSchema, VersionIdSchema } from './schema';
import { ulidString, utcTimestamp } from './stringFormats';

/**
 * Bounds on one public publication, counting the entry notebook and `pyproject.toml`: the same as
 * a notebook workspace, so a publication can hold everything the workspace can.
 */
export const PUBLIC_PUBLICATION_LIMITS = {
	maxFiles: MAX_WORKSPACE_FILES,
	maxFileBytes: MAX_WORKSPACE_FILE_BYTES,
	maxTotalBytes: MAX_WORKSPACE_BYTES,
} as const;

const MAX_PATH_BYTES = 512;
const MAX_IMPORT_DEPTH = 8;

export const PublicPublicationFileSchema = z.strictObject({
	path: z.string(),
	size_bytes: z.number().int().nonnegative(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type PublicPublicationFile = z.infer<typeof PublicPublicationFileSchema>;

export const ApprovedIntegrationSchema = z.strictObject({
	id: IntegrationIdSchema,
	name: z.string(),
	kind: z.string(),
	revision: z.string(),
});
export type ApprovedIntegration = z.infer<typeof ApprovedIntegrationSchema>;

export function approvalsCurrent(
	approved: readonly ApprovedIntegration[],
	live: readonly ApprovedIntegration[],
) {
	const byId = new Map(live.map((entry) => [entry.id, entry]));
	return (
		new Set(approved.map((entry) => entry.id)).size === approved.length &&
		approved.every(({ id, name, kind, revision }) => {
			const current = byId.get(id);
			return current?.revision === revision && current.name === name && current.kind === kind;
		})
	);
}

/** Immutable record of one approved publication; `files` lists every staged file. */
export const PublicPublicationManifestSchema = z.object({
	schema_version: z.literal(1),
	publication_id: ulidString(),
	notebook_id: NotebookIdSchema,
	version_id: VersionIdSchema,
	commit: z.string().optional(),
	entry_notebook: z.string(),
	files: z.array(PublicPublicationFileSchema).max(PUBLIC_PUBLICATION_LIMITS.maxFiles),
	approved_integrations: z.array(ApprovedIntegrationSchema).optional(),
	published_by: UserIdSchema,
	published_at: utcTimestamp(),
});
export type PublicPublicationManifest = z.infer<typeof PublicPublicationManifestSchema>;

/** When the published version was saved: version IDs embed their creation time. */
export function publicationVersionSavedAt(publication: { version_id: string }): string {
	return new Date(decodeTime(publication.version_id.slice('ver_'.length))).toISOString();
}

/** The notebook's active publication; the previous one is kept for starts already reading it. */
export const PublicPublicationHeadSchema = z.object({
	schema_version: z.literal(1),
	publication_id: ulidString(),
	// Legacy manifests are immutable. Preserve differing grant scopes until the next publish.
	legacy_approval: z
		.object({
			approved_integrations: z.array(ApprovedIntegrationSchema),
			excluded_grants: z.array(ulidString()),
			included_grants: z.array(ulidString()).optional(),
		})
		.optional(),
	integrations_blocked: z.boolean().optional(),
	previous_publication_id: ulidString().nullable(),
	updated_at: utcTimestamp(),
});
export type PublicPublicationHead = z.infer<typeof PublicPublicationHeadSchema>;

const GENERATED_SEGMENTS = new Set(['__pycache__', '__marimo__', '__pypackages__', 'node_modules']);
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Why a workspace path can never be published, or null when it can. */
export function publicPublicationPathProblem(path: string): string | null {
	if (!isSafeWorkspacePath(path) || new TextEncoder().encode(path).byteLength > MAX_PATH_BYTES)
		return 'is not a valid relative path';
	if (isWorkspaceInternalPath(path)) return 'is reserved';
	for (const segment of path.split('/')) {
		// Covers .env*, .git/, .venv/ and every other hidden file or directory.
		if (segment.startsWith('.')) return 'is hidden';
		if (GENERATED_SEGMENTS.has(segment) || /\.py[co]$/.test(segment)) return 'is generated';
		if (WINDOWS_DEVICE_NAME.test(segment)) return 'is reserved';
	}
	return null;
}

interface ImportStatement {
	level: number;
	module: string[];
	names: string[];
}

const IMPORT_STATEMENT = /^[ \t]*import[ \t]+([^\n#;]+)/gm;
const FROM_STATEMENT =
	/^[ \t]*from[ \t]+(\.*)[ \t]*([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n#;]*)/gm;
const IDENTIFIER = /^\w+$/;

function dottedName(value: string): string[] | null {
	const parts = value.split('.');
	return parts.every((part) => IDENTIFIER.test(part)) ? parts : null;
}

function importedNames(list: string): string[] {
	return list
		.replaceAll(/[()\\]/g, ' ')
		.split(',')
		.map((item) => item.trim().split(/\s+/)[0] ?? '')
		.filter((name) => IDENTIFIER.test(name));
}

const STRING_OR_COMMENT =
	/"""(?:\\[\s\S]|[^\\])*?"""|'''(?:\\[\s\S]|[^\\])*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|#[^\n]*/g;

/**
 * A line-based scan, not a parser: a miss only leaves a file unselected for the owner to tick.
 * Strings and comments are blanked first, so example code in Markdown cells is not followed.
 */
function scanImports(text: string): ImportStatement[] {
	const source = text
		.replaceAll(/\r\n?/g, '\n')
		.replaceAll(STRING_OR_COMMENT, (match) => match.replaceAll(/[^\n]/g, ''));
	const statements: ImportStatement[] = [];
	for (const [, list] of source.matchAll(IMPORT_STATEMENT)) {
		for (const item of list.split(',')) {
			const module = dottedName(item.trim().split(/\s+/)[0] ?? '');
			if (module) statements.push({ level: 0, module, names: [] });
		}
	}
	for (const [, dots, name, list] of source.matchAll(FROM_STATEMENT)) {
		const module = name ? dottedName(name) : [];
		if (module && (dots.length > 0 || module.length > 0))
			statements.push({ level: dots.length, module, names: importedNames(list) });
	}
	return statements;
}

function directoryOf(path: string): string {
	return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

function join(base: string, parts: string[]): string {
	return [...(base ? [base] : []), ...parts].join('/');
}

function candidatePaths(statement: ImportStatement, from: string, roots: string[]): string[] {
	let bases = roots;
	if (statement.level > 0) {
		const segments = directoryOf(from).split('/').filter(Boolean);
		if (statement.level - 1 > segments.length) return [];
		bases = [segments.slice(0, segments.length - (statement.level - 1)).join('/')];
	}
	const paths: string[] = [];
	for (const base of bases) {
		const { module } = statement;
		for (let length = 1; length <= module.length; length++) {
			const prefix = module.slice(0, length);
			paths.push(join(base, [...prefix, '__init__.py']));
			if (length === module.length) paths.push(`${join(base, prefix)}.py`);
		}
		for (const name of statement.names) {
			paths.push(
				`${join(base, [...module, name])}.py`,
				join(base, [...module, name, '__init__.py']),
			);
		}
	}
	return paths;
}

/**
 * Local `.py` modules and packages the entry notebook imports, followed recursively. `modules`
 * maps each candidate workspace path to its text; absolute imports resolve against the entry
 * notebook's directory, the workspace root and `src/`, as they do in the sandbox.
 */
export function localImportClosure(
	entry: { path: string; text: string },
	modules: ReadonlyMap<string, string>,
): string[] {
	// `src/` covers the common src layout, where the project installs its package from `src/`.
	const roots = [...new Set([directoryOf(entry.path), '', 'src'])];
	const selected = new Set<string>();
	const queue = [{ ...entry, depth: 0 }];
	for (let next = queue.shift(); next; next = queue.shift()) {
		for (const statement of scanImports(next.text)) {
			for (const path of candidatePaths(statement, next.path, roots)) {
				const text = modules.get(path);
				if (text === undefined || path === entry.path || selected.has(path)) continue;
				if (selected.size >= PUBLIC_PUBLICATION_LIMITS.maxFiles) return [...selected].sort();
				selected.add(path);
				if (next.depth + 1 < MAX_IMPORT_DEPTH) queue.push({ path, text, depth: next.depth + 1 });
			}
		}
	}
	return [...selected].sort();
}
