/**
 * Romanian has one "you" for a person (tu) and one for a group (voi); English does not say which. Google
 * mixed them within one talk (2026-12-28: 24 of 40 lines said "tu" to a whole class), also for French "vous". A greeting in front
 * of the text settles it, and is taken off the translation again. Not in prayer: God is addressed as "Tu".
 */
const TRANSLATED = /^[^\n,.]{0,20}?fra[țt]i(?:lor)? [șs]i surori(?:lor)?[,!:.;]?\s*/i;
const GREETINGS = {
    'en-ro': { text: 'Dear brothers and sisters,\n', translated: TRANSLATED },
    'fr-ro': { text: 'Chers frères et sœurs,\n', translated: TRANSLATED },
};
// French says which "you" it is, and prays with "tu": the greeting is for "vous" alone.
const VOUS = /(?<!\p{L})(?:vous|votre|vos|vôtres?)(?!\p{L})/iu;
const TU = /(?<!\p{L})(?:tu|te|toi|ton|ta|tes|tiens?|tiennes?|t['’]\p{L}+)(?!\p{L})/iu;
const ALREADY_GREETS_FR = /^\W*(?:(?:mes )?(?:très )?chers? )?(?:frères et (?:sœurs|soeurs)(?!\p{L})|(?:frères|amis),)/iu;
const ALREADY_GREETS = /^\W*(?:my )?(?:dear )?(?:brothers and sisters\b|(?:brothers|friends|sisters),)/i;

// All of these are tested against one sentence, from its first word.
const GOD = '(?:(?:our |dear |loving |heavenly |holy |almighty )*(?:jehovah(?: god)?|father|god|sovereign lord)(?: in heaven)?)';
const OPENING = `^(?:and |so |now |yes,? )?`;
const TO_YOU = '(?:(?:thank|ask|beg|praise|love|approach|come before|come to|pray to) you|(?:grateful|thankful) to you)\\b';
const PRAYER_STARTS = new RegExp([
    `${OPENING}${GOD}(?:,? ${GOD})*,? (?:we|i) (?:\\w+ ){0,3}${TO_YOU}`,
    `${OPENING}${GOD}(?:,? ${GOD})*,? thank you\\b`,
    `${OPENING}(?:(?:we|i) (?:\\w+ )?)?${TO_YOU},? ${GOD}(?![\\w'’])`,
    `${OPENING}(?:we|i) (?:\\w+ )?(?:thank|praise|come before) you\\b.*\\byour (?:son|word|kingdom(?! hall)|people|servants|holy spirit)\\b`,
    `${OPENING}let your (?:name be|kingdom come|will (?:be done|take place))\\b`,
    // Anywhere, as speech recognition may leave out the punctuation: words said to nobody but God.
    `\\b(?:we|i) (?:\\w+ ){0,3}(?:thank|praise|love|ask|beg) you(?: very much| so much)?,? (?:our |dear |heavenly )*(?:jehovah|father)(?![\\w'’])`,
    '\\byour (?:\\w+ )?son,? (?:jesus|christ)\\b',
    '\\byour holy spirit\\b',
].join('|'), 'i');
const PRAYER_GOES_ON = new RegExp([
    `\\b(?:we|i) (?:\\w+ ){0,3}${TO_YOU}`,
    `${OPENING}(?:please |also )*(?:help|forgive|bless|guide|strengthen|comfort|protect|be with) (?:us|them|our|the|those)\\b`,
    `\\byour (?:son|name|word|kingdom(?! hall)|people|servants|holy spirit)\\b`,
    `${OPENING}${GOD},`,
].join('|'), 'i');
const PRAYER_ENDS = /\bamen\b/i;
const PRAYER_PAUSE_MS = 45000; // without any sign of prayer it is over, even if "amen" was not heard

class Audience {
    constructor(now = Date.now) {
        this.now = now;
        this.prayedAt = -Infinity;
        this.utterance = { start: null, inPrayer: false }; // a growing text is judged from the same beginning each time
    }

    /** @returns {{text: string, translated: RegExp}|null} the greeting to put before this text */
    greetingFor(text, sourceLang, targetLang) {
        const greeting = GREETINGS[`${sourceLang.split('-')[0]}-${targetLang.split('-')[0]}`];
        if (!greeting) return null;
        if (sourceLang.startsWith('fr')) return VOUS.test(text) && !TU.test(text) && !ALREADY_GREETS_FR.test(text) ? greeting : null;

        if (this.utterance.start === null || !text.startsWith(this.utterance.start)) {
            this.utterance = { start: text.slice(0, 20), inPrayer: this.now() - this.prayedAt < PRAYER_PAUSE_MS };
        }
        let praying = this.utterance.inPrayer;
        let prayerInText = praying;
        for (const sentence of text.split(/(?<=[.?!])\s+/)) {
            if (PRAYER_STARTS.test(sentence)) {
                praying = prayerInText = true;
                this.prayedAt = this.now();
            } else if (praying && PRAYER_GOES_ON.test(sentence)) {
                this.prayedAt = this.now();
            }
            if (praying && PRAYER_ENDS.test(sentence)) {
                praying = false;
                this.prayedAt = -Infinity;
            }
        }
        return prayerInText || ALREADY_GREETS.test(text) ? null : greeting;
    }
}

/** Take the greeting off a translation. @returns {string|null} null when it is not there as expected */
function withoutGreeting(translated, greeting, source) {
    const rest = translated.replace(greeting.translated, '');
    if (rest === translated || !rest.trim()) return null;
    const startsWithCapital = /^\W*\p{Lu}/u.test(source);
    return startsWithCapital ? rest.replace(/^\p{Ll}/u, c => c.toUpperCase()) : rest;
}

module.exports = { Audience, withoutGreeting };
