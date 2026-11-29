/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { PdfPreviewProvider } from './pdfPreviewProvider';

export function activate(context: vscode.ExtensionContext): void {
	const provider = new PdfPreviewProvider(context.extensionUri);

	context.subscriptions.push(
		provider,
		vscode.window.registerCustomEditorProvider(
			PdfPreviewProvider.viewType,
			provider,
			{
				webviewOptions: {
					retainContextWhenHidden: true,
				},
				supportsMultipleEditorsPerDocument: true,
			}
		),
		vscode.commands.registerCommand('aexus.pdfPreview.reload', async () => {
			await provider.reloadActivePanels();
		})
	);
}

export function deactivate(): void {
	// All resources are cleaned up via context.subscriptions
}
