(() => {
	'use strict';

	const CC = (globalThis.ClaudeCounter = globalThis.ClaudeCounter || {});
	if (CC.__started) return;
	CC.__started = true;

	function getConversationId() {
		const match = window.location.pathname.match(/\/chat\/([^/?]+)/);
		return match ? match[1] : null;
	}

	function getOrgIdFromCookie() {
		try {
			return document.cookie
				.split('; ')
				.find((row) => row.startsWith('lastActiveOrg='))
				?.split('=')[1] || null;
		} catch {
			return null;
		}
	}

	function waitForElement(selector, timeoutMs) {
		return new Promise((resolve) => {
			const existing = document.querySelector(selector);
			if (existing) {
				resolve(existing);
				return;
			}

			let timeoutId;
			const observer = new MutationObserver(() => {
				const el = document.querySelector(selector);
				if (el) {
					if (timeoutId) clearTimeout(timeoutId);
					observer.disconnect();
					resolve(el);
				}
			});

			observer.observe(document.body, { childList: true, subtree: true });

			if (timeoutMs) {
				timeoutId = setTimeout(() => {
					observer.disconnect();
					resolve(null);
				}, timeoutMs);
			}
		});
	}

	CC.waitForElement = waitForElement;

	function observeUrlChanges(callback) {
		let lastPath = window.location.pathname;

		const fireIfChanged = () => {
			const current = window.location.pathname;
			if (current !== lastPath) {
				lastPath = current;
				callback();
			}
		};

		window.addEventListener('cc:urlchange', fireIfChanged);
		window.addEventListener('popstate', fireIfChanged);

		return () => {
			window.removeEventListener('cc:urlchange', fireIfChanged);
			window.removeEventListener('popstate', fireIfChanged);
		};
	}

	function parseUsageFromUsageEndpoint(raw) {
		if (!raw || typeof raw !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization));
			const resets_at = typeof w.resets_at === 'string' ? w.resets_at : null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.five_hour, 5);
		const sevenDay = normalizeWindow(raw.seven_day, 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	function parseUsageFromMessageLimit(raw) {
		if (!raw?.windows || typeof raw.windows !== 'object') return null;

		const normalizeWindow = (w, hours) => {
			if (!w || typeof w !== 'object') return null;
			if (typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) return null;
			const utilization = Math.max(0, Math.min(100, w.utilization * 100));
			const resets_at = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)
				? new Date(w.resets_at * 1000).toISOString()
				: null;
			return { utilization, resets_at, window_hours: hours };
		};

		const fiveHour = normalizeWindow(raw.windows['5h'], 5);
		const sevenDay = normalizeWindow(raw.windows['7d'], 24 * 7);

		if (!fiveHour && !sevenDay) return null;
		return { five_hour: fiveHour, seven_day: sevenDay };
	}

	let currentConversationId = null;
	let currentOrgId = null;

	let usageState = null;
	let usageResetMs = { five_hour: null, seven_day: null };
	let lastUsageSseMs = 0;
	let usageFetchInFlight = false;
	let lastUsageUpdateMs = 0;
	const rolloverHandledForResetMs = { five_hour: null, seven_day: null };

	const ui = new CC.ui.CounterUI({
		onUsageRefresh: async () => {
			await refreshUsage();
		}
	});
	ui.initialize();

	const bridgeReady = CC.injectBridgeOnce();

	let usageBroadcast = null;

	function applyUsageUpdate(normalized, source) {
		if (!normalized) return;
		const now = Date.now();
		usageState = normalized;
		lastUsageUpdateMs = now;
		if (source === 'sse') lastUsageSseMs = now;
		usageResetMs.five_hour = normalized.five_hour?.resets_at ? Date.parse(normalized.five_hour.resets_at) : null;
		usageResetMs.seven_day = normalized.seven_day?.resets_at ? Date.parse(normalized.seven_day.resets_at) : null;
		ui.setUsage(normalized);
		try { localStorage.setItem('cc_usage', JSON.stringify(normalized)); localStorage.setItem('cc_usage_at', String(Date.now())); } catch {}
		if (source !== 'broadcast' && source !== 'storage') {
			try { usageBroadcast?.postMessage({ type: 'usage', usage: normalized }); } catch {}
		}
	}

	function updateOrgIdIfNeeded(newOrgId) {
		if (newOrgId && typeof newOrgId === 'string' && newOrgId !== currentOrgId) {
			currentOrgId = newOrgId;
		}
	}

	async function refreshUsage() {
		await bridgeReady;
		if (usageFetchInFlight) return;
		usageFetchInFlight = true;
		let raw;
		try {
			raw = await CC.bridge.requestUsage();
		} catch {
			return;
		} finally {
			usageFetchInFlight = false;
		}
		const parsed = parseUsageFromUsageEndpoint(raw) || parseUsageFromMessageLimit(raw);
		applyUsageUpdate(parsed, 'usage');
	}

	async function refreshConversation() {
		await bridgeReady;
		if (!currentConversationId) {
			ui.setConversationMetrics();
			return;
		}

		const orgId = currentOrgId || getOrgIdFromCookie();
		if (!orgId) return;
		updateOrgIdIfNeeded(orgId);

		try {
			await CC.bridge.requestConversation(orgId, currentConversationId);
		} catch {
		}
	}

	function handleGenerationStart() {
		if (!currentConversationId) return;
		ui.setPendingCache(true);
	}

	async function handleConversationPayload({ orgId, conversationId, data }) {
		if (!conversationId || conversationId !== currentConversationId) return;
		updateOrgIdIfNeeded(orgId);
		if (!usageState) refreshUsage();
		if (!data) return;

		const metrics = await CC.tokens.computeConversationMetrics(data);
		ui.setConversationMetrics({ totalTokens: metrics.totalTokens, cachedUntil: metrics.cachedUntil });
	}

	function handleMessageLimit(messageLimit) {
		const parsed = parseUsageFromMessageLimit(messageLimit);
		applyUsageUpdate(parsed, 'sse');
	}

	function handleUsage({ orgId, data }) {
		updateOrgIdIfNeeded(orgId);
		const parsed = parseUsageFromUsageEndpoint(data) || parseUsageFromMessageLimit(data);
		if (parsed) applyUsageUpdate(parsed, 'usage');
	}

	CC.bridge.on('cc:generation_start', handleGenerationStart);
	CC.bridge.on('cc:conversation', handleConversationPayload);
	CC.bridge.on('cc:message_limit', handleMessageLimit);
	CC.bridge.on('cc:usage', handleUsage);
	CC.bridge.on('cc:org_detected', ({ orgId }) => {
		if (currentOrgId) return;
		updateOrgIdIfNeeded(orgId);
		if (!usageState) refreshUsage();
	});

	try {
		if (typeof BroadcastChannel !== 'undefined') {
			usageBroadcast = new BroadcastChannel('cc_usage_sync');
			usageBroadcast.onmessage = (e) => {
				if (e.data?.type === 'usage' && e.data?.usage) {
					applyUsageUpdate(e.data.usage, 'broadcast');
					ui.attachUsageLine();
					if (usageState) ui.setUsage(usageState);
				}
			};
		}
	} catch {}

	window.addEventListener('storage', (e) => {
		if (e.key !== 'cc_usage' || !e.newValue || usageBroadcast) return;
		try {
			applyUsageUpdate(JSON.parse(e.newValue), 'storage');
			ui.attachUsageLine();
			if (usageState) ui.setUsage(usageState);
		} catch {}
	});

	function revalidateIfStale() {
		if (document.hidden) return;
		if (usageState && Date.now() - lastUsageUpdateMs < 5 * 60 * 1000) return;
		refreshUsage();
	}

	document.addEventListener('visibilitychange', () => {
		if (!document.hidden) {
			revalidateIfStale();
			if (usageState) {
				ui.attachUsageLine();
				ui.setUsage(usageState);
			}
		}
	});
	window.addEventListener('focus', revalidateIfStale);

	async function handleUrlChange() {
		currentConversationId = getConversationId();

		waitForElement(CC.DOM.CHAT_MENU_TRIGGER, 60000).then((el) => {
			if (el) ui.attachHeader();
		});

		updateOrgIdIfNeeded(getOrgIdFromCookie());

		if (!currentConversationId) {
			ui.setConversationMetrics();
			if (!usageState) await refreshUsage();
		} else {
			await refreshConversation();
			if (!usageState) await refreshUsage();
		}

		waitForElement('.ProseMirror', 60000).then((el) => {
			if (el) {
				ui.attachUsageLine();
				if (usageState) ui.setUsage(usageState);
			}
		});
	}

	const unobserveUrl = observeUrlChanges(handleUrlChange);
	window.addEventListener('beforeunload', () => {
		unobserveUrl();
		try { usageBroadcast?.close(); } catch {}
	});

	let branchObserver = null;
	document.addEventListener('click', (e) => {
		if (!currentConversationId) return;
		const btn = e.target.closest('button[aria-label="Previous"], button[aria-label="Next"]');
		if (!btn) return;

		const container = btn.closest('.inline-flex');
		const spans = container?.querySelectorAll('span') || [];
		const indicator = Array.from(spans).find((s) => /^\d+\s*\/\s*\d+$/.test(s.textContent.trim()));
		if (!indicator) return;

		const originalText = indicator.textContent;

		if (branchObserver) branchObserver.disconnect();

		branchObserver = new MutationObserver(() => {
			if (indicator.textContent !== originalText) {
				branchObserver.disconnect();
				branchObserver = null;
				refreshConversation();
			}
		});

		branchObserver.observe(indicator, { childList: true, characterData: true, subtree: true });

		setTimeout(() => {
			if (branchObserver) {
				branchObserver.disconnect();
				branchObserver = null;
			}
		}, 60000);
	});

	try {
		const _cached = JSON.parse(localStorage.getItem('cc_usage') || 'null');
		if (_cached) {
			const _r5 = _cached.five_hour?.resets_at ? Date.parse(_cached.five_hour.resets_at) : 0;
			const _r7 = _cached.seven_day?.resets_at ? Date.parse(_cached.seven_day.resets_at) : 0;
			const _maxReset = Math.max(_r5, _r7);
			const _savedAt = Number(localStorage.getItem('cc_usage_at') || '0');
			const _valid = _maxReset > 0
				? Date.now() < _maxReset
				: _savedAt > 0 && (Date.now() - _savedAt) < 12 * 60 * 60 * 1000;
			if (_valid) applyUsageUpdate(_cached, 'cache');
			else { localStorage.removeItem('cc_usage'); localStorage.removeItem('cc_usage_at'); }
		}
	} catch {}

	handleUrlChange();

	function tick() {
		ui.tick();

		const now = Date.now();

		if (usageResetMs.five_hour && now >= usageResetMs.five_hour && rolloverHandledForResetMs.five_hour !== usageResetMs.five_hour) {
			rolloverHandledForResetMs.five_hour = usageResetMs.five_hour;
			refreshUsage();
		}
		if (usageResetMs.seven_day && now >= usageResetMs.seven_day && rolloverHandledForResetMs.seven_day !== usageResetMs.seven_day) {
			rolloverHandledForResetMs.seven_day = usageResetMs.seven_day;
			refreshUsage();
		}

		const ONE_HOUR_MS = 60 * 60 * 1000;
		const sseAge = now - lastUsageSseMs;
		const anyAge = now - lastUsageUpdateMs;
		if (!document.hidden && sseAge > ONE_HOUR_MS && anyAge > ONE_HOUR_MS) {
			refreshUsage();
		}
	}

	setInterval(tick, 1000);
})();
