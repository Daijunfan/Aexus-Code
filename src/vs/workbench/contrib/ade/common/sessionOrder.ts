/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
export function applySessionCardOrder<T extends { readonly id: string }>(
	sessions: readonly T[],
	savedOrder: readonly string[],
): T[] {
	if (sessions.length <= 1 || savedOrder.length === 0) {
		return [...sessions];
	}
	const byId = new Map<string, T>();
	for (const session of sessions) {
		byId.set(session.id, session);
	}
	const ordered: T[] = [];
	const seen = new Set<string>();
	for (const id of savedOrder) {
		if (seen.has(id)) {
			continue;
		}
		const match = byId.get(id);
		if (match) {
			seen.add(id);
			ordered.push(match);
		}
	}
	for (const session of sessions) {
		if (!seen.has(session.id)) {
			seen.add(session.id);
			ordered.push(session);
		}
	}
	return ordered;
}

export function reorderSessionCardIds(
	currentOrder: readonly string[],
	draggedId: string,
	targetId: string,
	insertAfter: boolean,
): string[] {
	if (!draggedId || !targetId || draggedId === targetId) {
		return [...currentOrder];
	}
	if (!currentOrder.includes(draggedId) || !currentOrder.includes(targetId)) {
		return [...currentOrder];
	}
	const withoutDragged = currentOrder.filter(id => id !== draggedId);
	const targetIndex = withoutDragged.indexOf(targetId);
	if (targetIndex < 0) {
		return [...currentOrder];
	}
	const insertIndex = insertAfter ? targetIndex + 1 : targetIndex;
	withoutDragged.splice(insertIndex, 0, draggedId);
	return withoutDragged;
}
