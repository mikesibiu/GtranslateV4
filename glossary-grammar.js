'use strict';

/**
 * A glossary entry forces one fixed word form: "într-un mod înțelept" becomes "acting wise", "eforturi"
 * becomes "an efforts". Google also returns the translation made without the glossary, whose grammar is
 * right. Where the two differ only in the form of the same word, use the form from the plain one.
 * Different words are never touched, so the glossary's choice of term always stands.
 */
// Only these two kinds of change. A shared stem is not enough: elders/elderly, hard/hardly and
// publisher/publish are different words.
const PLURALS = [['', 's'], ['', 'es'], ['y', 'ies']];
const ADJECTIVE = /^(wise|faithful|loyal|humble|sincere|honest|patient|courageous|zealous|diligent|careful|righteous|spiritual)(?:r|st|ly)?$/;
const FIXED = /^heavens?$/; // the glossary chooses between these on purpose
const bare = (w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

function sameWord(a, b) {
    if (a === b || a.length < 4 || b.length < 4 || FIXED.test(a)) return false;
    const stem = (w) => w.replace(/^humbly$/, 'humble').match(ADJECTIVE)?.[1];
    if (stem(a) && stem(a) === stem(b)) return true;
    const isPlural = (one, many) => PLURALS.some(([x, y]) => one.endsWith(x) && one.length - x.length >= 3
        && many === one.slice(0, one.length - x.length) + y);
    return isPlural(a, b) || isPlural(b, a);
}

function useGrammaticalForms(withGlossary, plain) {
    if (!withGlossary || !plain || withGlossary === plain) return withGlossary;
    const parts = withGlossary.split(/(\s+)/); // words at even positions, the spaces between them kept
    const g = parts.filter((_, i) => i % 2 === 0).map(bare);
    const p = plain.split(/\s+/).map(bare);
    if (g.length * p.length > 250000) return withGlossary;

    // Longest common word sequence; one differing word between two matches is the same place in both.
    const len = Array.from({ length: g.length + 1 }, () => new Uint16Array(p.length + 1));
    for (let i = g.length - 1; i >= 0; i--) {
        for (let j = p.length - 1; j >= 0; j--) {
            len[i][j] = g[i] === p[j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
        }
    }
    for (let i = 0, j = 0; i < g.length && j < p.length;) {
        if (g[i] === p[j]) { i++; j++; continue; }
        const together = len[i + 1][j + 1] === len[i][j]; // skipping both words loses no match
        const word = parts[i * 2], at = word.toLowerCase().indexOf(g[i]);
        const isName = i > 0 && /\p{Lu}/u.test(word[at] || ''); // "Witnesses", "Scriptures"
        if (together && !isName && sameWord(g[i], p[j])) {
            const form = word[at] === word[at].toLowerCase() ? p[j] : p[j][0].toUpperCase() + p[j].slice(1);
            parts[i * 2] = word.slice(0, at) + form + word.slice(at + g[i].length);
            i++; j++;
        } else if (together) { i++; j++; } else if (len[i + 1][j] >= len[i][j + 1]) i++; else j++;
    }
    return parts.join('');
}

module.exports = { useGrammaticalForms };
