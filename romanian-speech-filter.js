'use strict';

/**
 * Gemini writes down any language it hears and sometimes invents text (maths, code, "Step 1: Identify
 * the target"). For a Romanian speaker all of that is wrong. In the 2026-12-27 meeting the phone played
 * the English aloud, Gemini heard it, and the app translated and spoke it again, in a loop.
 *
 * filterRomanian() keeps the Romanian words and takes out runs of English or symbols. Each word gets a
 * score (Romanian > 0, English < 0, unknown 0) and the best split into runs is found, where changing
 * language has a cost, so a name or a single English word inside Romanian speech is kept.
 */
const words = (s) => new Set(s.trim().toLowerCase().split(/\s+/));
// Words that exist in both languages (care, are, a, in, an, me, or, am, fi, plan…) are in neither list.
const ENGLISH = words(`the and of to is that was were with him his he we us they them when who whom what this it its it's not for
    our have can will even be been being you your from by at if how why there where which would could should must into as but she her
    their my has had did do does doesn't don't didn't isn't can't won't that's let's we'll we're i'm know known think only also then than so on all any
    some these those other about because before after more most very many much such like just let see get got give given go going
    now here again never always both between through during against without while until since each every own same first second
    last new old good great right thing things people young friends brothers sister brother god lord day days time life heart
    said says say come came take taken make made help helped want wants need decided age kept keep laws exactly every`);
const ROMANIAN = words(`si să sa că ca nu de la cu în pe din este e sunt suntem sunteți noi voi ne vă care o un unei unui pentru ce lui iar
    dar mai al ale ai au aveți avem avea fost ei el ea ele eu am poate putem pot cum vom voi va vor sau dacă când foarte acest această
    aceasta acesta acestea aceste aceștia aici acolo atunci acum prin după până fără despre toți toate tot totul fie fiecare nostru
    noastră noastre noștri lor său sa săi sale meu mea mei tău ta tale tăi îi îl îți își ți mi le li i-a l-a s-a ne-a au-a într-un
    într-o dintre spre asupra decât așa doar numai chiar încă deci astfel unde cine cui cel cea cei cele unul una doi două trei
    patru cinci șase șapte opt nouă zece da bine Iehova Dumnezeu Isus Iisus Hristos Biblia capitolul versetul versetele paragraful
    fratele frate frați frații fraților sora surori amin mulțumim vedem spune facem avut era erau unii altul alții alte altă alt lucru lucruri lucrul
    ani anii zile ziua viața viață oameni oamenii inima inimă credință timp timpul parte partea`);
const NOT_LETTERS = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const SWITCH = 1.5;

// Never in a transcript of speech: $n=1$, \le, `code`, **bold**, {}, <span>, a_1, :*
const SYMBOLS = /[$\\`{}<>_|=^~]|\*|\/\/|\w\(\)/;

function score(token, i, all) {
    if (SYMBOLS.test(token)) return -2;
    const w = token.replace(NOT_LETTERS, '').toLowerCase().replace(/’/g, "'");
    if (!w || /^[\d.,:;-]+$/.test(w)) return 0;
    if (/[ăâîșțşţ]/.test(w) || ROMANIAN.has(w)) return 1;
    // Inside a sentence a capital means a name ("New York", "JW Broadcasting"): weak evidence at most.
    const isName = i > 0 && /^\p{Lu}/u.test(token) && w !== 'i' && !/[.!?:»”"]$/.test(all[i - 1]);
    if (ENGLISH.has(w)) return isName ? -0.5 : -1;
    if (isName) return 0;
    if (/(?:ului|ilor|elor|ească|este|ează|ției|ții|ul|ile|ele|esc|eau)$/.test(w) && w.length > 4) return 0.6;
    if (/[wyq]|th|sh|ck|ee|oo|ough|tion|(?:ing|ed|ly|ous|ful|ness|'s)$/.test(w) && w.length > 3) return -0.6;
    return 0;
}

/** @returns {{ text: string, removed: string[] }} the Romanian speech, and each run taken out */
function filterRomanian(transcript) {
    const tokens = transcript
        .replace(/\b(?:spk:\d+|lang:[A-Za-z]+)/g, ' ') // labels that leak out of the model
        .split(/\s+/).filter(Boolean);
    if (!tokens.length) return { text: '', removed: [] };
    const scores = tokens.map(score);

    // best[state] = best total so far when the current word is Romanian (0) or not (1)
    let best = [0, 0];
    const from = [];
    scores.forEach((s, i) => {
        const step = [0, 1].map((state) => {
            const stay = best[state], change = best[1 - state] - (i ? SWITCH : 0);
            return stay >= change ? [stay, state] : [change, 1 - state];
        });
        from.push([step[0][1], step[1][1]]);
        best = [step[0][0] + s, step[1][0] - s];
    });
    let state = best[1] > best[0] ? 1 : 0;
    const foreign = new Array(tokens.length);
    for (let i = tokens.length - 1; i >= 0; i--) { foreign[i] = state === 1; state = from[i][state]; }

    const kept = [], removed = [];
    for (let i = 0; i < tokens.length;) {
        let end = i;
        while (end < tokens.length && foreign[end] === foreign[i]) end++;
        const run = tokens.slice(i, end), evidence = -scores.slice(i, end).reduce((a, b) => a + b, 0);
        if (foreign[i] && evidence >= 1.5) removed.push(run.join(' '));
        else kept.push(...run);
        i = end;
    }
    const text = kept.join(' ').replace(/^[\s.,:;!?…*]+/, '');
    return { text: /[\p{L}\p{N}]/u.test(text) ? text : '', removed };
}

/** Recognises the app's own spoken English coming back through the microphone. */
class EchoDetector {
    constructor({ windowMs = 120000, withinMs = 60000, now = Date.now } = {}) {
        Object.assign(this, { windowMs, withinMs, now, spoken: [], heard: [] });
    }

    static threes(text) {
        const w = text.toLowerCase().replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
        return w.slice(2).map((_, i) => w.slice(i, i + 3).join(' '));
    }

    shown(text) {
        const now = this.now();
        this.spoken = this.spoken.filter(s => now - s.at < this.windowMs);
        // With the end of the line before: an echo can run from one line into the next.
        const all = `${this.spoken.length ? this.spoken[this.spoken.length - 1].tail : ''} ${text}`;
        this.spoken.push({ at: now, tail: all.split(/\s+/).slice(-2).join(' '), threes: EchoDetector.threes(all) });
    }

    /**
     * Is this text (at least four words) something the app said in the last two minutes? Strict, because
     * Gemini's own translation of a sentence can resemble the one the app showed.
     */
    matches(text) {
        const now = this.now(), threes = EchoDetector.threes(text);
        if (threes.length < 2) return false;
        const known = new Set(this.spoken.filter(s => now - s.at < this.windowMs).flatMap(s => s.threes));
        return threes.filter(t => known.has(t)).length / threes.length >= 0.7;
    }

    /** @returns {boolean} true when the voice is clearly reaching the microphone: one long match or two short */
    isEcho(removed) {
        if (!this.matches(removed)) return false;
        const now = this.now();
        this.heard = this.heard.filter(t => now - t < this.withinMs);
        this.heard.push(now);
        if (EchoDetector.threes(removed).length < 4 && this.heard.length < 2) return false;
        this.heard = [];
        return true;
    }
}

/** Maths, code or notes that nobody said, as opposed to speech in another language. */
const isInvented = (text) => SYMBOLS.test(text);

/**
 * Other languages: Gemini sometimes adds notes of its own ('Draft 1:* "…" (A bit repetitive)'). Nobody speaks
 * an asterisk, so from the sentence that has one on, it is not speech. "$" stays: "$5" is how speech is written.
 */
const NOTE_MARK = /[*\\`{}<>_|=^~]|\/\//;
function withoutNotes(text) {
    const mark = text.search(NOTE_MARK);
    if (mark < 0) return { text, removed: [] };
    const start = Math.max(...['. ', '? ', '! ', '… '].map(end => text.lastIndexOf(end, mark - 1) + 1), 0);
    return { text: text.slice(0, start).trim(), removed: [text.slice(start).trim()] };
}

module.exports = { filterRomanian, withoutNotes, isInvented, EchoDetector };
