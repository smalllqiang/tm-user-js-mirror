// ==UserScript==
// @name         網頁正則搜索
// @namespace    https://github.com/smalllqiang
// @version      0.1.0
// @description  在網頁中使用正則表達式搜索，支持高亮、上一個/下一個跳轉、匹配計數、即時正則校驗與性能優化
// @author       sq
// @match        *://*/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=regex101.com
// @grant        none
// @noframes
// @downloadURL  https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/Web_regex_search.user.js
// @updateURL    https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/Web_regex_search.meta.js
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict";

    if (window.top !== window.self) return;

    const UI_ID = "tm-regex-finder-root";
    if (document.getElementById(UI_ID)) return;

    const MAX_MATCHES = 5000;
    const TIME_SLICE_MS = 8;
    const DEBOUNCE_MS = 120;
    const ALL_HIGHLIGHT = "tm-regex-finder-all";
    const CURRENT_HIGHLIGHT = "tm-regex-finder-current";
    const SKIP_TAGS = new Set([
        "SCRIPT",
        "STYLE",
        "NOSCRIPT",
        "TEXTAREA",
        "TEMPLATE",
        "SELECT",
        "OPTION",
    ]);

    const canUseCssHighlights =
        typeof CSS !== "undefined" &&
        Boolean(CSS.highlights) &&
        typeof Highlight !== "undefined";

    function injectPageStyle() {
        if (document.getElementById("tm-regex-finder-style")) return;
        const style = document.createElement("style");
        style.id = "tm-regex-finder-style";
        style.textContent = `
::highlight(${ALL_HIGHLIGHT}) {
    background-color: rgba(255, 235, 59, 0.55);
}
::highlight(${CURRENT_HIGHLIGHT}) {
    background-color: rgba(255, 145, 0, 0.9);
    color: #000;
}
mark.tm-regex-finder-mark {
    background-color: rgba(255, 235, 59, 0.55) !important;
    color: inherit !important;
    padding: 0 !important;
    margin: 0 !important;
    border: 0 !important;
    border-radius: 0 !important;
}
mark.tm-regex-finder-mark.tm-regex-finder-current {
    background-color: rgba(255, 145, 0, 0.9) !important;
    color: #000 !important;
}
`;
        (document.head || document.documentElement).appendChild(style);
    }

    const host = document.createElement("div");
    host.id = UI_ID;
    host.style.cssText =
        "all: initial; position: fixed; top: 12px; right: 12px; z-index: 2147483647; display: none;";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
<style>
    .panel {
        box-sizing: border-box;
        width: min(440px, calc(100vw - 24px));
        background: rgba(32, 33, 36, 0.97);
        color: #e8eaed;
        border: 1px solid rgba(255, 255, 255, 0.14);
        border-radius: 10px;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.4;
    }
    .row {
        display: flex;
        align-items: center;
        gap: 4px;
    }
    .input {
        flex: 1;
        min-width: 0;
        box-sizing: border-box;
        background: #202124;
        color: #e8eaed;
        border: 1px solid #5f6368;
        border-radius: 6px;
        padding: 6px 8px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 13px;
        line-height: 1.4;
        outline: none;
    }
    .input:focus {
        border-color: #8ab4f8;
        box-shadow: 0 0 0 2px rgba(138, 180, 248, 0.25);
    }
    button {
        appearance: none;
        box-sizing: border-box;
        border: 1px solid #5f6368;
        background: #303134;
        color: #e8eaed;
        border-radius: 6px;
        height: 30px;
        min-width: 30px;
        padding: 0 7px;
        cursor: pointer;
        font-family: inherit;
        font-size: 13px;
        line-height: 1;
    }
    button:hover {
        background: #3c4043;
    }
    button.flag.active {
        background: #8ab4f8;
        color: #202124;
        border-color: #8ab4f8;
    }
    button:disabled {
        opacity: 0.45;
        cursor: default;
    }
    .status {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        min-height: 18px;
        padding: 0 2px;
        font-size: 12px;
        color: #bdc1c6;
    }
    .msg.error {
        color: #f28b82;
    }
</style>
<div class="panel" role="search">
    <div class="row">
        <input class="input" type="text" spellcheck="false" autocomplete="off" placeholder="正則表達式（Ctrl+Shift+F）" aria-label="正則表達式">
        <button class="flag active" data-flag="i" type="button" title="忽略大小寫" aria-pressed="true">i</button>
        <button class="flag" data-flag="m" type="button" title="多行模式" aria-pressed="false">m</button>
        <button data-act="prev" type="button" title="上一個 (Shift+Enter / Shift+F3)">↑</button>
        <button data-act="next" type="button" title="下一個 (Enter / F3)">↓</button>
        <button data-act="close" type="button" title="關閉 (Esc)">×</button>
    </div>
    <div class="status">
        <span class="count">0 / 0</span>
        <span class="msg"></span>
    </div>
</div>`;

    const input = shadow.querySelector(".input");
    const countEl = shadow.querySelector(".count");
    const msgEl = shadow.querySelector(".msg");
    const prevBtn = shadow.querySelector('[data-act="prev"]');
    const nextBtn = shadow.querySelector('[data-act="next"]');
    const closeBtn = shadow.querySelector('[data-act="close"]');
    const flagButtons = Array.from(shadow.querySelectorAll(".flag"));
    const panel = shadow.querySelector(".panel");

    let isOpen = false;
    let lastFocused = null;
    let matches = [];
    let currentIndex = -1;
    let markRecords = [];
    let currentHighlight = null;
    let searchToken = 0;
    let debounceTimer = 0;
    let truncated = false;
    let searching = false;
    const activeFlags = new Set(["i"]);

    function getFlagsString() {
        return Array.from(activeFlags).join("");
    }

    function renderStatus() {
        if (searching) {
            countEl.textContent = `${matches.length}…`;
        } else if (matches.length) {
            countEl.textContent = `${currentIndex + 1} / ${matches.length}`;
        } else {
            countEl.textContent = "0 / 0";
        }
        const disabled = searching || matches.length === 0;
        prevBtn.disabled = disabled;
        nextBtn.disabled = disabled;
    }

    function restoreMarks() {
        if (!markRecords.length) return;
        const parents = new Set();
        for (const { mark } of markRecords) {
            const parent = mark.parentNode;
            if (!parent) continue;
            parent.replaceChild(document.createTextNode(mark.textContent), mark);
            parents.add(parent);
        }
        markRecords = [];
        parents.forEach((parent) => parent.normalize());
    }

    function clearSearchState() {
        matches = [];
        currentIndex = -1;
        truncated = false;
        searching = false;
        if (canUseCssHighlights) {
            CSS.highlights.delete(ALL_HIGHLIGHT);
            CSS.highlights.delete(CURRENT_HIGHLIGHT);
            currentHighlight = null;
        } else {
            restoreMarks();
        }
    }

    function applyFallbackMatches() {
        let index = 0;
        while (index < matches.length) {
            const node = matches[index].node;
            const list = [];
            while (index < matches.length && matches[index].node === node) {
                list.push(matches[index++]);
            }
            const parent = node.parentNode;
            if (!parent) continue;
            const text = node.nodeValue;
            const fragment = document.createDocumentFragment();
            let cursor = 0;
            for (const match of list) {
                if (match.start > cursor) {
                    fragment.appendChild(
                        document.createTextNode(text.slice(cursor, match.start)),
                    );
                }
                const mark = document.createElement("mark");
                mark.className = "tm-regex-finder-mark";
                mark.textContent = text.slice(match.start, match.end);
                match.mark = mark;
                markRecords.push({ mark });
                fragment.appendChild(mark);
                cursor = match.end;
            }
            if (cursor < text.length) {
                fragment.appendChild(document.createTextNode(text.slice(cursor)));
            }
            parent.replaceChild(fragment, node);
        }
    }

    function scrollToMatch(match) {
        if (!match) return;
        if (match.mark) {
            match.mark.scrollIntoView({
                block: "center",
                inline: "nearest",
                behavior: "smooth",
            });
            return;
        }
        if (!match.range) return;
        const rects = match.range.getClientRects();
        const rect = rects.length
            ? rects[0]
            : match.range.getBoundingClientRect();
        if (!rect || (rect.width === 0 && rect.height === 0)) return;
        const inView =
            rect.top >= 0 &&
            rect.bottom <= window.innerHeight &&
            rect.left >= 0 &&
            rect.right <= window.innerWidth;
        if (inView) return;
        window.scrollTo({
            top: window.scrollY + rect.top - window.innerHeight / 2,
            left: window.scrollX + rect.left - window.innerWidth / 2,
            behavior: "smooth",
        });
    }

    function setCurrent(shouldScroll) {
        if (canUseCssHighlights) {
            if (currentHighlight) {
                currentHighlight.clear();
                const current = matches[currentIndex];
                if (current && current.range) {
                    currentHighlight.add(current.range);
                }
            }
        } else {
            for (const { mark } of markRecords) {
                mark.classList.remove("tm-regex-finder-current");
            }
            const current = matches[currentIndex];
            if (current && current.mark) {
                current.mark.classList.add("tm-regex-finder-current");
            }
        }
        if (shouldScroll) scrollToMatch(matches[currentIndex]);
    }

    function go(delta) {
        if (!matches.length) return;
        currentIndex = (currentIndex + delta + matches.length) % matches.length;
        setCurrent(true);
        renderStatus();
    }

    function finishSearch(token) {
        if (token !== searchToken) return;
        searching = false;
        if (!matches.length) {
            renderStatus();
            msgEl.textContent = "無結果";
            return;
        }
        if (canUseCssHighlights) {
            const allHighlight = new Highlight();
            for (const match of matches) {
                if (match.range) allHighlight.add(match.range);
            }
            currentHighlight = new Highlight();
            currentHighlight.priority = 1;
            CSS.highlights.set(ALL_HIGHLIGHT, allHighlight);
            CSS.highlights.set(CURRENT_HIGHLIGHT, currentHighlight);
        } else {
            applyFallbackMatches();
        }
        currentIndex = 0;
        setCurrent(true);
        renderStatus();
        if (truncated) {
            msgEl.textContent = `已達上限 ${MAX_MATCHES}`;
        }
    }

    function runSearch() {
        const token = ++searchToken;
        clearTimeout(debounceTimer);
        clearSearchState();
        msgEl.textContent = "";
        msgEl.classList.remove("error");

        const pattern = input.value;
        if (!pattern) {
            renderStatus();
            return;
        }

        let regex;
        try {
            regex = new RegExp(pattern, getFlagsString() + "g");
        } catch (err) {
            msgEl.textContent = `正則錯誤：${err.message}`;
            msgEl.classList.add("error");
            renderStatus();
            return;
        }

        if (!document.body) {
            renderStatus();
            return;
        }

        searching = true;
        renderStatus();

        const walker = document.createTreeWalker(
            document.body,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode(node) {
                    const parent = node.parentElement;
                    if (!parent) return NodeFilter.FILTER_REJECT;
                    if (SKIP_TAGS.has(parent.nodeName)) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    if (parent.isContentEditable) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    if (!node.nodeValue || !/\S/.test(node.nodeValue)) {
                        return NodeFilter.FILTER_REJECT;
                    }
                    return NodeFilter.FILTER_ACCEPT;
                },
            },
        );

        const step = () => {
            if (token !== searchToken) return;
            const startTime = performance.now();
            while (performance.now() - startTime < TIME_SLICE_MS) {
                const node = walker.nextNode();
                if (!node) {
                    finishSearch(token);
                    return;
                }
                const text = node.nodeValue;
                regex.lastIndex = 0;
                let result;
                while ((result = regex.exec(text)) !== null) {
                    const length = result[0].length;
                    if (length === 0) {
                        regex.lastIndex = Math.max(
                            regex.lastIndex + 1,
                            result.index + 1,
                        );
                        continue;
                    }
                    const start = result.index;
                    const end = start + length;
                    const match = {
                        node,
                        start,
                        end,
                        range: null,
                        mark: null,
                    };
                    if (canUseCssHighlights) {
                        const range = document.createRange();
                        range.setStart(node, start);
                        range.setEnd(node, end);
                        match.range = range;
                    }
                    matches.push(match);
                    if (matches.length >= MAX_MATCHES) {
                        truncated = true;
                        finishSearch(token);
                        return;
                    }
                }
            }
            renderStatus();
            setTimeout(step, 0);
        };

        setTimeout(step, 0);
    }

    function scheduleSearch() {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(runSearch, DEBOUNCE_MS);
    }

    function openPanel() {
        if (isOpen) {
            input.focus();
            input.select();
            return;
        }
        lastFocused = document.activeElement;
        isOpen = true;
        host.style.display = "block";
        input.focus();
        input.select();
        if (input.value) {
            runSearch();
        } else {
            renderStatus();
        }
    }

    function closePanel() {
        if (!isOpen) return;
        isOpen = false;
        searchToken++;
        clearTimeout(debounceTimer);
        clearSearchState();
        host.style.display = "none";
        msgEl.textContent = "";
        msgEl.classList.remove("error");
        renderStatus();
        if (
            lastFocused &&
            typeof lastFocused.focus === "function" &&
            document.contains(lastFocused)
        ) {
            lastFocused.focus();
        }
        lastFocused = null;
    }

    input.addEventListener("input", scheduleSearch);
    input.addEventListener("keydown", (e) => {
        if (e.isComposing) return;
        if (e.key === "Enter") {
            e.preventDefault();
            go(e.shiftKey ? -1 : 1);
        }
    });

    flagButtons.forEach((btn) => {
        btn.addEventListener("click", () => {
            const flag = btn.dataset.flag;
            if (activeFlags.has(flag)) {
                activeFlags.delete(flag);
                btn.classList.remove("active");
                btn.setAttribute("aria-pressed", "false");
            } else {
                activeFlags.add(flag);
                btn.classList.add("active");
                btn.setAttribute("aria-pressed", "true");
            }
            if (input.value) runSearch();
            input.focus();
        });
    });

    prevBtn.addEventListener("click", () => {
        go(-1);
        input.focus();
    });
    nextBtn.addEventListener("click", () => {
        go(1);
        input.focus();
    });
    closeBtn.addEventListener("click", closePanel);

    panel.addEventListener("keydown", (e) => {
        e.stopPropagation();
    });

    document.addEventListener(
        "keydown",
        (e) => {
            if (
                (e.ctrlKey || e.metaKey) &&
                e.shiftKey &&
                !e.altKey &&
                e.key.toLowerCase() === "f"
            ) {
                e.preventDefault();
                e.stopPropagation();
                openPanel();
                return;
            }
            if (!isOpen) return;
            if (e.key === "F3") {
                e.preventDefault();
                go(e.shiftKey ? -1 : 1);
                return;
            }
            if (e.key === "Escape" && shadow.activeElement === input) {
                e.preventDefault();
                e.stopPropagation();
                closePanel();
            }
        },
        true,
    );

    injectPageStyle();
    document.documentElement.appendChild(host);
    renderStatus();
})();
