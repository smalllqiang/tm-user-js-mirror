// ==UserScript==
// @name         QQ外鏈自動跳轉
// @namespace    https://github.com/smalllqiang
// @version      0.0.4
// @description  自動提取 c.pc.qq.com 中轉頁面（ios.html/middlem.html/middlect.html/index.html）的 url/pfurl 參數並跳轉至目標網址，自動移除末尾多餘的斜杠
// @author       sq
// @match        https://c.pc.qq.com/ios.html*
// @match        https://c.pc.qq.com/middlem.html*
// @match        https://c.pc.qq.com/middlect.html*
// @match        https://c.pc.qq.com/index.html*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=c.pc.qq.com
// @grant        none
// @downloadURL  https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/QQ_external_link_auto_jump.user.js
// @updateURL    https://cdn.jsdelivr.net/gh/smalllqiang/tm-user-js-mirror@main/js/QQ_external_link_auto_jump.meta.js
// @run-at       document-start
// ==/UserScript==