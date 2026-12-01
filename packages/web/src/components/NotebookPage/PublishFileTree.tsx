import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';

type FileNode = { kind: 'file'; name: string; path: string };
type FolderNode = {
	kind: 'folder';
	name: string;
	path: string;
	/** Every file path below this folder, at any depth. */
	files: string[];
	children: TreeNode[];
};
type TreeNode = FileNode | FolderNode;

const byKindThenName = (a: TreeNode, b: TreeNode) =>
	a.kind === b.kind
		? a.name < b.name
			? -1
			: a.name > b.name
				? 1
				: 0
		: a.kind === 'folder'
			? -1
			: 1;

/** Nests slash-separated paths into folders, sorted with folders first. */
export function buildFileTree(paths: readonly string[]): TreeNode[] {
	const root: FolderNode = { kind: 'folder', name: '', path: '', files: [], children: [] };
	const folders = new Map<string, FolderNode>([['', root]]);
	for (const path of paths) {
		const segments = path.split('/');
		let parent = root;
		for (let depth = 1; depth < segments.length; depth++) {
			const folderPath = segments.slice(0, depth).join('/');
			let folder = folders.get(folderPath);
			if (!folder) {
				folder = {
					kind: 'folder',
					name: segments[depth - 1],
					path: folderPath,
					files: [],
					children: [],
				};
				folders.set(folderPath, folder);
				parent.children.push(folder);
			}
			folder.files.push(path);
			parent = folder;
		}
		parent.children.push({ kind: 'file', name: segments.at(-1) ?? path, path });
	}
	for (const folder of folders.values()) folder.children.sort(byKindThenName);
	return root.children;
}

function ancestors(path: string): string[] {
	const segments = path.split('/');
	return segments.slice(1).map((_, depth) => segments.slice(0, depth + 1).join('/'));
}

/**
 * Workspace files as a collapsible tree. A folder's checkbox selects or clears every file below
 * it. Only folders holding a selected file start expanded, so large workspaces stay short.
 */
export function PublishFileTree({
	paths,
	chosen,
	onToggle,
}: {
	paths: readonly string[];
	chosen: ReadonlySet<string>;
	onToggle: (paths: readonly string[], checked: boolean) => void;
}) {
	const tree = useMemo(() => buildFileTree(paths), [paths]);
	const [expanded, setExpanded] = useState(
		() => new Set([...chosen].flatMap((path) => ancestors(path))),
	);
	const toggleFolder = (path: string) =>
		setExpanded((current) => {
			const next = new Set(current);
			if (!next.delete(path)) next.add(path);
			return next;
		});

	const renderNodes = (nodes: TreeNode[]) =>
		nodes.map((node) => {
			if (node.kind === 'file')
				return (
					<li key={node.path}>
						<label className="flex cursor-pointer items-center gap-2 break-all">
							<input
								type="checkbox"
								aria-label={node.path}
								checked={chosen.has(node.path)}
								onChange={(event) => onToggle([node.path], event.target.checked)}
							/>
							{node.name}
						</label>
					</li>
				);
			const selected = node.files.filter((path) => chosen.has(path)).length;
			const all = selected === node.files.length;
			const open = expanded.has(node.path);
			return (
				<li key={node.path}>
					<div className="flex items-center gap-2">
						<input
							type="checkbox"
							aria-label={`${node.path}/`}
							checked={all}
							ref={(input) => {
								if (input) input.indeterminate = selected > 0 && !all;
							}}
							onChange={(event) => onToggle(node.files, event.target.checked)}
						/>
						<button
							type="button"
							aria-label={node.path}
							aria-expanded={open}
							className="flex min-w-0 items-center gap-1 break-all rounded-sm text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring"
							onClick={() => toggleFolder(node.path)}
						>
							{open ? (
								<ChevronDown className="size-3.5 shrink-0" aria-hidden />
							) : (
								<ChevronRight className="size-3.5 shrink-0" aria-hidden />
							)}
							<Folder className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
							{node.name}
						</button>
						<span className="text-xs text-muted-foreground">
							{selected}/{node.files.length}
						</span>
					</div>
					{open && <ul className="mt-1 ml-6 flex flex-col gap-1">{renderNodes(node.children)}</ul>}
				</li>
			);
		});

	return <ul className="mt-1 flex max-h-60 flex-col gap-1 overflow-y-auto">{renderNodes(tree)}</ul>;
}
