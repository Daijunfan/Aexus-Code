/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Event } from '../../../../../base/common/event.js';
import { IAetherConnection } from '../../../../../platform/ade/common/aetherTransport.js';

interface Request {
	method: string;
	path: string;
	body?: { name: string; folder_uri?: string; repo_root?: string; host_id?: string };
}

export function createCatalogTestConnection(): IAetherConnection {
	const catalogPath = '/api/v1/projects';
	const projects = new Map<string, { project_id: string; workspace_id: string; name: string; repo_root: string; folder_uri: string; host_id: string }>();
	let serial = 0;
	function handle({ method, path, body }: Request): unknown {
		if (path === catalogPath && method === 'POST') {
			assert.ok(body?.repo_root && body.folder_uri && body.host_id && body.name);
			const projectId = 'project-' + ++serial;
			projects.set(projectId, { project_id: projectId, workspace_id: 'ws-' + serial, name: body.name, repo_root: body.repo_root, folder_uri: body.folder_uri, host_id: body.host_id });
			return { ok: true, project_id: projectId };
		}
		if (path === catalogPath && method === 'GET') {
			return {
				projects: [...projects.values()].map(({ project_id, workspace_id, name, repo_root }, sort_order) => ({ project_id, workspace_id, name, repo_root, sort_order, created_at_ms: 1, updated_at_ms: 1 })),
				workspaces: [...projects.values()].map(({ workspace_id, folder_uri }) => ({ workspace_id, folder_uri }))
			};
		}
		const [id, suffix] = path.slice(catalogPath.length + 1).split('/');
		const project = projects.get(id);
		assert.ok(project, 'expected an existing Aether project');
		if (suffix === 'snapshot' && method === 'GET') {
			return { snapshot: {
				units: [{ unit_id: 'unit-review', name: 'Review', parent_id: 'root', role_summary: 'Checks patches', worktree_scope_id: 'scope-1', detail: { kind: 'leaf', engine: 'claude', session_phase: 'unstarted', host_id: project.host_id } }],
				worktrees: [{ scope_id: 'scope-1', host_id: project.host_id, repo_path: project.repo_root, root_unit_id: 'root' }]
			} };
		}
		if (!suffix && method === 'PATCH') {
			assert.ok(body?.name);
			project.name = body.name;
			return { ok: true };
		}
		if (!suffix && method === 'DELETE') {
			projects.delete(id);
			return { ok: true };
		}
		throw Error('Unexpected project catalog request: ' + method + ' ' + path);
	}
	return { _serviceBrand: undefined, channel: {
		listen: () => Event.None,
		call: async <T>(command: string, arg?: unknown) => {
			assert.strictEqual(command, 'request');
			return handle(arg as Request) as T;
		}
	} };
}
