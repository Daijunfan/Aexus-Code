/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { SessionProgress } from './sessionActivity';

// App-server uses inProgress. The update_plan tool stores in_progress in rollouts.
export function codexPlan(plan: unknown): SessionProgress | undefined {
	if (!Array.isArray(plan)) { return undefined; }
	const steps: NonNullable<SessionProgress['steps']> = [];
	for (const item of plan) {
		const title = typeof item?.step === 'string' ? item.step.trim() : '';
		if (!title) { return undefined; }
		switch (item.status) {
			case 'completed': steps.push({ title, status: 'done' }); break;
			case 'inProgress': case 'in_progress': steps.push({ title, status: 'in_progress' }); break;
			case 'pending': steps.push({ title, status: 'pending' }); break;
			default: return undefined;
		}
	}
	return { steps, focus: steps.find(step => step.status === 'in_progress')?.title };
}
