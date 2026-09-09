(() => {
	'use strict';

	const SENTINEL     = 'End of response';
	const STOP_BTN_SEL = 'button[aria-label="Stop response"]';

	let observer   = null;
	let fired      = false;
	let countAtArm = 0;

	// ── count how many times sentinel exists in page text ────────────────────
	function countSentinel() {
		let n = 0, pos = 0;
		const text = document.body.innerText;
		while ((pos = text.indexOf(SENTINEL, pos)) !== -1) { n++; pos += SENTINEL.length; }
		return n;
	}

	// ── hide the element containing the sentinel text ────────────────────────
	// Uses display:none !important — React cannot overwrite inline styles set
	// externally, so this survives re-renders.
	function hidesentinel() {
		// Check every element inside the last assistant message.
		const msgs = document.querySelectorAll('[data-testid="assistant-message"]');
		if (!msgs.length) return;
		const last = msgs[msgs.length - 1];

		// Walk from deepest to shallowest — target the smallest containing element.
		const all = last.querySelectorAll('*');
		for (let i = all.length - 1; i >= 0; i--) {
			const el = all[i];
			const text = (el.innerText || '').trim();
			if (text.includes(SENTINEL)) {
				el.style.setProperty('display', 'none', 'important');
				return;
			}
		}
	}

	// ── main action ───────────────────────────────────────────────────────────
	function stopAndHide() {
		// 1. Click stop button (stops server-side generation if still active).
		const btn = document.querySelector(STOP_BTN_SEL);
		if (btn) {
			console.log('[sentinel] clicking stop button');
			btn.click();
		}

		// 2. Hide sentinel element immediately and retry for 2s (React re-renders).
		let attempts = 0;
		const retry = setInterval(() => {
			hidesentinel:
			{
				const msgs = document.querySelectorAll('[data-testid="assistant-message"]');
				if (!msgs.length) break hidesentinel;
				const last = msgs[msgs.length - 1];
				const all = last.querySelectorAll('*');
				for (let i = all.length - 1; i >= 0; i--) {
					const el = all[i];
					if ((el.innerText || '').trim().includes(SENTINEL)) {
						el.style.setProperty('display', 'none', 'important');
						break;
					}
				}
			}
			if (++attempts >= 10) clearInterval(retry);
		}, 200);
	}

	// ── observer ──────────────────────────────────────────────────────────────
	function check() {
		if (fired) return;
		if (countSentinel() <= countAtArm) return;
		console.log('[sentinel] detected — stopping and hiding');
		fired = true;
		teardown();
		stopAndHide();
	}

	function arm() {
		countAtArm = countSentinel();
		fired = false;
		console.log('[sentinel] armed, existing count:', countAtArm);
		if (observer) observer.disconnect();
		observer = new MutationObserver(check);
		observer.observe(document.body, { childList: true, subtree: true, characterData: true });
	}

	function teardown() {
		observer?.disconnect();
		observer = null;
	}

	// ── lifecycle ─────────────────────────────────────────────────────────────
	window.addEventListener('cc:generation_start', arm);

	document.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && !e.shiftKey) setTimeout(arm, 300);
	}, { capture: true });

	document.addEventListener('click', (e) => {
		if (e.target.closest('[data-testid="chat-input-send"]')) setTimeout(arm, 300);
	}, { capture: true });

	window.addEventListener('beforeunload', teardown);

	console.log('[sentinel] loaded');
})();