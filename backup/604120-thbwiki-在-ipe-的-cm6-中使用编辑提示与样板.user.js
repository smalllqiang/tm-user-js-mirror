// ==UserScript==
// @name         THBWiki 在 IPE 的 CM6 中使用编辑提示与样板
// @namespace    https://greasyfork.org/users/551710
// @version      1.0.1
// @description  可以在 InPageEdit v2 / NEXT 的 CodeMirror 6 编辑器中使用编辑提示与建议，也支持加载样板，并修复了预览样式
// @author       Gzz
// @icon         https://static.thbwiki.cc/favicon.ico
// @match        *://thwiki.cc/*
// @match        *://touhou.review/*
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        unsafeWindow
// @noframes
// @downloadURL https://update.greasyfork.org/scripts/604120/THBWiki%20%E5%9C%A8%20IPE%20%E7%9A%84%20CM6%20%E4%B8%AD%E4%BD%BF%E7%94%A8%E7%BC%96%E8%BE%91%E6%8F%90%E7%A4%BA%E4%B8%8E%E6%A0%B7%E6%9D%BF.user.js
// @updateURL https://update.greasyfork.org/scripts/604120/THBWiki%20%E5%9C%A8%20IPE%20%E7%9A%84%20CM6%20%E4%B8%AD%E4%BD%BF%E7%94%A8%E7%BC%96%E8%BE%91%E6%8F%90%E7%A4%BA%E4%B8%8E%E6%A0%B7%E6%9D%BF.meta.js
// ==/UserScript==

// 把中文提示定义转换为旧脚本认识的数据结构, 也能单独生成隐藏节点用于对照
(function exposeFormEditParser(root) {
    'use strict';

    // 定义中的注释可以略过, 插入片段里的注释则要留给编辑者
    function sourceLines(source, stripComments = true) {
        const normalized = source.replace(/\r\n?/g, '\n');

        return (stripComments ? normalized.replace(/<!--[\s\S]*?-->/g, '') : normalized).split('\n');
    }

    // cat 会沿用到后面的行, 直到遇到下一处 cat
    function parseDefinitions(source) {
        let categories = [];
        const definitions = [];

        for (const [index, line] of sourceLines(source).entries()) {
            const match = /^\*\s*(.*?)\s*\[(.*)\]\s*$/.exec(line);
            if (!match) {
                continue;
            }

            const [body, ...fields] = match[2].split('|');
            const options = {};

            for (const field of fields) {
                const equal = field.indexOf('=');
                const key = (equal < 0 ? field : field.slice(0, equal)).trim();

                options[key] = equal < 0 ? true : field.slice(equal + 1);
            }

            if (Object.hasOwn(options, 'cat')) {
                categories = options.cat.split(',').map(value => value.trim());
            }

            definitions.push({
                key: match[1].trim() || '0',
                body,
                options,
                categories: [...categories],
                line: index + 1,
            });
        }

        return definitions;
    }

    // 星号开始一个候选, 后面的值、别名和条件都归到这个候选中
    function parseList(source) {
        const entries = [];
        const issues = [];
        let current;

        for (const [index, line] of sourceLines(source, false).entries()) {
            if (line.startsWith('*')) {
                current = { label: line.slice(1).trim(), values: [], aliases: [], conditions: [] };
                entries.push(current);
            } else if (line.startsWith('#') && current) {
                current.values.push(line.slice(1).replace(/\\n/g, '\n'));
            } else if (line.startsWith(':*') && current) {
                current.aliases.push(line.slice(2).trim());
            } else if (/^:[+-]/.test(line) && current) {
                current.conditions.push(line.slice(1).trim());
            } else if (line.startsWith(':')) {
                issues.push({ line: index + 1, source: line, reason: '未识别的冒号行' });
            }
        }

        return {
            entries: entries.map(entry => ({
                label: entry.label,
                value: entry.values.length ? entry.values[0] : entry.label,
                values: entry.values.slice(1),
                aliases: entry.aliases,
                conditions: entry.conditions,
            })),
            issues,
        };
    }

    // 服务端的 JSON 会转义中文和引号等字符, 直接 JSON.stringify 会得到不同的 HTML
    function phpJson(value) {
        if (typeof value === 'string') {
            const hex = { '"': '0022', "'": '0027', '&': '0026', '<': '003C', '>': '003E' };

            return '"' + value.split('').map(char => {
                if (hex[char]) {
                    return '\\u' + hex[char];
                }

                if (char.charCodeAt(0) >= 128) {
                    return '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
                }

                return char === '/' ? '\\/' : JSON.stringify(char).slice(1, -1);
            }).join('') + '"';
        }

        // 用 Map 保留数字键 0 的位置, 避免普通对象把它排到最前面
        if (value instanceof Map) {
            return value.size ? '{' + [...value].map(([key, item]) =>
                phpJson(String(key)) + ':' + phpJson(item)).join(',') + '}' : '[]';
        }

        if (Array.isArray(value)) {
            return '[' + value.map(phpJson).join(',') + ']';
        }

        if (value && typeof value === 'object') {
            return '{' + Object.entries(value).map(([key, item]) =>
                phpJson(key) + ':' + phpJson(item)).join(',') + '}';
        }

        return JSON.stringify(value);
    }

    // 属性中的插入值需要转义, 但其中的模板和 HTML 源码不展开
    function attr(value) {
        return String(value).replace(/&/g, '&amp;').replace(/\u00a0/g, '&nbsp;').replace(/"/g, '&quot;');
    }

    // 候选标签按文字显示, 实际插入值另存在 data-value 中
    function text(value) {
        return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/\u00a0/g, '&nbsp;');
    }

    // 属性也按旧输出的顺序排列, 方便直接比较整个节点
    function renderList(name, entries) {
        return `<div title="${attr(name)}">` + entries.map(entry => {
            let attributes = ` data-value="${attr(entry.value)}"`;

            if (entry.aliases.length) {
                attributes += ` data-alias="${attr(phpJson(entry.aliases))}"`;
            }
            if (entry.values.length) {
                attributes += ` data-values="${attr(phpJson(entry.values))}"`;
            }
            if (entry.conditions.length) {
                attributes += ` data-cond="${attr(phpJson(entry.conditions))}"`;
            }

            return `<div${attributes}>${text(entry.label)}</div>`;
        }).join('') + '</div>';
    }

    // 提示正文直接作为 HTML 使用, nowiki 标签不会作为界面文字显示
    function renderHint(definition) {
        const className = definition.options.class;
        const attributes = className ? ` class="${attr(className)}"` : '';
        let body;

        if (typeof document !== 'undefined') {
            const template = document.createElement('template');
            template.innerHTML = definition.body;
            body = template.innerHTML;
        } else {
            // 本地对照没有浏览器, 单独处理现有定义用到的 HTML 实体
            const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
            body = definition.body.split(/(<[^>]*>)/g).map(part => {
                if (part.startsWith('<')) {
                    return part.replace(/<br\s*\/?\s*>/gi, '<br>');
                }

                const decoded = part.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, entity) => {
                    if (entity[0] === '#') {
                        return String.fromCodePoint(entity[1].toLowerCase() === 'x'
                        ? parseInt(entity.slice(2), 16) : Number(entity.slice(1)));
                    }
                    if (!Object.hasOwn(entities, entity)) {
                        throw new Error('待支持的 HTML 实体：' + all);
                    }

                    return entities[entity];
                });

                return text(decoded);
            }).join('');
        }

        return `<div${attributes}>${body}</div>`;
    }

    // URL 中是完整模板标题, cat 使用 "页面模板/" 后面的名称
    function boilerplateCategory(boilerplate) {
        return boilerplate.replace(/^(?:模板|Template):页面模板\//i, '');
    }

    // 选出当前分类适用的定义, 再组装旧脚本使用的映射和列表
    function compile({ sources, propertyValues = {}, categories = [], boilerplate = '' }) {
        const active = new Set([...categories, boilerplateCategory(boilerplate)].filter(Boolean));
        const accepts = definition => !definition.categories.length
            || definition.categories.some(category => active.has(category));

        const suggestUse = new Map();
        const hintUse = new Map();
        const lists = new Map();
        const hints = [];
        const issues = [];
        const suggestDefinitions = parseDefinitions(sources['MediaWiki:Suggest-definition'] || '');
        const hintDefinitions = parseDefinitions(sources['MediaWiki:Edit-hint-definition'] || '');

        // 同一列表只读一次, ajax 和 get 留到使用建议时处理
        for (const definition of suggestDefinitions.filter(accepts)) {
            const { cat, ...options } = definition.options;
            suggestUse.set(definition.key, { name: definition.body, ...options });

            if (options.ajax || options.get || lists.has(definition.body)) {
                continue;
            }

            const listTitle = 'MediaWiki:Suggest-list-' + definition.body;
            let entries;

            if (Object.hasOwn(sources, listTitle)) {
                const parsed = parseList(sources[listTitle]);
                entries = parsed.entries;
                issues.push(...parsed.issues.map(issue => ({ title: listTitle, ...issue })));
            } else if (Object.hasOwn(propertyValues, '属性:' + definition.body)) {
                const values = propertyValues['属性:' + definition.body];

                entries = values.map(value => ({ label: value, value, aliases: [], values: [], conditions: [] }));
            }

            if (entries?.length) {
                lists.set(definition.body, entries);
            }
        }

        for (const definition of hintDefinitions.filter(accepts)) {
            hintUse.set(definition.key, hints.length);
            hints.push(renderHint(definition));
        }

        const suggestionsHtml = `<div id="LocalSuggestLists" style="display:none" data-use="${attr(phpJson(suggestUse))}">`
            + [...lists].map(([name, entries]) => renderList(name, entries)).join('') + '</div>';
        const hintsHtml = `<div id="EditHintLists" style="display:none" data-use="${attr(phpJson(hintUse))}">`
            + hints.join('') + '</div>';

        return {
            suggestUse,
            hintUse,
            lists,
            hints,
            suggestionsHtml,
            hintsHtml,
            issues,
        };
    }

    const api = { parseDefinitions, parseList, boilerplateCategory, compile, phpJson };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        root.FormEditParser = api;
    }
})(globalThis);


// 下拉框只列出网站实际启用的样板, 分类中的其他旧样板不自动加入
(function exposeBoilerplates(root) {
    'use strict';

    const options = [
        ['同人社团', '同人社团'],
        ['现实人物', '现实人物'],
        ['同人专辑', '同人专辑'],
        ['同人游戏/软件', '同人游戏'],
        ['同人志', '同人志'],
        ['同人视频', '同人视频'],
        ['曲目歌词', '曲目歌词'],
        ['周边', '周边'],
        ['模型周边', '模型周边'],
        ['同人展会', '同人展会'],
        ['同人活动', '同人活动'],
        ['官方原曲', '原曲页面'],
        ['官方场景', '官方场景'],
        ['符卡页面', '符卡页面'],
        ['东方关联人物', '东方关联人物'],
        ['游戏对话', '游戏对话'],
        ['活动摊位列表', '活动摊位列表'],
    ].map(([label, name]) => ({ label, title: '模板:页面模板/' + name }));

    // 只处理预载外壳, 保留模板、PAGENAME 和编辑说明. 字面区域里的同名标签不参与处理
    function preload(source) {
        const tokens = /<!--[\s\S]*?(?:-->|$)|<(nowiki|pre|syntaxhighlight|source|math)\b[^>]*\/>|<(nowiki|pre|syntaxhighlight|source|math)\b[^>]*>[\s\S]*?<\/\2\s*>|<(\/?)(noinclude|includeonly|onlyinclude)\b[^>]*>/gi;
        const parts = [];
        let previous = 0;
        let excluded = 0;
        let included = 0;
        let hasOnlyInclude = false;

        const append = text => {
            if (!excluded) {
                parts.push({ text, only: included > 0 });
            }
        };

        for (const match of source.matchAll(tokens)) {
            append(source.slice(previous, match.index));
            previous = match.index + match[0].length;

            if (!match[4]) {
                append(match[0]);
                continue;
            }

            const name = match[4].toLowerCase();
            const closing = Boolean(match[3]);
            if (/\/\s*>$/.test(match[0])) {
                continue;
            }

            if (name === 'noinclude') {
                excluded = Math.max(0, excluded + (closing ? -1 : 1));
            } else if (name === 'onlyinclude' && !excluded) {
                included = Math.max(0, included + (closing ? -1 : 1));
                if (!closing) {
                    hasOnlyInclude = true;
                }
            }
        }

        append(source.slice(previous));
        return parts.filter(part => !hasOnlyInclude || part.only).map(part => part.text).join('');
    }

    // 正文仍与初始内容或上次加载结果一致时, 切换样板无需覆盖确认; 撤销回原样也算未改动
    function createLoadState(initialText) {
        let cleanText = initialText;
        return {
            needsConfirmation(text) {
                return text !== cleanText;
            },
            loaded(text) {
                cleanText = text;
            },
        };
    }

    const api = { options, preload, createLoadState };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        root.FormEditBoilerplates = api;
    }
})(globalThis);


// 中文编辑提示的数据缓存
(function exposeFormEditCache(root) {
    'use strict';

    const DAY = 24 * 60 * 60 * 1000;

    const create = ({
        parser,
        api,
        storage,
        cacheKey = 'formedit-zh-v1',
        now = Date.now,
        coordinate = task => task(),
        onError = error => console.warn('[编辑提示]', error),
        boilerplates,
    }) => {
        let snapshot;
        let loading;
        let refreshing;
        let running = false;
        let timer;
        let retryAt = 0;
        let lastError;

        const compiled = new Map();
        const listeners = new Set();
        const notify = () => listeners.forEach(listener => listener(status()));

        // 一页只从油猴存储读一次, 之后使用内存中的数据
        const load = async () => {
            loading ||= (async () => {
                const saved = await storage.get(cacheKey);

                if ([2, 3].includes(saved?.schemaVersion)) {
                    snapshot = saved;
                }
            })();

            await loading;
        };

        const collect = async force => {
            const fullDownload = !snapshot || force;

            // 分类成员和修订一起查询. 首次下载也顺便取正文, 省去另一轮请求
            const parameters = {
                action: 'query',
                generator: 'categorymembers',
                gcmtitle: '分类:建议列表',
                gcmnamespace: 8,
                gcmlimit: 500,
                prop: 'revisions',
                rvprop: fullDownload ? 'ids|timestamp|content' : 'ids|timestamp',
                rvslots: 'main',
            };

            const pageMap = new Map();
            let continueToken = {};

            while (true) {
                const response = await api({ ...parameters, ...continueToken });

                // 正文最多返回 50 页, 其余页面会在下一次续取中带回
                response.query.pages.forEach(page => {
                    if (page.revisions) {
                        pageMap.set(page.title, page);
                    }
                });

                if (!response.continue) {
                    break;
                }
                continueToken = response.continue;
            }

            // 带语言后缀的子页不参与中文缓存
            const members = [...pageMap.values()].filter(page => !page.title.includes('/'));
            const changed = members.filter(page => fullDownload
                || page.revisions[0].revid !== snapshot.pages[page.title]?.revisionId);
            const templateDownload = !snapshot?.boilerplates || force;
            const templateResponse = boilerplates ? await api({
                action: 'query',
                titles: boilerplates.options.map(option => option.title).join('|'),
                prop: 'revisions',
                rvprop: templateDownload ? 'ids|timestamp|content' : 'ids|timestamp',
                rvslots: 'main',
            }) : null;
            const templates = templateResponse?.query.pages || [];
            const changedTemplates = templates.filter(page => !page.missing && (templateDownload
                || page.revisions[0].revid !== snapshot.boilerplates[page.title]?.revisionId));
            const downloaded = new Map();

            // 日常检查只有出现新修订时才取正文, 通常一批就够
            const pending = [...(fullDownload ? [] : changed), ...(templateDownload ? [] : changedTemplates)];
            if (pending.length) {
                for (let i = 0; i < pending.length; i += 50) {
                    const data = await api({
                        action: 'query',
                        titles: pending.slice(i, i + 50).map(page => page.title).join('|'),
                        prop: 'revisions',
                        rvprop: 'ids|timestamp|content',
                        rvslots: 'main',
                    });

                    data.query.pages.forEach(page => downloaded.set(page.title, page));
                }
            }

            const templatePages = {};
            for (const page of templates.filter(page => !page.missing)) {
                const source = templateDownload ? page : downloaded.get(page.title);
                const revision = source?.revisions[0];
                templatePages[page.title] = revision ? {
                    revisionId: revision.revid,
                    timestamp: revision.timestamp,
                    content: revision.slots.main.content,
                } : snapshot.boilerplates[page.title];
            }

            const pages = {};

            for (const page of members) {
                const source = fullDownload ? page : downloaded.get(page.title);

                if (source) {
                    const revision = source.revisions[0];

                    pages[page.title] = {
                        revisionId: revision.revid,
                        timestamp: revision.timestamp,
                        content: revision.slots.main.content,
                    };
                } else {
                    pages[page.title] = snapshot.pages[page.title];
                }
            }

            // 全站有允许值的属性不多, 一次取完
            const data = await api({
                action: 'ask',
                query: '[[Allows value::+]]|?Allows value=values|limit=10000',
            });

            // Allows value 返回 SMW 的实际顺序, 与旧提示列表相同
            const propertyValues = Object.fromEntries(Object.entries(data.query.results)
                .map(([title, property]) => [title, property.printouts.values]));

            return {
                schemaVersion: 3,
                checkedAt: now(),
                pages,
                propertyValues,
                boilerplates: templatePages,
                changedTitles: [...changed, ...changedTemplates].map(page => page.title),
                removedTitles: Object.keys(snapshot?.pages || {}).filter(title => !pages[title]),
            };
        };

        const status = () => ({
            available: Boolean(snapshot),
            refreshing: Boolean(refreshing),
            checkedUtc: snapshot ? new Date(snapshot.checkedAt).toISOString() : null,
            sourcePages: Object.keys(snapshot?.pages || {}).length,
            propertyLists: Object.keys(snapshot?.propertyValues || {}).length,
            boilerplates: Object.keys(snapshot?.boilerplates || {}).length,
            changedTitles: snapshot?.changedTitles || [],
            removedTitles: snapshot?.removedTitles || [],
            lastError,
        });

        const backgroundRefresh = () => {
            refresh({ ifDue: true }).catch(onError);
        };

        // 页面一直开着时也会检查; 失败后稍等五分钟再试
        const schedule = () => {
            clearTimeout(timer);

            if (!running || refreshing) {
                return;
            }

            const due = Math.max((snapshot?.checkedAt || 0) + DAY, retryAt);
            timer = setTimeout(backgroundRefresh, Math.max(1000, due - now()));
        };

        const refresh = ({ force = false, ifDue = false } = {}) => {
            if (refreshing) {
                return refreshing;
            }

            refreshing = (async () => {
                try {
                    await load();
                    notify();

                    await coordinate(async () => {
                        // 其他标签页可能已经查过, 取得锁后再读一次
                        const saved = await storage.get(cacheKey);

                        if ([2, 3].includes(saved?.schemaVersion) && (!snapshot || saved.checkedAt > snapshot.checkedAt)) {
                            snapshot = saved;
                            compiled.clear();
                        }

                        if (ifDue && !force && snapshot && (!boilerplates || snapshot.boilerplates)
                            && now() < snapshot.checkedAt + DAY) {
                            return;
                        }

                        const next = await collect(force);

                        // 全部取到并保存后再换缓存, 中途失败继续使用旧数据
                        await storage.set(cacheKey, next);
                        snapshot = next;
                        compiled.clear();
                    });

                    retryAt = 0;
                    lastError = null;

                    return { ...status(), refreshing: false };
                } catch (error) {
                    retryAt = now() + 5 * 60 * 1000;
                    lastError = String(error.message || error);
                    throw error;
                } finally {
                    refreshing = null;
                    schedule();
                    notify();
                }
            })();

            return refreshing;
        };

        const ready = async () => {
            await load();

            if (!snapshot || (boilerplates && !snapshot.boilerplates)) {
                await refresh({ ifDue: true });
            } else if (now() >= snapshot.checkedAt + DAY && now() >= retryAt) {
                backgroundRefresh();
            }

            return status();
        };

        const get = async ({ categories = [], boilerplate = '' } = {}) => {
            await ready();

            // 相同分类和 boilerplate 共用结果
            const active = [...new Set([...categories, parser.boilerplateCategory(boilerplate)].filter(Boolean))].sort();
            const key = JSON.stringify(active);

            if (!compiled.has(key)) {
                const sources = Object.fromEntries(Object.entries(snapshot.pages)
                    .map(([title, page]) => [title, page.content]));

                const result = parser.compile({
                    sources,
                    propertyValues: snapshot.propertyValues,
                    categories: active,
                });

                compiled.set(key, result);
            }

            return compiled.get(key);
        };

        return {
            ready,
            get,
            refresh,
            status,
            subscribe(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            snapshot: () => snapshot,

            async getBoilerplate(title) {
                await ready();
                const page = snapshot.boilerplates[title];
                if (!page) {
                    throw new Error('样板没有可用的缓存：' + title);
                }
                return boilerplates.preload(page.content);
            },

            async start() {
                running = true;
                await ready();
                schedule();

                return status();
            },

            stop() {
                running = false;
                clearTimeout(timer);
            },
        };
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { create };
    } else {
        root.FormEditDataCache = { create };
    }
})(globalThis);


// 两个开关的状态独立于数据缓存保存
(function exposeSettings(root) {
    'use strict';

    function create({ storage, key }) {
        let values = { hints: true, suggestions: true };
        let loading;
        let saving = Promise.resolve();
        const listeners = new Set();
        const get = () => ({ ...values });

        const ready = async () => {
            loading ||= (async () => {
                const saved = await storage.get(key);
                values = {
                    hints: saved?.hints ?? true,
                    suggestions: saved?.suggestions ?? true,
                };
            })();
            await loading;
            return get();
        };

        return {
            ready,
            get,

            async set(patch) {
                await ready();
                values = { ...values, ...patch };
                const next = get();
                listeners.forEach(listener => listener(next));
                // 每次切换都立即安排保存; 快速连点也按顺序写入
                saving = saving.catch(() => {}).then(() => storage.set(key, next));
                await saving;
                return get();
            },

            subscribe(listener) {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { create };
    } else {
        root.FormEditSettings = { create };
    }
})(globalThis);


// FormEdit 原作者: Sakura Arumi
// CM6 读写、浮层位置、开关和数据入口在这里接入
(function exposeLegacy(root) {
    'use strict';

    function create({ $, mw, editor, panel, data, hint }) {
        let destroyed = false;
        const escapeRegex = text => text.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
        const isInValues = (node, value) => (node.data('values') || []).includes(value);
        const cloneReplace = (node, from, to) => node.clone()
            .html(node.html().replace(from, to)).data('value', node.data('value').replace(from, to));

        var Suggest = (function () {
            var $body = $(panel);
            var Suggest = function (name) {
                this.name = name;
                this.cache = {};
                this.current = '';
                this.pos = 0;
                this.raw = '';
                this.conf = {
                    sep: false,
                    full: false,
                    fil: false,
                    coun: false,
                    num: false,
                    start: false,
                    lget: false,
                    min: false,
                    max: false,
                };
                this.list = $('<div class="SuggestList" name="' + this.name + '"></div>')
                    .hide().mousedown(function (event) {
                        event.preventDefault();
                    });
                $body.append(this.list);
                this.locallist = Lists.children().filter(function () {
                    return this.title === name;
                }).eq(0);
                this.local = this.locallist.length > 0;
            };

            Suggest.strip = function (val) {
                val = val.toString().trim();
                if (val === '') {
                    return '';
                }
                return val.replace(/[\[\]]/g, '').replace(/_/g, ' ');
            };

            Suggest.checkCond = function (t, c) {
                var m = false;
                switch (t.charAt(0)) {
                    case '+':
                        m = true;
                        t = t.substr(1);
                        break;
                    case '-':
                        t = t.substr(1);
                        break;
                }
                if (t === '') {
                    return false;
                }
                for (var i = 0, l = c.length; i < l; ++i) {
                    if (c[i].indexOf(t) != -1) {
                        return !m;
                    }
                }
                return m;
            };

            Suggest.prototype.get = function (t, s) {
                this.pos = s.pos || 0;
                this.conf.sep = (s.sep || '') === '' ? false : s.sep;
                this.conf.full = s.full || false;
                this.conf.limit = s.limit == null ? false : parseInt(s.limit);
                this.conf.fil = s.filter || false;
                this.conf.coun = s.count || false;
                this.conf.num = s.number || false;
                this.conf.start = s.start || '';
                this.conf.lget = s.get == null ? false : s.get.split(',');
                this.conf.min = s.min == null ? false : parseInt(s.min);
                this.conf.max = s.max == null ? false : parseInt(s.max);
                this.conf.sraw = s.raw || false;
                this.conf.desc = s.desc || false;
                this.desc = this.conf.desc ? s.supp.trim() : null;
                this.list.show();
                this.position();
                this.raw = t;
                this.current = Suggest.strip(t);
                if (this.conf.sraw) {
                    this.hash = this.raw + (this.conf.desc ? '||' + this.desc : '');
                } else {
                    this.hash = this.current + (this.conf.desc ? '||' + this.desc : '');
                }
                if (this.local) {
                    this.filter(this.current);
                } else if (this.conf.lget) {
                    this.live(this.current);
                } else if (this.current === '') {
                    this.dump('');
                } else if (this.conf.sraw) {
                    if (this.cache[this.hash] == null) {
                        this.cache[this.hash] = false;
                        this.post(this.raw, this.desc);
                    } else if (this.cache[this.hash] !== false) {
                        this.dump(this.raw, this.desc);
                    }
                } else {
                    if (this.cache[this.hash] == null) {
                        this.cache[this.hash] = false;
                        this.post(this.current, this.desc);
                    } else if (this.cache[this.hash] !== false) {
                        this.dump(this.current, this.desc);
                    }
                }
            };

            Suggest.prototype.hide = function () {
                $(panel).children('.SuggestList').hide();
            };

            // 悬浮层跟随 CM6 光标
            Suggest.prototype.position = function () {
                editor.position(this.list[0], this.pos);
            };

            Suggest.prototype.filter = function (val) {
                if (val === '' && !(this.conf.full && this.conf.fil)) {
                    if (this.conf.full) {
                        var entries = this.conf.limit
                            ? this.locallist.children().clone(true).slice(0, this.conf.limit)
                            : this.locallist.html();
                        this.hash = '0';
                        this.current = this.hash;
                        return this.check(entries, this.current);
                    }
                    return this.check('', '');
                }

                var pattern = getLocalRegex(val);
                var pattnum = false;
                var pattcoun = false;
                var raw2;
                var matchnum;
                var array;
                if (val && this.conf.num) {
                    matchnum = val.split('').reverse().join('').match(/[\d.,]+/);
                    if (matchnum == null) {
                        matchnum = this.conf.start;
                    } else {
                        matchnum = matchnum[0].split('').reverse().join('');
                    }
                    raw2 = this.raw.split('').reverse().join('').replace(/[\d.,]+/, this.conf.num).split('').reverse().join('');
                    pattnum = getLocalRegex(val.split('').reverse().join('').replace(/[\d.,]+/, this.conf.num).split('').reverse().join(''));
                }
                if (val && this.conf.coun) {
                    pattcoun = getLocalRegex(val.split('').reverse().join('').replace(/\d+/, this.conf.coun).split('').reverse().join(''));
                }

                array = this.locallist.children().map((function (_this) {
                    var conf = _this.conf;
                    return function () {
                        var mat;
                        var patt;
                        var j;
                        var i;
                        var l;
                        var max;
                        var cond;
                        var $this = $(this);
                        var alias = [this.innerHTML].concat($this.data('alias') || []);
                        if (conf.num && alias.join('').indexOf(conf.num) != -1) {
                            if (val) {
                                if (raw2 == $this.data('value') || isInValues($this, raw2)) {
                                    return cloneReplace($this, conf.num, matchnum);
                                }
                                for (j = 0; j < alias.length; ++j) {
                                    if (pattnum.test(alias[j])) {
                                        return cloneReplace($this, conf.num, matchnum);
                                    }
                                }
                            }
                            return null;
                        }
                        if (conf.full && conf.fil) {
                            if (conf.coun && alias.join('').indexOf(conf.coun) != -1) {
                                j = 0;
                                if (pattcoun) {
                                    for (j = 0; j < alias.length && !pattcoun.test(alias[j]); ++j) {
                                        // 找到第一个匹配的别名后, 继续使用它生成计数规则
                                    }
                                    if (j == alias.length) {
                                        return null;
                                    }
                                }
                                i = 0;
                                max = 0;
                                l = conf.fil.length;
                                patt = new RegExp('^' + escapeRegex(alias[j]).replace(conf.coun, '(\\d*)') + '$');
                                for (; i < l; ++i) {
                                    mat = patt.exec(conf.fil[i]);
                                    if (mat != null) {
                                        max = Math.max(mat[1] || 1, max);
                                    }
                                }
                                return cloneReplace($this, conf.coun, max ? max + 1 : conf.start);
                            }
                            if (conf.fil.indexOf(alias[0]) != -1) {
                                return null;
                            }
                            i = 0;
                            l = conf.fil.length;
                            for (; i < l; ++i) {
                                if (conf.fil[i] == $this.data('value') || isInValues($this, conf.fil[i])) {
                                    return null;
                                }
                            }
                            cond = $this.data('cond');
                            if (cond != null) {
                                i = 0;
                                l = cond.length;
                                for (; i < l; ++i) {
                                    if (Suggest.checkCond(cond[i], conf.fil)) {
                                        return null;
                                    }
                                }
                            }
                        }
                        if (!val || _this.raw == $this.data('value') || isInValues($this, _this.raw)) {
                            return $this.clone();
                        }
                        for (j = 0; j < alias.length; ++j) {
                            if (pattern.test(alias[j])) {
                                return $this.clone();
                            }
                        }
                        return null;
                    };
                })(this)).get();

                if (!val) {
                    this.hash = '0';
                    this.current = this.hash;
                    val = this.current;
                    if (this.conf.full && this.conf.limit) {
                        array = array.slice(0, this.conf.limit);
                    }
                }
                if (array.length == 0) {
                    this.check('', val);
                } else {
                    this.check(array, val);
                }
            };

            Suggest.prototype.live = function (val) {
                var fin = [];
                var res = '';
                var ra = '';
                var mat;
                var patt = new RegExp('^ *\\| *(' + this.conf.lget.join('|') + ')\\d* *= *(.*)$', 'mg');
                var pattern = getLocalRegex(val);
                var i;
                var l;
                var m;
                while (true) {
                    mat = patt.exec(editor.value);
                    if (mat == null) {
                        break;
                    }
                    mat = mat[2].split(Param[mat[1]] == null ? false : Param[mat[1]].sep || false);
                    i = 0;
                    l = mat.length;
                    for (; i < l; ++i) {
                        m = mat[i].trim();
                        if (m !== '' && fin.indexOf(m) == -1) {
                            // 原实现先记录去重, 再匹配; 未命中的值也要记入 fin
                            var added = fin.push(m);
                            if (added && (!pattern || pattern.test(m))) {
                                res += '<div>' + $('<div></div>').text(m).html() + '</div>';
                                ra += m + '\n';
                            }
                        }
                    }
                }
                if (!val) {
                    var content = '<div data-value="' + ra + '">' + '插入全部' + '</div>' + res;
                    this.hash = '0';
                    this.current = this.hash;
                    this.check(content, this.current);
                } else {
                    this.check(res, val);
                }
            };

            Suggest.prototype.post = function (val, desc) {
                if (this.conf.min !== false && strlen(val) < this.conf.min) {
                    this.list.show();
                    this.check(TooShort, val, desc);
                } else if (this.conf.max !== false && strlen(val) > this.conf.max) {
                    this.list.show();
                    this.check(TooLong, val, desc);
                } else {
                    this.list.show().html(LoadingSuggest);
                    $.ajax({
                        url: '/ajax.php',
                        data: {
                            title: this.name,
                            value: val,
                            desc: this.conf.desc ? desc : false,
                        },
                        type: 'POST',
                        dataType: 'text',
                        success: (function (_this) {
                            return function (req) {
                                _this.check(req, val, desc);
                            };
                        })(this),
                    });
                }
            };

            Suggest.prototype.check = function (req, val, desc) {
                var hash = val + (this.conf.desc ? '||' + desc : '');
                this.cache[hash] = req;
                if (!destroyed && Current === this && !Disabled && editor.focused && this.hash === hash) {
                    this.dump(val, desc);
                }
            };

            Suggest.prototype.dump = function (val, desc) {
                var hash = val + (this.conf.desc ? '||' + desc : '');
                if (val === '' || this.cache[hash] === '') {
                    this.list.html(NoSuggest);
                    this.position();
                    return;
                }
                this.list.empty().append(this.cache[hash]);
                var pattern = getRegex(val);
                this.list.children().not('.NoSuggest').hover(function () {
                    var $this = $(this);
                    if ($this.data('regex') != null) {
                        return;
                    }
                    if (($this.attr('title') || '') == '') {
                        $this.attr('title', ($this.data('alias') || []).join('/'));
                    }
                    var v = $this.text();
                    if ($this.data('value') == null) {
                        $this.data('value', v);
                    }
                    var dummy = $('<span></span>').text(v);
                    this.innerHTML = dummy.html().replace(pattern, '<span>$1</span>');
                    $this.data('regex', true);
                }, function () {
                    // 保留原来的移出回调; 这里只取消了旧版加载动画
                }).mousedown((function (_this) {
                    return function (e) {
                        e.preventDefault();
                        _this.select($(this).data('value'));
                    };
                })(this));
                this.position();
            };

            // 范围替换. 旧版使用 .val() 整体赋值导致无法撤销
            Suggest.prototype.select = function (val) {
                const insert = val + (this.conf.sep || '');
                editor.replace(this.pos, this.pos + this.raw.length, insert);
                isSameText(1);
                parseInput();
            };
            return Suggest;
        })();

        var strlen = function (str) {
            for (var r = 0, i = str.length - 1; i >= 0; --i) {
                if (str.charCodeAt(i) > 0xFFFFFF) {
                    r += 4;
                } else if (str.charCodeAt(i) > 0xFFFF) {
                    r += 3;
                } else if (str.charCodeAt(i) > 0xFF) {
                    r += 2;
                } else {
                    ++r;
                }
            }
            return r;
        };

        var getVal = function (val, sep, next) {
            if (!sep) {
                return [val + next, false, next.length];
            }
            val = val.split(sep);
            next = next || '';
            next = next === '' || next.indexOf(sep) != -1 ? next.substr(0, next.indexOf(sep)) : next;
            return [val.pop() + next, val.length ? val : false, next.length];
        };

        var getRegex = function (str) {
            if (str === '') {
                return false;
            }
            var str2 = false;
            var mat;
            var sp = /[^a-z]/i.test(str) ? '' : '\\b';
            var len = str.length;
            if (len > 1) {
                mat = str.match(/\d+|\D/g);
                len = mat.length;
            }
            // 这里展开了原版的贯穿分支
            switch (len) {
                case 2:
                    str2 = sp + escapeRegex(mat[0]) + '|' + sp + escapeRegex(mat[1]);
                    str = sp + escapeRegex(str);
                    break;
                case 1:
                    str = sp + escapeRegex(str);
                    break;
                case 3:
                    str2 = sp + escapeRegex(mat[0]) + '|' + sp + escapeRegex(mat[1]) + '|' + sp + escapeRegex(mat[2]);
                    str = escapeRegex(str);
                    break;
                default:
                    str = escapeRegex(str);
                    break;
            }
            return new RegExp('(' + str + (str2 ? '|' + str2 : '') + ')', 'ig');
        };

        var getLocalRegex = function (str) {
            if (str === '') {
                return false;
            }
            var str2 = false;
            var mat;
            var sp = /[^a-z]/i.test(str) ? '' : '\\b';
            var len = str.length;
            if (len > 1) {
                mat = str.match(/\d+|\D/g);
                len = mat.length;
            }
            switch (len) {
                case 2:
                    str2 = sp + escapeRegex(mat[0]) + '.*?' + sp + escapeRegex(mat[1]);
                    str = sp + escapeRegex(str);
                    break;
                case 1:
                    str = sp + escapeRegex(str);
                    break;
                case 3:
                    str2 = sp + escapeRegex(mat[0]) + '.*?' + sp + escapeRegex(mat[1]) + '.*?' + sp + escapeRegex(mat[2]);
                    str = escapeRegex(str);
                    break;
                default:
                    str = escapeRegex(str);
                    break;
            }
            return new RegExp('(' + str + (str2 ? '|' + str2 : '') + ')', 'i');
        };

        var isSameText = (function () {
            var old = ['', 0];
            return function (c) {
                if (c) {
                    old = ['', 0];
                    return old;
                }
                var ne = [editor.value, editor.head];
                var r = old[0] === ne[0] && old[1] == ne[1];
                old = ne;
                return r;
            };
        })();

        var getLine = function () {
            var bt = editor.value.substr(0, editor.head);
            var at = editor.value.substr(editor.head);
            bt = bt.split('\n');
            return {
                index: bt.length - 1,
                value: bt[bt.length - 1],
                pre: editor.head,
                next: at.substr(0, at.indexOf('\n') < 0 ? at.length : at.indexOf('\n')),
                supp: at.substr(0, Math.min(Math.max(at.indexOf('\n\n'), 0), Math.max(at.indexOf('{{'), 0), Math.max(at.indexOf('}}'), 0), at.split('\n', 6).join('\n').length)),
            };
        };

        var getLastTemplate = function () {
            return editor.context();
        };
        var rePosition = function () {};

        var parseInput = function () {
            if (destroyed || isSameText()) {
                return;
            }
            const input = editor.input();
            if (!input) {
                if (Current) {
                    Current.hide();
                }
                Hinter.hide();
                return;
            }
            setCurrent.apply(null, input);
        };

        var setCurrent = function (tem, key, val, para) {
            if (!DisabledHint) {
                setHint(tem, key);
            } else {
                setHint('', '');
            }
            if (Disabled) {
                Current = false;
                return Current;
            }
            if (Current) {
                Current.hide();
            }
            if (tem === '' && key === '') {
                Current = false;
                return Current;
            }
            var key2 = null;
            var arr;
            key2 = Param[tem + '|' + key + '='] || Param[key + '='];
            if (key2 != null && val.indexOf(key2.split || '=') != -1) {
                key = key2;
                key2 = true;
            } else {
                key = Param[tem + '|' + key] || Param[key];
                if (key == null) {
                    Current = false;
                    return Current;
                }
            }
            if (para.filter == null) {
                if (key2 === true) {
                    val = val.split(key.split).slice(1).join(key.split) + para.next;
                    para.pre += para.next.length;
                } else {
                    arr = getVal(val, key.sep, para.next);
                    val = arr[0];
                    para.filter = arr[1];
                    para.pre += arr[2];
                }
            } else {
                arr = getVal(val, '=', para.next);
                val = arr[0];
                para.pre += arr[2];
            }
            if (para.pos == null) {
                para.pos = para.pre - val.length;
            }
            if (Suggests[key.name] == null) {
                Suggests[key.name] = new Suggest(key.name);
            }
            Current = Suggests[key.name];
            Current.get(val, $.extend({}, key, para));
            return true;
        };

        var setHint = function (tem, key) {
            var missing = key === false || key === '';
            if (!missing) {
                key = Hint[tem + '|' + key] ?? Hint[key];
                missing = key == null;
            }
            if (missing) {
                CurrentHint = false;
                Hinter.html(CurrentHint).hide();
            } else {
                CurrentHint = Hints[key];
                Hinter.html(CurrentHint).show();
                rePosition();
            }
        };

        var LoadingSuggest = '<div class="NoSuggest fe-loading"><span class="fe-spinner" role="status" aria-label="正在查询" title="正在查询"></span></div>';
        var NoSuggest = '<div class="NoSuggest">－ 无结果 －</div>';
        var TooShort = '<div class="NoSuggest">搜索字串太短！</div>';
        var TooLong = '<div class="NoSuggest">搜索字串太长！</div>';
        var Disabled = false;
        var DisabledHint = false;
        var Suggests = {};
        var Lists = $(data.suggestionsHtml);
        var Hints = data.hints;
        var Param = Object.fromEntries(data.suggestUse);
        var Hint = Object.fromEntries(data.hintUse);
        var Pattern1 = /^( *\| *([^=]+?)\d* *= *)(.*)$/;
        var Pattern2 = /^( *(\|))( *[^|{}=]*)$/;
        var Pattern3 = /^( *; *([^=]+?)\d* *: *)(.*)$/;
        var Current = false;
        var CurrentHint = false;
        var Hinter = $(hint);

        return {
            update() {
                if (editor.literal) {
                    this.hide();
                    return;
                }
                if (!editor.focused) {
                    // 失焦只收起候选, 保留提示正文, 便于选中文字和复制
                    if (Current) {
                        Current.hide();
                    }
                    isSameText(1);
                    return;
                }
                parseInput();
                if (Current) {
                    Current.position();
                }
            },

            setEnabled({ suggestions, hints }) {
                Disabled = !suggestions;
                DisabledHint = !hints;
                isSameText(1);
                this.hide();
                this.update();
            },

            hide() {
                if (Current) {
                    Current.hide();
                }
                Hinter.hide();
                isSameText(1);
            },

            destroy() {
                destroyed = true;
                Object.values(Suggests).forEach(item => item.list.remove());
                Hinter.empty().hide();
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { create };
    } else {
        root.FormEditLegacy = { create };
    }
})(globalThis);


// 编辑提示只通过这个接口读写 CM6
(function exposeEditor(root) {
    'use strict';

    // 从光标前的源码找尚未结束的模板
    function contextAt(text, head) {
        const stack = [];
        let index = 0;

        while (index < head) {
            const rest = text.slice(index);
            const literal = /^(<!--|<(nowiki|pre|syntaxhighlight|source|math)\b[^>]*>)/i.exec(rest);
            if (literal) {
                if (/\/\s*>$/.test(literal[0])) {
                    index += literal[0].length;
                    continue;
                }
                const closing = literal[1] === '<!--' ? '-->' : '</' + literal[2] + '>';
                const end = text.toLowerCase().indexOf(closing.toLowerCase(), index + literal[0].length);
                if (end < 0 || head < end + closing.length) {
                    return { literal: true, template: false };
                }
                index = end + closing.length;
                continue;
            }

            const top = stack.at(-1);
            if (rest.startsWith('[[')) {
                stack.push({ type: 'link' });
                index += 2;
            } else if (rest.startsWith(']]') && top?.type === 'link') {
                stack.pop();
                index += 2;
            } else if (rest.startsWith('{{{')) {
                stack.push({ type: 'argument' });
                index += 3;
            } else if (rest.startsWith('}}}') && top?.type === 'argument') {
                stack.pop();
                index += 3;
            } else if (rest.startsWith('{{')) {
                stack.push({ type: 'template', start: index + 2, fields: [], field: index + 2 });
                index += 2;
            } else if (rest.startsWith('}}') && top?.type === 'template') {
                stack.pop();
                index += 2;
            } else if (text[index] === '|' && top?.type === 'template') {
                if (!top.name) {
                    const header = text.slice(top.start, index);
                    top.name = header.trim().replace(/^(?:模板|Template)\s*:/i, '');
                    top.firstPipeOnHeader = !header.includes('\n');
                } else {
                    top.fields.push(text.slice(top.field, index));
                }
                top.field = ++index;
            } else {
                index++;
            }
        }

        const template = stack.findLast(item => item.type === 'template');
        if (!template?.name) {
            return { literal: false, template: false, insideTemplate: Boolean(template) };
        }
        const fields = [...template.fields, text.slice(template.field, head)];
        const parameters = fields.map(field => /^\s*([^|=\n]+?)\s*=/.exec(field)?.[1]).filter(Boolean);
        return {
            literal: false,
            template: [template.name.replace(/_/g, ' '), parameters],
            fieldStart: template.field,
            firstField: template.fields.length === 0,
            firstPipeOnHeader: template.firstPipeOnHeader,
            insideLink: stack.at(-1)?.type === 'link',
        };
    }

    // 只把当前值交给原筛选器, 不能让行内模板的前缀或后面的闭合括号进入替换范围
    function inputAt(text, head) {
        const context = contextAt(text, head);
        if (context.literal || context.insideLink) {
            return null;
        }
        const lineStart = text.lastIndexOf('\n', head - 1) + 1;
        const tail = text.slice(head).split('\n', 1)[0];
        const delimiter = tail.search(/\||\{\{|\}\}|\[\[|\]\]/);
        const next = delimiter < 0 ? tail : tail.slice(0, delimiter);
        const after = text.slice(head);
        const supp = after.slice(0, Math.min(
            Math.max(after.indexOf('\n\n'), 0), Math.max(after.indexOf('{{'), 0),
            Math.max(after.indexOf('}}'), 0), after.split('\n', 6).join('\n').length,
        ));
        const para = { pre: head, next, supp };
        const line = text.slice(lineStart, head);
        const caption = /^ *; *([^=]+?)\d* *: *(.*)$/.exec(line);
        if (caption) {
            return [context.template?.[0] || '', caption[1], caption[2], para];
        }

        if (context.template) {
            const field = text.slice(context.fieldStart, head);
            const equals = field.indexOf('=');
            if (equals < 0) {
                // 参数名只属于分隔符所在的这一行; 换行后要遇到新的 | 才进入下一个参数
                if (/[\r\n]/.test(field)) {
                    return ['', '', '', para];
                }
                // 空首参数位后紧接换行, 是多行模板的开头; 其余行内多参数仍可正常提示
                if (context.firstField && context.firstPipeOnHeader && /^[ \t]*$/.test(field)
                    && /^[ \t]*(?:\r?\n|$)/.test(after)) {
                    return ['', '', '', para];
                }
                return ['', context.template[0], field, { ...para, filter: context.template[1] }];
            }
            const key = field.slice(0, equals).trim().replace(/\d+$/, '');
            const valueStart = context.fieldStart + equals + 1;
            const start = Math.max(valueStart, lineStart);
            const value = text.slice(start, head);
            const prefix = start === valueStart ? value.replace(/^ */, '') : value;
            return [context.template[0], key, prefix, para];
        }

        const match = /^(?: *\| *([^=]+?)\d* *= *| *; *([^=]+?)\d* *: *)(.*)$/.exec(line);
        if (match) {
            return ['', match[1] || match[2], match[3], para];
        }
        // 初始提示检查完整当前行, 不能用截断到模板/链接分隔符的 next 判断空行
        if (!context.insideTemplate && /^[ \t\r]*$/.test(line + tail)) {
            return ['', 0, '', para];
        }
        return ['', '', '', para];
    }

    function create(cm, onChange) {
        const view = cm.view;
        const abort = new AbortController();
        let scheduled;
        let previous;
        let parsed;

        const context = () => {
            const text = view.state.doc.toString();
            const head = view.state.selection.main.head;
            if (!previous || previous.text !== text || previous.head !== head) {
                previous = { text, head };
                parsed = contextAt(text, head);
            }
            return parsed;
        };

        // DOM 事件在 CM6 完成事务后读取状态, 同时合并一次操作引起的多个事件
        const update = () => {
            clearTimeout(scheduled);
            scheduled = setTimeout(() => {
                if (!view.composing) {
                    onChange();
                }
            }, 0);
        };
        for (const event of ['input', 'keyup', 'mouseup', 'focusin', 'focusout', 'click', 'compositionend']) {
            view.dom.addEventListener(event, update, { signal: abort.signal });
        }
        view.dom.addEventListener('scroll', update, { capture: true, signal: abort.signal });
        cm.textarea.addEventListener('input', update, { signal: abort.signal });
        window.addEventListener('resize', update, { signal: abort.signal });
        window.addEventListener('scroll', update, { capture: true, signal: abort.signal });

        return {
            get value() { return view.state.doc.toString(); },
            get head() { return view.state.selection.main.head; },
            get focused() { return view.hasFocus; },
            get literal() { return context().literal; },
            context: () => context().template,
            input: () => inputAt(view.state.doc.toString(), view.state.selection.main.head),

            replace(from, to, insert, anchor = from + insert.length) {
                view.dispatch({
                    changes: { from, to, insert },
                    selection: { anchor },
                    scrollIntoView: true,
                    userEvent: 'input.complete',
                });
                view.focus();
                update();
            },

            position(element, position) {
                const coords = view.coordsAtPos(Math.min(position, view.state.doc.length));
                if (!coords) {
                    element.style.display = 'none';
                    return;
                }
                element.style.left = Math.max(4, Math.min(coords.left, innerWidth - element.offsetWidth - 8)) + 'px';
                element.style.top = (coords.bottom + element.offsetHeight + 6 < innerHeight
                    ? coords.bottom + 3 : Math.max(4, coords.top - element.offsetHeight - 3)) + 'px';
            },

            destroy() {
                abort.abort();
                clearTimeout(scheduled);
            },
        };
    }

    const api = { contextAt, inputAt, create };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        root.FormEditEditor = api;
    }
})(globalThis);


// 公共界面样式和 IPE 预览的样式修正
(function exposeStyles(root) {
    'use strict';

    function install(document) {
        const existing = document.getElementById('thbwiki-formedit-styles');
        if (existing) {
            return;
        }
        const style = document.createElement('style');
        style.id = 'thbwiki-formedit-styles';
        style.textContent = `
            .in-page-edit .fe-controls { display: inline; font-size: inherit; }
            .in-page-edit .fe-controls > * { margin-left: 5px; }
            .in-page-edit .fe-controls label { white-space: nowrap; }
            .in-page-edit .fe-controls select { max-width: 145px; padding: 0 2px; font-size: inherit; line-height: 1.4; }
            .in-page-edit .fe-controls button { padding: 0 5px; min-height: 0; font-size: 14px; line-height: 1.4; }
            .in-page-edit .fe-boilerplate { display: inline-flex; gap: 5px; }
            .ipe-quickEdit .fe-controls { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: inherit; }
            .ipe-quickEdit .fe-controls label { white-space: nowrap; }
            .ipe-quickEdit .fe-controls button { padding: 0 5px; min-height: 0; font-size: 14px; line-height: 1.4; }
            .ipe-quickEdit .fe-controls select { max-width: 145px; font-size: inherit; }
            .ipe-quickEdit .fe-boilerplate { display: inline-flex; align-items: center; gap: 5px; }
            .fe-status { display: inline-block; color: #72777d; font-size: 12px; white-space: nowrap; }
            .fe-status[data-error="true"] { color: #b32424; }
            .fe-spinner { display: inline-block; width: 12px; height: 12px; border: 2px solid #72777d; border-right-color: transparent; border-radius: 50%; vertical-align: middle; animation: fe-spin .8s linear infinite; }
            .fe-cache { display: inline-flex; align-items: center; gap: 5px; }
            @keyframes fe-spin { to { transform: rotate(360deg); } }
            .cm-editor > .fe-hint { position: absolute; left: 0; right: 0; bottom: 0; z-index: 5; max-height: 35%; overflow: auto; box-sizing: border-box; border: 1px solid #a2a9b1; padding: 4px 10px; margin: 0; background: white; color: #202122; line-height: 1.5; font-family: sans-serif; font-weight: bold; }
            .fe-popups > .SuggestList { position: fixed; z-index: 2147483646; max-width: min(460px, 90vw); max-height: 250px; overflow: auto; padding: 2px; border: 1px solid #a2a9b1; background: #fff; color: #202122; font-size: 14px; line-height: 1.6; box-shadow: 0 2px 8px #0003; }
            .fe-popups > .SuggestList > div { padding: 1px 6px; cursor: pointer; white-space: pre-wrap; }
            .fe-popups > .SuggestList > div:hover { background: #eaf3ff; }
            .fe-popups .NoSuggest { color: #72777d; cursor: default; }
            .fe-popups .NoSuggest.fe-loading { display: flex; align-items: center; justify-content: center; min-height: 1.6em; }
            .fe-popups .SuggestList > div:not(.NoSuggest):hover span { color: #b32424; font-weight: bold; }
            .fe-controls [hidden] { display: none; }

            /* 补齐 IPE 预览样式 */
            .in-page-edit.previewbox .ssi-modalContent,
            .ipe-quickPreview .ipe-modal-modal__content { padding: 0; }
            .in-page-edit.previewbox .ssi-overflow::before,
            .in-page-edit.previewbox .ssi-overflow::after { height: 0; }
            .in-page-edit.previewbox .mw-body { margin: 10px 0 0; }
            .ipe-quickPreview .mw-body { margin: 0; }

            .in-page-edit .ssi-modalTitle .showEditNotice { display: flex; align-items: center; gap: 4px; height: 20px; width: fit-content; margin: 0 auto; }
            .showEditNotice .icon { background-image: none; }

            .new > .ipe__in-article-link { color: var(--mw-color-link-base); }
        `;
        document.head.append(style);

        // 预览正文可能稍后才返回, 也可能复用原窗口, 因此检查新增的正文而不是只看窗口数量
        function enhancePreview(container) {
            const selector = '.InPageEditPreview, .ipe-quickPreview section > .mw-parser-output';
            const outputs = [...container.querySelectorAll(selector)];
            if (container.matches?.(selector)) {
                outputs.unshift(container);
            }
            for (const output of outputs) {
                if (output.closest('.previewbox, .ipe-quickPreview')) {
                    output.classList.add('mw-body', 'mw-body-content', 'mw-content-ltr');
                }
            }
        }
        enhancePreview(document.body);
        const observer = new MutationObserver(records => {
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeType === 1) {
                        enhancePreview(node);
                    }
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return {
            destroy() {
                observer.disconnect();
                style.remove();
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { install };
    } else {
        root.FormEditStyles = { install };
    }
})(globalThis);


// 两个 IPE 版本共用的编辑提示、样板和缓存界面. 窗口结构与弹窗接口由适配器提供
(function exposeIntegration(root) {
    'use strict';

    // 未确定页面类型时先显示等待图标; 新页面始终保留缓存入口, 方便接着加载样板
    function cachePresentation(value, relevant) {
        if (relevant === false) {
            return { visible: false, loading: false, text: '' };
        }
        if (relevant == null || !value.available) {
            return { visible: true, loading: true, text: '' };
        }
        return {
            visible: true,
            loading: false,
            text: value.refreshing ? '正在更新缓存...' : value.lastError ? '更新失败' : '(已就绪)',
        };
    }

    // 初始化时按窗口标题设置默认值, 异页直接取消勾选, 同页保留原设置。
    function setReloadDefault(input, targetTitle, currentTitle) {
        if (!input) {
            return;
        }
        if (targetTitle.replace(/_/g, ' ') !== currentTitle.replace(/_/g, ' ')) {
            input.checked = false;
        }
    }

    function create({ pageWindow, client, api, $, boilerplates, legacy, editors, settings }) {
        const document = pageWindow.document;
        const mw = pageWindow.mw;
        const instances = new WeakMap();
        const sessions = new Map();
        const launches = new Map();

        // 独立查询编辑目标. 多个编辑器编辑同页时共用这次查询
        const contexts = new Map();
        function pageContext(title) {
            if (!contexts.has(title)) {
                const request = (async () => {
                    const categories = [];
                    let continuation = {};
                    let missing;
                    do {
                        const data = await api({
                            action: 'query', titles: title, prop: 'categories', cllimit: 'max', ...continuation,
                        });
                        const page = data.query.pages[0];
                        missing = Boolean(page.missing);
                        categories.push(...(page.categories || []).map(category => category.title.replace(/^[^:]+:/, '')));
                        continuation = data.continue;
                    } while (continuation);
                    return { categories, missing };
                })();
                contexts.set(title, request);
                request.catch(() => contexts.delete(title));
            }
            return contexts.get(title);
        }

        function attach(host) {
            const { textarea, modal, title } = host;
            if (sessions.has(textarea)) {
                return;
            }

            const launchTitle = (host.launchTitle || title).replace(/_/g, ' ');
            const queue = launches.get(launchTitle);
            const launch = queue?.shift();
            if (queue && !queue.length) {
                launches.delete(launchTitle);
            }
            const controls = document.createElement('span');
            controls.className = 'fe-controls';
            controls.innerHTML = `
                <label><input type="checkbox" data-option="hints" checked disabled><span>编辑提示</span></label>
                <label><input type="checkbox" data-option="suggestions" checked disabled><span>编辑建议</span></label>
                <span class="fe-cache">
                    <span class="fe-spinner fe-cache-spinner" role="status" aria-label="正在准备编辑提示"></span>
                    <span class="fe-status" role="status" hidden></span>
                    <button type="button" class="btn btn-secondary" data-action="refresh" hidden>刷新缓存</button>
                </span>
                <span class="fe-boilerplate" hidden>
                    <label>样板: <select data-option="boilerplate"></select></label>
                    <button type="button" class="btn btn-secondary" data-action="load" disabled>加载</button>
                </span>
            `;
            const select = controls.querySelector('select');
            for (const option of boilerplates.options) {
                const node = document.createElement('option');
                node.value = option.title;
                node.textContent = option.label;
                select.append(node);
            }
            const hint = document.createElement('div');
            hint.className = 'fe-hint';
            hint.hidden = true;
            // jQuery 的 show/hide 使用 display, 避免 hidden 属性把提示始终藏住
            hint.removeAttribute('hidden');
            hint.style.display = 'none';
            // 允许默认的文字选择, 同时不让 CM6 把提示里的鼠标操作当成正文操作
            hint.addEventListener('mousedown', event => event.stopPropagation());
            hint.addEventListener('pointerdown', event => event.stopPropagation());
            // 沿用 IPE 的选项行和复选框结构
            host.prepareControls?.(controls);
            host.insertControls(controls);

            const panel = document.createElement('div');
            panel.className = 'fe-popups';
            document.body.append(panel);
            const status = controls.querySelector('.fe-status');
            const load = controls.querySelector('[data-action="load"]');
            const refresh = controls.querySelector('[data-action="refresh"]');
            const hints = controls.querySelector('[data-option="hints"]');
            const suggestions = controls.querySelector('[data-option="suggestions"]');
            const boilerplateControls = controls.querySelector('.fe-boilerplate');
            const cacheControls = controls.querySelector('.fe-cache');
            const loadingIcon = controls.querySelector('.fe-cache-spinner');
            const state = {
                modal, controls, textarea, engine: null, editor: null, categories: [], boilerplate: '',
                destroyed: false, serial: 0, checkedUtc: null, loading: false, timer: null, initializing: false, missing: false,
                loadState: null,
                relevant: null,
            };
            sessions.set(textarea, state);

            setReloadDefault(host.reloadInput, title, mw.config.get('wgPageName'));

            const showError = error => {
                loadingIcon.hidden = true;
                cacheControls.hidden = state.relevant !== true;
                status.hidden = false;
                refresh.hidden = false;
                status.dataset.error = 'true';
                status.textContent = '编辑提示出错';
                status.title = String(error.message || error);
                console.error('[编辑提示]', error);
            };
            const enabled = () => ({ hints: hints.checked, suggestions: suggestions.checked });
            const syncSettings = values => {
                if (state.destroyed) {
                    return;
                }
                hints.checked = values.hints;
                suggestions.checked = values.suggestions;
                hints.disabled = false;
                suggestions.disabled = false;
                state.engine?.setEnabled(enabled());
            };
            const unsubscribeSettings = settings.subscribe(syncSettings);
            settings.ready().then(() => syncSettings(settings.get())).catch(showError);

            async function rebuild() {
                const serial = ++state.serial;
                await settings.ready();
                const data = await client.get({ categories: state.categories, boilerplate: state.boilerplate });
                if (state.destroyed || serial !== state.serial || !state.editor) {
                    return;
                }
                state.engine?.destroy();
                state.engine = legacy.create({ $, mw, editor: state.editor, panel, hint, data });
                state.engine.setEnabled(enabled());
                state.checkedUtc = client.status().checkedUtc;
                state.relevant = state.missing || data.suggestUse.size > 0 || data.hintUse.size > 0;
                updateStatus(client.status());
            }

            function updateStatus(value) {
                const presentation = cachePresentation(value, state.relevant);
                cacheControls.hidden = !presentation.visible;
                loadingIcon.hidden = !presentation.loading;
                loadingIcon.title = value.available ? '正在准备编辑提示' : '正在加载编辑提示缓存';
                status.hidden = presentation.loading;
                refresh.hidden = presentation.loading;
                refresh.disabled = value.refreshing;
                status.dataset.error = Boolean(value.lastError).toString();
                status.textContent = presentation.text;
                status.title = value.lastError || (value.checkedUtc
                    ? '上次检查缓存：' + new Date(value.checkedUtc).toLocaleString('zh-CN') : '');
                if (state.engine && !value.refreshing && value.checkedUtc !== state.checkedUtc) {
                    rebuild().catch(showError);
                }
            }
            const unsubscribe = client.subscribe(updateStatus);
            updateStatus(client.status());

            // 先取好样板, 正文有修改时再确认; 取消时不改变正文和提示上下文
            async function applyBoilerplate(title) {
                const option = boilerplates.options.find(option => option.title === title);
                if (!option || !state.missing || state.loading || !state.editor) {
                    return;
                }
                state.loading = true;
                load.disabled = true;
                try {
                    const text = await client.getBoilerplate(title);
                    if (state.destroyed) {
                        return;
                    }
                    if (state.loadState.needsConfirmation(state.editor.value) && !await host.confirmLoad(option.label)) {
                        return;
                    }
                    if (state.destroyed) {
                        return;
                    }
                    state.editor.replace(0, state.editor.value.length, text, 0);
                    state.loadState.loaded(state.editor.value);
                    state.boilerplate = title;
                    select.value = title;
                    select.title = '已加载：' + option.label;
                    await rebuild();
                } finally {
                    state.loading = false;
                    load.disabled = !select.value;
                }
            }

            select.addEventListener('change', () => { load.disabled = !state.editor || !select.value || state.loading; });
            hints.addEventListener('change', () => settings.set(enabled()).catch(showError));
            suggestions.addEventListener('change', () => settings.set(enabled()).catch(showError));
            load.addEventListener('click', () => applyBoilerplate(select.value).catch(showError));
            refresh.addEventListener('click', () => client.refresh().then(async value => {
                if (!state.engine) {
                    await initialize();
                }
                updateStatus(value);
            }, error => {
                // 缓存更新失败由缓存状态显示, 其他步骤出错仍交给 showError
                console.error('[编辑提示] 缓存更新失败', error);
                updateStatus(client.status());
            }).catch(showError));

            async function initialize() {
                if (state.destroyed || state.initializing) {
                    return;
                }
                const cm = instances.get(textarea);
                // 正文就绪后再加载样板, 防止被稍后返回的正文覆盖
                if (!cm?.view || !host.contentReady()) {
                    state.timer = setTimeout(() => {
                        if (!state.destroyed) {
                            initialize().catch(showError);
                        }
                    }, 100);
                    return;
                }

                state.initializing = true;
                try {
                    const positionHint = () => {
                        const bottomPanel = cm.view.dom.querySelector('.cm-panels-bottom');
                        hint.style.bottom = (bottomPanel?.offsetHeight || 0) + 'px';
                    };
                    if (!state.editor) {
                        state.editor = editors.create(cm, () => {
                            positionHint();
                            state.engine?.update();
                        });
                        // 首次打开时定位到正文开头
                        cm.view.dispatch({ selection: { anchor: 0 }, scrollIntoView: true });
                        // 等弹窗完成本轮聚焦操作后, 再将键盘焦点交给 CM6
                        pageWindow.requestAnimationFrame(() => {
                            if (!state.destroyed && modal.isConnected) {
                                cm.view.focus();
                            }
                        });
                    }
                    // 绝对定位覆盖编辑器底部, 保留原有高度和底部状态栏
                    cm.view.dom.append(hint);
                    positionHint();
                    state.loadState ||= boilerplates.createLoadState(state.editor.value);
                    const context = await (host.context || pageContext(title));
                    if (state.destroyed) {
                        return;
                    }
                    state.categories = context.categories;
                    state.missing = context.missing;
                    boilerplateControls.hidden = !context.missing;
                    await client.ready();
                    if (state.destroyed) {
                        return;
                    }
                    updateStatus(client.status());
                    await rebuild();
                    load.disabled = !select.value;

                    // 只有从本站样板红链主动打开、且目标仍不存在时自动加载
                    if (launch && context.missing) {
                        await applyBoilerplate(launch.boilerplate);
                    }
                    modal.addEventListener('keydown', event => {
                        if (event.key === 'Escape') {
                            state.engine?.hide();
                        }
                    });
                } finally {
                    state.initializing = false;
                }
            }

            let releaseClose;
            state.destroy = () => {
                releaseClose?.();
                state.destroyed = true;
                clearTimeout(state.timer);
                unsubscribe();
                unsubscribeSettings();
                state.engine?.destroy();
                state.editor?.destroy();
                panel.remove();
                controls.remove();
                hint.remove();
                sessions.delete(textarea);
            };
            releaseClose = host.onClose?.(state.destroy);
            initialize().catch(showError);
        }

        // 两个版本都把链接上下文交到这里; 打开窗口时按目标取走, 避免串到其他编辑器
        function rememberLaunch(title, boilerplate) {
            if (!boilerplates.options.some(option => option.title === boilerplate)) {
                return;
            }
            const key = title.replace(/_/g, ' ');
            const queue = launches.get(key) || [];
            queue.push({ boilerplate });
            launches.set(key, queue);
        }

        const receiveCm = cm => instances.set(cm.textarea, cm);
        mw.hook('wiki-codemirror6').add(receiveCm);

        // 关闭时及时释放事件、浮层和缓存订阅; next 也会通过自己的 Close 事件直接清理
        const observer = new MutationObserver(() => {
            for (const state of sessions.values()) {
                if (!state.modal.isConnected) {
                    state.destroy();
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });

        return {
            sessions, attach, rememberLaunch,
            destroy() {
                observer.disconnect();
                mw.hook('wiki-codemirror6').remove(receiveCm);
                for (const state of sessions.values()) {
                    state.destroy();
                }
                launches.clear();
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { create, cachePresentation, setReloadDefault };
    } else {
        root.FormEditIntegration = { create, cachePresentation, setReloadDefault };
    }
})(globalThis);


// IPE v2 的窗口结构、确认框和原生红链按钮适配
(function exposeIpeV2(root) {
    'use strict';

    function install({ pageWindow, integration }) {
        const { document, mw } = pageWindow;

        function attach(hook) {
            integration.attach({
                textarea: hook.$editArea[0],
                modal: hook.$modalWindow[0],
                title: hook.$modalTitle.find('.editPage').text().replace(/_/g, ' '),
                reloadInput: hook.$optionsLabel.find('.reloadPage')[0],
                insertControls: controls => hook.$optionsLabel.find('.watchList').parent().after(controls),
                contentReady() {
                    const progress = hook.$modalContent.find('.ipe-progress');
                    return !progress.length || progress.toArray().every(node => node.style.display === 'none');
                },
                confirmLoad(label) {
                    return new Promise(resolve => pageWindow.ssi_modal.confirm({
                        className: 'in-page-edit',
                        center: true,
                        title: '加载样板',
                        content: '加载“' + label + '”会替换当前编辑器内的全部内容。是否继续？',
                        okBtn: { className: 'btn btn-primary', label: '加载' },
                        cancelBtn: { className: 'btn btn-secondary', label: '取消' },
                    }, result => resolve(Boolean(result))));
                },
            });
        }

        // 在 document 捕获阶段记住样板, 随后由原生按钮的点击事件照常打开窗口
        // 这是事件委托, 后来插入的按钮也能处理, 不必观察 IPE 何时创建按钮
        function rememberBoilerplate(event) {
            if (event.button !== 0) {
                return;
            }
            const button = event.target.closest?.('a.in-page-edit-article-link[href]');
            if (!button) {
                return;
            }
            const url = new URL(button.href, pageWindow.location.href);
            if (url.origin !== pageWindow.location.origin || url.searchParams.get('action') !== 'edit') {
                return;
            }
            const title = url.searchParams.get('title') || decodeURIComponent(url.pathname.slice(1));
            if (title && title !== 'index.php') {
                integration.rememberLaunch(title, url.searchParams.get('boilerplate'));
            }
        }

        mw.hook('InPageEdit.quickEdit').add(attach);
        document.addEventListener('click', rememberBoilerplate, true);

        return {
            destroy() {
                document.removeEventListener('click', rememberBoilerplate, true);
                mw.hook('InPageEdit.quickEdit').remove(attach);
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { install };
    } else {
        root.FormEditIpeV2 = { install };
    }
})(globalThis);


// IPE NEXT 使用自己的事件、弹窗和复选框结构; 提示逻辑、CM6 操作及缓存与 v2 共用
(function exposeIpeNext(root) {
    'use strict';

    function install({ pageWindow, integration }) {
        const { document, mw } = pageWindow;
        let ipe;
        let releaseEditor;

        function attach({ options, modal, wikiPage }) {
            const content = modal.get$content();
            const textarea = content.querySelector('textarea[name="text"]');
            integration.attach({
                textarea,
                modal: modal.get$modal(),
                title: wikiPage.title,
                launchTitle: options.title,
                reloadInput: content.querySelector('input[name="reloadAfterSave"]'),
                // NEXT 的缺页状态已经随正文返回, 新页不用再请求分类
                context: wikiPage.pageid === 0 ? { categories: [], missing: true } : null,
                contentReady: () => true,
                prepareControls(controls) {
                    controls.querySelectorAll('input[type="checkbox"]').forEach(input => {
                        const label = input.closest('label');
                        label.classList.add('theme-ipe', 'ipe-checkbox');
                        const box = document.createElement('span');
                        box.className = 'ipe-checkbox-box';
                        input.after(box);
                    });
                    controls.querySelectorAll('button').forEach(button => {
                        button.className = 'ipe-modal-btn is-ghost';
                    });
                },
                insertControls(controls) {
                    const row = content.querySelector('input[name="minor"]').closest('label').parentElement;
                    row.style.flexWrap = 'wrap';
                    row.append(controls);
                },
                confirmLoad(label) {
                    return new Promise(resolve => ipe.modal.confirm({
                        title: '加载样板',
                        content: '加载“' + label + '”会替换当前编辑器内的全部内容。是否继续？',
                        center: true,
                        okBtn: { label: '加载', className: 'is-primary' },
                        cancelBtn: { label: '取消', className: 'is-ghost' },
                    }, result => resolve(Boolean(result))));
                },
                onClose: callback => modal.on(modal.Event.Close, callback),
            });
        }

        // NEXT 按钮 href 是内部地址, 样板要从旁边的原链接读取
        // 捕获阶段在 showModal 的异步操作前记录上下文, 不替换原生按钮及其点击处理
        function rememberBoilerplate(event) {
            if (!ipe || event.button !== 0) {
                return;
            }
            const button = event.target.closest?.('a.ipe-quick-edit.ipe__in-article-link');
            const link = button?.previousElementSibling;
            if (!link?.matches('a[href]')) {
                return;
            }
            const url = new URL(link.href, pageWindow.location.href);
            const boilerplate = url.searchParams.get('boilerplate');
            if (url.origin === pageWindow.location.origin && url.searchParams.get('action') === 'edit'
                && button.dataset.title && boilerplate) {
                integration.rememberLaunch(button.dataset.title, boilerplate);
            }
        }

        // 通过 NEXT 的 ready hook 取得对象
        function receiveIpe(value) {
            releaseEditor?.();
            ipe = value;
            releaseEditor = ipe.on('quick-edit/wiki-page', attach);
        }
        mw.hook('InPageEdit.ready').add(receiveIpe);
        document.addEventListener('click', rememberBoilerplate, true);

        return {
            destroy() {
                releaseEditor?.();
                mw.hook('InPageEdit.ready').remove(receiveIpe);
                document.removeEventListener('click', rememberBoilerplate, true);
            },
        };
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { install };
    } else {
        root.FormEditIpeNext = { install };
    }
})(globalThis);


// 页面只负责启动. 提示、缓存和各版本 IPE 的适配分别维护
const pageWindow = unsafeWindow;
pageWindow.RLQ ||= [];

pageWindow.RLQ.push([['mediawiki.api'], () => {
    const key = 'THBWiki.FormEdit.zh.v1';
    const mwApi = new pageWindow.mw.Api({ parameters: { formatversion: 2 } });
    const storage = {
        get: name => GM.getValue(name),
        set: (name, value) => GM.setValue(name, value),
    };

    const client = FormEditDataCache.create({
        parser: FormEditParser,
        boilerplates: FormEditBoilerplates,
        cacheKey: key,
        api: parameters => mwApi.get(parameters),
        storage,
        // 同时开着几个标签页时, 只让其中一页检查更新
        coordinate: task => navigator.locks ? navigator.locks.request(key + ':refresh', task) : task(),
    });

    pageWindow.FormEditCache = client;
    const settings = FormEditSettings.create({
        key: 'THBWiki.FormEdit.settings.v1',
        storage,
    });
    const styles = FormEditStyles.install(pageWindow.document);
    const integration = FormEditIntegration.create({
        pageWindow,
        client,
        api: parameters => mwApi.get(parameters),
        $: pageWindow.jQuery,
        boilerplates: FormEditBoilerplates,
        legacy: FormEditLegacy,
        editors: FormEditEditor,
        settings,
    });
    const v2 = FormEditIpeV2.install({ pageWindow, integration });
    const next = FormEditIpeNext.install({ pageWindow, integration });
    pageWindow.FormEditIntegration = {
        sessions: integration.sessions,
        destroy() {
            v2.destroy();
            next.destroy();
            integration.destroy();
            styles?.destroy();
        },
    };

    client.start().then(status => console.info('[编辑提示] 缓存已就绪', status))
        .catch(error => console.error('[编辑提示] 数据缓存启动失败', error));
}]);
