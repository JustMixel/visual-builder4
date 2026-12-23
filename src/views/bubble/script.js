(function () {
	function reportError(message) {
		try {
			let banner = document.getElementById('bubble-error');
			if (!banner) {
				banner = document.createElement('div');
				banner.id = 'bubble-error';
				document.body.insertBefore(banner, document.body.firstChild);
			}
			banner.textContent = 'Bubble error: ' + message;
		} catch (error) {
		}
	}

	window.addEventListener('error', function (event) {
		reportError(event.error && event.error.stack ? event.error.stack : event.message);
	});

	window.addEventListener('unhandledrejection', function (event) {
		reportError(String(event.reason));
	});

	const vscode = acquireVsCodeApi();
	const list = document.getElementById('list');
	let lines = [''];
	let scope = '';
	let texts = { placeholder: '', remove: '', cut: '', drag: '' };
	let styles = {};
	let highlights = [];
	let dragIndex = -1;

	function styleText(style) {
		if (!style) {
			return '';
		}
		let text = '';
		if (style.color) {
			text += 'color:' + style.color + ';';
		}
		if (style.bold) {
			text += 'font-weight:bold;';
		}
		if (style.italic) {
			text += 'font-style:italic;';
		}
		if (style.underline && style.strikethrough) {
			text += 'text-decoration:underline line-through;';
		} else if (style.underline) {
			text += 'text-decoration:underline;';
		} else if (style.strikethrough) {
			text += 'text-decoration:line-through;';
		}
		return text;
	}

	function applyStyles() {
		if (!styles || Object.keys(styles).length === 0) {
			return;
		}
		let styleEl = document.getElementById('bubble-styles');
		if (!styleEl) {
			styleEl = document.createElement('style');
			styleEl.id = 'bubble-styles';
			document.head.appendChild(styleEl);
		}
		let css = '';
		for (const category in styles) {
			if (!Object.prototype.hasOwnProperty.call(styles, category)) {
				continue;
			}
			const style = styleText(styles[category]);
			if (style) {
				css += '.highlight .' + category + ' {' + style + '}' + String.fromCharCode(10);
			}
		}
		styleEl.textContent = css;
	}

	function renderHighlights() {
		const rows = list.querySelectorAll('.row');
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			const wrap = row.querySelector('.editor-wrap');
			if (!wrap) {
				continue;
			}
			const highlight = wrap.querySelector('.highlight');
			const input = wrap.querySelector('input');
			if (!highlight) {
				continue;
			}
			const segments = highlights[i] || [];
			if (segments.length === 0) {
				highlight.textContent = lines[i] || '';
			} else {
				highlight.innerHTML = '';
				for (let s = 0; s < segments.length; s++) {
					const segment = segments[s];
					const text = typeof segment.text === 'string' ? segment.text : '';
					if (text.length === 0) {
						continue;
					}
					const span = document.createElement('span');
					span.className = segment.category && segment.category !== 'plainText' ? segment.category : 'plainText';
					span.textContent = text;
					highlight.appendChild(span);
				}
			}
			if (input) {
				highlight.scrollLeft = input.scrollLeft;
			}
		}
	}

	function dataLines() {
		const out = lines.slice();
		while (out.length > 0 && out[out.length - 1] === '') {
			out.pop();
		}
		return out;
	}

	function persist() {
		const data = dataLines();
		const updatedAt = Date.now();
		vscode.postMessage({ type: 'update', scope: scope, lines: data, updatedAt: updatedAt });
		try {
			vscode.setState({ scope: scope, lines: data, updatedAt: updatedAt });
		} catch (error) {
		}
	}

	function ensureTrailingEmpty() {
		if (lines.length === 0 || lines[lines.length - 1] !== '') {
			lines.push('');
		}
	}

	function addSlot() {
		const at = Math.max(0, lines.length - 1);
		lines.splice(at, 0, '');
		ensureTrailingEmpty();
		highlights = [];
		render(at);
		persist();
	}

	function clearDropMarkers() {
		const rows = list.querySelectorAll('.row');
		for (let i = 0; i < rows.length; i++) {
			rows[i].classList.remove('drop-before', 'drop-after');
		}
	}

	function moveLine(from, to) {
		const sentinel = lines.length > 0 && lines[lines.length - 1] === '';
		const logicalCount = sentinel ? lines.length - 1 : lines.length;
		if (from < 0 || from >= logicalCount) {
			return;
		}
		if (to < 0) {
			to = 0;
		}
		if (to > logicalCount) {
			to = logicalCount;
		}
		if (to === from || to === from + 1) {
			return;
		}
		const moved = lines.splice(from, 1)[0];
		const insertAt = to > from ? to - 1 : to;
		lines.splice(insertAt, 0, moved);
		ensureTrailingEmpty();
		highlights = [];
		render(insertAt);
		persist();
	}

	function syncScroll(input) {
		const row = input.parentNode ? input.parentNode.parentNode : null;
		if (!row) {
			return;
		}
		const highlight = row.querySelector('.highlight');
		if (highlight) {
			highlight.scrollLeft = input.scrollLeft;
		}
	}

	function focusRow(index) {
		const inputs = list.querySelectorAll('input');
		if (inputs.length === 0) {
			return;
		}
		const target = inputs[Math.max(0, Math.min(index, inputs.length - 1))];
		target.focus();
		const end = target.value.length;
		try {
			target.setSelectionRange(end, end);
		} catch (error) {
		}
	}

	function splitLines(value) {
		const cr = String.fromCharCode(13);
		const lf = String.fromCharCode(10);
		return value.split(cr + lf).join(lf).split(cr).join(lf).split(lf);
	}

	function makeRow(value, index) {
		const row = document.createElement('div');
		row.className = 'row';
		if (index === lines.length - 1 && value === '') {
			row.classList.add('placeholder');
		}
		row.setAttribute('role', 'listitem');

		const isSentinel = index === lines.length - 1 && value === '';
		const grip = document.createElement('span');
		grip.className = 'grip' + (isSentinel ? ' disabled' : '');
		grip.textContent = String.fromCharCode(0x283F);
		grip.title = texts.drag;
		grip.setAttribute('aria-label', texts.drag);
		grip.draggable = !isSentinel;
		row.appendChild(grip);

		const wrap = document.createElement('div');
		wrap.className = 'editor-wrap';

		const highlight = document.createElement('div');
		highlight.className = 'highlight';
		wrap.appendChild(highlight);

		const input = document.createElement('input');
		input.type = 'text';
		input.spellcheck = false;
		input.setAttribute('autocomplete', 'off');
		input.value = value;
		input.placeholder = isSentinel ? texts.placeholder : '';
		if (isSentinel) {
			input.tabIndex = -1;
		}
		wrap.appendChild(input);

		row.appendChild(wrap);

		const cut = document.createElement('button');
		cut.type = 'button';
		cut.className = 'cut';
		cut.textContent = String.fromCharCode(0x2702);
		cut.title = texts.cut;
		cut.setAttribute('aria-label', texts.cut);
		row.appendChild(cut);

		const remove = document.createElement('button');
		remove.type = 'button';
		remove.className = 'remove';
		remove.textContent = String.fromCharCode(215);
		remove.title = texts.remove;
		remove.setAttribute('aria-label', texts.remove);
		row.appendChild(remove);

		row.addEventListener('mousedown', function (event) {
			if (isSentinel) {
				if (event.button !== 0) {
					return;
				}
				event.preventDefault();
				addSlot();
				return;
			}
			if (event.target === row) {
				event.preventDefault();
				input.focus();
			}
		});

		input.addEventListener('input', function () {
			lines[index] = input.value;
			highlights[index] = [];
			if (index === lines.length - 1) {
				if (input.value !== '') {
					row.classList.remove('placeholder');
					lines.push('');
					list.appendChild(makeRow('', lines.length - 1));
				} else {
					row.classList.add('placeholder');
				}
			}
			renderHighlights();
			persist();
		});

		input.addEventListener('scroll', function () {
			syncScroll(input);
		});

		input.addEventListener('keydown', function (event) {
			if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
				const key = event.key.toLowerCase();
				const hasSelection = typeof input.selectionStart === 'number' && typeof input.selectionEnd === 'number' && input.selectionStart !== input.selectionEnd;
				if (!hasSelection && input.value !== '' && (key === 'c' || key === 'x')) {
					event.preventDefault();
					vscode.postMessage({ type: 'copy', text: input.value });
					if (key === 'x') {
						removeAt(index, index);
					}
					return;
				}
				if (key === '/') {
					event.preventDefault();
					const current = input.value;
					const trimmed = current.replace(/^\s+/, '');
					const leading = current.slice(0, current.length - trimmed.length);
					if (trimmed.startsWith('//')) {
						const uncommented = trimmed.replace(/^\/\//, '').replace(/^\s+/, '');
						input.value = leading + uncommented;
					} else if (trimmed.length === 0) {
						input.value = leading + '// ';
					} else {
						input.value = leading + '// ' + trimmed;
					}
					lines[index] = input.value;
					highlights[index] = [];
					renderHighlights();
					persist();
					return;
				}
			}
			if (event.key === 'Enter') {
				event.preventDefault();
				const isLastReal = index === lines.length - 2 && lines[lines.length - 1] === '';
				if (isSentinel || isLastReal) {
					addSlot();
					return;
				}
				if (index < lines.length - 1) {
					focusRow(index + 1);
				}
				return;
			}
			if (event.key === 'Backspace' && input.value === '' && index > 0) {
				event.preventDefault();
				removeAt(index, index - 1);
			}
		});

		input.addEventListener('paste', function (event) {
			const clipboard = event.clipboardData || window.clipboardData;
			if (!clipboard) {
				return;
			}
			const text = clipboard.getData('text');
			if (!text) {
				return;
			}
			if (splitLines(text).length <= 1) {
				return;
			}
			event.preventDefault();
			const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
			const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : start;
			const combined = input.value.slice(0, start) + text + input.value.slice(end);
			const inserted = splitLines(combined);
			while (inserted.length > 1 && inserted[inserted.length - 1] === '') {
				inserted.pop();
			}
			lines.splice.apply(lines, [index, 1].concat(inserted));
			ensureTrailingEmpty();
			highlights = [];
			render(index + inserted.length - 1);
			persist();
		});

		input.addEventListener('focus', function () {
			row.classList.add('focused');
		});

		input.addEventListener('blur', function () {
			row.classList.remove('focused');
		});

		cut.addEventListener('mousedown', function (event) {
			event.preventDefault();
			event.stopPropagation();
			if (input.value !== '') {
				vscode.postMessage({ type: 'copy', text: input.value });
			}
			removeAt(index, index);
		});

		remove.addEventListener('mousedown', function (event) {
			event.preventDefault();
			event.stopPropagation();
			removeAt(index, index);
		});

		grip.addEventListener('dragstart', function (event) {
			if (isSentinel) {
				event.preventDefault();
				return;
			}
			dragIndex = index;
			clearDropMarkers();
			row.classList.add('dragging');
			if (event.dataTransfer) {
				event.dataTransfer.effectAllowed = 'move';
				event.dataTransfer.setData('text/plain', String(index));
			}
		});

		grip.addEventListener('dragend', function () {
			dragIndex = -1;
			row.classList.remove('dragging');
			clearDropMarkers();
		});

		row.addEventListener('dragover', function (event) {
			if (dragIndex < 0) {
				return;
			}
			event.preventDefault();
			if (event.dataTransfer) {
				event.dataTransfer.dropEffect = 'move';
			}
			clearDropMarkers();
			const rect = row.getBoundingClientRect();
			const after = !isSentinel && event.clientY > rect.top + rect.height / 2;
			row.classList.add(after ? 'drop-after' : 'drop-before');
		});

		row.addEventListener('dragleave', function (event) {
			if (event.relatedTarget && row.contains(event.relatedTarget)) {
				return;
			}
			row.classList.remove('drop-before', 'drop-after');
		});

		row.addEventListener('drop', function (event) {
			if (dragIndex < 0) {
				return;
			}
			event.preventDefault();
			const rect = row.getBoundingClientRect();
			const after = !isSentinel && event.clientY > rect.top + rect.height / 2;
			const target = index + (after ? 1 : 0);
			const from = dragIndex;
			dragIndex = -1;
			clearDropMarkers();
			row.classList.remove('dragging');
			moveLine(from, target);
		});

		return row;
	}

	function render(focusIndex) {
		const boot = document.getElementById('bubble-boot');
		if (boot) {
			boot.remove();
		}
		list.innerHTML = '';
		if (lines.length === 0) {
			lines = [''];
		}
		for (let i = 0; i < lines.length; i++) {
			list.appendChild(makeRow(lines[i], i));
		}
		applyStyles();
		renderHighlights();
		if (typeof focusIndex === 'number' && focusIndex >= 0) {
			focusRow(focusIndex);
		}
	}

	function removeAt(index, focusIndex) {
		highlights = [];
		if (lines.length <= 1) {
			lines = [''];
			render(0);
			persist();
			return;
		}
		lines.splice(index, 1);
		ensureTrailingEmpty();
		const target = typeof focusIndex === 'number' ? focusIndex : index - 1;
		render(Math.max(0, Math.min(target, lines.length - 1)));
		persist();
	}

	window.addEventListener('message', function (event) {
		const message = event.data;
		if (!message || typeof message !== 'object') {
			return;
		}
		if (message.type === 'styles') {
			styles = message.styles || {};
			applyStyles();
			return;
		}
		if (message.type === 'highlights') {
			if (typeof message.scope === 'string' && message.scope !== scope) {
				return;
			}
			highlights = Array.isArray(message.highlights) ? message.highlights : [];
			renderHighlights();
			return;
		}
		if (message.type === 'state') {
			scope = typeof message.scope === 'string' ? message.scope : '';
			if (message.texts && typeof message.texts === 'object') {
				texts.placeholder = typeof message.texts.placeholder === 'string' ? message.texts.placeholder : texts.placeholder;
				texts.remove = typeof message.texts.remove === 'string' ? message.texts.remove : texts.remove;
				texts.cut = typeof message.texts.cut === 'string' ? message.texts.cut : texts.cut;
				texts.drag = typeof message.texts.drag === 'string' ? message.texts.drag : texts.drag;
			}
			const incoming = Array.isArray(message.lines)
				? message.lines.filter(function (line) { return typeof line === 'string'; })
				: [];
			highlights = Array.isArray(message.highlights) ? message.highlights : [];
			lines = incoming.slice();
			ensureTrailingEmpty();
			render(message.focus ? lines.length - 1 : -1);
			return;
		}
	});

	vscode.postMessage({ type: 'ready' });
})();
