/**
 * Swaps words in a Romanian translation for the ones Jehovah's Witnesses' Romanian publications use.
 * A rule: [word in the source, Romanian word(s) to replace, (match, ...groups in lower case) => new word, not if the source has this].
 */

// Before a predicate that agrees with a feminine noun ("adunarea … a fost minunată") the gender must stay.
const NO_PREDICATE = '(?!,?\\s+(?:care\\s+)?(?:nu\\s+)?(?:este|e|era|va fi|a fost|fusese)\\s+(?:\\p{L}+\\s+)?\\p{L}*(?:ă|oare)(?!\\p{L}))';

const compileTerms = (rules) => rules.map(([source, words, replace, unless]) => ({
    source, unless, replace, words: new RegExp(`(?<![\\p{L}\\p{N}])(?:${words})(?![\\p{L}\\p{N}])`, 'giu'),
}));

function replaceTerms(terms, translated, sourceText) {
    let result = translated;
    for (const { source, unless, words, replace } of terms) {
        if (!source.test(sourceText) || (unless && unless.test(sourceText))) continue;
        result = result.replace(words, (match, ...rest) => {
            const at = rest.findIndex(x => typeof x === 'number');
            const before = rest[at + 1].slice(0, rest[at]);
            const term = replace(match, ...rest.slice(0, at).map(g => g?.toLowerCase()));
            if (match.length > 3 && match === match.toUpperCase()) return term.toUpperCase();
            if (match[0] === match[0].toLowerCase() || term.startsWith('lui ')) return term;
            // "Duhul Sfânt" has a capital everywhere, "spiritul sfânt" only where a sentence starts.
            // Likewise "Ziua Recunoștinței" and "aducerea de mulțumiri".
            if (/^(?:spirit|aducer)/.test(term) && !/(?:^|[.!?„:]\s*)$/.test(before)) return term;
            return term[0].toUpperCase() + term.slice(1);
        });
    }
    return result;
}

module.exports = { NO_PREDICATE, compileTerms, replaceTerms };
