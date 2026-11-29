/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

(function () {
	'use strict';

	const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
	const boot = window.__AEXUS_PDF_BOOT__ || {};

	const els = {
		btnPrev: document.getElementById('btn-prev'),
		btnNext: document.getElementById('btn-next'),
		pageInput: document.getElementById('page-input'),
		pageCount: document.getElementById('page-count'),
		btnZoomOut: document.getElementById('btn-zoom-out'),
		btnZoomIn: document.getElementById('btn-zoom-in'),
		btnFitWidth: document.getElementById('btn-fit-width'),
		zoomLabel: document.getElementById('zoom-label'),
		btnInvert: document.getElementById('btn-invert'),
		btnReload: document.getElementById('btn-reload'),
		statusBadge: document.getElementById('status-badge'),
		fallbackBanner: document.getElementById('fallback-banner'),
		errorBanner: document.getElementById('error-banner'),
		viewerContainer: document.getElementById('viewer-container'),
		pagesContainer: document.getElementById('pages-container'),
	};

	const MIN_ZOOM = 0.25;
	const MAX_ZOOM = 5.0;
	const ZOOM_STEP = 0.15;

	const persisted = vscode && typeof vscode.getState === 'function' ? vscode.getState() : null;
	let state = Object.assign(
		{ page: 1, scrollTop: 0, scrollLeft: 0, zoom: 1, fitWidth: true, invertMode: false },
		boot.initialState || {},
		persisted || {}
	);

	let currentBytes = null;
	let currentFileName = '';
	let currentPdfDoc = null;
	let fallbackDoc = null;
	let numPages = 0;
	let renderGeneration = 0;
	let scrollSyncTimer = null;
	let isRestoringScroll = false;
	let pdfjsLoadPromise = null;

	function setStatus(text, isReloading) {
		if (!els.statusBadge) {
			return;
		}
		els.statusBadge.textContent = text;
		els.statusBadge.classList.toggle('status-reloading', Boolean(isReloading));
	}

	function showError(message) {
		if (!els.errorBanner) {
			return;
		}
		if (message) {
			els.errorBanner.textContent = message;
			els.errorBanner.classList.remove('hidden');
		} else {
			els.errorBanner.textContent = '';
			els.errorBanner.classList.add('hidden');
		}
	}

	function showFallbackBanner(message) {
		if (!els.fallbackBanner) {
			return;
		}
		if (message) {
			els.fallbackBanner.textContent = message;
			els.fallbackBanner.classList.remove('hidden');
		} else {
			els.fallbackBanner.textContent = '';
			els.fallbackBanner.classList.add('hidden');
		}
	}

	function clamp(val, min, max) {
		return Math.min(max, Math.max(min, val));
	}

	function syncToolbar() {
		if (els.pageInput) {
			els.pageInput.value = String(state.page);
			els.pageInput.max = String(Math.max(1, numPages));
		}
		if (els.pageCount) {
			els.pageCount.textContent = numPages > 0 ? String(numPages) : '-';
		}
		if (els.zoomLabel) {
			els.zoomLabel.textContent = state.fitWidth ? 'Fit' : `${Math.round(state.zoom * 100)}%`;
		}
		if (els.btnFitWidth) {
			els.btnFitWidth.classList.toggle('active', Boolean(state.fitWidth));
		}
		if (els.btnInvert) {
			els.btnInvert.classList.toggle('active', Boolean(state.invertMode));
		}
		document.body.classList.toggle('pdf-invert', Boolean(state.invertMode));
	}

	function persistAndNotifyState() {
		if (vscode && typeof vscode.setState === 'function') {
			vscode.setState(state);
		}
		if (vscode && typeof vscode.postMessage === 'function') {
			vscode.postMessage({
				type: 'stateChanged',
				state: {
					page: state.page,
					scrollTop: state.scrollTop,
					scrollLeft: state.scrollLeft,
					zoom: state.zoom,
					fitWidth: state.fitWidth,
					invertMode: state.invertMode,
				},
			});
		}
	}

	function base64ToUint8Array(base64) {
		const binary = atob(base64);
		const len = binary.length;
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	}

	/**
	 * Attempt to load vendored pdf.js if present; resolves to window.pdfjsLib or null.
	 */
	function ensurePdfJs() {
		if (window.pdfjsLib) {
			return Promise.resolve(window.pdfjsLib);
		}
		if (pdfjsLoadPromise) {
			return pdfjsLoadPromise;
		}
		if (!boot.pdfjsVendorUri) {
			pdfjsLoadPromise = Promise.resolve(null);
			return pdfjsLoadPromise;
		}
		pdfjsLoadPromise = new Promise((resolve) => {
			const script = document.createElement('script');
			script.src = boot.pdfjsVendorUri;
			script.async = true;
			script.onload = () => {
				const lib = window.pdfjsLib || null;
				if (lib && lib.GlobalWorkerOptions && boot.pdfjsWorkerUri) {
					lib.GlobalWorkerOptions.workerSrc = boot.pdfjsWorkerUri;
				}
				resolve(lib);
			};
			script.onerror = () => {
				resolve(null);
			};
			document.head.appendChild(script);
		});
		return pdfjsLoadPromise;
	}

	/**
	 * Lightweight pure-JS PDF metadata & page parser used as a graceful fallback
	 * when pdfjs-dist is not vendored under media/vendor/.
	 */
	function parseFallbackPdf(bytes, fileName) {
		const decoder = new TextDecoder('latin1');
		const raw = decoder.decode(bytes);
		const versionMatch = raw.match(/%PDF-(\d+\.\d+)/);
		const pdfVersion = versionMatch ? versionMatch[1] : '1.4';

		// Count /Type /Page objects (excluding /Type /Pages)
		const pageMatches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
		let pageCount = pageMatches ? pageMatches.length : 0;
		if (pageCount === 0) {
			const countMatch = raw.match(/\/Count\s+(\d+)/);
			pageCount = countMatch ? Math.max(1, parseInt(countMatch[1], 10)) : 1;
		}

		// Parse first MediaBox [x1 y1 x2 y2]
		let widthPt = 612;
		let heightPt = 792;
		const mediaBoxMatch = raw.match(/\/MediaBox\s*\[\s*([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s+([\d.-]+)\s*\]/);
		if (mediaBoxMatch) {
			const w = Math.abs(parseFloat(mediaBoxMatch[3]) - parseFloat(mediaBoxMatch[1]));
			const h = Math.abs(parseFloat(mediaBoxMatch[4]) - parseFloat(mediaBoxMatch[2]));
			if (w >= 72 && h >= 72 && w <= 5000 && h <= 5000) {
				widthPt = w;
				heightPt = h;
			}
		}

		const titleMatch = raw.match(/\/Title\s*\(([^)]{1,200})\)/);
		const title = titleMatch ? titleMatch[1] : fileName;

		// Extract simple uncompressed literal text runs from BT ... ET blocks
		const extractedLines = [];
		const tjRegex = /\(([^()\\]{2,200})\)\s*Tj/g;
		let m;
		while ((m = tjRegex.exec(raw)) !== null && extractedLines.length < 40) {
			const clean = m[1].replace(/[^\x20-\x7E]/g, ' ').trim();
			if (clean) {
				extractedLines.push(clean);
			}
		}

		return {
			fileName,
			title,
			pdfVersion,
			pageCount,
			widthPt,
			heightPt,
			byteLength: bytes.byteLength,
			extractedText: extractedLines.join('\n'),
		};
	}

	function computeScaleForWidth(pageWidthPt) {
		if (!state.fitWidth) {
			return state.zoom;
		}
		const containerWidth = els.viewerContainer ? els.viewerContainer.clientWidth - 48 : 800;
		const safeWidth = Math.max(200, containerWidth);
		return clamp(safeWidth / pageWidthPt, MIN_ZOOM, MAX_ZOOM);
	}

	async function renderWithPdfJs(pdfDoc, gen) {
		els.pagesContainer.textContent = '';
		const dpr = window.devicePixelRatio || 1;

		for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
			if (gen !== renderGeneration) {
				return;
			}
			const page = await pdfDoc.getPage(pageNum);
			if (gen !== renderGeneration) {
				return;
			}
			const baseViewport = page.getViewport({ scale: 1 });
			const scale = computeScaleForWidth(baseViewport.width);
			if (state.fitWidth && pageNum === 1) {
				state.zoom = scale;
			}
			const viewport = page.getViewport({ scale });

			const wrapper = document.createElement('div');
			wrapper.className = 'pdf-page-wrapper';
			wrapper.dataset.pageNumber = String(pageNum);
			wrapper.style.width = `${Math.floor(viewport.width)}px`;
			wrapper.style.height = `${Math.floor(viewport.height)}px`;

			const canvas = document.createElement('canvas');
			canvas.className = 'pdf-page-canvas';
			canvas.width = Math.floor(viewport.width * dpr);
			canvas.height = Math.floor(viewport.height * dpr);
			wrapper.appendChild(canvas);

			const textLayerDiv = document.createElement('div');
			textLayerDiv.className = 'textLayer';
			textLayerDiv.style.setProperty('--scale-factor', String(scale));
			wrapper.appendChild(textLayerDiv);

			els.pagesContainer.appendChild(wrapper);

			const ctx = canvas.getContext('2d');
			if (ctx) {
				ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
				await page.render({ canvasContext: ctx, viewport }).promise;
			}

			// Render selectable TextLayer when pdf.js exposes renderTextLayer or TextLayer
			try {
				const textContent = await page.getTextContent();
				if (gen !== renderGeneration) {
					return;
				}
				if (window.pdfjsLib && typeof window.pdfjsLib.renderTextLayer === 'function') {
					await window.pdfjsLib.renderTextLayer({
						textContentSource: textContent,
						container: textLayerDiv,
						viewport,
					}).promise;
				} else if (window.pdfjsLib && typeof window.pdfjsLib.TextLayer === 'function') {
					const layer = new window.pdfjsLib.TextLayer({
						textContentSource: textContent,
						container: textLayerDiv,
						viewport,
					});
					await layer.render();
				}
			} catch {
				// Non-fatal: canvas is already rendered
			}
		}
	}

	function renderFallbackPages(doc, gen) {
		if (gen !== renderGeneration) {
			return;
		}
		els.pagesContainer.textContent = '';
		const dpr = window.devicePixelRatio || 1;
		const scale = computeScaleForWidth(doc.widthPt);
		if (state.fitWidth) {
			state.zoom = scale;
		}

		const cssWidth = Math.floor(doc.widthPt * scale);
		const cssHeight = Math.floor(doc.heightPt * scale);

		for (let pageNum = 1; pageNum <= doc.pageCount; pageNum++) {
			const wrapper = document.createElement('div');
			wrapper.className = 'pdf-page-wrapper';
			wrapper.dataset.pageNumber = String(pageNum);
			wrapper.style.width = `${cssWidth}px`;
			wrapper.style.height = `${cssHeight}px`;

			const canvas = document.createElement('canvas');
			canvas.className = 'pdf-page-canvas';
			canvas.width = Math.floor(cssWidth * dpr);
			canvas.height = Math.floor(cssHeight * dpr);

			const ctx = canvas.getContext('2d');
			if (ctx) {
				ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
				ctx.fillStyle = '#ffffff';
				ctx.fillRect(0, 0, cssWidth, cssHeight);

				ctx.strokeStyle = '#e5e7eb';
				ctx.lineWidth = 1;
				ctx.strokeRect(16 * scale, 16 * scale, cssWidth - 32 * scale, cssHeight - 32 * scale);

				ctx.fillStyle = '#111827';
				ctx.font = `600 ${Math.max(12, Math.round(16 * scale))}px -apple-system, BlinkMacSystemFont, sans-serif`;
				ctx.fillText(doc.title || doc.fileName, 36 * scale, 56 * scale);

				ctx.fillStyle = '#6b7280';
				ctx.font = `${Math.max(10, Math.round(11 * scale))}px -apple-system, BlinkMacSystemFont, sans-serif`;
				ctx.fillText(
					`Page ${pageNum} of ${doc.pageCount}  •  PDF ${doc.pdfVersion}  •  ${(doc.byteLength / 1024).toFixed(1)} KB`,
					36 * scale,
					78 * scale
				);
			}

			wrapper.appendChild(canvas);

			if (pageNum === 1 && doc.extractedText) {
				const textDiv = document.createElement('div');
				textDiv.className = 'fallback-text-layer';
				textDiv.textContent = doc.extractedText;
				wrapper.appendChild(textDiv);
			}

			els.pagesContainer.appendChild(wrapper);
		}
	}

	function restoreScrollAndPage(targetState, preserveScroll) {
		if (!els.viewerContainer) {
			return;
		}
		isRestoringScroll = true;
		requestAnimationFrame(() => {
			if (preserveScroll) {
				els.viewerContainer.scrollTop = targetState.scrollTop;
				els.viewerContainer.scrollLeft = targetState.scrollLeft;
			} else {
				scrollToPage(targetState.page, false);
			}
			requestAnimationFrame(() => {
				isRestoringScroll = false;
			});
		});
	}

	function scrollToPage(pageNum, notify) {
		const clamped = clamp(pageNum, 1, Math.max(1, numPages));
		state.page = clamped;
		syncToolbar();
		const target = els.pagesContainer.querySelector(`[data-page-number="${clamped}"]`);
		if (target && els.viewerContainer) {
			els.viewerContainer.scrollTop = Math.max(0, target.offsetTop - 12);
			state.scrollTop = els.viewerContainer.scrollTop;
		}
		if (notify !== false) {
			persistAndNotifyState();
		}
	}

	function detectCurrentPageFromScroll() {
		if (!els.viewerContainer || !els.pagesContainer) {
			return state.page;
		}
		const viewportMid = els.viewerContainer.scrollTop + els.viewerContainer.clientHeight * 0.35;
		const pages = els.pagesContainer.children;
		for (let i = 0; i < pages.length; i++) {
			const el = pages[i];
			const top = el.offsetTop;
			const bottom = top + el.offsetHeight;
			if (viewportMid >= top && viewportMid <= bottom) {
				return i + 1;
			}
		}
		return state.page;
	}

	async function rerenderCurrentDocument(preserveScroll) {
		const gen = ++renderGeneration;
		const snapshot = Object.assign({}, state);
		if (currentPdfDoc) {
			await renderWithPdfJs(currentPdfDoc, gen);
		} else if (fallbackDoc) {
			renderFallbackPages(fallbackDoc, gen);
		}
		if (gen === renderGeneration) {
			syncToolbar();
			restoreScrollAndPage(snapshot, preserveScroll);
		}
	}

	async function loadDocument(msg) {
		showError('');
		setStatus('Rendering...', true);
		const gen = ++renderGeneration;

		try {
			currentBytes = base64ToUint8Array(msg.dataBase64 || '');
			currentFileName = msg.fileName || 'document.pdf';

			if (msg.state) {
				state = Object.assign({}, state, msg.state);
			}

			const pdfjsLib = await ensurePdfJs();
			if (gen !== renderGeneration) {
				return;
			}

			if (pdfjsLib && typeof pdfjsLib.getDocument === 'function') {
				showFallbackBanner('');
				const loadingTask = pdfjsLib.getDocument({ data: currentBytes.slice() });
				currentPdfDoc = await loadingTask.promise;
				fallbackDoc = null;
				numPages = currentPdfDoc.numPages;
				state.page = clamp(state.page, 1, Math.max(1, numPages));
				await renderWithPdfJs(currentPdfDoc, gen);
			} else {
				currentPdfDoc = null;
				fallbackDoc = parseFallbackPdf(currentBytes, currentFileName);
				numPages = fallbackDoc.pageCount;
				state.page = clamp(state.page, 1, Math.max(1, numPages));
				showFallbackBanner('pdf.js is not vendored in media/vendor/; showing built-in Canvas fallback preview.');
				renderFallbackPages(fallbackDoc, gen);
			}

			if (gen !== renderGeneration) {
				return;
			}

			syncToolbar();
			restoreScrollAndPage(state, Boolean(msg.preserveState));
			persistAndNotifyState();
			setStatus(msg.preserveState ? `Reloaded (v${msg.version || 1})` : `${numPages}p`, false);
		} catch (err) {
			const message = err && err.message ? err.message : String(err);
			showError(`Unable to render PDF: ${message}`);
			setStatus('Error', false);
			if (vscode && typeof vscode.postMessage === 'function') {
				vscode.postMessage({ type: 'renderError', message });
			}
		}
	}

	// Toolbar & keyboard bindings
	els.btnPrev.addEventListener('click', () => scrollToPage(state.page - 1));
	els.btnNext.addEventListener('click', () => scrollToPage(state.page + 1));

	els.pageInput.addEventListener('change', () => {
		const parsed = parseInt(els.pageInput.value, 10);
		if (Number.isFinite(parsed)) {
			scrollToPage(parsed);
		} else {
			syncToolbar();
		}
	});

	els.btnZoomIn.addEventListener('click', () => {
		state.fitWidth = false;
		state.zoom = clamp(Math.round((state.zoom + ZOOM_STEP) * 100) / 100, MIN_ZOOM, MAX_ZOOM);
		persistAndNotifyState();
		void rerenderCurrentDocument(true);
	});

	els.btnZoomOut.addEventListener('click', () => {
		state.fitWidth = false;
		state.zoom = clamp(Math.round((state.zoom - ZOOM_STEP) * 100) / 100, MIN_ZOOM, MAX_ZOOM);
		persistAndNotifyState();
		void rerenderCurrentDocument(true);
	});

	els.btnFitWidth.addEventListener('click', () => {
		state.fitWidth = !state.fitWidth;
		persistAndNotifyState();
		void rerenderCurrentDocument(true);
	});

	els.btnInvert.addEventListener('click', () => {
		state.invertMode = !state.invertMode;
		syncToolbar();
		persistAndNotifyState();
	});

	els.btnReload.addEventListener('click', () => {
		setStatus('Reloading...', true);
		if (vscode && typeof vscode.postMessage === 'function') {
			vscode.postMessage({ type: 'requestReload' });
		}
	});

	els.viewerContainer.addEventListener('scroll', () => {
		if (isRestoringScroll) {
			return;
		}
		state.scrollTop = els.viewerContainer.scrollTop;
		state.scrollLeft = els.viewerContainer.scrollLeft;
		const detectedPage = detectCurrentPageFromScroll();
		if (detectedPage !== state.page) {
			state.page = detectedPage;
			syncToolbar();
		}
		if (scrollSyncTimer) {
			clearTimeout(scrollSyncTimer);
		}
		scrollSyncTimer = setTimeout(() => {
			scrollSyncTimer = null;
			persistAndNotifyState();
		}, 120);
	}, { passive: true });

	window.addEventListener('resize', () => {
		if (state.fitWidth && (currentPdfDoc || fallbackDoc)) {
			void rerenderCurrentDocument(true);
		}
	});

	window.addEventListener('keydown', (e) => {
		if (document.activeElement === els.pageInput) {
			return;
		}
		if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
			e.preventDefault();
			scrollToPage(state.page - 1);
		} else if (e.key === 'ArrowRight' || e.key === 'PageDown') {
			e.preventDefault();
			scrollToPage(state.page + 1);
		} else if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+')) {
			e.preventDefault();
			els.btnZoomIn.click();
		} else if ((e.metaKey || e.ctrlKey) && e.key === '-') {
			e.preventDefault();
			els.btnZoomOut.click();
		} else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
			e.preventDefault();
			state.fitWidth = true;
			persistAndNotifyState();
			void rerenderCurrentDocument(true);
		}
	});

	window.addEventListener('message', (event) => {
		const msg = event.data;
		if (!msg || typeof msg.type !== 'string') {
			return;
		}
		switch (msg.type) {
			case 'loadPdf':
				void loadDocument(msg);
				break;
			case 'reloadPending':
				setStatus('Updating...', true);
				break;
			case 'loadError':
				showError(msg.message || 'Failed to load PDF.');
				setStatus('Error', false);
				break;
		}
	});

	syncToolbar();
	if (vscode && typeof vscode.postMessage === 'function') {
		vscode.postMessage({ type: 'ready' });
	}
})();
