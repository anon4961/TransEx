// ===================================================================
// 번역문 내보내기 (TransEx)
//   채팅 메시지의 원문(message.mes)과 번역문을 범위 지정해서
//   클립보드 복사 / TXT 저장하는 SillyTavern 확장
//
// 안전 원칙
//   - 채팅 데이터와 다른 확장의 저장소는 "읽기만" 한다. (쓰기·삭제 없음)
//   - 이 확장은 아무것도 저장하지 않는다. (settings.json / localStorage / IndexedDB 쓰기 없음)
//   - 주기적인 타이머·DOM 감시 없음. 버튼을 눌렀을 때만 동작한다.
//
// 번역문을 찾는 순서 (먼저 찾은 것을 사용)
//   1. extra.original_translation_backup : LLM 번역기(custom 계열)가 '원문 보기' 중 번역문을 옮겨 두는 칸
//   2. extra.display_text                : 화면 표시용 번역문. 원문과 똑같으면 '원문 보기' 상태로 보고 건너뜀
//   3. extra.bw_translation              : LLM-Context-Translator 계열의 번역문 칸
//   4. LLMtranslatorDB (IndexedDB)       : 1~3에 없을 때만. LLM 번역기 계열의 번역 캐시 (읽기 전용 조회)
//   ※ 1~3이 '원문<>번역문 함께 보기' 표시(HTML)면 번역기가 씌운 태그만 정확히 떼어 낸다.
//     - '번역문만' : 번역 부분만
//     - '원문+번역': 번역기 화면과 같은 순서(접기·펼침 = 번역→원문, 원문 먼저 보기 = 원문→번역)로
//                    문단별 짝을 한 번만 표시 (원문 전체를 따로 붙이지 않음)
//                    번역기가 화면에서 빼는 원문 코드블록은 메시지 원문에서 꺼내 짝지어 넣는다
// ===================================================================

const EXTENSION_NAME = '번역문 내보내기';
const VERSION = '1.1.2';
const NO_TRANSLATION = '(번역 없음)';
const EMPTY_AFTER_HTML = '(HTML 삭제 후 남은 내용 없음)';

// LLM 번역기(1234anon/llm-translator 및 한국 커뮤니티 수정판들)가 쓰는 번역 캐시 DB
const LLMT_DB_NAME = 'LLMtranslatorDB';
const LLMT_STORE = 'translations';
const LLMT_INDEX = 'originalText';

// ─────────────────────────────────────────────
// 공통
// ─────────────────────────────────────────────

function getCtx() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    } catch {
        return null;
    }
}

/** 채팅이 있으면 컨텍스트를, 없으면 안내 후 null */
function getChatContextOrWarn() {
    const ctx = getCtx();
    if (!ctx) {
        toastr.error('SillyTavern 정보를 읽을 수 없습니다. (실리태번 버전 확인 필요)');
        return null;
    }
    if (!Array.isArray(ctx.chat) || !ctx.chat.length) {
        toastr.error('현재 채팅이 없습니다.');
        return null;
    }
    return ctx;
}

function getLastIndex() {
    const len = getCtx()?.chat?.length ?? 0;
    return len ? len - 1 : 0;
}

function getChatId(ctx) {
    try {
        return ctx?.getCurrentChatId?.() ?? null;
    } catch {
        return null;
    }
}

function asText(value) {
    return typeof value === 'string' && value.trim() ? value : null;
}

// 버튼 연타로 같은 작업이 겹쳐 실행되지 않게 막는다
let busy = false;
async function runExclusive(task) {
    if (busy) {
        toastr.info('이전 작업을 처리 중입니다. 잠시 후 다시 눌러주세요.');
        return;
    }
    busy = true;
    try {
        await task();
    } catch (err) {
        console.error(`[${EXTENSION_NAME}]`, err);
        toastr.error('처리 중 오류가 발생했습니다: ' + (err?.message || err));
    } finally {
        busy = false;
    }
}

// ─────────────────────────────────────────────
// HTML 옵션 처리 (원문·번역문 공통, 문자열 처리만 사용 → 스크립트/이미지 실행·로딩 없음)
//   keep   : 그대로
//   strip  : ``` 기호 줄·{{img::}} 삭제 + 태그 기호만 삭제(내용 보존)
//   remove : ``` 기호 줄·{{img::}} 삭제 + 태그와 그 내용까지 삭제
//   ※ 코드블록(```) 안은 LLM이 꾸밈용으로 쓰는 RP 내용이라 지우지 않는다.
//     안에 든 HTML은 위 규칙(strip: 태그만 / remove: 태그+내용)대로 처리된다.
// ─────────────────────────────────────────────

// ```언어 … ``` → 안의 내용만 남김 (한 줄짜리 ```x``` 도 x 만 남김)
const RE_CODE_FENCE = /```(?:[\w+.-]*[ \t]*\n)?([\s\S]*?)\n?```/g;
// 짝이 맞지 않아 남은 ``` 기호 줄
const RE_LONE_FENCE = /^[ \t]*```[\w+.-]*[ \t]*(?:\n|$)/gm;
const RE_IMG_MACRO = /\{\{img::[^}]*\}\}/gi;
const RE_COMMENT = /<!--[\s\S]*?-->/g;
// 스타일·스크립트 코드는 읽을 내용이 아니므로 내용째 삭제
const RE_CODE_ELEMENT = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
// 태그 이름에 _ - : . 가 들어간 커스텀 태그(<status_window>, <inner-thought> 등)도 인식
const RE_PAIRED_TAG = /<([A-Za-z][\w:.-]*)(?:\s[^<>]*)?>[\s\S]*?<\/\1\s*>/gi;
const RE_BR = /<br\s*\/?>/gi;
const RE_BLOCK_END = /<\/(?:p|div|li|h[1-6]|blockquote|details|summary|tr)\s*>(?!\n)/gi;
const RE_ANY_TAG = /<\/?[A-Za-z][\w:.-]*(?:\s[^<>]*)?\/?>/g;

const NAMED_ENTITIES = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

function decodeEntities(text) {
    // 한 번만 치환하므로 &amp;lt; 는 "&lt;" 로 남는다 (이중 해석 없음)
    return text.replace(/&(#\d+|#x[0-9a-f]+|nbsp|lt|gt|quot|apos|amp);/gi, (match, entity) => {
        const key = entity.toLowerCase();
        if (key[0] === '#') {
            const code = key[1] === 'x' ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
            return Number.isFinite(code) && code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
        }
        return NAMED_ENTITIES[key] ?? match;
    });
}

function applyHtmlMode(text, htmlMode) {
    if (typeof text !== 'string' || !text) return '';
    if (htmlMode === 'keep') return text;

    let result = text
        .replace(/\r\n?/g, '\n')
        .replace(RE_CODE_FENCE, '$1')
        .replace(RE_LONE_FENCE, '')
        .replace(RE_IMG_MACRO, '')
        .replace(RE_COMMENT, '')
        .replace(RE_CODE_ELEMENT, '');

    if (htmlMode === 'remove') {
        // 중첩된 태그 대비 반복 (무한 반복 방지용 상한)
        for (let pass = 0; pass < 50; pass++) {
            const next = result.replace(RE_PAIRED_TAG, '');
            if (next === result) break;
            result = next;
        }
    }

    result = result
        .replace(RE_BR, '\n')
        .replace(RE_BLOCK_END, '\n')
        .replace(RE_ANY_TAG, '');

    return decodeEntities(result).trim();
}

// ─────────────────────────────────────────────
// 공백 정리 (HTML 잔재 스페이스/탭 줄 제거 후 연속 빈 줄 압축)
// ─────────────────────────────────────────────

function cleanupWhitespace(text) {
    if (!text || !text.trim()) return text;
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ─────────────────────────────────────────────
// '원문<>번역문 함께 보기' 표시(HTML) 해석
//   번역기가 씌운 껍데기(details/summary/span)만 정확히 떼어 내고, 안쪽 내용은 한 글자도 바꾸지 않는다.
//   → 어떤 HTML 옵션이든 번역기용 태그는 결과에 남지 않고, HTML 옵션은 내용 속 HTML에만 적용된다.
//   결과 parts: [문자열, 문단짝, 문자열, 문단짝, …, 문자열] (짝수 칸 = 그대로 둘 부분)
//   문단짝: { kind, first: 'trans'|'orig', trans, orig, whole? }
// ─────────────────────────────────────────────

const RE_COMBINED_VIEW = /class="[^"]*\b(?:llm-translator-details|translated_text|original_text)\b/;

// LLM 번역기 custom(v5~v6.9.x)·ForMe-G 계열이 문단(줄)마다 만드는 표시 형식 그대로
const UNIT_FORMATS = [
    {
        kind: 'unfolded', first: 'trans',
        open: '<span class="translated_text mode-unfolded">',
        sep: '</span><br><span class="original_text mode-unfolded">',
        close: '</span>',
    },
    {
        kind: 'folded', first: 'trans',
        open: '<details class="llm-translator-details mode-folded"><summary class="llm-translator-summary"><span class="translated_text clickable-text-org">',
        sep: '</span></summary><span class="original_text">',
        close: '</span></details>',
    },
    {
        kind: 'original_first', first: 'orig',
        open: '<details class="llm-translator-details mode-original-first"><summary class="llm-translator-summary"><span class="original_text clickable-text-org">',
        sep: '</span></summary><span class="translated_text">',
        close: '</span></details>',
    },
    // 짝 없는 줄 (ForMe-G: 원문·번역문 줄 수가 달라 한쪽만 남을 때)
    { kind: 'lone', first: 'trans', open: '<span class="translated_text">', close: '</span>' },
    { kind: 'lone', first: 'orig', open: '<span class="original_text">', close: '</span>' },
];
const RE_UNIT_OPEN_SOURCE = UNIT_FORMATS.map(f => f.open.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

// 문단 수가 달라 통째로 보여 줄 때의 형식 (LLM 번역기 custom)
const RE_WHOLE_OPEN = /^<details class="llm-translator-details mode-(folded|original-first)">\n[ \t]*<summary class="llm-translator-summary">/;
const RE_WHOLE_CLOSE = /\n[ \t]*<\/details>\s*$/;
const WHOLE_SEP = '</summary>\n';

function isTagBalanced(text, tag) {
    const opens = text.match(new RegExp(`<${tag}(?=[\\s>/])`, 'gi'))?.length ?? 0;
    const closes = text.match(new RegExp(`</${tag}\\s*>`, 'gi'))?.length ?? 0;
    return opens === closes;
}

/**
 * from 이후에서 needle 위치를 찾는다. 그 사이 내용의 <tag> 여닫기 짝이 맞는 첫 위치를 고른다
 * (내용 속에 같은 태그가 있어도 껍데기 경계를 잘못 자르지 않게). 짝 맞는 곳이 없으면 첫 후보.
 */
function findBoundary(text, from, needle, tag, mustEndLine) {
    let firstCandidate = -1;
    for (let idx = text.indexOf(needle, from); idx !== -1; idx = text.indexOf(needle, idx + 1)) {
        const after = idx + needle.length;
        if (mustEndLine && after < text.length && text[after] !== '\n') continue;
        if (isTagBalanced(text.slice(from, idx), tag)) return idx;
        if (firstCandidate === -1) firstCandidate = idx;
    }
    return firstCandidate;
}

function makeUnit(format, a, b) {
    if (format.kind === 'lone') {
        return format.first === 'orig'
            ? { kind: 'lone', first: 'orig', trans: '', orig: a }
            : { kind: 'lone', first: 'trans', trans: a, orig: '' };
    }
    return format.first === 'orig'
        ? { kind: format.kind, first: 'orig', orig: a, trans: b }
        : { kind: format.kind, first: 'trans', trans: a, orig: b };
}

/** 통째 표시: <details …>\n <summary>앞쪽 전체</summary>\n 뒤쪽 전체\n </details> */
function parseWholeDetails(text) {
    const open = RE_WHOLE_OPEN.exec(text);
    const close = open && RE_WHOLE_CLOSE.exec(text);
    if (!close) return null;
    const bodyStart = open[0].length;
    const sepAt = findBoundary(text, bodyStart, WHOLE_SEP, 'summary', false);
    if (sepAt === -1 || sepAt + WHOLE_SEP.length > close.index) return null;
    const summary = text.slice(bodyStart, sepAt);
    const rest = text.slice(sepAt + WHOLE_SEP.length, close.index).replace(/^[ \t]+/, '');
    const unit = open[1] === 'original-first'
        ? { kind: 'whole', first: 'orig', orig: summary, trans: rest, whole: true }
        : { kind: 'whole', first: 'trans', trans: summary, orig: rest, whole: true };
    return ['', unit, ''];
}

/** 문단(줄)별 표시를 글자 그대로 해석. 형식이 하나라도 어긋나면 null */
function parseUnitsExact(text) {
    const parts = [];
    const re = new RegExp(RE_UNIT_OPEN_SOURCE, 'g');
    let pos = 0;
    let match;
    while ((match = re.exec(text))) {
        const format = UNIT_FORMATS.find(f => f.open === match[0]);
        const bodyStart = match.index + match[0].length;
        let a;
        let b = '';
        let end;
        if (format.sep) {
            const sepAt = findBoundary(text, bodyStart, format.sep, 'span', false);
            if (sepAt === -1) return null;
            const secondStart = sepAt + format.sep.length;
            const closeAt = findBoundary(text, secondStart, format.close, 'span', true);
            if (closeAt === -1) return null;
            a = text.slice(bodyStart, sepAt);
            b = text.slice(secondStart, closeAt);
            end = closeAt + format.close.length;
        } else {
            const closeAt = findBoundary(text, bodyStart, format.close, 'span', true);
            if (closeAt === -1) return null;
            a = text.slice(bodyStart, closeAt);
            end = closeAt + format.close.length;
        }
        parts.push(text.slice(pos, match.index), makeUnit(format, a, b));
        pos = end;
        re.lastIndex = end;
    }
    parts.push(text.slice(pos));
    return parts.length > 1 ? parts : null;
}

/**
 * 위 형식과 다른 변형(옛 버전·다른 수정판)용 일반 해석.
 * DOMParser 문서는 화면과 분리된 비활성 문서라 스크립트 실행·이미지 로딩이 없다.
 * (내용 속 특수문자가 &lt; 처럼 바뀔 수 있어 정확한 해석이 실패했을 때만 쓴다)
 */
function parseUnitsDom(text) {
    const doc = new DOMParser().parseFromString(`<!doctype html><body>${text}</body>`, 'text/html');
    const body = doc.body;
    const units = [];
    const placeholder = unit => doc.createTextNode(`\uE000${units.push(unit) - 1}\uE001`);

    body.querySelectorAll('.llmt-para-gap').forEach(el => el.replaceWith('\n'));

    for (const det of body.querySelectorAll('details.llm-translator-details')) {
        if (!det.isConnected) continue;
        const summary = det.querySelector(':scope > summary');
        const trans = det.querySelector('.translated_text');
        const orig = det.querySelector('.original_text');
        let unit;
        if (trans || orig) {
            const origFirst = !!summary?.querySelector('.original_text');
            unit = { kind: 'dom', first: origFirst ? 'orig' : 'trans', trans: trans?.innerHTML ?? '', orig: orig?.innerHTML ?? '' };
        } else {
            const origFirst = det.classList.contains('mode-original-first');
            const summaryHtml = summary ? summary.innerHTML : '';
            summary?.remove();
            const restHtml = det.innerHTML.trim();
            unit = origFirst
                ? { kind: 'dom', first: 'orig', orig: summaryHtml, trans: restHtml, whole: true }
                : { kind: 'dom', first: 'trans', trans: summaryHtml, orig: restHtml, whole: true };
        }
        det.replaceWith(placeholder(unit));
    }

    for (const span of body.querySelectorAll('.translated_text')) {
        if (!span.isConnected) continue;
        const br = span.nextSibling;
        const orig = br?.nodeName === 'BR' ? br.nextSibling : null;
        if (orig?.nodeType === 1 && orig.classList.contains('original_text')) {
            const unit = { kind: 'dom', first: 'trans', trans: span.innerHTML, orig: orig.innerHTML };
            br.remove();
            orig.remove();
            span.replaceWith(placeholder(unit));
        } else {
            span.replaceWith(placeholder({ kind: 'dom', first: 'trans', trans: span.innerHTML, orig: '' }));
        }
    }
    for (const span of body.querySelectorAll('.original_text')) {
        if (!span.isConnected) continue;
        span.replaceWith(placeholder({ kind: 'dom', first: 'orig', trans: '', orig: span.innerHTML }));
    }
    if (!units.length) return null;

    const html = body.innerHTML;
    const parts = [];
    let pos = 0;
    for (const m of html.matchAll(/\uE000(\d+)\uE001/g)) {
        parts.push(html.slice(pos, m.index), units[Number(m[1])]);
        pos = m.index + m[0].length;
    }
    parts.push(html.slice(pos));
    return parts;
}

/**
 * 문단 수가 달라 태그 없이 [원문 전체 + 빈 줄 + 번역 전체](또는 반대)로 이어 붙인 표시.
 * 번역기가 기록한 원문과 글자 그대로 일치할 때만 나눈다.
 */
function parsePlainJoined(text, msg) {
    const orig = asText(msg.extra?.original_text_for_translation) ?? asText(msg.mes);
    if (!orig || text.length <= orig.length + 2) return null;
    if (text.startsWith(orig + '\n\n')) {
        return ['', { kind: 'joined', first: 'orig', orig, trans: text.slice(orig.length + 2), whole: true }, ''];
    }
    if (text.endsWith('\n\n' + orig)) {
        return ['', { kind: 'joined', first: 'trans', orig, trans: text.slice(0, text.length - orig.length - 2), whole: true }, ''];
    }
    return null;
}

/** 해석 결과 어디에도 번역기 표시용 태그가 남지 않았는지 (경계를 잘못 잘랐으면 남는다) */
function isCleanParse(parts) {
    return !!parts && parts.every(part => (typeof part === 'string'
        ? !RE_COMBINED_VIEW.test(part)
        : !RE_COMBINED_VIEW.test(part.trans) && !RE_COMBINED_VIEW.test(part.orig)));
}

/** @returns {Array<string|object>|null} 함께 보기 표시가 아니면 null */
function parseCombined(text, msg) {
    if (!RE_COMBINED_VIEW.test(text)) return parsePlainJoined(text, msg);

    const whole = parseWholeDetails(text);
    if (isCleanParse(whole)) return whole;

    const exact = parseUnitsExact(text);
    if (isCleanParse(exact)) return exact;

    try {
        return parseUnitsDom(text);
    } catch (err) {
        console.warn(`[${EXTENSION_NAME}] 함께 보기 표시 해석 실패`, err);
        return null;
    }
}

/** '번역문만': 번역 부분만 이어 붙임 (문단짝 밖의 부분은 번역문에 속한 그대로) */
function combinedTranslation(parts) {
    return parts.map(part => (typeof part === 'string' ? part : part.trans)).join('').trim();
}

/**
 * '원문+번역': 번역기 화면과 같은 순서로 문단별 짝을 한 번만. 짝과 짝 사이는 빈 줄 하나.
 * 문단 수가 달라 통째로 표시된 경우는 경계가 보이도록 [번역]/[원문] 이름표를 번역기 순서대로 붙인다.
 */
function combinedPairs(parts) {
    let out = '';
    parts.forEach((part, idx) => {
        if (typeof part === 'string') {
            const betweenUnits = idx > 0 && idx < parts.length - 1;
            out += betweenUnits && !part.trim() ? '\n\n' : part;
            return;
        }
        const order = part.first === 'orig' ? ['orig', 'trans'] : ['trans', 'orig'];
        const sides = order.filter(side => part[side].trim());
        out += part.whole
            ? sides.map(side => `${side === 'orig' ? '[원문]' : '[번역]'}\n${part[side].trim()}`).join('\n\n')
            : sides.map(side => part[side]).join('\n');
    });
    return out.trim();
}

// ─────────────────────────────────────────────
// 함께 보기(줄별 표시)에서 번역기가 빼 버리는 원문 코드블록 되살리기 — '원문+번역' 전용
//   번역기는 코드블록 안을 짝짓지 않고 번역문 쪽만 화면에 둔다. (원문 코드블록은 display_text에 없음)
//   원문 코드블록은 메시지 원문에서 번역기와 같은 규칙(줄 맨 앞 ```)으로 꺼내 순서대로 짝짓는다.
//   - 개수가 같으면 : 번역 코드블록 바로 옆 (번역기 순서: 접기·펼침 = 번역 먼저, 원문 먼저 보기 = 원문 먼저)
//   - 개수가 다르면 : 짐작해서 짝짓지 않고 메시지 끝에 [원문 코드블록]으로 붙인다
//   - 번역과 글자까지 같은 코드블록(번역 안 된 상태창 등)은 한 번만
//   통째 표시는 [원문]에 코드블록까지 이미 들어 있어 손대지 않는다.
// ─────────────────────────────────────────────

const RE_FENCE_LINE = /^\s*`{3,}/;
const ORIGINAL_CODE_LABEL = '[원문 코드블록]';

/** @returns {{start: number, end: number, text: string}[]} 닫히지 않은 ``` 는 끝까지 (번역기와 동일) */
function findCodeBlocks(text) {
    const blocks = [];
    let pos = 0;
    let open = -1;
    for (const line of text.split('\n')) {
        const lineEnd = pos + line.length;
        if (RE_FENCE_LINE.test(line)) {
            if (open === -1) {
                open = pos;
            } else {
                blocks.push({ start: open, end: lineEnd });
                open = -1;
            }
        }
        pos = lineEnd + 1;
    }
    if (open !== -1) blocks.push({ start: open, end: text.length });
    return blocks.map(block => ({ ...block, text: text.slice(block.start, block.end) }));
}

/** @returns {{origBlocks: string[], transBlocks: object[], matched: boolean}|null} 손댈 것이 없으면 null */
function planOriginalCodeBlocks(parts, msg) {
    if (parts.some(part => typeof part !== 'string' && part.whole)) return null;
    const original = asText(msg.extra?.original_text_for_translation) ?? asText(msg.mes);
    if (!original) return null;
    const origBlocks = findCodeBlocks(original.replace(/\r\n?/g, '\n')).map(block => block.text);
    if (!origBlocks.length) return null;
    // 코드블록은 짝(문단) 사이의 '그대로 둘 부분'에만 있다 (번역기가 코드블록 안은 짝짓지 않음)
    const transBlocks = parts.flatMap((part, idx) => (typeof part === 'string'
        ? findCodeBlocks(part).map(block => ({ ...block, idx }))
        : []));
    return { origBlocks, transBlocks, matched: origBlocks.length === transBlocks.length };
}

function withOriginalCodeBlocks(parts, msg) {
    const plan = planOriginalCodeBlocks(parts, msg);
    if (!plan) return parts;
    const { origBlocks, transBlocks, matched } = plan;
    const same = (a, b) => a.trim() === b.trim();
    const out = parts.slice();

    if (matched) {
        const paired = parts.find(part => typeof part !== 'string' && part.kind !== 'lone');
        const origFirst = paired?.first === 'orig';
        // 뒤쪽부터 끼워 넣어 앞쪽 코드블록 위치가 밀리지 않게
        for (let k = transBlocks.length - 1; k >= 0; k--) {
            const block = transBlocks[k];
            const orig = origBlocks[k];
            if (same(block.text, orig)) continue;
            const text = out[block.idx];
            out[block.idx] = origFirst
                ? `${text.slice(0, block.start)}${orig}\n\n${text.slice(block.start)}`
                : `${text.slice(0, block.end)}\n\n${orig}${text.slice(block.end)}`;
        }
        return out;
    }

    const leftover = origBlocks.filter(orig => !transBlocks.some(block => same(block.text, orig)));
    if (!leftover.length) return out;
    const last = out.length - 1;
    out[last] = `${out[last].trimEnd()}\n\n${ORIGINAL_CODE_LABEL}\n${leftover.join('\n\n')}`;
    return out;
}

const UNIT_KIND_LABEL = {
    unfolded: '펼침 방식',
    folded: '접기 방식',
    original_first: '원문 먼저 보기',
    lone: '짝 없는 줄',
    whole: '통째 표시(문단 수 불일치)',
    joined: '통째 이어붙임(문단 수 불일치·보호 블록 있음)',
    dom: '기타 형식(일반 해석)',
};

/** 진단용: 원문 코드블록 처리 방식 (해당 없으면 빈 배열) */
function describeCodeBlocks(parts, msg) {
    const plan = planOriginalCodeBlocks(parts, msg);
    if (!plan) return [];
    const how = plan.matched
        ? '번역 코드블록 옆에 짝지음 (같은 내용은 한 번만)'
        : `개수가 달라 끝에 ${ORIGINAL_CODE_LABEL}으로 붙임`;
    return [`→ 원문 코드블록: 원문 ${plan.origBlocks.length}개 / 번역 ${plan.transBlocks.length}개 → ${how}`];
}

/** 진단용 요약: "펼침 방식 41개 · 짝 없는 줄 1개 / 번역→원문 순" */
function describeCombined(parts) {
    const units = parts.filter(part => typeof part !== 'string');
    const counts = new Map();
    units.forEach(unit => counts.set(unit.kind, (counts.get(unit.kind) || 0) + 1));
    const kinds = [...counts].map(([kind, n]) => `${UNIT_KIND_LABEL[kind] || kind} ${n}개`).join(' · ');
    const firstPaired = units.find(unit => unit.kind !== 'lone') || units[0];
    return `${kinds} / ${firstPaired?.first === 'orig' ? '원문→번역' : '번역→원문'} 순`;
}

// ─────────────────────────────────────────────
// LLM 번역기 번역 캐시(LLMtranslatorDB) 읽기 전용 조회
//   - DB가 없으면 절대 새로 만들지 않는다 (만들어지려 하면 즉시 취소)
//   - 번역기 확장이 DB를 업그레이드하려 하면 즉시 연결을 닫아 양보한다
//   - 조회가 끝나면 바로 연결을 닫는다
// ─────────────────────────────────────────────

async function translatorDbExists() {
    if (typeof indexedDB === 'undefined') return false;
    if (typeof indexedDB.databases === 'function') {
        try {
            const list = await indexedDB.databases();
            return list.some(info => info?.name === LLMT_DB_NAME);
        } catch {
            // 일부 브라우저는 목록 조회를 막는다 → 아래 open 단계에서 판단
        }
    }
    return null; // 알 수 없음
}

/** @returns {Promise<{db: IDBDatabase|null, status: 'ok'|'absent'|'unavailable'}>} */
function openTranslatorDbReadOnly() {
    return new Promise(resolve => {
        let request;
        try {
            request = indexedDB.open(LLMT_DB_NAME);
        } catch {
            resolve({ db: null, status: 'unavailable' });
            return;
        }
        let wasMissing = false;
        request.onupgradeneeded = () => {
            // DB가 없어서 새로 만들어지려는 상황 → 만들지 않고 취소
            wasMissing = true;
            try { request.transaction.abort(); } catch { /* 이미 끝난 경우 */ }
        };
        request.onsuccess = () => {
            const db = request.result;
            if (wasMissing || !db.objectStoreNames.contains(LLMT_STORE)) {
                db.close();
                resolve({ db: null, status: 'absent' });
                return;
            }
            db.onversionchange = () => db.close();
            resolve({ db, status: 'ok' });
        };
        request.onerror = event => {
            event?.preventDefault?.();
            resolve({ db: null, status: wasMissing ? 'absent' : 'unavailable' });
        };
    });
}

/**
 * @param {string[]} keys 번역기가 DB 키로 쓰는 원문 문자열들
 * @returns {Promise<{status: 'ok'|'absent'|'unavailable'|'skip', map: Map<string,string>}>}
 */
async function lookupTranslatorDb(keys) {
    const map = new Map();
    const uniqueKeys = [...new Set(keys.filter(k => typeof k === 'string' && k))];
    if (!uniqueKeys.length) return { status: 'skip', map };

    if (await translatorDbExists() === false) return { status: 'absent', map };

    const { db, status } = await openTranslatorDbReadOnly();
    if (!db) return { status, map };

    try {
        await new Promise(resolve => {
            let tx;
            try {
                tx = db.transaction(LLMT_STORE, 'readonly');
            } catch {
                resolve();
                return;
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => resolve();
            tx.onabort = () => resolve();
            const store = tx.objectStore(LLMT_STORE);
            if (!store.indexNames.contains(LLMT_INDEX)) return; // 조회 없이 트랜잭션 자동 종료
            const index = store.index(LLMT_INDEX);
            for (const key of uniqueKeys) {
                // 같은 원문이 여러 번 저장돼 있으면 가장 최근(마지막) 기록을 사용
                const req = index.openCursor(IDBKeyRange.only(key), 'prev');
                req.onsuccess = () => {
                    const translation = req.result?.value?.translation;
                    if (asText(translation)) map.set(key, translation);
                };
            }
        });
    } finally {
        db.close();
    }
    return { status: 'ok', map };
}

// ─────────────────────────────────────────────
// 번역문 찾기
// ─────────────────────────────────────────────

// substituteParams 로 바뀔 수 있는 매크로 흔적
const RE_MACRO_HINT = /\{\{|<(?:user|bot|char|charifnotgroup|group)>/i;

const SOURCE_LABEL = {
    backup: "'원문 보기' 중 백업된 번역문 (original_translation_backup)",
    display: '표시 중인 번역문 (display_text)',
    bw: '번역문 칸 (bw_translation)',
    db: 'LLM 번역기 DB (LLMtranslatorDB)',
};

const DB_STATUS_LABEL = {
    ok: '조회함',
    absent: 'DB 없음 (LLM 번역기 미사용 또는 다른 브라우저/기기에서 번역)',
    unavailable: '열 수 없음 (브라우저 제한)',
    skip: '조회 안 함',
};

function isSameAsOriginal(text, msg) {
    const trimmed = text.trim();
    if (trimmed === (msg.mes || '').trim()) return true;
    const dbKey = asText(msg.extra?.original_text_for_translation);
    return !!dbKey && trimmed === dbKey.trim();
}

/**
 * 번역기가 DB 키로 쓴 원문 = substituteParams(mes). 매크로가 없으면 mes 그대로.
 * 매크로가 있으면 번역기가 메시지에 기록해 둔 키만 사용한다.
 * (substituteParams 를 직접 부르면 {{setvar}} 같은 매크로가 변수를 바꿀 수 있어 호출하지 않음)
 */
function translatorDbKey(msg) {
    const mes = asText(msg.mes);
    if (!mes) return null;
    if (!RE_MACRO_HINT.test(mes)) return mes;
    return asText(msg.extra?.original_text_for_translation);
}

/**
 * 채팅 데이터에서 번역문 찾기
 * @returns {{text: string, source: string, parts: Array<string|object>|null}|null}
 *   parts: '함께 보기' 표시였으면 문단짝 해석 결과 (text 는 그중 번역 부분만)
 */
function findTranslationInChat(msg) {
    const extra = msg.extra && typeof msg.extra === 'object' ? msg.extra : {};
    const candidates = [
        ['backup', extra.original_translation_backup],
        ['display', extra.display_text],
        ['bw', extra.bw_translation],
    ];
    for (const [source, value] of candidates) {
        const text = asText(value);
        if (!text) continue;
        if (isSameAsOriginal(text, msg)) continue; // '원문 보기' 상태라 원문이 들어 있는 경우
        const parts = parseCombined(text, msg);
        if (parts) {
            const translation = combinedTranslation(parts);
            if (translation) return { text: translation, source, parts };
            continue; // 번역 부분이 비어 있으면 다음 후보로
        }
        return { text, source, parts: null };
    }
    return null;
}

/**
 * @param {object[]} msgs
 * @returns {Promise<{results: Map<object, {text: string, source: string, parts: Array|null}|null>, dbStatus: string}>}
 */
async function resolveTranslations(msgs) {
    const results = new Map();
    const needDb = [];

    for (const msg of msgs) {
        const found = findTranslationInChat(msg);
        results.set(msg, found);
        if (!found) {
            const key = translatorDbKey(msg);
            if (key) needDb.push({ msg, key });
        }
    }

    let dbStatus = 'skip';
    if (needDb.length) {
        const { status, map } = await lookupTranslatorDb(needDb.map(item => item.key));
        dbStatus = status;
        for (const { msg, key } of needDb) {
            const translation = map.get(key);
            if (translation) results.set(msg, { text: translation, source: 'db', parts: null });
        }
    }

    return { results, dbStatus };
}

// ─────────────────────────────────────────────
// 숨김 메시지 판단
// ─────────────────────────────────────────────

/** 화면에서 CSS로 가려진 메시지 번호들 (렌더링된 메시지만 한 번에 조사) */
function getDomHiddenIds() {
    const hidden = new Set();
    document.querySelectorAll('#chat .mes[mesid]').forEach(el => {
        if (el.style.display === 'none' || getComputedStyle(el).display === 'none') {
            hidden.add(Number(el.getAttribute('mesid')));
        }
    });
    return hidden;
}

function passesHiddenFilter(isHidden, hiddenMode) {
    if (hiddenMode === 'skip') return !isHidden;
    if (hiddenMode === 'only') return isHidden;
    return true;
}

// ─────────────────────────────────────────────
// 핵심: 범위 내 메시지 수집
// ─────────────────────────────────────────────

function formatMessage(i, msg, contentMode, htmlMode, found) {
    const name = msg.name || (msg.is_user ? '나' : 'AI');
    const header = `[${i}] ${name}:`;

    if (contentMode === 'original') {
        const original = applyHtmlMode(msg.mes || '', htmlMode);
        return original ? [`${header}\n${original}\n`] : null;
    }
    if (contentMode === 'both' && found?.parts) {
        // '함께 보기' 표시: 번역기 화면과 같은 순서로 문단별 짝을 한 번만 (원문 전체를 따로 붙이지 않음)
        const pairs = applyHtmlMode(combinedPairs(withOriginalCodeBlocks(found.parts, msg)), htmlMode) || EMPTY_AFTER_HTML;
        return [`${header}\n${pairs}\n`];
    }

    const translation = found?.text ? (applyHtmlMode(found.text, htmlMode) || EMPTY_AFTER_HTML) : NO_TRANSLATION;
    if (contentMode === 'translation') {
        return [`${header}\n${translation}\n`];
    }
    // 'both' (함께 보기가 아닌 번역문)
    const original = applyHtmlMode(msg.mes || '', htmlMode);
    return [header, `[원문]\n${original}`, '', `[번역]\n${translation}`, ''];
}

async function collectMessages(start, end, modeConf, hiddenMode, htmlMode) {
    const ctx = getChatContextOrWarn();
    if (!ctx) return null;

    const chat = ctx.chat;
    const chatId = getChatId(ctx);
    const actualEnd = Math.min(end, chat.length - 1);
    const domHidden = getDomHiddenIds();
    const plan = [];

    for (let i = start; i <= actualEnd; i++) {
        const msg = chat[i];
        if (!msg) continue;

        const isHidden = !!msg.is_system || domHidden.has(i);
        if (!passesHiddenFilter(isHidden, hiddenMode)) continue;

        const contentMode = modeConf.type === 'bySender'
            ? (msg.is_user === true ? modeConf.userMode : modeConf.aiMode)
            : modeConf.mode;
        if (contentMode === 'exclude') continue;

        plan.push({ i, msg, contentMode });
    }

    const { results } = await resolveTranslations(
        plan.filter(item => item.contentMode !== 'original').map(item => item.msg),
    );

    // 번역문을 찾는 동안 채팅이 바뀌었으면 결과를 버린다
    if (getChatId(getCtx()) !== chatId) {
        toastr.warning('불러오는 중에 채팅이 바뀌어 취소했습니다. 다시 눌러주세요.');
        return null;
    }

    const lines = [];
    for (const { i, msg, contentMode } of plan) {
        const formatted = formatMessage(i, msg, contentMode, htmlMode, results.get(msg));
        if (formatted) lines.push(...formatted);
    }

    if (!lines.length) {
        toastr.warning('선택 범위에 해당하는 메시지가 없습니다.');
        return null;
    }
    return lines.join('\n');
}

// ─────────────────────────────────────────────
// 클립보드 복사
// ─────────────────────────────────────────────

function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    // 화면 밖·투명 처리 + 16px 글꼴(iOS 확대 방지)
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px;';
    document.body.appendChild(ta);
    let ok = false;
    try {
        ta.select();
        ta.setSelectionRange(0, text.length);
        ok = document.execCommand('copy');
    } catch {
        ok = false;
    }
    ta.remove();
    return ok;
}

/**
 * @param {string} text
 * @param {boolean} afterLoading 방금 비동기로 내용을 불러온 뒤 복사하는 경우 (브라우저가 복사를 막을 수 있음)
 */
async function copyToClipboard(text, afterLoading = false) {
    if (navigator.clipboard?.writeText && window.isSecureContext) {
        try {
            await navigator.clipboard.writeText(text);
            toastr.success('클립보드에 복사되었습니다!');
            return true;
        } catch {
            // 아래 대체 방식으로
        }
    }
    if (legacyCopy(text)) {
        toastr.success('클립보드에 복사되었습니다!');
        return true;
    }
    toastr.warning(afterLoading
        ? '미리보기에 불러왔지만 브라우저 제한으로 자동 복사가 안 됐습니다. 📋 버튼을 한 번 더 눌러주세요.'
        : '클립보드 복사에 실패했습니다. 미리보기 내용을 길게 눌러 직접 복사해주세요.');
    return false;
}

// ─────────────────────────────────────────────
// TXT 저장
// ─────────────────────────────────────────────

function saveAsTxt(text, label) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const filename = `번역내보내기_${label}_${stamp}.txt`;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 모바일 브라우저는 다운로드 시작이 늦을 수 있어 URL 해제를 미룬다
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    toastr.success(`"${filename}" 다운로드를 시작했습니다.`);
}

// ─────────────────────────────────────────────
// 입력값 파싱
// ─────────────────────────────────────────────

function getOptionValues() {
    const hiddenMode = $('#tranexp_hidden').val() || 'skip';
    const htmlMode = $('#tranexp_html').val() || 'strip';
    const applyType = $('#tranexp_applytype').val() || 'uniform';
    const modeConf = applyType === 'bySender'
        ? {
            type: 'bySender',
            userMode: $('#tranexp_user_mode').val() || 'original',
            aiMode: $('#tranexp_ai_mode').val() || 'translation',
        }
        : { type: 'uniform', mode: $('#tranexp_mode').val() || 'translation' };
    return { hiddenMode, htmlMode, modeConf };
}

function getRangeValues() {
    const startRaw = String($('#tranexp_start').val() ?? '').trim();
    const endRaw = String($('#tranexp_end').val() ?? '').trim();
    const lastIdx = getLastIndex();

    let start = startRaw === '' ? 0 : parseInt(startRaw, 10);
    let end = endRaw === '' ? lastIdx : parseInt(endRaw, 10);
    if (Number.isNaN(start)) start = 0;
    if (Number.isNaN(end)) end = lastIdx;

    if (start < 0) start = 0;
    if (end > lastIdx) end = lastIdx;
    if (start > end) {
        toastr.error('시작 번호가 끝 번호보다 큽니다.');
        return null;
    }

    $('#tranexp_start').val(start);
    $('#tranexp_end').val(end);
    return { start, end };
}

function getExportLabel(modeConf) {
    if (modeConf.type === 'bySender') return '발신자별';
    return { original: '원문', translation: '번역', both: '원문+번역' }[modeConf.mode] || modeConf.mode;
}

/** 범위·옵션대로 새로 수집해서 미리보기에 넣고 반환 */
async function loadFromInputs() {
    if (!getChatContextOrWarn()) return null;
    const range = getRangeValues();
    if (!range) return null;
    const { hiddenMode, htmlMode, modeConf } = getOptionValues();
    const text = await collectMessages(range.start, range.end, modeConf, hiddenMode, htmlMode);
    if (text !== null) $('#tranexp_preview').val(text);
    return text;
}

// ─────────────────────────────────────────────
// 단어 치환 (미리보기 내용에만 적용, 채팅 데이터는 그대로)
// ─────────────────────────────────────────────

function applySlotReplacement($slot) {
    const $preview = $('#tranexp_preview');
    const current = String($preview.val() ?? '');
    if (!current.trim()) {
        toastr.warning("먼저 '불러오기'로 미리보기에 내용을 표시하세요.");
        return;
    }
    const from = String($slot.find('.tranexp_slot_from').val() ?? '');
    const to = String($slot.find('.tranexp_slot_to').val() ?? '');
    if (!from) {
        toastr.warning('찾을 단어를 입력하세요.');
        return;
    }
    // split/join: 정규식·$ 기호 해석 없이 글자 그대로 치환
    const parts = current.split(from);
    const count = parts.length - 1;
    if (!count) {
        toastr.info('바꿀 대상이 없습니다.');
        return;
    }
    $preview.val(parts.join(to));
    toastr.success(`${count}곳 치환 적용됨`);
}

function addReplacementSlot() {
    $('#tranexp_slot_list').append(`
<div class="tranexp_slot">
    <input type="text" class="tranexp_slot_from" placeholder="찾을 단어" />
    <span class="tranexp_slot_arrow">→</span>
    <input type="text" class="tranexp_slot_to" placeholder="바꿀 단어" />
    <button class="tranexp_slot_btn tranexp_slot_apply" title="지금 미리보기에 치환 적용">✓</button>
    <button class="tranexp_slot_btn tranexp_slot_delete" title="슬롯 삭제">✗</button>
</div>`);
}

// ─────────────────────────────────────────────
// 진단 (모바일에서 원인 확인용, 읽기만 함)
// ─────────────────────────────────────────────

function describeField(value) {
    if (value === undefined) return '없음';
    if (value === null) return 'null';
    if (typeof value !== 'string') return `문자열 아님 (${typeof value})`;
    if (!value.trim()) return '빈 문자열';
    const head = value.slice(0, 40).replace(/\n/g, '⏎');
    return `있음 (${value.length}자) "${head}${value.length > 40 ? '…' : ''}"`;
}

async function buildDiagnostics(idx) {
    const ctx = getChatContextOrWarn();
    if (!ctx) return null;
    const msg = ctx.chat[idx];
    if (!msg) {
        toastr.warning(`${idx}번 메시지가 없습니다.`);
        return null;
    }
    const extra = msg.extra && typeof msg.extra === 'object' ? msg.extra : {};
    const domHidden = getDomHiddenIds().has(idx);
    const yesNo = v => (v ? '예' : '아니오');
    const sameAsOriginal = v => (asText(v) ? ` / 원문과 같음: ${yesNo(isSameAsOriginal(v, msg))}` : '');
    const combinedMark = v => (asText(v) ? ` / 함께보기 HTML: ${yesNo(RE_COMBINED_VIEW.test(v))}` : '');

    const key = translatorDbKey(msg);
    const db = await lookupTranslatorDb(key ? [key] : []);
    const dbText = key ? db.map.get(key) : undefined;
    const { results, dbStatus } = await resolveTranslations([msg]);
    const chosen = results.get(msg);

    const lines = [
        `[TransEx 진단] v${VERSION} / 메시지 #${idx} (전체 ${ctx.chat.length}개)`,
        `발신: ${msg.is_user ? '유저' : 'AI'} / 숨김(is_system): ${yesNo(msg.is_system)} / 화면 숨김(CSS): ${yesNo(domHidden)}`,
        `스와이프: ${Number.isInteger(msg.swipe_id) ? msg.swipe_id + 1 : '-'} / ${Array.isArray(msg.swipes) ? msg.swipes.length : '-'}`,
        `원문(mes): ${describeField(msg.mes)}`,
        `display_text: ${describeField(extra.display_text)}${sameAsOriginal(extra.display_text)}${combinedMark(extra.display_text)}`,
        `original_translation_backup: ${describeField(extra.original_translation_backup)}${combinedMark(extra.original_translation_backup)}`,
        `bw_translation: ${describeField(extra.bw_translation)}`,
        `original_text_for_translation: ${describeField(extra.original_text_for_translation)}${asText(extra.original_text_for_translation) ? ` / 원문과 같음: ${yesNo(extra.original_text_for_translation.trim() === (msg.mes || '').trim())}` : ''}`,
        `DB 조회 키: ${key ? (key === msg.mes ? '원문 그대로' : '번역기가 기록한 키') : '없음 (매크로 포함 원문 + 기록된 키 없음)'}`,
        `LLMtranslatorDB: ${DB_STATUS_LABEL[db.status] || db.status}${db.status === 'ok' ? ` / 이 메시지 번역: ${describeField(dbText)}` : ''}`,
        `→ 내보낼 번역문 출처: ${chosen ? SOURCE_LABEL[chosen.source] : NO_TRANSLATION}${dbStatus !== 'skip' ? ` (DB: ${DB_STATUS_LABEL[dbStatus] || dbStatus})` : ''}`,
        `→ 번역문 앞부분: ${chosen ? describeField(chosen.text) : '-'}`,
        ...(chosen?.parts ? [
            `→ 함께 보기 형식: ${describeCombined(chosen.parts)}`,
            ...describeCodeBlocks(chosen.parts, msg),
            "※ '번역문만'은 번역 부분만, '원문+번역'은 번역기 화면과 같은 순서로 문단별 짝이 한 번만 나옵니다. (번역기용 태그는 어떤 HTML 옵션에서도 빠짐)",
        ] : []),
    ];
    return lines.join('\n');
}

// ─────────────────────────────────────────────
// 버튼 핸들러
// ─────────────────────────────────────────────

function handleLoadPreview() {
    runExclusive(loadFromInputs);
}

function handleLoadLastAiMessage() {
    runExclusive(async () => {
        const ctx = getChatContextOrWarn();
        if (!ctx) return;

        const { hiddenMode, htmlMode, modeConf } = getOptionValues();
        const domHidden = getDomHiddenIds();
        const chat = ctx.chat;
        let targetIdx = -1;
        for (let i = chat.length - 1; i >= 0; i--) {
            const msg = chat[i];
            if (!msg || msg.is_user === true) continue;
            if (!passesHiddenFilter(!!msg.is_system || domHidden.has(i), hiddenMode)) continue;
            targetIdx = i;
            break;
        }

        if (targetIdx === -1) {
            toastr.warning('조건에 맞는 AI 메시지를 찾을 수 없습니다.');
            return;
        }

        $('#tranexp_start').val(targetIdx);
        $('#tranexp_end').val(targetIdx);

        const text = await collectMessages(targetIdx, targetIdx, modeConf, hiddenMode, htmlMode);
        if (text !== null) {
            $('#tranexp_preview').val(text);
            toastr.success(`마지막 AI 메시지(${targetIdx}번)를 불러왔습니다.`);
        }
    });
}

function handleCleanup() {
    const $preview = $('#tranexp_preview');
    const current = String($preview.val() ?? '');
    if (!current.trim()) {
        toastr.warning('미리보기에 내용이 없습니다.');
        return;
    }
    const cleaned = cleanupWhitespace(current);
    $preview.val(cleaned);
    if (cleaned.length < current.length) {
        toastr.success('공백 정리 완료!');
    } else {
        toastr.info('정리할 공백이 없습니다.');
    }
}

function handleCopy() {
    const preview = String($('#tranexp_preview').val() ?? '');
    if (preview.trim()) {
        // 미리보기 내용이 있으면 기다림 없이 바로 복사 (모바일 브라우저의 복사 제한 회피)
        copyToClipboard(preview);
        return;
    }
    runExclusive(async () => {
        const text = await loadFromInputs();
        if (text) await copyToClipboard(text, true);
    });
}

function handleSave() {
    const label = getExportLabel(getOptionValues().modeConf);
    const preview = String($('#tranexp_preview').val() ?? '');
    if (preview.trim()) {
        saveAsTxt(preview, label);
        return;
    }
    runExclusive(async () => {
        const text = await loadFromInputs();
        if (text) saveAsTxt(text, label);
    });
}

function handleDiagnose() {
    runExclusive(async () => {
        const raw = String($('#tranexp_diag_idx').val() ?? '').trim();
        const idx = raw === '' ? getLastIndex() : parseInt(raw, 10);
        if (Number.isNaN(idx) || idx < 0) {
            toastr.warning('메시지 번호를 확인해주세요.');
            return;
        }
        $('#tranexp_diag_idx').val(idx);
        const report = await buildDiagnostics(idx);
        if (report) $('#tranexp_diag_out').val(report);
    });
}

function handleDiagnoseCopy() {
    const report = String($('#tranexp_diag_out').val() ?? '');
    if (!report.trim()) {
        toastr.warning('먼저 진단을 실행하세요.');
        return;
    }
    copyToClipboard(report);
}

function handleChatChanged() {
    const $preview = $('#tranexp_preview');
    if (String($preview.val() ?? '').trim()) {
        $preview.val('');
        toastr.info('채팅이 바뀌어 미리보기를 비웠습니다.', EXTENSION_NAME, { timeOut: 2500 });
    }
    $('#tranexp_diag_out').val('');
}

// ─────────────────────────────────────────────
// UI 세팅패널 주입
// ─────────────────────────────────────────────

function loadSettingsUI() {
    const settingsHtml = `
<div id="tranexp_settings" class="extension_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>번역문 내보내기</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down"></div>
        </div>
        <div class="inline-drawer-content" style="display:none;">

            <!-- 메시지 범위 -->
            <div class="tranexp_row">
                <span class="tranexp_label">메시지 범위</span>
                <div class="tranexp_range_wrap">
                    <input id="tranexp_start" type="number" min="0" inputmode="numeric" placeholder="시작" class="tranexp_num_input" />
                    <span>~</span>
                    <input id="tranexp_end" type="number" min="0" inputmode="numeric" placeholder="끝" class="tranexp_num_input" />
                    <button id="tranexp_btn_fillmax" class="menu_button tranexp_small_btn" title="끝 번호를 마지막 메시지로 채우기">마지막</button>
                </div>
            </div>

            <!-- 옵션 그리드 (드롭다운) -->
            <div class="tranexp_grid">

                <span class="tranexp_grid_label">숨김 메시지</span>
                <select id="tranexp_hidden" class="tranexp_select">
                    <option value="skip" selected>제외</option>
                    <option value="include">포함</option>
                    <option value="only">숨김만</option>
                </select>

                <span class="tranexp_grid_label">적용 방식</span>
                <select id="tranexp_applytype" class="tranexp_select">
                    <option value="uniform" selected>일괄</option>
                    <option value="bySender">발신자별</option>
                </select>

                <span class="tranexp_grid_label" id="tranexp_uniform_label">내보낼 내용</span>
                <select id="tranexp_mode" class="tranexp_select">
                    <option value="translation" selected>번역문만</option>
                    <option value="original">원문만</option>
                    <option value="both">원문+번역</option>
                </select>

                <span class="tranexp_grid_label tranexp_sender_row" style="display:none;">유저 메시지</span>
                <select id="tranexp_user_mode" class="tranexp_select tranexp_sender_row" style="display:none;">
                    <option value="translation">번역문만</option>
                    <option value="original" selected>원문만</option>
                    <option value="both">원문+번역</option>
                    <option value="exclude">제외</option>
                </select>

                <span class="tranexp_grid_label tranexp_sender_row" style="display:none;">AI 메시지</span>
                <select id="tranexp_ai_mode" class="tranexp_select tranexp_sender_row" style="display:none;">
                    <option value="translation" selected>번역문만</option>
                    <option value="original">원문만</option>
                    <option value="both">원문+번역</option>
                    <option value="exclude">제외</option>
                </select>

                <span class="tranexp_grid_label">HTML 옵션</span>
                <select id="tranexp_html" class="tranexp_select">
                    <option value="strip" selected>태그만삭제</option>
                    <option value="keep">미삭제</option>
                    <option value="remove">전체삭제</option>
                </select>

            </div>

            <!-- 미리보기 -->
            <div class="tranexp_row">
                <span class="tranexp_label">미리보기</span>
                <button id="tranexp_btn_preview" class="menu_button tranexp_small_btn">불러오기</button>
                <button id="tranexp_btn_last_ai" class="menu_button tranexp_small_btn" title="가장 최신 AI 메시지만 불러오기">🤖 마지막 메시지</button>
            </div>
            <textarea id="tranexp_preview" class="tranexp_textarea" readonly placeholder="'불러오기' 버튼을 눌러 내용을 확인하세요."></textarea>
            <div class="tranexp_clear_row">
                <button id="tranexp_btn_cleanup" class="menu_button tranexp_small_btn tranexp_clear_btn">🧹 공백 정리</button>
                <button id="tranexp_btn_clear" class="menu_button tranexp_small_btn tranexp_clear_btn">🗑 비우기</button>
            </div>

            <!-- 단어 치환 (접힘 메뉴) -->
            <div class="tranexp_fold_wrap">
                <div class="tranexp_fold_header">
                    <span class="tranexp_fold_arrow">▶</span>
                    <b>단어 치환</b>
                </div>
                <div class="tranexp_fold_body" style="display:none;">
                    <div id="tranexp_slot_list"></div>
                    <button id="tranexp_btn_add_slot" class="menu_button tranexp_small_btn">＋ 슬롯 추가</button>
                </div>
            </div>

            <!-- 실행 버튼 -->
            <div class="tranexp_action_row">
                <button id="tranexp_btn_copy" class="menu_button">📋 클립보드 복사</button>
                <button id="tranexp_btn_save" class="menu_button">💾 TXT 저장</button>
            </div>

            <!-- 번역 진단 (접힘 메뉴) -->
            <div class="tranexp_fold_wrap">
                <div class="tranexp_fold_header">
                    <span class="tranexp_fold_arrow">▶</span>
                    <b>번역 진단 (문제 확인용)</b>
                </div>
                <div class="tranexp_fold_body" style="display:none;">
                    <div class="tranexp_row">
                        <span class="tranexp_diag_label">메시지 번호</span>
                        <input id="tranexp_diag_idx" type="number" min="0" inputmode="numeric" placeholder="마지막" class="tranexp_num_input" />
                        <button id="tranexp_btn_diag" class="menu_button tranexp_small_btn">진단</button>
                        <button id="tranexp_btn_diag_copy" class="menu_button tranexp_small_btn">결과 복사</button>
                    </div>
                    <textarea id="tranexp_diag_out" class="tranexp_textarea tranexp_diag_area" readonly placeholder="번역문이 '(번역 없음)'으로 나오는 메시지 번호를 넣고 '진단'을 누르면, 번역문이 어디에 있는지(또는 없는지) 표시됩니다. 채팅 데이터는 바꾸지 않습니다."></textarea>
                </div>
            </div>

        </div>
    </div>
</div>`;

    $('#extensions_settings').append(settingsHtml);
    const $root = $('#tranexp_settings');

    $('#tranexp_btn_fillmax').on('click', () => {
        $('#tranexp_end').val(getLastIndex());
    });

    $('#tranexp_btn_preview').on('click', handleLoadPreview);
    $('#tranexp_btn_last_ai').on('click', handleLoadLastAiMessage);
    $('#tranexp_btn_cleanup').on('click', handleCleanup);
    $('#tranexp_btn_clear').on('click', () => {
        $('#tranexp_preview').val('');
        toastr.info('미리보기를 비웠습니다.');
    });

    $root.on('click', '.tranexp_fold_header', function () {
        const $body = $(this).next('.tranexp_fold_body');
        const willOpen = $body.is(':hidden');
        $body.toggle(willOpen);
        $(this).find('.tranexp_fold_arrow').text(willOpen ? '▼' : '▶');
    });

    $('#tranexp_btn_add_slot').on('click', addReplacementSlot);
    $('#tranexp_slot_list')
        .on('click', '.tranexp_slot_apply', function () {
            applySlotReplacement($(this).closest('.tranexp_slot'));
        })
        .on('click', '.tranexp_slot_delete', function () {
            $(this).closest('.tranexp_slot').remove();
        });

    $('#tranexp_applytype').on('change', function () {
        const isBySender = $(this).val() === 'bySender';
        $('#tranexp_uniform_label, #tranexp_mode').toggle(!isBySender);
        $('.tranexp_sender_row').toggle(isBySender);
    });

    $('#tranexp_btn_copy').on('click', handleCopy);
    $('#tranexp_btn_save').on('click', handleSave);
    $('#tranexp_btn_diag').on('click', handleDiagnose);
    $('#tranexp_btn_diag_copy').on('click', handleDiagnoseCopy);
}

// ─────────────────────────────────────────────
// 초기화
// ─────────────────────────────────────────────

jQuery(() => {
    if (document.getElementById('tranexp_settings')) return; // 중복 주입 방지
    loadSettingsUI();

    const ctx = getCtx();
    if (ctx?.eventSource && ctx?.eventTypes?.CHAT_CHANGED) {
        ctx.eventSource.on(ctx.eventTypes.CHAT_CHANGED, handleChatChanged);
    }
    console.log(`[${EXTENSION_NAME}] v${VERSION} 로드 완료`);
});
