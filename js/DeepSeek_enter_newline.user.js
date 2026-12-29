// ==UserScript==
// @name         DeepSeek Enter 換行
// @namespace    https://github.com/smalllqiang
// @version      0.1.0
// @description  在 DeepSeek 網頁版中將 Enter 設為換行，Ctrl+Enter（macOS 為 Cmd+Enter）發送
// @author       sq
// @match        https://chat.deepseek.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=chat.deepseek.com
// @grant        none
// @noframes
// @downloadURL  https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/DeepSeek_enter_newline.user.js
// @updateURL    https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/DeepSeek_enter_newline.meta.js
// @run-at       document-start
// ==/UserScript==

(function () {
    "use strict";

    if (window.top !== window.self) return;
    if (window.__deepseekEnterNewlineLoaded) return;
    window.__deepseekEnterNewlineLoaded = true;

    const INPUT_SELECTOR = [
        "textarea#chat-input",
        "textarea[placeholder*='DeepSeek']",
        "textarea[placeholder*='发送消息']",
        "textarea[data-testid='chat-input']",
        "textarea[class*='chat-input']",
    ].join(",");

    // DeepSeek 目前用 div[role="button"] 作為發送鍵，新版 UI 也出現過
    // button.ds-button--primary。這裡保留語義與測試屬性選擇器作為兜底。
    const SEND_SELECTOR = [
        "button.ds-button--primary",
        "div[role='button'].ds-button--primary",
        "button[data-testid='send-button']",
        "[data-testid='chat-input-send-button']",
        "button[aria-label*='Send' i]",
        "button[aria-label*='发送']",
        "[role='button'][aria-label*='Send' i]",
        "[role='button'][aria-label*='发送']",
        "button[type='submit']",
    ].join(",");

    let composing = false;

    function isVisible(el) {
        return !!(el.getClientRects && el.getClientRects().length);
    }

    function isDisabled(el) {
        if (el.disabled) return true;
        if (el.getAttribute("aria-disabled") === "true") return true;
        return /(?:^|\s)ds-button--disabled(?:\s|$)/.test(el.className || "");
    }

    // 在輸入框所在的 composer 裡找發送鍵。由內向外找，避免誤點側欄或
    // 對話區其他地方的主按鈕；找到 composer 後，取 DOM 順序最後的候選。
    function findSendButton(input) {
        let scope = input.parentElement;

        while (scope && scope !== document.documentElement) {
            let nodes;
            try {
                nodes = scope.querySelectorAll(SEND_SELECTOR);
            } catch (e) {
                nodes = [];
            }

            if (nodes.length) {
                const button = nodes[nodes.length - 1];
                if (isVisible(button) && !isDisabled(button)) return button;
                return null;
            }

            scope = scope.parentElement;
        }

        return null;
    }

    function isChatInput(el) {
        if (!(el instanceof Element)) return false;
        if (el.tagName !== "TEXTAREA") return false;
        if (el.disabled || el.readOnly) return false;
        if (el.closest("[role='dialog'], [aria-modal='true']")) return false;

        try {
            if (el.matches(INPUT_SELECTOR)) return true;
        } catch (e) {
            // 選擇器語法錯誤時，繼續走兜底判斷。
        }

        // 站點改版導致 ID/placeholder 變化時，只要輸入框在 composer 裡、
        // 且旁邊有可用的發送鍵，仍然接管。
        return !!findSendButton(el);
    }

    function setTextareaValue(el, value) {
        // 直接寫 el.value 會繞過 React/Vue 在元素上覆寫的 setter，
        // 框架的內部狀態不會更新，下一次重繪就會把換行抹掉。
        const descriptor = Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value"
        );

        if (descriptor && descriptor.set) descriptor.set.call(el, value);
        else el.value = value;
    }

    function insertTextareaNewline(el) {
        const value = el.value;
        const start =
            typeof el.selectionStart === "number" ? el.selectionStart : value.length;
        const end =
            typeof el.selectionEnd === "number" ? el.selectionEnd : value.length;

        setTextareaValue(el, value.slice(0, start) + "\n" + value.slice(end));

        try {
            el.selectionStart = el.selectionEnd = start + 1;
        } catch (e) {
            // 少數環境不允許設定 selection，忽略即可。
        }

        const event =
            typeof InputEvent === "function"
                ? new InputEvent("input", {
                      bubbles: true,
                      inputType: "insertLineBreak",
                      data: "\n",
                  })
                : new Event("input", { bubbles: true });
        el.dispatchEvent(event);
    }

    function ensureNewline(el, before) {
        if (!el.isConnected || el.value !== before) return;

        insertTextareaNewline(el);

        // 站點若用受控元件非同步還原了內容，再補一次。
        window.setTimeout(function () {
            if (el.isConnected && el.value === before) insertTextareaNewline(el);
        }, 100);
    }

    function dispatchEnter(el) {
        const init = {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true,
            composed: true,
        };
        el.dispatchEvent(new KeyboardEvent("keydown", init));
        el.dispatchEvent(new KeyboardEvent("keyup", init));
    }

    function send(el) {
        if (el.value.trim() === "") return;

        const button = findSendButton(el);
        if (button) {
            button.click();
            return;
        }

        // 發送鍵被站點改版藏掉時，退回到站點原生的「Enter 發送」邏輯。
        // 我們只處理 isTrusted 事件，所以這裡自己派發的事件不會被再次接管。
        dispatchEnter(el);
    }

    function isEnter(event) {
        return (
            event.key === "Enter" ||
            event.code === "Enter" ||
            event.code === "NumpadEnter" ||
            event.keyCode === 13
        );
    }

    function getTarget(event) {
        if (typeof event.composedPath === "function") {
            const path = event.composedPath();
            if (path && path.length && path[0] instanceof Element) return path[0];
        }
        return event.target;
    }

    function onKeyDown(event) {
        if (!event.isTrusted) return;
        if (!isEnter(event)) return;
        if (event.isComposing || composing || event.keyCode === 229) return;
        if (event.altKey) return;

        const target = getTarget(event);
        if (!isChatInput(target)) return;

        if (event.ctrlKey || event.metaKey) {
            event.preventDefault();
            event.stopImmediatePropagation();
            send(target);
            return;
        }

        // Shift+Enter 原本就是換行，交給站點處理即可。
        if (event.shiftKey) return;

        // 不 preventDefault，讓瀏覽器原生插入換行並派發 input 事件，
        // 這樣受控輸入框的狀態會正常更新，也保留 undo/redo 與游標行為。
        // 只要攔住 keydown，站點的「Enter 發送」處理器就收不到這個事件。
        const before = target.value;
        event.stopImmediatePropagation();
        window.setTimeout(function () {
            ensureNewline(target, before);
        }, 0);
    }

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(
        "compositionstart",
        function () {
            composing = true;
        },
        true
    );
    window.addEventListener(
        "compositionend",
        function () {
            composing = false;
        },
        true
    );
})();
