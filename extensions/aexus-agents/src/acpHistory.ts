/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HistoryEntry } from './runtime';

export interface AcpContentBlock {
	type?: string;
	text?: string;
	mimeType?: string;
	mediaType?: string;
	data?: string;
	path?: string;
	uri?: string;
	resource?: { uri?: string; mimeType?: string; blob?: string };
	attachment?: { attachmentId?: string; mediaType?: string; name?: string };
}

// ACP and OpenCode can return a file URI from a different host OS.
export function addHistoryAttachment(entry: HistoryEntry, uri: string | undefined, mime?: string): void {
	if (!uri) { return; }
	if (/^data:image\/[a-z0-9.+-]+;base64,./i.test(uri)) {
		(entry.images ??= []).push(uri);
		return;
	}
	if (uri.startsWith('file:')) {
		try {
			uri = fileURLToPath(uri, { windows: /^file:\/\/\/[a-z]:\//i.test(uri) });
		} catch { return; }
	}
	if (!path.posix.isAbsolute(uri) && !path.win32.isAbsolute(uri)) { return; }
	if (mime?.startsWith('image/') || (!mime && /\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(uri))) {
		(entry.images ??= []).push(uri);
	} else {
		(entry.files ??= []).push(uri);
	}
}

export function addAcpAttachments(entry: HistoryEntry, parts: AcpContentBlock[]): void {
	for (const part of parts) {
		if (part.type !== 'image' && part.type !== 'file' && part.type !== 'resource_link' && part.type !== 'resource') { continue; }
		const mime = part.mimeType ?? part.mediaType ?? part.resource?.mimeType;
		const data = part.data ?? part.resource?.blob;
		if (data && mime?.startsWith('image/')) {
			addHistoryAttachment(entry, `data:${mime};base64,${data}`);
		} else {
			addHistoryAttachment(entry, part.uri ?? part.path ?? part.resource?.uri, mime);
		}
	}
}

// DSH stores immutable objects outside the session log, keyed by SHA-256.
export async function addDshAttachments(entry: HistoryEntry, parts: AcpContentBlock[], home: string, remote: boolean): Promise<void> {
	const host = path.posix.isAbsolute(home) ? path.posix : path.win32;
	for (const part of parts) {
		if (!part.attachment) {
			if (part.type !== 'text') { addAcpAttachments(entry, [part]); }
			continue;
		}
		const { attachmentId, mediaType, name } = part.attachment;
		const hash = /^sha256:([0-9a-f]{64})$/.exec(attachmentId ?? '')?.[1];
		if (!hash) { continue; }
		const root = host.join(home, 'attachments', 'v1');
		if (part.type === 'image') {
			const file = host.join(root, 'objects', hash.slice(0, 2), hash);
			// Local objects have no extension. Preserve their native MIME for preview and editing.
			const data = !remote && mediaType?.startsWith('image/') && await readFile(file, 'base64').catch(() => undefined);
			(entry.images ??= []).push(data ? `data:${mediaType};base64,${data}` : file);
		} else if (part.type === 'file' && name && name !== '.' && name !== '..' && path.win32.basename(name) === name) {
			(entry.files ??= []).push(host.join(root, 'files', hash.slice(0, 2), hash, name));
		}
	}
}
