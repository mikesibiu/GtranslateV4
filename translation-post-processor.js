'use strict';

/**
 * Translation post-processing utilities.
 *
 * Pure functions — no external state, no logger, no socket dependencies.
 * Extracted from server.js so they can be unit-tested and shared.
 *
 * Used by both GTranslateV4 (main) and NovaTranslate branches,
 * and by BudgetTranslate.
 */

// Words that may directly follow a spoken citation ("1:6 and ten", "2:3 says"); any other word
// after "one with two" means it is a count ("one with two children"), not a citation.
const CITATION_FOLLOWERS = new Set(['and', 'or', 'says', 'said', 'reads', 'tells', 'shows', 'explains',
    'states', 'we', 'it', 'which', 'where', 'that', 'there', 'here', 'then', 'now', 'again', 'also',
    'is', 'was', 'in', 'to', 'for', 'as', 'will', 'describes', 'mentions', 'teaches', 'promises',
    'reminds', 'encourages', 'helps', 'from', 'about', 'you', 'he', 'she', 'they']);
const EN_NUMBER_WORDS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];
const RO_NUMBER_WORDS = ['unu|una|întâi', 'doi|două|doua', 'trei', 'patru', 'cinci', 'șase|sase', 'șapte|sapte', 'opt|optim',
    'nouă|noua', 'zece', 'unsprezece', 'doisprezece|douăsprezece'];

/**
 * Apply JW domain term corrections to translated text.
 *
 * Fixes known mistranslations and JW-specific terminology that Google Translate
 * gets wrong without sufficient context (e.g. "vestitori" → "publishers",
 * "congres" → "convention", "congregație" → "congregation" not "church").
 *
 * @param {string} text - Translated output to correct
 * @param {string} [sourceText=''] - Original STT source (Romanian) for source-aware fixes
 * @returns {string} Corrected translation
 */
function applyTermMappings(text, sourceText = '') {
    // ═══════════════════════════════════════════════════════════════════════════════
    // WHAT THIS IS
    //   An ordered pipeline of ~200 domain corrections applied to Google-Translate
    //   output for Romanian→English JW meeting translation. Each rule rewrites `result`;
    //   rules run TOP-TO-BOTTOM, so a later rule sees the output of earlier ones.
    //
    // ORDERING CONTRACT (important — interactions are order-dependent)
    //   • Put MORE-SPECIFIC patterns BEFORE more-general ones (e.g. "indifferent of
    //     whether" before "indifferent of"), or the general rule consumes the specific.
    //   • The static `mappings[]` table below runs first (congress→convention, etc.);
    //     later inline rules may rely on that already having happened.
    //   • When in doubt, append near related rules and add a test — the 375+ tests in
    //     test/translation-post-processor.test.js are the safety net for reordering.
    //
    // GATING CONVENTION (avoid corrupting correct translations)
    //   • `sourceNorm` = the Romanian source with diacritics stripped (NFD). Gate on it
    //     (or raw `sourceText`) whenever a fix could mis-fire on a legitimate sentence —
    //     e.g. tense fixes gate on a Romanian past-tense marker; "church"→"congregation"
    //     gates on "congregație/adunare" in source.
    //   • Only leave a rule UNGATED when the English input is impossible/never-valid
    //     ("be friendship with", "holy shit", "were need").
    //   • Preserve casing on case-insensitive matches with a callback replacer (see the
    //     many `(m) => m[0] === 'X' ? … : …` rules) — segments often start mid-sentence.
    //
    // RULE CATEGORIES (interleaved by meeting date, not grouped — grep these hints)
    //   1. Static term map ......... the `mappings[]` array just below
    //   2. STT mishears of "Iehova" in prayer ... Hopa / Homa / Popa / Boga / iertova
    //   3. JW terminology .......... congregation(not church), convention, ministry,
    //                                verses(not lyrics), New World Translation, Branch Committee
    //   4. STT garbles / non-words . pulberabilă, dioxive, franci→brothers, teocratică
    //   5. Grammar & verb agreement  missing -s/-ed, possessives, stray articles
    //   6. Tense / historical-present  (source-gated on Romanian past markers)
    //   7. Scripture citations ..... "N with M" → "N:M"  (gated on "digit cu digit")
    //   Rules were appended per meeting; see the dated "──── <date> meeting ────"
    //   dividers below for the chronological batches.
    //
    // CROSS-PROJECT TWIN
    //   The NON-STT rules here are mirrored in PhraseTranslation's Python
    //   apply_term_mappings (translation_engine_v2.py). test/fixtures/postprocessor-
    //   parity-corpus.json + its parity test guard against JS↔Python drift — when you
    //   add a non-STT rule, add a corpus case so both implementations stay in sync.
    // ═══════════════════════════════════════════════════════════════════════════════

    // Normalize source for diacritic-insensitive matching: Deepgram sometimes drops
    // diacritics (e.g. "congregatie" instead of "congregație"), so source-aware regex
    // checks must work against both the original and the stripped form.
    const sourceNorm = sourceText.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    const mappings = [
        { pattern: /\bvestitori\b/gi, replacement: 'publishers' },
        { pattern: /\bMartorii lui Iehova\b/gi, replacement: "Jehovah's Witnesses" },
        { pattern: /\bnume nou\b/gi, replacement: 'new name' },
        { pattern: /\bnume noi\b/gi, replacement: 'new names' },
        // "congres" is a JW convention, not a political congress
        { pattern: /\bcongresses\b/gi, replacement: 'conventions' },
        { pattern: /\bcongress\b/gi, replacement: 'convention' },
        // Bible reference format: Romanian "Proverbe de 7,3" → translated "Proverbs of 7,3"
        // → should be "Proverbs 7:3". Pattern: CapitalizedWord + "of" + N,M → N:M
        { pattern: /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)*)\s+of\s+(\d+)[,.](\d+)\b/g, replacement: '$1 $2:$3' },
        // "must to [verb]" — literal calque of Romanian "trebuie să [verb]".
        // Google Translate produces this when the fragment lacks sentence context.
        // "don't must to" → "don't have to"; "must to" → "must"
        { pattern: /\bdon['']t\s+must\s+to\b/gi, replacement: "don't have to" },
        { pattern: /\bmust\s+to\s+/gi, replacement: 'must ' },
        // STT mishearing: "congresul de circuit" (circuit assembly) is sometimes transcribed
        // as "congresul de tip construcție", producing "construction type convention/assembly".
        // NOTE: the congress→convention rule above runs first, so by the time these patterns
        // execute the text already reads "construction type convention". The "congress" variant
        // is kept as a defensive fallback in case mapping order ever changes.
        { pattern: /\bconstruction[\s-]type\s+convention\b/gi, replacement: 'circuit assembly' },
        { pattern: /\bconstruction[\s-]type\s+assembly\b/gi, replacement: 'circuit assembly' },
        { pattern: /\bconstruction[\s-]type\s+congress\b/gi, replacement: 'circuit assembly' },
    ];

    let result = text;
    for (const { pattern, replacement } of mappings) {
        result = result.replace(pattern, replacement);
    }

    // Source-aware fix: "Hopa" (STT mishear of "Iehova" in prayer/vocative context).
    // Google Translate passes the unknown word through verbatim, so "Hopa" appears in result as-is.
    // CASE-SENSITIVE GATE — intentional: lowercase "hopa" is the Romanian exclamation "whoops"
    // and must NOT be corrected. Do not add /i to either regex.
    // Confirmed failure: 2026-04-30 closing prayer — "Hopa să fi alături de noi" → "Hopa, be with us."
    // MT sometimes translates "Hopa" as "Oops" — catch both outputs.
    // The exclamation ("Hopa am ajuns la lecția 21") is dropped before MT (RO_STT_REPAIRS_2026_12_17),
    // so any "Hopa"/"Oops" that reaches here from a capitalised source "Hopa" is the name.
    if (/\bHopa\b/.test(sourceText)) {
        result = result.replace(/\bHopa\b/g, 'Jehovah');
        result = result.replace(/\bOops\b/g, 'Jehovah');
    }

    // Source-aware fix: "Homa" (STT mishear of "Iehova" — same /H/ onset family as Hopa/Popa/Boga).
    // CASE-SENSITIVE GATE — intentional: lowercase "homa" excluded for safety.
    // Do not add /i to either regex. Possessive form must run before bare form.
    // Confirmed: 2026-07-26 — "gândurile lui Homa pot deveni" → "Homa's thoughts can become"
    if (/\bHoma\b/.test(sourceText)) {
        result = result.replace(/\bHoma's\b/g, "Jehovah's");
        result = result.replace(/\bHoma\b/g, 'Jehovah');
    }

    // Source-aware fix: "congregație" → "congregation" (not "church").
    // Google Translate sometimes returns "church" for "congregație" in religious contexts.
    // JW terminology strictly uses "congregation", never "church".
    // Uses sourceNorm (diacritics stripped) to match even when Deepgram drops ț → t.
    if (/congregati/i.test(sourceNorm)) {
        result = result.replace(/\bchurch\b/gi, 'congregation');
        result = result.replace(/\bchurches\b/gi, 'congregations');
    }

    // Source-aware fix: "biserica" (definite singular = "the church") → "the congregation".
    // In JW meetings, speakers use "biserica" to mean their own congregation/organization,
    // not the churches of Christendom (for those they use "religiile lumii", "creștinătatea").
    // Only fires on definite "the church" — "our church"/"his church"/"a church" from
    // "biserica noastră/lui/o" are not corrected; expand if new patterns emerge in logs.
    // Note: the trigger word "biserica" contains no Romanian diacritics, so matching
    // directly against sourceText is sufficient — no need for sourceNorm here.
    if (/\bbiserica\b/i.test(sourceText)) {
        result = result.replace(/\bthe church\b/gi, 'the congregation');
    }

    // Source-aware fix: STT garbles "congrese speciale" → "congrete fiare" (beasts).
    // When the source contains "congres" family words, "beast/beasts" in the output
    // is always a garble artifact — replace with "convention/conventions".
    if (/congres/i.test(sourceText)) {
        result = result.replace(/\bbeasts?\b/gi, (match) => match.toLowerCase() === 'beast' ? 'convention' : 'conventions');
    }

    // Source-aware fix: STT garbles "Tongo" (venue/stadium name) → "Togo" (country).
    // "Togo" in this domain context is always the venue, never the African country.
    if (/tongo/i.test(sourceText)) {
        result = result.replace(/\bTogo\b/g, 'Tongo');
    }

    // Source-aware fix: "Cartea Bucuriei" = "The Book of Joy" (JW publication).
    // Google Translate sometimes renders "bucurie" as "Rejoice" without context.
    if (/cart(?:ea|e)\s+bucur/i.test(sourceText)) {
        result = result.replace(/\bRejoice\b/gi, 'Joy');
        result = result.replace(/\bbook\s+rejoice\b/gi, 'Book of Joy');
    }

    // Source-aware fix: "bunătate" (kindness) garbled to "bani" (money) by STT.
    // If source contains "bunătate" and output has "money", it's the STT error.
    if (/bun[ăa]tate/i.test(sourceText)) {
        result = result.replace(/\bmoney\b/gi, 'kindness');
    }

    // Source-aware fix: "cu siguranță" = certainly/surely (adverb), NOT "safety" (noun).
    // Google/Claude maps "siguranță" to "safety" but "cu siguranță" is the adverb "certainly".
    if (/cu\s+siguranta/i.test(sourceNorm)) {
        result = result.replace(/\bSafety\b/g, 'Certainly');
        result = result.replace(/\bsafety\b/g, 'certainly');
    }

    // Grammar fix: "say/says [pronoun]" → "tell/tells [pronoun]".
    // Romanian "a spune cuiva" (to tell someone) translates literally as "say me/you/him"
    // but English requires "tell" when a personal object follows.
    result = result.replace(/\bsays\s+(me|us|him|her|them|you)\b/gi, 'tells $1');
    result = result.replace(/\bsay\s+(me|us|him|her|them|you)\b/gi, 'tell $1');

    // Collapse consecutive duplicate 2-3 word phrases (e.g. "you can't you can't" → "you can't").
    // Caused by Romanian emphasis doubling ("nu poți nu poți") or stream restart repeats.
    result = result.replace(/\b([\w']+(?:\s+[\w']+){1,2})\s+\1\b/gi, '$1');

    // Source-aware fix: "conștiință curată" = clean conscience (curată = adjective "clean/pure").
    // Claude sometimes picks the verb "cleanse" instead of the adjective "clean".
    if (/constiinta/i.test(sourceNorm)) {
        result = result.replace(/\bcleanse\s+conscience\b/gi, 'clean conscience');
    }

    // Fix noun/verb confusion: "will/can/could/etc. Decision" → "decide".
    // Claude occasionally uses the noun "Decision" after modal verbs instead of the verb.
    result = result.replace(/\b(will|can|could|might|may|should|would|to)\s+Decision\b/g, '$1 decide');

    // Source-aware fix: "adunare" = congregation (local) or assembly (circuit/district).
    // Google Translate maps "adunare" to "gathering" which is incorrect in JW context.
    if (/\badunare\b/i.test(sourceText)) {
        result = result.replace(/\bgathering\b/gi, 'congregation');
        result = result.replace(/\bgatherings\b/gi, 'congregations');
    }

    // Source-aware fix: "serviciu" in JW context = ministry/field service, not "service" (generic).
    // "serviciul pe pământ" = "his ministry on earth"; "serviciu de predicare" = "preaching ministry".
    // Only apply when source contains "serviciu" to avoid over-correcting unrelated "service" uses.
    if (/serviciu/i.test(sourceText)) {
        result = result.replace(/\bhis service on earth\b/gi, 'his ministry on earth');
        result = result.replace(/\bthe service on earth\b/gi, 'the ministry on earth');
        result = result.replace(/\bpreaching service\b/gi, 'preaching ministry');
        result = result.replace(/\bfield service\b/gi, 'field ministry');
    }

    // Source-aware fix: "sportivă/sportiv" in Romanian speech = fair/sportsmanlike (showing
    // integrity and fair play), not "sporty" (fashion/athletic style).
    // Seen: "ce este sportivă" → "what is sporty" (2026-04-05 session).
    if (/sportiv[ăa]?\b/i.test(sourceText)) {
        result = result.replace(/\bsporty\b/gi, 'fair and upright');
        // NOTE: bare "sporting" intentionally NOT replaced — too broad ("sporting chance",
        // "sporting event", "sporting goods"). Only the confirmed bad output "sporty" is fixed.
    }

    // Source-aware fix: "romani" in Romanian = Romani people/language (Roma), not Romans.
    // JW meetings regularly reference "limba romani" (Romani language) and "frații romani"
    // (Romani brothers). Exception: "cartea Romani" = the biblical book of Romans.
    if (/\bromani\b/i.test(sourceText) && !/cart(?:ea)?\s+romani\b/i.test(sourceText) && !/romani\s+\d/i.test(sourceText)) {
        result = result.replace(/\bRomans\b/g, 'Romani');
    }

    // Source-aware fix: "blestemator" = blasphemer (theological term, 1 Tim 1:13).
    // Google Translate renders it as "curser" (colloquial) — wrong in a Bible-reading context.
    // Confirmed: 2026-04-30 session — "a fost blestemator persecutor" → "a curser persecutor".
    if (/\bblestemator/i.test(sourceText)) {  // matches singular + plural "blestematori"
        result = result.replace(/\bcurser\b/gi, 'blasphemer');
        result = result.replace(/\bcursers\b/gi, 'blasphemers');
    }

    // Source-aware fix: "versuri" in JW context = Bible verses/scriptures, not song lyrics.
    // Google Translate defaults to "lyrics" because "versuri" is most commonly poetry/songs.
    // Confirmed: 2026-04-30 session — "organizarea versurilor" → "organization of lyrics".
    if (/\bversur/i.test(sourceText)) {
        result = result.replace(/\blyrics\b/gi, 'verses');
    }

    // Source-aware fix: "sigur" (Romanian adverb = "certainly/sure") capitalized by STT →
    // Google Translate treats capital "Sigur" as a person's name and adds possessive.
    // Confirmed: 2026-04-30 — "pe marginea lui Sigur" → "discuss Sigur's side" (should be "certainly").
    // Note: "Sigur" is a legitimate Romanian given name, so only apply when lowercase "sigur"
    // is present in source (STT capitalised it but the speaker meant the adverb).
    if (/\bsigur\b/.test(sourceText)) {
        // Possessive MUST run before bare form — bare /\bSigur\b/ would otherwise turn
        // "Sigur's" into "certainly's" (the \b falls before the apostrophe).
        result = result.replace(/\bSigur's\b/g, 'certainly');
        result = result.replace(/\bSigur\b/g, 'certainly');
    }

    // Source-aware fix: "Popa" (capital) = STT mishear of "Iehova" (same /H/ onset pattern as Hopa).
    // Lowercase "popa" = Romanian colloquial for "priest" — intentionally excluded by case-sensitive gate.
    // Confirmed: 2026-05-14 — "gurița sa va trăi de Popa" → "his mouth will live on Popa".
    // Surname guard: Popa is also one of the most common Romanian surnames. 2026-09-17 live:
    // "sora Alina Popa" → "sister Alina Jehovah". A surname follows a title (sora/fratele/…) or a
    // given name; the mishear follows ordinary words. STT capitalises many common words at random
    // ("Am", "Ce", "Iată"), so those don't count as given names. Applied per occurrence on both
    // sides: the source must contain at least one non-surname Popa, and each English "Popa" in
    // surname position is left alone.
    if (/\bPopa\b/.test(sourceText)) {
        const notGivenName = /^(?:Am|Ai|Au|Ce|Cum|Da|Nu|Dar|Deci|Iar|Si|Și|Să|Sa|Te|Ne|Cu|De|Din|În|In|La|Pe|Iată|Iata|Tatăl|Tatal|Doamne|Mulțumim|Multumim|Apoi|Acum|Atunci|Dragă|Draga|Sfânt|Sfant|Iehova|Dumnezeu|Lăudați|Laudati|Slăviți|Slaviti|Mulțumiți|Multumiti|Binecuvântați|Binecuvantati|A|E|I|O|Un|Ș|Ț)$/;
        const enNotGivenName = /^(?:Praise|Thank|Thanks|Glory|Bless|Give|Trust|Lord|God|Father|Dear|Holy|Hallelujah|Amen|And|But|So|Then|Now|The|To|In|On|For|With|By|Of|A|I)$/;
        const roTitles = /^(?:sora|sorei|fratele|fratelui|frate|familia|familiei|doamna|domnul)$/i;
        const enTitles = /^(?:sister|brother|family|mr|mrs|ms)$/i;
        // Previous word of an occurrence. Trailing punctuation is stripped, and a sentence break
        // ("Alina. Popa") means no given name precedes the surname-candidate.
        const prevWord = (str, offset) => {
            const m = str.slice(0, offset).match(/(\S+)\s+$/u);
            // An initial ("M. Popa") ends in a period but is a given name, not a sentence break.
            if (!m || (/[.!?;:]$/.test(m[1]) && !/^\p{Lu}\.$/u.test(m[1]))) return undefined;
            return m[1].replace(/[^\p{L}']+$/u, '') || undefined;
        };
        const isSurnameSlot = (prev, titles, notGiven) => !!prev && (titles.test(prev) || (/^\p{Lu}\p{Ll}*(?:-\p{Lu}\p{Ll}+)*$/u.test(prev) && !notGiven.test(prev)));
        const srcSlots = [...sourceText.matchAll(/\bPopa\b/gu)].map(m => isSurnameSlot(prevWord(sourceText, m.index), roTitles, notGivenName));
        if (srcSlots.some(isSurname => !isSurname)) {
            // applyTermMappings is called with the emitted TAIL but the FULL source (server.js), so
            // occurrence counts often differ. When they match, pair the nth English "Popa" with the nth
            // source one. Otherwise fall back to English-side evidence only: a title, or a capitalised
            // given name — and only if the source has a surname slot at all.
            const srcHasSurname = srcSlots.some(Boolean);
            const paired = [...result.matchAll(/\bPopa\b/g)].length === srcSlots.length;
            let n = 0;
            result = result.replace(/\bPopa\b/g, (m, offset, str) => {
                const prev = prevWord(str, offset);
                const keep = paired
                    ? srcSlots[n]
                    : isSurnameSlot(prev, enTitles, enNotGivenName) && (srcHasSurname || enTitles.test(prev || ''));
                n++;
                return keep ? m : 'Jehovah';
            });
        }
    }

    // Source-aware fix: "franci/francii" = STT mishear of "frați/frații" (brothers/the brothers).
    // The /ts/ cluster in "frați" causes Google STT to commit to "franci" (francs — French currency).
    // Confirmed: 2026-05-14 — "450 de franci" → "450 francs" (should be "450 brothers");
    //            "efectiv am simțit cu francii" → "with the francs" (should be "with the brothers").
    // Gate uses /\bfrancii?\b/ (not open suffix) to avoid firing on "Francisc" (proper name).
    // "franci" has no diacritics — sourceText is sufficient (no need for sourceNorm).
    if (/\bfrancii?\b/i.test(sourceText)) {
        result = result.replace(/\bthe francs\b/gi, 'the brothers');
        result = result.replace(/\bfrancs\b/gi, 'brothers');
    }

    // Grammar fix: "fi prieteni" (be friends) → Google Translate produces "be friendship with".
    // "be friendship with" is impossible English — safe to fix globally (no source gate needed).
    // Confirmed: 2026-05-14 — "fi prieteni cu Iehova" → "be friendship with Jehovah".
    result = result.replace(/\bbe friendship with\b/gi, 'be friends with');

    // Grammar fix: "considera prieteni" → "consider friendship" (wrong noun form).
    // "consider friendship" IS valid English ("consider friendship important") so source gate required.
    if (/consider[aă]/i.test(sourceNorm)) {
        result = result.replace(/\bconsider friendship\b/gi, 'consider friends');
    }

    // Source-aware fix: "Boga" (capital) = STT mishear of "Iehova" — same /H/ onset mishear
    // family as Hopa and Popa. Lowercase "boga" is not a standard Romanian word but excluded
    // by case-sensitive gate for safety. Confirmed: 2026-05-14 — "îl cunoaște pe Boga" →
    // "knows Boga" (should be "knows Jehovah"); preposition "pe" confirms it is a proper noun.
    if (/\bBoga\b/.test(sourceText)) {
        result = result.replace(/\bBoga\b/g, 'Jehovah');
    }

    // Source-aware fix: "pulberabilă" = STT mishear of "vulnerabilă" (vulnerable).
    // The /vl/ → /pb/ shift produces a non-word that Google Translate renders as "pulverizable".
    // "pulberabilă" never appears in real Romanian — safe to fix without false-positive risk.
    // Confirmed: 2026-05-14 — "o minoritate religioasă pulberabilă" → "a pulverizable religious minority".
    if (/pulberabil/i.test(sourceText)) {
        result = result.replace(/\bpulverizable\b/gi, 'vulnerable');
    }

    // Source-aware fix: "iertova" = STT mishear of "Iehova" — non-word produced by blending
    // "ierta" (to forgive) with "Iehova". Google Translate maps it to "Forgiveness".
    // "iertova" is never a real Romanian word — safe gate with no false-positive risk.
    // Confirmed: 2026-05-17 live — Psalm 83:18 "iertova numai tu ești cel preaînalt" →
    // "Forgiveness, you alone are the Most High" (should be "Jehovah").
    if (/iertova/i.test(sourceText)) {
        result = result.replace(/\bForgiveness\b/g, 'Jehovah');
        result = result.replace(/\bforgiveness\b/g, 'Jehovah');
    }

    // Source-aware fix: "prieteni" (friends, plural) → Google Translate renders as "friendship"
    // (abstract noun) in some constructions. Confirmed: 2026-05-17 live — "Trei prieteni" →
    // "three friendship" (should be "three friends").
    // Gate: only apply when source has "prieteni" (plural) — "prietenie/prietenia" = friendship
    // (abstract) is legitimate and excluded by the \bprieteni\b word boundary.
    if (/\bprietenii?\b/i.test(sourceText)) {  // matches both prieteni and prietenii (definite form)
        result = result.replace(/\bfriendship\b/gi, 'friends');
    }

    // Source-aware fix: "dioxive" = STT garble, likely of "dificile" (difficult).
    // "dioxyves" is not an English word — safe to replace with "difficult".
    // Confirmed: 2026-05-17 live — "încercări sunt dioxive" → "trials are dioxyves".
    if (/dioxiv/i.test(sourceText)) {
        result = result.replace(/\bdioxyves\b/gi, 'difficult');
        result = result.replace(/\bdioxive\b/gi, 'difficult');
    }

    // Source-aware fix: "Comitetul de Ramură" (Branch Committee) — STT mishears "Ramură"
    // (branch) as something that Google Translate renders as "psychiatric" or similar.
    // Confirmed: 2026-05-17 live — "pentru Comitetul de Ramură" →
    // "for the Psychiatric committee" (should be "Branch Committee").
    if (/ramur/i.test(sourceText)) {
        result = result.replace(/\bpsychiatric\b/gi, 'Branch');
        result = result.replace(/\bpsychiatry\b/gi, 'Branch');
    }

    // "cu înțelepciune" (wisely): the glossary entry înțelepciune→wisdom gives "choose your friends
    // wisdom". A glossary phrase entry cannot fix it: it also turns "a man of wisdom" into "a man of
    // wisely" (measured 2026-12-27). So correct it only where the English has no word that takes the
    // noun, and only when every înțelepciune in the source is part of that phrase.
    const wiselyPhrase = /(?<!\p{L})cu\s+(?:mult[ăa]\s+|mare\s+)?[îi]n[țţt]elepciune(?!\p{L})(?!\s+[șşs]i\s+(?:discern|pricep|cuno))/giu;
    const wiselyCount = (sourceText.match(wiselyPhrase) || []).length;
    if (wiselyCount > 0 && wiselyCount === (sourceText.match(/[îi]n[țţt]elepciun/giu) || []).length) {
        const takesNoun = /^(?:with|of|in|by|through|from|for|to|and|or|the|a|his|her|their|our|your|my|its|this|that|such|some|any|much|more|great|godly|true|divine|practical|have|has|had|having|need|needs|give|gives|gave|given|show|shows|showed|get|getting|gain|gains|gained|gaining|acquire|speak|speaks|spoke|use|uses|used|using|exercis\w*|display\w*|demonstrat\w*|showing|giving|needed|requir\w*|take|takes|took|lack\w*|seek\w*|is|was|be|deep|real|heavenly|spiritual|good|all)$|['’]s?$/i;
        const takesNounPhrase = /\b(?:with|in|of)\s+[\p{L}'’-]+\s+$/iu; // "with considerable wisdom"
        result = result
            .replace(/(^|[.!?]\s+)Wisdom(?=,)/g, '$1Wisely')
            .replace(/([\p{L}'’]+)(\s+)wisdom\b(?!\s+(?:of|that|which|from|is|was)\b)/gu,
                (m, before, gap, at, all) => (takesNoun.test(before) || takesNounPhrase.test(all.slice(0, at) + before + gap)
                    ? m : `${before}${gap}wisely`));
    }

    // "sclavul fidel și prevăzător" = "the faithful and discreet slave" (Matthew 24:45)
    // "prevăzător" (foresighted) → Google Translate: "cautious"; JW canonical term: "discreet"
    // "fidel" (faithful adjective) → sometimes rendered "faithfully" (adverb) by Google in context
    // Confirmed: 2026-05-17 live — "sclavul fidel și prevăzător" → "faithfully and cautious slave"
    if (/prevăzător/i.test(sourceText)) {
        result = result.replace(/\bcautious\b/gi, 'discreet');
        result = result.replace(/\bcautiously\b/gi, 'discreet');
    }
    if (/\bfidel\b/i.test(sourceText)) {
        // Only the adjectival "faithfully" that governs "slave" (the "faithful and
        // discreet slave" phrase) — never a standalone adverb elsewhere in a longer
        // utterance. Lookahead allows an optional "and <word>" connector.
        result = result.replace(/\bfaithfully\b(?=\s+(?:and\s+\w+\s+)?slave\b)/gi, 'faithful');
    }

    // "rugăm" (we pray) → Google Translate sometimes renders as "Please" (confuses with "vă rugăm" = please)
    // Gate: source contains "rugăm" (first-person plural prayer form)
    // Confirmed: 2026-05-17 — "continuăm să ne rugăm pentru voi" → "we continue to Please for you"
    if (/rugăm/i.test(sourceText)) {
        result = result.replace(/\bPlease for\b/g, 'pray for');
        result = result.replace(/\bto Please\b/g, 'to pray');
    }

    // "mă bucură" / "bucur" → Google Translate renders as "joy" (noun) instead of "glad/happy"
    // Confirmed: 2026-05-17 — "Mă bucură și pe mine" → "I'm joy too"
    if (/bucur/i.test(sourceText)) {
        result = result.replace(/\bI'm joy\b/gi, "I'm glad");
        result = result.replace(/\bI am joy\b/gi, 'I am glad');
        result = result.replace(/\bmakes me joy\b/gi, 'makes me happy');
    }

    // "suplinitori" (servants/publishers of Jehovah) → Google Translate: "substitutes"
    // Confirmed: 2026-05-17 — "2 milioane de suplinitori ai lui Iehova" → "2 million substitutes of Jehovah"
    if (/suplinitor/i.test(sourceText)) {
        result = result.replace(/\bsubstitutes\b/gi, 'servants');
    }

    // "teocratică" (theocratic) → STT splits to "de ocratică", Google Translate outputs "democratic"
    // Gate catches both the correct form AND the STT-garbled split "de ocratică"
    // Cannot use /ocratic/ alone — "democratic" in source also contains it
    // Confirmed: 2026-05-17 — "istoria noastră de ocratică" → "our democratic history"
    if (/(teocratic|de ocratic)/i.test(sourceText)) {
        result = result.replace(/\bdemocratic\b/gi, 'theocratic');
    }

    // "integri" (maintaining integrity) → Google Translate: "intact"
    // JW context: "a rămâne integri" = to maintain integrity (spiritual steadfastness)
    // Confirmed: 2026-05-17 — "să rămână integri" → "to stay intact"
    if (/\bintegr/i.test(sourceText)) {
        result = result.replace(/\bstay intact\b/gi, 'maintain their integrity');
        result = result.replace(/\bremain intact\b/gi, 'remain faithful');
    }

    // "școala pentru evanghelizatori ai regatului" = "Kingdom Evangelizers' School" (official JW programme name)
    // Confirmed: 2026-05-17 — output "the school for evangelizers of the kingdom"
    if (/evanghelizatori/i.test(sourceText)) {
        result = result.replace(/\bthe school for evangelizers of the kingdom\b/gi, "Kingdom Evangelizers' School");
        result = result.replace(/\bschool for evangelizers of the kingdom\b/gi, "Kingdom Evangelizers' School");
    }

    // Source-aware fix: "evoMAG" = STT mishear of "Iehova" — evoMAG is a Romanian electronics
    // retailer; the /jɛ/ onset of "Iehova" phonetically resembles "evo-".
    // CASE-SENSITIVE GATE — intentional: "evoMAG" only appears capitalised as a brand name;
    // lowercase "evomag" is a different error pattern and not in scope.
    // Confirmed: 2026-05-21 — "oameni care îl iubesc pe evoMAG" → "people who love evoMAG"
    if (/\bevoMAG\b/.test(sourceText)) {
        result = result.replace(/\bevoMAG\b/g, 'Jehovah');
    }

    // Source-aware fix: "omul de ordine" / "oamenii de ordine" = JW meeting attendant/floor steward.
    // Google Translate renders this as "law enforcement officer/people" because the phrase is also
    // used for police/security in Romanian. In a Kingdom Hall, these are volunteer attendants.
    // Gate: /de ordine\b/i covers all inflections (omul/omului/oamenii/oamenilor de ordine).
    // Specific compound forms first (prevents "law enforcement officers" → "attendant officers").
    // Confirmed: 2026-05-21 — "omul de ordine îi îndrumă pe cei prezenți" →
    // "the law enforcement officer directs those present"
    if (/de ordine\b/i.test(sourceText)) {
        result = result.replace(/\blaw enforcement officers\b/gi, 'attendants');
        result = result.replace(/\blaw enforcement officer\b/gi, 'attendant');
        result = result.replace(/\blaw enforcement people\b/gi, 'attendants');
        result = result.replace(/\blaw enforcement\b/gi, 'attendant');
    }

    // Source-aware fix: "primul ajutor" (first aid) → Google Translate: "first help"
    // "First help" is not a recognised English compound noun; "first aid" is the correct medical term.
    // Confirmed: 2026-05-21 fire safety talk — "acordarea primului ajutor" → "providing first help" (×5)
    if (/prim(?:ul|ului)?\s+ajutor/i.test(sourceNorm)) {
        result = result.replace(/\bfirst help\b/gi, 'first aid');
    }

    // Source-aware fix: "apărarea împotriva incendiilor" (fire protection/fire safety) →
    // Google Translate: "against protection" (structural inversion confuses the parser).
    // Confirmed: 2026-05-21 — "regulamentul privind apărarea împotriva incendiilor" →
    // "against protection regulation" (should be "fire protection regulation")
    if (/apararea impotriva incendiilor/i.test(sourceNorm)) {
        result = result.replace(/\bagainst protection\b/gi, 'fire protection');
    }

    // Source-aware fix: "starea morților" (condition of the dead) — JW theological topic.
    // STT garbles "morților" (of the dead) to "morală" (moral) → Google Translate: "Moral State".
    // "Starea morților" is a core JW doctrine about what happens after death; "Moral State" is
    // completely wrong. Confirmed: 2026-05-21 — "adevărul cu privire la Starea morală" →
    // "the truth about the Moral State"
    // ONLY replace the title-cased "Moral State" (Google Translate output for the garble).
    // Lowercase "moral state" is legitimate English output when a speaker genuinely discusses
    // the moral condition of the world — replacing it would cause doctrine confusion.
    if (/starea moral/i.test(sourceText)) {
        result = result.replace(/\bMoral State\b/g, 'condition of the dead');
    }

    // Source-aware fix: "cașul de Cult" = STT garble of "casa de cult" (house of worship /
    // Kingdom Hall). "Worship hut" is degrading and wrong; "Kingdom Hall" is the correct JW term.
    // Confirmed: 2026-05-21 — "să evacueze la cașul de Cult" → "to evacuate to the Worship hut"
    if (/cașul de Cult|casei de cult|casa de cult/i.test(sourceText)) {
        result = result.replace(/\bWorship hut\b/gi, 'Kingdom Hall');
    }

    // Source-aware fix: "pe Lot" = biblical Lot (nephew of Abraham), not "by lot" (drawing of lots).
    // Romanian direct-object marker "pe" + name "Lot" → Google Translate interprets "lot" as idiom.
    // Gate: source has "pe Noe" AND "pe lot" (both often cited together as faithful servants saved
    // by Jehovah — Gen 7, Gen 19). The pairing "Noe...Lot" uniquely identifies the biblical context.
    // Confirmed: 2026-05-21 — "Biblia nu l-a salvat pe Noe pe lot" → "did not save Noah by lot"
    if (/pe Noe/i.test(sourceText) && /\bpe [Ll]ot\b/.test(sourceText)) {
        result = result.replace(/\bby lot\b/gi, 'Lot');
    }

    // Source-aware fix: "Turnul de Vegan" = STT garble of "Turnul de Veghe" (The Watchtower).
    // STT commits "Vegan" (the diet) over "Veghe" (watchfulness) despite phrase hint.
    // Post-processor is the fallback when the STT hint fails.
    // Confirmed: 2026-05-24 — "revista Turnul de Vegan" → "The tower de Vegan"
    if (/Turnul de Vegan/i.test(sourceText)) {
        result = result.replace(/\btower\s+(?:de|of)\s+Vegan\b/gi, 'Watchtower');
        result = result.replace(/\b(?:de|of)\s+Vegan\b/gi, 'Watchtower');
    }

    // Source-aware fix: "conferința publică" = JW public talk (a single discourse), not a "conference"
    // (which implies a multi-session event). Google Translate consistently produces "public conference".
    // Confirmed: 2026-05-24 — "conferința publică de astăzi" → "today's public conference"
    if (/conferinta publica/i.test(sourceNorm)) {
        result = result.replace(/\bpublic conference\b/gi, 'public talk');
    }

    // Source-aware fix: "rugăm" rule extension — "We Please to" pattern not caught by v203 rule.
    // v203 catches "Please for" and "to Please" but misses sentence-initial "We Please to/towards".
    // Confirmed: 2026-05-24 — "te rugăm Iehova și în aceste clipe" → "We Please to Jehovah"
    if (/rugăm|rugam/i.test(sourceNorm)) {
        result = result.replace(/\bWe [Pp]lease\b/g, 'We pray');
        result = result.replace(/\bwe [Pp]lease\b/g, 'we pray');
        // "ne rugăm" (we pray) → MT outputs "Please" when fragments arrive without subject
        // "must Please to Jehovah" pattern from 2026-07-19 Sunday meeting
        result = result.replace(/\bmust Please to Jehovah\b/gi, 'must pray to Jehovah');
    }

    // Grammar fix: Romanian possessive + definite article suffix on noun → "your the X" double article.
    // "ajutorul tău" → "your the help"; "cuvântul tău" → "your the word". No source gate needed —
    // "your the" is never correct English regardless of context.
    result = result.replace(/\byour the\b/gi, 'your');

    // Grammar fix: "spiritul tău cel sfânt" → "your holy the spirit" (same possessive/article issue
    // but the adjective "holy" sits between possessive and "the"). Fix the "holy the spirit" fragment.
    result = result.replace(/\bholy the spirit\b/gi, 'Holy Spirit');

    // "există" → "exist are" (ungrammatical) — never valid English
    result = result.replace(/\bexist are\b/gi, 'there are');

    // "plăcut lui Iehova" → "pleasant Jehovah" — adjective used where verb needed
    result = result.replace(/\bpleasant Jehovah\b/gi, 'pleasing to Jehovah');

    // "rețelele de socializare" → "social networks" — correct to "social media"
    // "socializare" has no diacritics, so sourceText is sufficient (no need for sourceNorm)
    if (/socializare/i.test(sourceText)) {
        result = result.replace(/\bsocial networks\b/gi, 'social media');
    }

    // "judecată sănătoasă" → "common sense" — article uses "good judgment"
    // Confirmed: 2026-05-24 WT audio test (w_M_202603_03 paragraph 15/18)
    if (/judecata sanatoasa/i.test(sourceNorm)) {
        result = result.replace(/\bcommon sense\b/gi, 'good judgment');
    }

    // "o presiune continuă" → "continue pressure" — Romanian adjective form mistaken for verb
    result = result.replace(/\bcontinue pressure\b/gi, 'continuous pressure');

    // "resursele materiale" → "materials resources" (noun used as adj) — Confirmed: 2026-05-24 Awake audio test
    result = result.replace(/\bmaterials resources\b/gi, 'material resources');

    // "the Bible say" — missing 3rd-person 's' — recurring across all Awake/WT articles
    // Replacer preserves original capitalisation ("The" at sentence start vs "the" mid-sentence)
    result = result.replace(/\bthe Bible say\b/gi, (m) => (m[0] === 'T' ? 'The' : 'the') + ' Bible says');

    // "sfaturi" → "tips" — too casual; correct to "advice" — Confirmed: 2026-05-24 Awake audio test
    if (/sfaturi/i.test(sourceText)) {
        result = result.replace(/\btips\b/gi, 'advice');
    }

    // "află mai multe" → "find out many"/"learn many" — "many" vs "more" — Confirmed: 2026-05-24 Awake audio test
    result = result.replace(/\bfind out many\b/gi, 'find out more');
    result = result.replace(/\blearn many\b/gi, 'find out more');

    // "resursele medicale" → "physician resources" — should be "medical resources"
    result = result.replace(/\bphysician resources\b/gi, 'medical resources');

    // "nu mai merită să trăiești" → "no longer deserve living" — should be "no longer worth living"
    result = result.replace(/\bno longer deserve living\b/gi, 'no longer worth living');

    // ──────────────────────── 2026-06-14 Sunday meeting ────────────────────────

    // "cei care iubesc" → "who I love" (Google MT picks 1sg form of "iubesc" when context is clipped)
    // Affects: "those who I love the truth", "people who I love", "all who I love God", etc.
    // Gated on "iubesc" in source: "who I love" is valid English in testimonial/prayer sentences,
    // so we only correct it when the Romanian source confirms the 3pl relative-clause pattern.
    if (/\biubesc\b/i.test(sourceNorm)) {
        result = result.replace(/\bwho I love\b/g, 'who love');
    }

    // "a început" (he started) → uninflected "start" when partial context arrives
    result = result.replace(/\bJesus start\b/gi, 'Jesus started');
    result = result.replace(/\bhe start\b/gi, (m) => (m[0] === 'H' ? 'He' : 'he') + ' started');

    // "a creat" (he created) → uninflected "creator" in translation output; gated on "creat" in source
    if (/\bcreat\b/i.test(sourceNorm)) {
        result = result.replace(/\bhe creator\b/gi, 'he created');
    }

    // "cum anume" → "what certain" / "how certain" (recurring mistranslation of Romanian emphatic "anume")
    result = result.replace(/\bwhat certain\b/gi, 'what exactly');
    result = result.replace(/\bhow certain\b/gi, 'exactly how');

    // "vărul de minciuni" → "cousin of lies" ("vărul" = veil/cousin homograph; context is always veil)
    result = result.replace(/\bthe cousin of lies\b/gi, 'the veil of lies');

    // "combinația creștină" (STT for "congregația creștină") → "Christian combination"
    result = result.replace(/\bChristian combination\b/gi, 'Christian congregation');

    // "Satanei" STT-garbled to "Safari" → "Safari's lies/deceptions" in translation output
    result = result.replace(/\bSafari's (lies|deceptions|falsehoods)\b/gi, "Satan's $1");

    // "exprimată" STT-garbled to "estimată" → "conviction estimated by the apostle Paul"
    result = result.replace(/\bconviction estimated by\b/gi, 'conviction expressed by');

    // "numit Armageddon" STT-garbled to "neumit Armageddon" (non-word) → "appointed/unending Armageddon"
    result = result.replace(/\bwar appointed Armageddon\b/gi, 'war called Armageddon');
    result = result.replace(/\bunending war of Armageddon\b/gi, 'war called Armageddon');

    // "paragraful N" STT-garbled to "graful N" → "graph N" in translation output
    // Gated on "paragraful" in source to avoid touching legitimate "graph N" references.
    if (/\bparagraful\b/i.test(sourceNorm)) {
        result = result.replace(/\bgraph (\d+)\b/gi, 'paragraph $1');
    }

    // "Romani" (Bible book) not converted by glossary when source was lowercase.
    // Gate on source having "romani \d" (Bible book always has chapter number; ethnic group never does).
    // Line 172 above is also updated to exclude this case, so the two rules are logically independent.
    if (/romani\s+\d/i.test(sourceText)) {
        result = result.replace(/\bRomani\b(?=\s+\d)/g, 'Romans');
    }

    // ──────────────────────── 2026-07-19 Sunday meeting ────────────────────────

    // "lui sfânt" fragment without "spiritul" context → MT produces "holy shit"
    // In a JW meeting this can only ever mean Holy Spirit. Ungated — never valid in this context.
    result = result.replace(/\bholy shit\b/gi, 'Holy Spirit');

    // "sens" (meaning/purpose) → STT mishears as "sexi"/"sex" → MT outputs "sexy"/"sex"
    // Gated on source containing "sens" — speakers may legitimately discuss sexual immorality.
    if (/\bsens(ul)?\b/i.test(sourceNorm)) {
        result = result.replace(/\btrue sexy\b/gi, 'true meaning');
        result = result.replace(/\bsearch for sex\b/gi, 'search for meaning');
        result = result.replace(/\blooking for sex\b/gi, 'looking for meaning');
    }

    // "există" (there is/exists) → MT renders "exist is" or "exist was" (literal transliteration)
    // Gated on source containing "există"/"exista" — "exist is a/no" can appear in valid English otherwise.
    if (/\bexist[aă]\b/i.test(sourceNorm)) {
        result = result.replace(/\b(exist) is (an?)\b/gi, (m, w, art) => (w[0] === 'E' ? 'There' : 'there') + ' is ' + art);
        result = result.replace(/\b(exist) is no\b/gi, (m, w) => (w[0] === 'E' ? 'There' : 'there') + ' is no');
        result = result.replace(/\b(exist) was no\b/gi, (m, w) => (w[0] === 'E' ? 'There' : 'there') + ' was no');
    }

    // "a creat" (created) → MT outputs "creator" for short fragments — Confirmed: 2026-07-19
    result = result.replace(/\bGod (creator) man\b/gi, (m, w) => 'God ' + (w[0] === 'C' ? 'Created' : 'created') + ' man');

    // "chipul lui Dumnezeu" → STT garbles "Dumnezeu" to a number → "image of 69" etc.
    // Gated on "chipul" in source — "image of [number]" is never valid in this context.
    if (/\bchipul\b/i.test(sourceNorm)) {
        result = result.replace(/\bimage of \d+\b/gi, 'image of God');
    }

    // "nepoate" (masculine vocative: young man/son, term of affection) → MT outputs "granddaughter" (wrong gender).
    // The conductor says "Iehova, nepoate!" as an affirmation after a student answers.
    // Gated on "nepoate" in source to avoid touching unrelated "granddaughter" references.
    if (/\bnepoate\b/i.test(sourceText)) {
        result = result.replace(/\bgranddaughter\b/gi, 'young man');
    }

    // "se vestește" (is announced/proclaimed) → MT outputs "is hot" for short fragments.
    // Gated on "vesteste"/"vestește" in source.
    if (/\bvesteste\b/i.test(sourceNorm)) {
        result = result.replace(/\bis hot\b/gi, 'is being proclaimed');
    }

    // ─────────────────────── 2026-07-23 Thursday meeting ───────────────────────

    // "cele 54 de capitole" → STT hears "cai" (horses) → "54 horses" in translation
    result = result.replace(/\b54 horses\b/gi, '54 chapters');

    // "stubbornness led to exile" → STT produced English "exit" for Romanian "exil"
    result = result.replace(/\bstubbornness led to the exit\b/gi, 'stubbornness led to exile');

    // "compasiune" (compassion) → STT produced "compozitor" (composer/music writer)
    result = result.replace(/\bkindness and composer\b/gi, 'kindness and compassion');

    // "memorabile" split across chunks: "memora-" + "-bile" → MT outputs "balls that inspire"
    result = result.replace(/\bballs that inspire us\b/gi, 'examples that inspire us');

    // "nesimțit" used to mean fearless/unflinching → MT outputs negative "insensitive"
    // Gated on source containing "nesimtit" — "brave and insensitive" can be legitimate for antagonists.
    if (/nesimtit/i.test(sourceNorm)) {
        result = result.replace(/\bbrave and insensitive\b/gi, 'brave and steadfast');
        result = result.replace(/\bunfeeling faith\b/gi, 'unwavering faith');
    }

    // "meditând" (meditating) → STT heard "medicina" (medicine)
    result = result.replace(/\bstudying medicine and the examples from the Bible\b/gi, 'meditating on the examples from the Bible');

    // "te rugăm să ne ajuți" (we ask you to help us) → MT fragment: "Please you to help us"
    result = result.replace(/\bPlease you to help us\b/gi, 'we ask you to help us');

    // "the Jehovah" — article wrongly inserted before proper name Jehovah by MT
    result = result.replace(/\bthe Jehovah\b/gi, 'Jehovah');

    // "biruit lumea" (overcome the world, John 16:33) → STT heard "vinzi" (sell) → "sell the world"
    // "overcome" is tense-neutral (works with has/have/will/can); "conquered" breaks after modal verbs.
    result = result.replace(/\bsell the world\b/gi, 'overcome the world');

    // "pun la cale" (plotting/planning) + STT inserts "ferată" → "cale ferată" (railway) → "laying a railway"
    // Gated on "ferat" in source (the STT error word ferată) — "laying a railway" is valid English otherwise.
    if (/ferat/i.test(sourceText)) {
        result = result.replace(/\blaying a railway\b/gi, 'planning');
    }

    // "olarul" (the potter, Jeremiah/Isaiah imagery) → STT hears "molarul" (the molar tooth)
    // Gated on "molarul" in source — prevents false positives if a speaker discusses dentistry.
    if (/\bmolarul\b/i.test(sourceNorm)) {
        result = result.replace(/\bwith the molar\b/gi, 'with the potter');
        result = result.replace(/\bthe molar\b/gi, 'the potter');
    }

    // "glasul unui Olar" → STT heard "glasul" (voice) instead of "vasul" (vessel)
    // "potter's voice breaks" should be "potter's vessel breaks" (Jeremiah 19:11 imagery)
    // Gated on both "olar" (potter talk) and "glasul" (the STT error word) in source.
    if (/\bolar\b/i.test(sourceNorm) && /\bglas/i.test(sourceNorm)) {
        result = result.replace(/\bpotter's voice breaks\b/gi, "potter's vessel breaks");
    }

    // 2026-07-24 deep-dive fixes (thu-1950):

    // Third-person verb agreement — MT drops -s on short fragments (systematic, recurring)
    result = result.replace(/\bhe say\b/gi, (m) => (m[0] === 'H' ? 'He' : 'he') + ' says');
    result = result.replace(/\bit say\b/gi, (m) => (m[0] === 'I' ? 'It' : 'it') + ' says');
    result = result.replace(/\bhe know\b/gi, (m) => (m[0] === 'H' ? 'He' : 'he') + ' knows');
    // "Așa spune Iehova" → "Thus say Jehovah" ("the Jehovah" already cleaned upstream)
    result = result.replace(/\bThus say Jehovah\b/gi, 'Thus says Jehovah');
    result = result.replace(/\bThus say the Lord\b/gi, 'Thus says the Lord');

    // Double-marked negatives — MT inflects the verb after "don't/do not" (grammatically impossible)
    result = result.replace(/\bdoesn't loves\b/gi, "doesn't love");
    result = result.replace(/\bdo not allows\b/gi, 'do not allow');
    // "am/ai/a văzut" → "<pron> seen" (past participle without auxiliary — non-standard English;
    // recurring across meetings: "I seen", "she seen", "Jehovah seen"). A bare "<pron> seen"
    // is never standard English ("I've seen"/"have seen" keep their auxiliary and don't match).
    // Negative lookbehind excludes inverted questions/perfects where "seen" is correct:
    // "Have you seen", "has he seen", "had we seen" (and n't forms) must NOT become "saw".
    result = result.replace(/(?<!\b(?:have|has|had|haven't|hasn't|hadn't)\s)\b(I|you|he|she|we|they|it|Jehovah|God) seen\b/gi,
        (m, p) => p + ' saw');

    // Untranslated Romanian leaking into English output — MT failed to translate the word
    // "Mulțumim" (Thank you) appears verbatim in output when MT drops it
    result = result.replace(/\bMulțumim\b/g, 'Thank you');

    // "traducerea/traducerii lumii" (the world translation) → should be "New World Translation" (JW Bible)
    // Source gate: only fires when "traduc" + "lumii" appear together in source
    if (/traduc\w*\s+\w*\s*lumii|lumii\s+\w*\s*traduc/i.test(sourceNorm)) {
        result = result.replace(/\bworld translation\b/gi, 'New World Translation');
    }

    // "bucura" (to enjoy/rejoice) → MT strips prefix → "to joy the" instead of "to enjoy the"
    // (pre-existing v210–v217 rule; catches "able to joy the Paradise" → "…to enjoy the…").
    // v224: skip only the "leads/led to joy the …" noun-collision ("this leads to joy the world
    // cannot give"). Deliberately narrow to leads/led: "leads to enjoy X" isn't natural English,
    // so those never have a verb reading. Other carriers (path/way/key/door… to enjoy X) DO take a
    // correct infinitive ("the path to enjoy the blessings"), so they must stay convertible.
    result = result.replace(/(?<!\b(?:leads?|led)\s)\bto joy the\b/gi, 'to enjoy the');

    // 2026-07-24 deep-dive fixes (thu-2045):

    // "indiferent de/că/cât" (regardless of / no matter) → MT renders literally as "indifferent"
    // "indifferent of/how/what" is not natural English; "regardless of" / "no matter" is correct.
    // Ordered most-specific first to avoid overlapping replacements.
    result = result.replace(/\bindifferent of whether\b/gi, 'regardless of whether');
    result = result.replace(/\bindifferent of\b/gi, 'regardless of');
    result = result.replace(/\bindifferent (how)\b/gi, 'no matter $1');
    result = result.replace(/\bindifferent (what)\b/gi, 'no matter $1');
    result = result.replace(/\bindifferent (that)\b/gi, 'regardless of the fact $1');

    // "con reglației/con regulation" → STT garbles "congregației" (of the congregation)
    result = result.replace(/\bcon regulation\b/gi, 'congregation');

    // "Jehovah is my the help" → stray article inserted between possessive and noun
    result = result.replace(/\bmy the help\b/gi, 'my help');

    // 2026-07-26 Sunday meeting deep-dive fixes:

    // "rugăm/roagă/rugăciune" → Google Translate reads politeness marker "rog" → outputs "Please"
    // Gate: source must contain "rug" (covers rugăm, roagă, rugăciune, rugați)
    // Gate covers rugăm/rugăciune (rug) AND roagă/Roagă-te (roag) forms
    if (/rug|roag/i.test(sourceNorm)) {
        result = result.replace(/let's\s+Please\b/gi, 'let us pray');
        result = result.replace(/\blet's pray\b/gi, 'let us pray'); // fallback if two-step fires
        result = result.replace(/\bshould Please to God\b/gi, 'should pray to God');
        result = result.replace(/\bwe Please\b/gi, 'we pray');
        result = result.replace(/\bPlease to God\b/gi, 'pray to God');
    }

    // Iehova mishearings → garbled English proper nouns
    // Gate: source must contain Iehova (or close variant)
    if (/iehov|ihova/i.test(sourceNorm)) {
        result = result.replace(/\btrust in Moldova\b/gi, 'trust in Jehovah');
        result = result.replace(/\bworship of export\b/gi, 'worship of Jehovah');
        result = result.replace(/\bask a sheep for\b/gi, 'ask Jehovah for');
        result = result.replace(/\bhova (ever|always)\b/gi, 'Jehovah $1');
    }

    // "instruire (suplimentară)" garbled by STT into medical/unrelated words
    // "additional insulin" / "without higher insulin" — never valid; no gate needed
    result = result.replace(/\badditional insulin\b/gi, 'additional training');
    result = result.replace(/\bwithout (?:a )?higher insulin\b/gi, 'without higher education');
    // "Love Island" ← STT transcribed "instruirea" as "Insula iubirii" (Romanian TV show name)
    // "Insula iubirii" = STT garble of "instruirea" (Romanian TV show name for Love Island)
    if (/insula iubirii/i.test(sourceText)) {
        result = result.replace(/\bLove Island\b/gi, 'additional training');
    }
    // "additional inspiration" in training context (gate: instruire in source)
    if (/instruir/i.test(sourceNorm)) {
        result = result.replace(/\badditional inspiration\b/gi, 'additional training');
        result = result.replace(/\bit inspires you\b/gi, 'it trains you');
        // STT garble: "instruire" → "distruge suplimentară" → "additional education or skating"
        result = result.replace(/\badditional (?:education|training) or skating\b/gi, 'additional training');
        // STT garble: "instruire superioară" → "o inspire superioară" → MT: "inspired by a higher power"
        result = result.replace(/\binspired by a higher power\b/gi, 'higher education');
    }

    // Possessive spacing artifact (generalised from the old Jehovah-only rule): MT emits a space —
    // and sometimes a curly apostrophe — before the genitive "'s" for any word: "God 's", "Peter 's",
    // "Jehovah ’s". English never has a legitimate space before "'s" (possessive OR the "is"
    // contraction), so collapsing it is always safe regardless of the word's case.
    result = result.replace(/\b(\w+)\s+['’]s\b/g, "$1's");

    // Double article artifacts: "his the word", "our the words"
    result = result.replace(/\bhis the (\w)/g, 'his $1');
    result = result.replace(/\bour the (\w)/g, 'our $1');

    // ──────────────────── 2026-08-16 Sunday Watchtower deep-dive fixes ────────────────────

    // Spurious article after a religious possessive: MT inserts "the" between the genitive and its
    // noun ("Jehovah's the Organization", "God's the spirit", "Jehovah's the message"). Restricted
    // to religious possessors + a fixed noun list where "<Possessor>'s the <noun>" has no valid
    // "<Possessor> is the <noun>" reading, so a real contraction ("God's the one who…") is untouched.
    // "servant" deliberately excluded: "Jesus is the servant of Jehovah" (Servant Songs) is a valid
    // "is the" reading in this exact doctrinal domain, so it's left for the general "his the" rules.
    result = result.replace(/\b((?:Jehovah|God|Christ|Jesus|Isus|Iehova)'s) the (Organization|Organisation|message|spirit|Spirit|Name|name|people|kingdom|Kingdom)\b/g, '$1 $2');

    // "New New World Translation" — the "traducerea lumii noi" glossary swap collides with "noi"→"New",
    // and the earlier gated "world translation"→"New World Translation" rule can prepend a further
    // "New"; collapse any run of leading "New " down to one.
    result = result.replace(/\b(?:New\s+)+World Translation\b/gi, 'New World Translation');

    // "importantă" (adjective) rendered as the noun "importance" after a degree adverb where only the
    // adjective is grammatical ("the most importance book", "so importance", "very importance").
    // Only most/so/very — "more/too importance" can be a valid noun phrase ("give more importance to").
    // "of" lookbehind preserves the valid idiom "matters of most importance" (noun is correct there).
    result = result.replace(/(?<!\bof\s)\b(most|so|very) importance\b/gi, '$1 important');

    // "unii pe alții" → "one another" (MT literalises to "one others").
    result = result.replace(/\bone others\b/gi, 'one another');

    // "loial" (adjective) rendered as the noun "loyalty" after "remain" ("remain loyalty to him").
    result = result.replace(/\bremain loyalty\b/gi, 'remain loyal');

    // "demnă de încredere" (trustworthy) → MT drops "-worthy" ("a trust book"). Gate on source.
    if (/incredere/i.test(sourceNorm)) {
        result = result.replace(/\btrust book\b/gi, 'trustworthy book');
    }

    // "pe deplin" doubled-subject glitch: "we do not fully we understand" → "we do not fully
    // understand". Require the leading "we <…> " so a valid fronted-adverb clause with no doubled
    // subject ("Fully we understand the risks") is left intact — only the duplicate "we" is dropped.
    result = result.replace(/\b(we\s+(?:\S+\s+){0,4})fully we understand\b/gi, '$1fully understand');

    // "întrebări" (plural) rendered singular after a reflexive ("ask ourselves question") or a
    // number ≥ two ("five question"). "one/1 question" stays singular; bare "these question" is left
    // alone because "question" can be a verb there ("these question the wisdom of…").
    result = result.replace(/\bourselves question\b/gi, 'ourselves questions');
    // Negative lookahead mirrors the "a few question" rule below: don't touch "two question marks"
    // or "three question and answer".
    result = result.replace(/\b(two|three|four|five|six|seven|eight|nine|ten) question\b(?!\s+(?:marks?|and\b))/gi, '$1 questions');

    // 3rd-person-singular "se întâmplă" rendered as bare "happen" ("is happen", "what happen to us").
    result = result.replace(/\bis happen\b/gi, 'is happening');
    // Singular subjects only — NOT relative "that/which" (their antecedent may be plural: "things
    // that happen"). The do-support lookbehind keeps the bare form correct after "do/does/did"
    // ("does it happen", "why does this happen") and protects the "happen to" idiom in inverted
    // questions ("does he happen to know"). Likewise after a modal ("how could this happen", which this rule
    // itself turned into "could this happens" until 2027-01-02) and in "make it happen", "saw this happen".
    result = result.replace(/(?<!\b(?:do|does|did|can|could|will|wo|would|shall|should|may|might|must)(?:n?['’]t)?\s)(?<!\b(?:let|lets|make|makes|made|making|see|saw|watch|watched)\s(?=(?:it|this)\b))\b(this|it|something|what|he|she) happen\b/gi, '$1 happens');

    // "era/mă întreba" continuous past rendered as bare "ask" ("he was ask me" → "was asking me").
    result = result.replace(/\bwas ask me\b/gi, 'was asking me');

    // "mi-a plăcut" → MT outputs "I pleasant" instead of "I liked"
    // More-specific rule first to prevent "I pleasant" firing inside "me and I pleasant"
    result = result.replace(/\bme and I pleasant\b/gi, 'and I liked');
    result = result.replace(/\bI pleasant\b/gi, 'I liked');

    // "loc de muncă" (job/workplace) → MT outputs "work" (gate on source)
    // Gate on "munc" covers both "loc de muncă" (singular) and "locuri de muncă" (plural)
    if (/munc/i.test(sourceNorm)) {
        result = result.replace(/\ba work\b/g, 'a job');
        result = result.replace(/\bhow many work\b/gi, 'how many jobs');
    }

    // "nu putea bucura" / "se bucure" rendered as "joy" not "rejoice/enjoy"
    result = result.replace(/\bcould not joy\b/gi, 'could not rejoice');
    result = result.replace(/\bwho are joy serving\b/gi, 'who joyfully serve');
    // v224: skip only the NOUN idiom "were a joy TO <pronoun/possessive>" ("were joy to my heart")
    // and coordinated-noun "were joy and <noun>" ("were joy and peace"). "were joy to <verb>"
    // ("were joyful to hear") is a real verb value case and must still convert.
    result = result.replace(/\bwere joy\b(?!\s+(?:to\s+(?:\w+'s|me|us|him|her|them|you|my|his|her|their|our|your)\b|and\b))/gi, 'were joyful');

    // ──────────────────── 2026-07-27 live-session testing ────────────────────
    // "era nevoie de" (was/were needed) → MT drops the -ed: "were need to" → "were needed to".
    // "were need" / "are need" are never valid English, so no source gate needed. (Singular
    // "was need"/"is need" left alone — ambiguous with "there was/is need to…".)
    result = result.replace(/\b(w)ere need\b/gi, (m, w) => (w === 'W' ? 'Were' : 'were') + ' needed');
    result = result.replace(/\b(a)re need\b/gi, (m, a) => (a === 'A' ? 'Are' : 'are') + ' needed');

    // Romanian past tense flattened to English present. Gated on the past-tense source
    // marker so legitimate present-tense uses ("Jehovah changes hearts", "they need our
    // help") are never touched.
    if (/\bschimbat\b/i.test(sourceNorm)) {
        // "Iehova a schimbat" (Jehovah changed) → MT: "Jehovah change" (also missing -d).
        result = result.replace(/\bJehovah change\b/g, 'Jehovah changed');
    }
    if (/aveau nevoie/i.test(sourceNorm)) {
        // "ei aveau nevoie" (they needed) → MT present "they need".
        result = result.replace(/\b(they) need\b/gi, '$1 needed');
    }

    // "necazul cel mare" (the great tribulation, JW term) misheard by STT as "cazul cel
    // mare" (dropped "ne-"); MT then renders "cazul" as "event/case". The gate matches both
    // the garbled and correct forms since "necazul" ends with "cazul cel mare".
    if (/cazul cel mare/i.test(sourceNorm)) {
        result = result.replace(/\bGreat Event\b/g, 'Great Tribulation');
        result = result.replace(/\bgreat event\b/g, 'great tribulation');
        result = result.replace(/\bGreat Case\b/g, 'Great Tribulation');
        result = result.replace(/\bgreat case\b/g, 'great tribulation');
    }

    // "ask Jehovah the help" → stray article
    result = result.replace(/\bask Jehovah the help\b/gi, 'ask Jehovah for help');

    // "a young to" → missing "person" (MT drops "persoană" in youth-education context)
    result = result.replace(/\ba young to\b/gi, 'a young person to');
    result = result.replace(/\bhelp young make\b/gi, 'help a young person make');
    result = result.replace(/\bon young to\b/gi, 'on a young person to');

    // "ce se întâmplă" (what is happening) → MT drops -ing suffix
    result = result.replace(/\bwhat is happen\b/gi, 'what is happening');
    result = result.replace(/\bwhat was happen\b/gi, 'what was happening');

    // Romanian historical present "spune" in past narrative → MT outputs "say" after past-tense verb
    // Allow up to 3 intervening words between past verb and "and say"
    // Negative lookahead (?!to\b) prevents "loved to come and say" / "asked him to stand and say"
    result = result.replace(/\b(\w+ed(?:\s+(?!to\b)\w+){0,3})\s+and\s+say\b/gi, '$1 and said');
    result = result.replace(/\b((?:took|came|gave|held|stood|sat|ran|went|brought|put|told|asked|called|made|kept|left|met)(?:\s+(?!to\b)\w+){0,5})\s+and\s+say\b/gi, '$1 and said');

    // "everything/something/anything that happen" → singular subject requires "happens"
    result = result.replace(/\b(everything|something|anything|nothing)\s+that\s+happen\b/gi, '$1 that happens');

    // "Na te rog" → "Please don't." — "Na" = "here you go / go ahead"; MT reads "Na" as negation
    // Gate: source must contain "na" as standalone word (imperative particle, not the syllable)
    if (/\bna\b/i.test(sourceText)) {
        result = result.replace(/\bPlease don't\.\b/gi, 'Go ahead, please.');
        result = result.replace(/\bPlease don't\b/gi, 'Go ahead, please');
    }

    // 2026-07-26 deep-dive second-pass fixes (v217):

    // P4: "differently" before noun → "different" (Romanian adj "diferit" mismapped to adverb by MT)
    // Excludes prepositions and past participles (-ed forms) to avoid false positives.
    result = result.replace(/\bdifferently\s+(?!from\b|than\b|to\b|by\b|in\b|of\b|with\b|on\b|at\b|for\b|about\b|\w*ed\b)/gi, 'different ');

    // "capitolul 55 cu 8 și 9" → "chapter 55, with 8 and 9" (2026-12-20 review). Before the generic "N with M" rule,
    // which would make "chapter 55 with 8 and 9" into "55:8 and 9". Only the numbers the source joins with "cu";
    // without a comma, only the two-verse form (the generic rule already handles "chapter 10 with 34").
    result = result.replace(/\b(chapter) (\d+)(,?) with (\d+)(?: and (\d+))?\b/gi, (m, word, ch, comma, v, v2) => {
        if (!v2 && !comma) return m;
        const ro = v2 ? `capitolul\\s+${ch}\\s+cu\\s+${v}\\s+și\\s+${v2}(?!\\d)` : `capitolul\\s+${ch}\\s+cu\\s+${v}(?!\\d)`;
        if (!new RegExp(ro, 'i').test(sourceText)) return m;
        return v2 ? `${word} ${ch}, verses ${v} and ${v2}` : `${word} ${ch}, verse ${v}`;
    });
    // Scripture citation: "N with M" → "N:M" — MT translates Romanian chapter-verse separator
    // "cu" as "with". Gate: source must contain "digit cu digit" (the Romanian citation pattern).
    // Confirmed source patterns: "Psalm 94 cu 19", "Galateni 6 cu 5", "Isaia 41 cu 10".
    // MT also renders "cu" as "by" ("81 cu 16" → "81 by 16", 2026-09-17) and as "through"
    // ("Romani 14 cu 12" → "Romans 14 through 12", 2026-11-19).
    // The gate also reads the repaired source (normalizeSourceForMT), which is what MT translated:
    // "l7 cu 4" and "din ochi cu 16" (2026-12-24) only become "7 cu 4" / "8 cu 16" after repair.
    const citeSrc = `${sourceText}\n|\n${normalizeSourceForMT(sourceText || '')}`;
    if (/\b\d+\s+cu\s+\d+\b/.test(citeSrc)) {
        result = result.replace(/\b(\d+)\s+(?:with|by)\s+(\d+)\b/g, '$1:$2');
        // "through" and "and" are often genuine English ("verses 10 through 20", "verses 9 and 10"),
        // so only the pair the source itself joins with "cu" is converted ("Psalmul 9 cu 10" →
        // "Psalm 9 and 10", 2026-11-22). "to" likewise: "Plângerile 3 cu 24" → "Lamentations 3 to
        // 24" (2026-11-26), while "chapters 3 to 5" is real English.
        result = result.replace(/\b(\d+)\s+(through|and|to)\s+(\d+)\b/g, (m, a, _w, b) =>
            new RegExp(`(^|\\D)${a}\\s+cu\\s+${b}(\\D|$)`).test(citeSrc) ? `${a}:${b}` : m);
    }
    // Chapter spoken as a word: "maleahi trei cu 16" → "Malachi three with 16" (2026-11-22).
    // Converted only when the source has that same number word joined by "cu" to that verse.
    result = result.replace(/(?<!\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-])\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(?:with|by|and|through)\s+(\d+)\b/gi,
        (m, word, verse) => {
            const n = EN_NUMBER_WORDS.indexOf(word.toLowerCase()) + 1;
            const roWords = RO_NUMBER_WORDS[n - 1];
            const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${roWords})\\s+cu\\s+${verse}(?!\\d)`, 'iu');
            return re.test(sourceText) ? `${n}:${verse}` : m;
        });
    // Chapter AND verse both spoken as words: "unu cu șase" → "one with six" (2026-12-03).
    // "by" is also arithmetic, so it counts only after "în/din/capitolul" ("în șase cu opt" →
    // "in six by eight", seen from Google 2026-12-20). Only distinct numbers ("doi cu doi" = "two by two"),
    // and only when the source joins those same two number words with "cu".
    result = result.replace(/(?<!\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-])\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(with|by)\s+(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/gi,
        (m, chWord, joiner, vWord, offset, rest) => {
            const ch = EN_NUMBER_WORDS.indexOf(chWord.toLowerCase()) + 1;
            const v = EN_NUMBER_WORDS.indexOf(vWord.toLowerCase()) + 1;
            if (ch === v) return m;
            // "una cu doi copii" → "one with two children" is a count, not a citation: only
            // convert when the next English word is absent or one that can follow a citation.
            const next = (rest.slice(offset + m.length).match(/^\s*([A-Za-z]+)/) || [])[1];
            if (next && !CITATION_FOLLOWERS.has(next.toLowerCase())) return m;
            const lead = joiner.toLowerCase() === 'by' ? '(?:în|din|capitolul)\\s+' : '';
            const re = new RegExp(`(?<![\\p{L}\\p{N}])${lead}(?:${RO_NUMBER_WORDS[ch - 1]})\\s+cu\\s+(?:${RO_NUMBER_WORDS[v - 1]})(?![\\p{L}\\p{N}])`, 'iu');
            return re.test(sourceText) ? `${ch}:${v}` : m;
        });
    // "capitolul 3 de la versetele 15 la 18" → "chapter 3 from verses 15 to 18" → "3:15-18" (2026-12-17).
    // Only when the source has that same chapter and range, so other citations are left alone.
    result = result.replace(/\bchapter (\d+),? (?:from )?verses? (\d+) (?:to|through) (\d+)\b/gi, (m, ch, from, to) =>
        new RegExp(`\\bcapitolul\\s+${ch}\\s+de la verset(?:ele|ul)\\s+${from}\\s+la\\s+${to}(?!\\d)`, 'i').test(sourceText)
            ? `${ch}:${from}-${to}` : m);
    // "capitolul 10 cu versetele 34 și 35" → "chapter 10 with verses 34 and 35" (2026-12-20).
    result = result.replace(/\b(chapter \d+),? with (verses? \d+)/gi, '$1, $2');
    // "ceea ce spune Marcu 9 cu 50" → "what Mark 9 says with 50": MT moves the verb into the citation.
    result = result.replace(/\b(\d+) (says|said|tells us|shows) with (\d+)\b/gi, (m, ch, verb, v) =>
        new RegExp(`(?<!\\d)${ch}\\s+cu\\s+${v}(?!\\d)`).test(sourceText) ? `${ch}:${v} ${verb}` : m);
    // "stâlp de tortură" is always "torture stake"; MT sometimes writes "cross" (2026-12-20).
    // Not when the speaker also says "cruce": "pe un stâlp de tortură, nu pe o cruce" needs both words.
    if (/st[âa]lp\p{L}*(?:\s+\p{L}+)?\s+de\s+tortur/iu.test(sourceText) && !/(?<!\p{L})cruc/iu.test(sourceText)) {
        result = result.replace(/\b(his|her|their|your|my|our|the|a) cross\b/gi, '$1 torture stake')
            .replace(/\b(their|your|our|the) crosses\b/gi, '$1 torture stakes');
    }
    // "plic" in a tea illustration is a tea bag, not an envelope (2026-12-20).
    if (/(?<!\p{L})ceai/iu.test(sourceText) && /(?<!\p{L})(?:can[ăai]|căni|infuzi\p{L}*)(?!\p{L})/iu.test(sourceText)
        && /(?<!\p{L})plic(?:ul|ului|uri|urile)?(?!\p{L})/iu.test(sourceText)
        && !/(?<!\p{L})(?:scriso|contribuți|donați|ban[iu])/iu.test(sourceText)) {
        result = result.replace(/\ban envelope\b/gi, 'a tea bag').replace(/\benvelope\b/gi, 'tea bag');
    }
    // Segment cut mid-citation: source ends on "39 cu\" and the verse number arrives in the next
    // segment, so this one ends "Genesis 39 with". Close it as "Genesis 39:" instead.
    if (/\b\d+\s+cu\s*$/.test(sourceText)) {
        result = result.replace(/\b(\d+)\s+(?:with|by)\s*$/, '$1:');
    }

    // "second cold" — STT mishears "regi" (Kings) as "reci" (cold) → "second cold 19 with 35"
    // "second cold" is never valid English; safe to fix without source gate.
    result = result.replace(/\bsecond cold\b/gi, '2 Kings');

    // Verb agreement: subject + bare "Promise" → "promises" (missing 3rd-person -s)
    // Confirmed: "Jehovah Promise us", "He promise us", "He promise to continue" (3 instances)
    result = result.replace(/\b(Jehovah|He|She|God|Jesus)\s+[Pp]romise\b(?![sd]\b)/g, '$1 promises');

    // Verb agreement: "Jehovah support" → "Jehovah supports"
    result = result.replace(/\bJehovah\s+support\b(?!s\b|ed\b|ing\b)/g, 'Jehovah supports');

    // "who care of us" → "who cares for us" ("care grijă de noi" → wrong preposition + missing -s)
    result = result.replace(/\bwho care of us\b/gi, 'who cares for us');

    // Missing possessive: "Jehovah servants/servant" (MT drops apostrophe-s)
    // Safe: "Jehovah's servants" won't match \bJehovah\s+ (no whitespace between Jehovah and ')
    result = result.replace(/\bJehovah\s+(servants?)\b/g, "Jehovah's $1");

    // "was full with" → "was filled with" ("plină de" = filled with, not full with)
    result = result.replace(/\bwas full with\b/gi, 'was filled with');

    // P7: "Joy" as verb — "se vor bucura vreodată de adevărata dreptate" (will they ever enjoy)
    // MT strips prefix → "joy" (noun) instead of "enjoy" (verb). Confirmed: next-week talk title.
    // Case-preserving: title-case input ("Will We Ever Joy") keeps title case in output.
    result = result.replace(/\bwill we ever joy\b/gi, (m) =>
        m[0] === 'W' ? 'Will We Ever Enjoy' : 'will we ever enjoy'
    );

    // "are happen" → "are happening" (same pattern as "what is happen" fixed in v215)
    result = result.replace(/\bare happen\b/gi, 'are happening');

    // Mid-sentence "Decision" → "decision" (MT over-capitalises "decizia" with definite article)
    // Only fires when preceded by article/demonstrative — never at sentence start.
    result = result.replace(/\b(the|a|this|that|an)\s+Decision\b/g, '$1 decision');

    // P6: "Jesus learned his listeners" → "taught" ("a învăța pe cineva" = to teach someone)
    // Covers "Jesus also learned" variant.
    result = result.replace(/\b(Jesus(?:\s+also)?)\s+learned\s+(his\s+listeners?)\b/gi, '$1 taught $2');

    // "a învăța PE cineva" (to teach someone) — the personal-accusative "pe <people>" marks
    // teaching, not learning, but MT renders "învăța" as "learn". Acts 21:21: "înveți pe toți
    // iudeii" → "you learn all the Jews" should be "you teach…". Gate on the "înv…pe"
    // construction in source (normalized: inveti/invata … pe) so ordinary "you learn" is safe.
    if (/\binv[ae]\w*\s+pe\b/i.test(sourceNorm)) {
        result = result.replace(/\byou learn\b/gi, (m) => (m[0] === 'Y' ? 'You' : 'you') + ' teach');
    }

    // The reverse: with a secret or a lesson as its object and nobody being taught, "a învățat" is "learned"
    // (2027-01-01: "taught a secret"). Not after a pronoun ("ne-a învățat o lecție" = taught us), and not
    // when the speaker also says "a preda" (to teach). An English passive stays ("was never taught the lesson").
    if (/(?<!\b(?:i|ii|l|le|ne|m|v|te|ti|mi)[\s-]+(?:a|au|am|ai|ati)\s+)\binvatat\s+(?:un\s+secret|secretul|o\s+lectie|lectia)\b/i.test(sourceNorm)
        && !/\bpreda/i.test(sourceNorm)) {
        result = result.replace(/(?<!\b(?:was|were|is|are|been|being|be|get|got)(?:n['’]t)?\s+(?:\w+\s+){0,2})\btaught (?=(?:a|an|the|this|that) (?:\w+ )?(?:secret|lesson)\b)/g, 'learned ');
    }

    // "devoțiune sfântă" is "godly devotion" (1 Timothy 4:7), not "holy devotion" (2027-01-01).
    if (/\bdevotiun\w*\s+sfant/i.test(sourceNorm)) {
        result = result.replace(/\b(h)oly devotion\b/gi, (m, h) => (h === 'H' ? 'Godly' : 'godly') + m.slice(4));
    }

    // 2027-01-02 review of official recordings. "mărturia cu căruciorul" is cart witnessing ("testimony with the stroller").
    if (/\bmarturi\w*\s+(?:publica\s+)?cu\s+caruci/i.test(sourceNorm)) {
        result = result.replace(/\b(?:(?:the|a) )?(?:testimony|witnessing) with (?:the |a )?(?:stroller|trolley|cart)s?\b/gi,
            (m) => (/^[A-Z]/.test(m) ? 'Cart' : 'cart') + ' witnessing');
    }
    // "ca celibatar" only says that someone is not married; "a celibate" has taken a vow, as a priest or monk may have.
    if (/\bcel+ibatar/i.test(sourceNorm) && !/\b(?:preot|preoti|calugar|monah|juram)/i.test(sourceNorm)) {
        result = result.replace(/\b(as a) celibate\b(?=\s*(?:[.,;:!?]|$)|\s+(?:for|in|at|before|until|when)\b)/gi, '$1 single person');
    }
    // "legenda imaginii" is the caption of a picture, not a legend.
    if (/\blegenda\s+(?:imagin|fotografi|ilustrati)/i.test(sourceNorm)) {
        const caption = (m, before, legend, after = '') => `${before}${legend[0] === 'L' ? 'Caption' : 'caption'}${after}`;
        result = result
            .replace(/\b((?:picture|image|photo|illustration)(?:['’]s)? )(legend)\b/gi, (m, before, legend) => caption(m, before, legend))
            .replace(/()\b(legend)( (?:of|to|for|under) the (?:picture|image|photo|illustration))\b/gi, (m, before, legend, after) => caption(m, before, legend, after));
    }

    // "crescut în adevăr" is "raised in the truth", the faith one grew up in. MT also drops the noun after "tânăr".
    if (/\bcrescu(?:t|ta|ti|te) in adevar\b/i.test(sourceNorm)) {
        result = result
            .replace(/\b(raised|brought up|reared) in truth\b/gi, '$1 in the truth')
            .replace(/\b(a|each|every|any) young (?=(?:raised|brought up|reared) in\b)/gi, '$1 young person ');
    }
    // "răscumpărarea" is "the ransom". Not "the redemption of the firstborn" or Boaz' "redemption right".
    if (/\brascumpararea\b/i.test(sourceNorm)) {
        result = result.replace(/\b(the) redemption\b(?! (?:of|rights?)\b)/gi, '$1 ransom');
    }

    // "the verse say" → "the verse says" (3rd-person -s missing, same pattern as "the Bible say")
    result = result.replace(/\bthe verse say\b/gi, 'the verse says');

    // "and start to pray" → "and started to pray" in past narrative ("a început să se roage")
    result = result.replace(/\band start to pray\b/gi, 'and started to pray');

    // ────────────── 2026-08-06 midweek + 2026-08-08 weekend meeting review ──────────────

    // "a învăța PE cineva" (teach someone) with a pronoun object: "learn/learned me/us/him"
    // is non-standard English (should be teach/taught). Ungated — "learn me/us/him" is never
    // valid. ("them/her/it" excluded: "learned them by heart", "learned her name" are valid.)
    result = result.replace(/\b(learn|learns|learned)\s+(me|us|him)\b/gi, (m, v, obj) => {
        const lv = v.toLowerCase();
        let repl = lv === 'learns' ? 'teaches' : lv === 'learned' ? 'taught' : 'teach';
        if (v[0] === v[0].toUpperCase()) repl = repl[0].toUpperCase() + repl.slice(1);
        return repl + ' ' + obj;
    });

    // "foarte multe întrebări" → MT drops the plural. Only "a few question" and "a many of
    // question" are safe to pluralize: the article "a" forces a NOUN reading. Bare
    // "these/many question" is left alone because "question" can be a verb there
    // ("many question the wisdom of…").
    result = result.replace(/\ba many of (questions?)\b/gi, 'many questions');
    result = result.replace(/\ba many\b/gi, 'a lot');
    // Negative lookahead: don't touch "a few question marks" or "question and answer".
    result = result.replace(/\ba few question\b(?!\s+(?:marks?|and\b))/gi, 'a few questions');

    // "se bucură" (enjoy/rejoice) rendered as bare noun "joy". REQUIRE an explicit subject
    // before "will joy" so an inverted rhetorical question ("Will joy come to those who serve
    // Jehovah?" — a common talk/article title) is NOT mangled into "Will enjoy come…".
    result = result.replace(/\b(I|you|he|she|we|they|it|Jehovah|God)\s+will\s+joy\b/gi,
        (m, p) => p + ' will enjoy');
    result = result.replace(/\bwho\s+joy\b/gi, (m) => (m[0] === 'W' ? 'Who' : 'who') + ' enjoy');

    // "să vedem ce se întâmplă" → "see what happen" (missing 3rd-person -s). Case-preserving:
    // "See what happen." is a plausible imperative at a segment start.
    result = result.replace(/\bsee what happen\b/gi, (m) => (m[0] === 'S' ? 'See' : 'see') + ' what happens');

    // Romanian double negative "nu pierzi nimic" calqued as "don't lose nothing".
    result = result.replace(/\b(don't|doesn't|do not|does not) lose nothing\b/gi, '$1 lose anything');

    // "mi-a plăcut" verb sense: "he/she pleasant [X]" → "liked" (adjective "pleasant" needs a
    // copula: "he is pleasant"). Gated on "plăcut" in source so real adjectives are untouched.
    if (/pl[aă]cut/i.test(sourceNorm)) {
        result = result.replace(/\b(he|she) pleasant\b/gi, (m, p) => p + ' liked');
    }

    // "am început …" (I started/began) → MT present "I start". Gated on the past marker so
    // habitual present ("I start work at 9") is never touched.
    if (/\bam inceput\b/i.test(sourceNorm)) {
        result = result.replace(/\bI start\b/g, 'I started');
    }

    // NOTE: dropped the "the fathers"→"the parents" rule (părinți gate). Too risky: "the
    // fathers" is a standing biblical idiom in this domain (forefathers/patriarchs, "the God
    // of our fathers"), and a whole-utterance gate could swap a correct scriptural reference.
    // Marginal benefit ("I told the fathers") not worth the collision.

    // "Roșca" is a surname here, not the adjective "roșcat" (redhead). Gate on "Rosca" in
    // sourceNorm (diacritics stripped so it fires even if STT drops ș; still case-sensitive —
    // sourceNorm preserves case, and lowercase "rosca" is not a name).
    if (/\bRosca\b/.test(sourceNorm)) {
        result = result.replace(/\bRedhead\b/g, 'Roșca');
    }

    // ────────────── 2026-08-09 Sunday meeting review ──────────────

    // "a (se) bucura" (enjoy/rejoice) → MT emits the bare noun "joy" in verb slots. Gate on
    // "bucur". NOTE: "joy" is BOTH the noun (bucurie) and the verb (a se bucura), sharing the
    // "bucur" root, so the gate cannot disambiguate — ONLY the structurally-unambiguous
    // "joy special privileges" slot is safe (noun-noun is invalid English there). Deliberately
    // NOT handled, because "joy" is a valid NOUN after each: "to joy"/"to joy the" ("path to
    // joy"), "can joy" ("Can joy be real?"), "<modal> joy" ("May joy be with you", "Will joy
    // come…?"), and "be joy to" ("be a joy to her family / to behold"). v223 removed all of them.
    if (/bucur/i.test(sourceNorm)) {
        result = result.replace(/(?<!\b(?:will|to|can|may|would|should|must|shall|might|do|does|did)\s)\bjoy special privileges\b/gi,
            (m) => (m[0] === 'J' ? 'Enjoyed' : 'enjoyed') + ' special privileges');
    }

    // "a crea / a creat" (to create / created) → MT emits the agent noun "creator" in verb slots
    // ("God did not creator us", "man was creator in the image"). The gate excludes "creatură/
    // creaturi" (creature) so an unrelated segment can't open it, and every pattern requires an
    // object/complement that the noun-title "the Creator of…" never takes — so a correctly
    // article-dropped "God was Creator of the universe" is left intact. Case-preserving.
    if (/\bcrea(?!tur)/i.test(sourceNorm)) {
        result = result.replace(/\b(did not|didn't|do not|don't|does not|doesn't) creator\b/gi, '$1 create');
        // Passive-verb complements only (in/to/after/by/for) — never "Creator of …".
        result = result.replace(/\b(was|were) creator (in|to|after|by|for)\b/gi, '$1 created $2');
        result = result.replace(/\bcreator (us|them|me|you|him|her|it)\b/gi,
            (m, obj) => (m[0] === 'C' ? 'Created' : 'created') + ' ' + obj);
        result = result.replace(/\bcreator (such|clones?)\b/gi,
            (m, obj) => (m[0] === 'C' ? 'Created' : 'created') + ' ' + obj);
        // Perfect aspect: "has creator some committees". The noun reading always takes an
        // article ("has a creator"), so a bare "has/have/had creator" can only be the verb.
        result = result.replace(/\b(has|have|had) creator\b/gi, '$1 created');
    }

    // "merită" (is worth / worthwhile) → MT emits "deserve" in slots where it is ungrammatical
    // ("it's not deserve it", "is deserve"). Gate on "merit"; only the clearly-broken forms are
    // touched, so a correct "does not deserve it" (and "does not deserve the effort") stays intact.
    if (/\bmerit/i.test(sourceNorm)) {
        result = result.replace(/\b(it's|that's) not deserve it\b/gi, '$1 not worth it');
        result = result.replace(/\b(is|are) deserve\b/gi, '$1 worthwhile');
    }

    // "grijă" (care) → MT sometimes emits the adjective "Careful" where the noun "care" is meant
    // ("take great Careful of…"). Gate on "grij" (\b excludes "îngrijorat" = worried); the
    // quantifier is required so "be careful" is untouched; the quantifier's case is preserved.
    // CASE-SENSITIVE on "Careful" (do NOT add /i): "Careful" capitalised mid-phrase is the MT-bug
    // signature; lowercase "more careful analysis" is valid English and must be left alone. The
    // quantifier is matched in either case so a sentence-initial "Much Careful…" is still fixed.
    if (/\bgrij/i.test(sourceNorm)) {
        result = result.replace(/\b([Gg]reat|[Gg]ood|[Mm]uch|[Mm]ore)\s+Careful\b/g, (m, q) => q + ' care');
    }

    // "au văzut" with a NOUN subject: "his brothers seen that…" → "saw". Same auxiliary
    // lookbehind as the pronoun rule above, so an inverted "Have the brothers seen…?" keeps "seen".
    // An optional kinship modifier is allowed — "his half brothers seen" slipped past in v222.
    result = result.replace(/(?<!\b(?:have|has|had|haven't|hasn't|hadn't)\s)\b(his|her|their|the)\s+((?:(?:half|step|older|younger|elder)[- ]?)?(?:brothers?|sisters?))\s+seen\b/gi,
        '$1 $2 saw');

    // ──────────── 2026-09-17 Thursday review (v229) ────────────
    // Each rule is either source-gated or matches a construction that is never valid English.
    // The gated rules have "does NOT mangle" regression guards in the test suite.

    // "aproape de" (near to) → MT emits "almost to". Psalm 145:18 — "Jehovah is near to all those
    // calling on him" — came out as "Jehovah is almost to all" five times in one meeting. Gated on
    // "aproape de": the "almost" sense takes no "de" ("aproape 90 de ani" stays "almost 90 years").
    if (/\baproape de\b/i.test(sourceNorm)) {
        result = result.replace(/\b(A|a)lmost to\b/g, (m, a) => (a === 'A' ? 'Near' : 'near') + ' to');
    }
    // Segment cut mid-verse: source ends on "aproape de", so the output ends on a dangling
    // "is almost". A bare trailing "is almost" is never complete English.
    if (/\baproape de\s*$/i.test(sourceNorm)) {
        result = result.replace(/\b(is|was|are|were|be) almost\s*$/i, '$1 near');
    }

    // "se folosește de" (uses) → "is use you". "is use" + object pronoun is never valid.
    if (/\bfolos/i.test(sourceNorm)) {
        result = result.replace(/\bis use (you|us|them|me|him|her|it)\b/gi, 'uses $1');
    }

    // "are grijă de" (cares for) → "is care of". Distinct from "in care of", which is untouched.
    if (/\bgrij/i.test(sourceNorm)) {
        result = result.replace(/\bis care of\b/gi, 'cares for');
    }

    // "mai târziu" (later) → MT emits the adjective "late". Bare "târziu" and the verb family
    // "întârzia" (întârziat/întârzie/întârziere) really do mean "late", so the rules only run when
    // EVERY "târziu" in the segment is "mai târziu" and no "întârzi*" is present — any tardy
    // signal anywhere in the segment disables all three. The be-verb lookbehind additionally
    // protects "he was again late".
    const tarziuCount = (sourceNorm.match(/\btarziu\b/gi) || []).length;
    const maiTarziuCount = (sourceNorm.match(/\bmai tarziu\b/gi) || []).length;
    if (maiTarziuCount > 0 && maiTarziuCount === tarziuCount && !/\bintarzi/i.test(sourceNorm)) {
        result = result.replace(/(^|[.!?]\s+)Late,/g, '$1Later,');
        result = result.replace(/(?<!\b(?:was|is|were|are|been|being|be|am)\s)\bagain late\b/gi, 'again later');
        result = result.replace(/\b(I|you|he|she|we|they) late (\w+ed)\b/gi, '$1 later $2');
    }

    // Quantifiers that are never valid English.
    result = result.replace(/\bmore and many\b/gi, 'more and more');     // "tot mai mulți"
    result = result.replace(/\bmore many (?=\d)/gi, 'more than ');        // "mai multe 40%"

    // Broken predicates that are never valid English.
    result = result.replace(/\bkeep (us|them|him|her|me|you) life\b/gi, 'keep $1 alive');
    result = result.replace(/\b(could|can|would|to) feel safety\b(?!\s+in\s+numbers)/gi, '$1 feel safe');
    result = result.replace(/\b(couldn't|could not|can't|cannot|didn't|did not|won't|will not) do nothing\b/gi, '$1 do anything');
    result = result.replace(/\b(can|could|will|would|must|should|may|might) be see\b/gi, '$1 be seen');
    result = result.replace(/\b(we|they|I|you) speaks\b/gi, '$1 speak');
    result = result.replace(/\bin lead of\b/gi, 'in charge of');
    result = result.replace(/\b(we|they|you|I) true (forgive|love|believe|repent|serve)\b/gi, '$1 truly $2');

    // Bare verb where the source is past tense.
    if (/\bincredere\b/i.test(sourceNorm)) {                               // "avea încredere"
        result = result.replace(/\b(he|she) trust that\b/gi, '$1 trusted that');
    }
    // Clause-final "he need." is ambiguous in English (dropped -s present OR dropped -ed past),
    // so it is gated on the Romanian past "avea nevoie" / "a avut nevoie", like "they need" above.
    // The lookahead leaves "he need not" alone.
    if (/\b(?:avea|a avut) nevoie\b/i.test(sourceNorm)) {
        result = result.replace(/\b(he|she) need(?=\s*[.,;!?]|\s*$)/gi, '$1 needed');
    }
    if (/\bschimbat\b/i.test(sourceNorm)) {                                // "s-a schimbat"
        // Singular only: plural "their lives change when…" is valid present tense. The positive
        // lookahead is deliberately short — only continuations seen in production that cannot
        // follow the noun phrase. Adverbs like "so"/"dramatically" are excluded because a noun
        // reading can follow them ("his life change so far has been…").
        result = result.replace(/\b((?:his|her|their|my|our|your|\w+'s)\s+(?:life|status))\s+change\b(?=\s+(?:overnight|from|not(?!\s+only)|always\s+from)\b)/gi,
            '$1 changed');
    }
    if (/\bau inceput\b/i.test(sourceNorm)) {                              // "au început"
        result = result.replace(/\bthey start to\b/gi, 'they started to');
    }
    if (/\b(?:vedea|vazut)\b/i.test(sourceNorm)) {
        result = result.replace(/\bno one see\b/gi, 'no one saw');
    }

    // ──────────── "fut" STT mishearing → "steal" (source-gated semantic repair) ────────────
    // Observed live 2026-08-16: STT heard Romanian "fură/furi" (to steal) as the vulgar homophone
    // "fut", so Google Translate faithfully produced "fuck". Example source: "cum se fut de la
    // alții cum să-i înșeli" → intended "how people steal from others, how to deceive them".
    // The vulgar "fut*" root is NEVER legitimately spoken in a JW meeting, so its presence in the
    // source is a 100%-reliable STT-mishearing signature; the surrounding domain (honesty/morality
    // talks) makes "steal" the intended verb. Gated on the source so we only rewrite when that
    // signature is present — the unconditional net below still catches any other vulgar output.
    const beforeVulgarRepair = result;
    if (/\bfut(?:e|em|eti|ut|uti|i)?\b/i.test(sourceNorm)) {
        // Case-preserving so a sentence-initial "Fuck"/"Get" keeps its capital, and inflection-aware
        // so tense/number survive the rewrite (fucked→stole, fucks→steals, fucker(s)→thief/thieves),
        // matching the case-preserving-callback convention used elsewhere in this file.
        const cap = (w, sample) => (/^[A-Z]/.test(sample) ? w[0].toUpperCase() + w.slice(1) : w);
        result = result.replace(/\bget the fuck out of\b/gi, (m) => cap('steal from', m));
        result = result.replace(/\bthe fuck\b/gi, '');
        result = result.replace(/\bfuck(ing|ed|ers|er|s)?\b/gi, (m, suf) => {
            const base = { ing: 'stealing', ed: 'stole', s: 'steals', er: 'thief', ers: 'thieves' }[(suf || '').toLowerCase()] || 'steal';
            return cap(base, m);
        });
    }
    const vulgarRepairChanged = result !== beforeVulgarRepair;

    // ──────────────────────── Profanity safety net (unconditional) ────────────────────────
    // A JW meeting must NEVER display profanity. STT garbles + MT can occasionally emit a vulgar
    // word that was never spoken in Romanian (observed live: "fuck" appeared with no vulgar source).
    // This is a hard final scrub, ungated and last so it also catches profanity introduced by any
    // earlier rule. The whole word (any casing/inflection) is removed and surrounding spacing/
    // punctuation is tidied so the sentence reads cleanly. "holy shit"→"Holy Spirit" is handled
    // earlier; the standalone "shit" forms below are the residual safety net.
    // \b word-boundaries avoid the Scunthorpe problem (substrings inside clean words are untouched).
    // Deliberately EXCLUDES words that can be legitimate religious/biblical vocabulary ("damned",
    // "whore" in older Bible quotations) or proper names ("Dick"). Only unambiguous vulgarity here.
    const PROFANITY_RE = /\b(?:fuck(?:ing|ed|er|ers|s)?|motherfuck\w*|shit(?:ty|s|ted|ting)?|bullshit(?:ting|ted|s)?|bitch(?:es|ing|ed)?|cunt|dickhead|asshole|pussy|slut(?:ty|s)?|goddamn|god\s*dammit)\b/gi;
    // Run the tidy pass whenever profanity is removed OR the vulgar-repair layer above changed the
    // string — the "the fuck"→"" deletion can leave a double space even when no banned word remains.
    if (PROFANITY_RE.test(result) || vulgarRepairChanged) {
        result = result.replace(PROFANITY_RE, '');
        // Tidy the gap the removal left. Order matters. We do NOT capitalize the absolute start of
        // the string: streaming fragments are often mid-utterance and legitimately lowercase, so
        // forcing a leading capital would corrupt them. We only recapitalize a word that now follows
        // a sentence terminator (a genuine sentence boundary).
        result = result
            .replace(/[ \t]{2,}/g, ' ')                 // collapse the doubled space left behind
            .replace(/,\s*(?=,)/g, '')                  // drop an orphaned comma from a removed parenthetical
            .replace(/\s+([,.;:!?])/g, '$1')            // no space before punctuation
            .replace(/([.!?])\s+([a-z])/g, (m, p, ch) => p + ' ' + ch.toUpperCase()) // recap after sentence end
            .replace(/^[\s,;:.]+/, '')                  // strip leading orphaned space/punctuation
            .replace(/[ \t]+$/gm, '')                     // trailing spaces per line
            .trim();
    }

    return result;
}

const { NO_PREDICATE, compileTerms, replaceTerms } = require('./term-replacement');
const { FRENCH_TERMS } = require('./french-romanian');

const BIBLE_BOOKS = 'Genesis|Exodus|Leviticus|Numbers|Deuteronomy|Joshua|Judges|Ruth|Samuel|Kings|Chronicles|Ezra|Nehemiah|Esther|Job|Psalms?|Proverbs|Ecclesiastes|Song of Solomon|Isaiah|Jeremiah|Lamentations|Ezekiel|Daniel|Hosea|Joel|Amos|Jonah|Micah|Nahum|Habakkuk|Zephaniah|Haggai|Zechariah|Malachi|Matthew|Mark|Luke|John|Acts|Romans|Corinthians|Galatians|Ephesians|Philippians|Colossians|Thessalonians|Timothy|Titus|Hebrews|James|Peter|Revelation';
// "Hebrews 13 this 15.": "verse" heard as "this". Only where the number ends the phrase, so not "this 15-year-old".
const VERSE_HEARD_AS_THIS = new RegExp(`\\b(${BIBLE_BOOKS}) (\\d{1,3}) this (\\d{1,3})(?=[.,;:!?](?!\\d)| and \\d)`, 'g');

/** English put right before translation. Google took "Jehovah was mad" for insane ("nebun"). Not for Jesus: some did call him insane (John 10:20). */
function repairEnglish(text) {
    return text
        .replace(/\bGil+iad\b/g, 'Gilead') // as speech recognition writes it
        .replace(/(^|[.!?]\s+)C,? glossary\b/g, '$1See glossary') // "See Glossary", read aloud from a footnote
        // "Exodus 34:6 reads" became "citește" (is reading). Only where the verse itself starts the clause and
        // nothing but the quotation follows: in "whoever opens John 3:16 reads about love" a person is reading.
        .replace(/((?:^|[.!?]\s+|\b(?:[Aa]nd|[Nn]ow|[Ss]o),? )(?:(?:[1-3]|First|Second|Third) )?[A-Z][a-z]+(?: of [A-Z][a-z]+)? \d+[:.]\d+(?:(?:\s*[-–,]\s*|,? (?:and|through|to) )\d+)*),? reads(?=\s*(?:[.,:]|$)|\s+as follows\b)/g, '$1 says')
        // Speech recognition puts a comma in "loyal love", which became two qualities. Only after a word that
        // cannot end in "loyal": "be loyal, love your neighbor" keeps its comma.
        .replace(/\b((?:(?:Jehovah|God|Christ)['’]s|his|your|their|our|in|of|with|glossary|show(?:s|ed|n|ing)?) loyal), love\b/gi, '$1 love')
        .replace(VERSE_HEARD_AS_THIS, '$1 $2:$3')
        // The answer "No" heard as "Know", which lost the negation. Only right after a question, and not after
        // "you?" and the like: there the punctuation may be a wrong guess inside "as you know, the earth …".
        .replace(/(?<=\?\s)(?<!(?:\b(?:you|we|they|I|he|she|who|to|not)|n['’]t)\?\s)Know(?:, (?=(?:the|it|he|she|they|we|there|his|because)\b)| (?=it says\b))/gi,
            (m) => (m[0] === 'K' ? 'No, ' : 'no, '))
        .replace(/\b(\d{1,3}(?:,\d{3})+) publishes\b/g, '$1 publishers') // "400,000 publishes" became "published ones"
        .replace(/\b(Jehovah|God)((?: is| was| got| gets| became| must have been| would be)(?: so| very| really)?) mad\b(?! about)/g, '$1$2 angry');
}

// English word in the source → Romanian word to replace → the word Jehovah's Witnesses' Romanian publications use.
// The new word takes over the case and article, so the grammar Google chose stays right. Where the gender
// changes too, the word is left alone before a predicate that agrees with it ("adunarea … a fost minunată").
const GILEAD_SCHOOL = { universitatea: 'Școala', universității: 'Școlii', universitate: 'Școală', liceului: 'Școlii' };
const THANKSGIVING_IN_PRAYER = new RegExp([
    '\\bprayers? of thanksgiving\\b',
    '\\bpray(?:s|ed|ing|ers?)?(?: and supplications?)?(?: to (?:God|Jehovah|him))?,? (?:along |together )?with thanksgiving(?=\\s*(?:[.,;:!?]|$)| to (?:God|Jehovah|him)\\b)',
    '\\bthanksgiving (?:is|should be) (?:an? )?(?:\\w+ )?part of (?:our |your |every )?prayers?\\b',
    '\\b(?:value|importance) of thanksgiving (?:in (?:our |your )?prayers?|when (?:we|you) pray)\\b',
    // "Thanksgiving, expressing our gratitude to God": only as the first word, so not "This Thanksgiving, expressing …"
    '(?:^|[.!?]\\s+)thanksgiving,? (?:expressing|giving) (?:our )?(?:gratitude|thanks) to (?:God|Jehovah)\\b',
].join('|'), 'i');
// Reminders that are counsel. A photo can be a reminder too, and that one is an "amintire".
const REMINDERS_AS_COUNSEL = new RegExp([
    '\\b(?:encouragement|counsel|admonition|instructions?|points) (?:and|in) (?:\\w+ )?reminders\\b',
    '\\breminders and (?:\\w+ )?(?:encouragement|counsel|admonition|instructions?)\\b',
    '\\b(?:Jehovah|God)[\'’]s (?:\\w+ )?reminders\\b',
].join('|'), 'i');
// A branch of the organization ("filială"), not of a tree ("ramură"). Both words are feminine.
const BRANCH_OFFICE = new RegExp([
    '\\brespective branch(?:es)?\\b',
    '\\bbranch(?:es)? (?:offices?|committees?)\\b',
    '\\bserv(?:e|es|ed|ing) (?:at|in) (?:(?:the|a|our|your|their|another) )?branch(?:es)?\\b',
].join('|'), 'i');
const BRANCH_ENDINGS = { ă: 'ă', a: 'a', i: 'e', ii: 'ei', ile: 'ele', ilor: 'elor' };
const ROMANIAN_TERMS = compileTerms([
    [REMINDERS_AS_COUNSEL, '(?<!unei )amintiri(le|lor)?', (m, end = '') => `îndemnuri${end}`, /\bmemor(?:y|ies)\b|\bremember/i],
    [BRANCH_OFFICE, 'ramur(ă|a|i|ii|ile|ilor)', (m, end) => `filial${BRANCH_ENDINGS[end]}`,
        /\b(?:trees?|vines?|olives?|figs?|fruit|leaf|leaves|roots?|military|army|science|government|industry)\b/i],
    [/\bjehovah\b/i, 'jehova|iehvoa|ievhova', () => 'Iehova'],
    [/\bjesus\b/i, 'iisus', () => 'Isus'],
    [/\bchrist\b/i, 'hristos|christos', () => 'Cristos'],
    [/\bgod\b/i, 'dumnezău', () => 'Dumnezeu'],
    [/\bsatan\b/i, '(?:lui )?satanei', () => 'lui Satan'],
    [/\bsatan\b/i, 'satana|satană', () => 'Satan'],
    [/\bthe devil\b/i, 'diavol(ul|ului)', (m, end) => `Diavol${end}`],
    [/\brevelation\b/i, 'apocalips(a|ei)', (m, end) => (end === 'a' ? 'Revelația' : 'Revelației')],
    [/\bkingdom\b/i, `împărăți(a|ei)(?= (?:lui (?:Dumnezeu|Iehova)|cerurilor)${NO_PREDICATE})`, (m, end) => (end === 'a' ? 'Regatul' : 'Regatului')],
    [/\bheavens?\b/i, 'rai(ul|ului)?', (m, end = '') => `cer${end}`, /\bparadise\b/i],
    [/\bmeetings?\b/i, 'întâlnir(e|ea|ii|i|ile|ilor)(?!(?:\\s+(?:lui|dintre)\\s+\\p{L}+)?\\s+(?:cu|dintre)(?!\\p{L}))', (m, end) => `întrunir${end}`],
    [/\bgreat tribulation\b/i, 'mare(le|lui) necaz', (m, end) => `necazu${end === 'le' ? 'l' : 'lui'} cel mare`],
    [/\bministerial servants?\b/i, '(slujitor(?:ul|ului|i|ii|ilor)?) ministerial(i?)', (m, noun, end) => `${noun} auxiliar${end}`],
    [/\bcircuit assembly\b/i, `adun(area|ării) de circumscripție${NO_PREDICATE}`, (m, end) => `congres${end === 'area' ? 'ul' : 'ului'} de circumscripție`],
    [/\bregional convention\b/i, `convenți(a|ei) regional(?:ă|e)${NO_PREDICATE}`, (m, end) => `congres${end === 'a' ? 'ul' : 'ului'} regional`],
    [/\bsong\b/i, 'cântecul(?= (?:numărul |nr\\. ?)?\\d+(?!\\d|\\s+(?:este|e|era|va fi|a fost)(?!\\p{L})))', () => 'cântarea'],
    [/\bgili?l?[ei]ad\b/i, 'gil[ei]ad(?:-?(ul|ului))?', (m, end = '') => `Galaad${end}`],
    [/\bgili?l?[ei]ad\b/i, '(universitatea|universității|universitate|liceului) galaad', (m, school) => `${GILEAD_SCHOOL[school]} Galaad`, /\b(?:university|high school)\b/i],
    [/\bbethel\b/i, 'bethel(?:-?(ul|ului))?', (m, end = '') => `Betel${end}`, /\bbethel (?:church|park|music)\b/i],
    // Thanksgiving in prayer, not the holiday. The new words are feminine too, so the grammar stays right.
    // Only for the wordings in THANKSGIVING_IN_PRAYER: "pray" somewhere near the word proves nothing. Said twice,
    // one of the two may be the holiday, so both are left alone.
    [THANKSGIVING_IN_PRAYER, '(?:(de) )?zi(ua|lei) recunoștinței', (m, de, end) => (de ? 'de mulțumire' : `aducer${end === 'ua' ? 'ea' : 'ii'} de mulțumiri`),
        /\bthanksgiving (?:day|dinner|holiday|meal|weekend)\b|\bthanksgiving\b[^]*\bthanksgiving\b/i],
    [/\bassignments?\b/i, 'misiun(e|ea|ii|i|ile|ilor)', (m, end) => `repartiți${{ e: 'e', ea: 'a', ii: 'ei', i: 'i', ile: 'ile', ilor: 'ilor' }[end]}`, /\bmissions?\b/i],
    // "Lucrarea" is feminine: only where nothing around the word has to agree with it.
    [/\bministry\b/i, '(în|din) minister(?:ul)?(?: de teren)?(?=\\s*(?:[.,;:!?]|$)|\\s+(?:și|sau|când|dacă|pentru|cu)(?!\\p{L}))', (m, where) => `${where} lucrarea de predicare`],
    [/\bfield ministry\b/i, 'ministerului de teren', () => 'lucrării de predicare'],
    // Both words are feminine with the same endings.
    [/\bsalvation\b/i, 'mântuir(e|ea|ii|i|ile|ilor)', (m, end) => `salv${{ e: 'are', ea: 'area', ii: 'ării', i: 'ări', ile: 'ările', ilor: 'ărilor' }[end]}`, /\bredemption\b/i],
    [/\blife and ministry (?:meeting|workbook)\b/i, 'viața și (?:predicarea|slujirea|slujba|lucrarea)', () => 'Viața creștină și predicarea'],
]);

/**
 * Use the terms of Jehovah's Witnesses' Romanian publications in a translation into Romanian.
 *
 * Until v253 this replaced letters inside words ("diavolul" → "diavolulul", "cercetăm" → "cerulcetăm")
 * and enforced forms the publications do not use (Hristos, Satana).
 *
 * @param {string} translated - Translation output
 * @param {string} sourceText - Original source: a term is only touched when its word in that language was said
 * @param {string} targetLang - Target language code (only changes 'ro')
 * @param {string} sourceLang - Source language code: French has its own rules
 * @returns {string} Corrected translation
 */
function verifyReligiousTerms(translated, sourceText, targetLang, sourceLang = 'en') {
    if (targetLang !== 'ro') return translated;
    return replaceTerms(sourceLang === 'fr' ? FRENCH_TERMS : ROMANIAN_TERMS, translated, sourceText);
}

/**
 * Preserve numbers from source text to avoid numeric drift in translation.
 *
 * Google Translate sometimes alters or drops numbers. Romanian uses '.' as a
 * thousands separator ("68.128" = 68,128 in English); we must not replace
 * Google's correctly-converted English comma-format back to the dot-format.
 *
 * @param {string} sourceText - Original Romanian source with authoritative numbers
 * @param {string} translatedText - Translation output that may have drifted numbers
 * @returns {string} Translation with numbers restored from source
 */
function preserveSourceNumbers(sourceText, translatedText) {
    sourceText = stripSttMarkup(sourceText); // "spk:0" is not a number the speaker said
    const numberRegex = /\d+(?:\.\d{3})+|\d+(?:[.,]\d+)?/g;
    const sourceNumbers = sourceText.match(numberRegex) || [];
    if (sourceNumbers.length === 0) return translatedText;

    const isRomanianThousands = (n) => /^(\d+\.)+\d{3}$/.test(n);

    let result = translatedText;
    const translatedNumbers = translatedText.match(numberRegex) || [];

    if (translatedNumbers.length === sourceNumbers.length) {
        // Positional restore: rewrite the i-th number in the translation to the
        // i-th source number. Using a replace-callback walks matches in order so
        // repeated values (e.g. "3 ... 3") map to the correct position — a plain
        // string .replace() would always hit the first occurrence and corrupt it.
        let i = 0;
        result = result.replace(numberRegex, (match) => {
            const srcNum = sourceNumbers[i++];
            if (!srcNum || isRomanianThousands(srcNum)) return match;
            return srcNum;
        });
        return result;
    }

    // Track how many occurrences of each digit-string we've already placed, so two
    // source numbers with identical digits map to distinct occurrences rather than
    // both clobbering the first one. (Spliced-in srcNum keeps the same digit-string,
    // so skipping already-consumed occurrences advances to the next one.)
    const consumedByDigits = new Map();
    sourceNumbers.forEach((srcNum) => {
        if (isRomanianThousands(srcNum)) return;
        const digits = srcNum.replace(/[.,]/g, '');
        const splitPattern = new RegExp(`(\\d+[\\s.,]+){0,2}\\d+`, 'g');
        const matches = [...result.matchAll(splitPattern)];
        let skip = consumedByDigits.get(digits) || 0;
        for (const m of matches) {
            const candidate = m[0];
            const candidateDigits = candidate.replace(/[\s.,]/g, '');
            if (candidateDigits === digits) {
                if (skip > 0) { skip--; continue; } // occurrence already used by an earlier source number
                // Splice at the matched position rather than replacing the first
                // occurrence of the candidate substring, which may appear earlier.
                result = result.slice(0, m.index) + srcNum + result.slice(m.index + candidate.length);
                consumedByDigits.set(digits, (consumedByDigits.get(digits) || 0) + 1);
                break;
            }
        }
    });

    return result;
}

/**
 * Preserve date components if month drops out in translation.
 *
 * Google sometimes drops the Romanian month name when translating a full date
 * ("15 martie 2024" → "15 2024"). Restores the month from source when missing.
 *
 * @param {string} sourceText - Original Romanian source with complete dates
 * @param {string} translatedText - Translation output that may be missing the month
 * @returns {string} Translation with dates restored
 */
function preserveDates(sourceText, translatedText) {
    const monthNames = [
        'ianuarie','februarie','martie','aprilie','mai','iunie','iulie','august','septembrie','octombrie','noiembrie','decembrie',
        'january','february','march','april','may','june','july','august','september','october','november','december'
    ];
    const monthRegex = new RegExp(`\\b(${monthNames.join('|')})\\b`, 'i');
    const dateRegex = /(\d{1,2})\s+([A-Za-zăâîșțéó]+)\s+(\d{4})/gi;

    let result = translatedText;
    let m;
    while ((m = dateRegex.exec(sourceText)) !== null) {
        const [, day, month, year] = m;
        const hasMonthInTranslation = monthRegex.test(result);
        const hasDay = result.includes(day);
        const hasYear = result.includes(year);

        if (hasDay && hasYear && !hasMonthInTranslation) {
            const dayYearPattern = new RegExp(`${day}[\\s.,]*${year}`);
            if (dayYearPattern.test(result)) {
                result = result.replace(dayYearPattern, `${day} ${month} ${year}`);
            } else {
                result = result.replace(year, `${month} ${year}`);
            }
        }
    }
    return result;
}

// Normalize: strip leading/trailing punctuation, lowercase. \p{L}\p{N} (unicode property
// escapes) keep Romanian diacritics (ă, â, î, ș, ț) as word characters.
function normalizeAlignmentWord(w) {
    return w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

// Returns parallel arrays: `norm` for matching, `orig` for slicing the output. Pure-punctuation
// tokens (em-dash "—", "...") normalize to empty and are excluded from BOTH, so an index into
// `norm` always slices `orig` at the right position.
function tokenizeForAlignment(text) {
    const norm = [];
    const orig = [];
    for (const token of text.split(/\s+/)) {
        const n = normalizeAlignmentWord(token);
        if (n.length > 0) {
            norm.push(n);
            orig.push(token);
        }
    }
    return { norm, orig };
}

// Word equivalence for alignment: exact match, or one word being a prefix of the other (min 5
// chars) so Google's "friend"→"friends" / "preach"→"preaching" rewording counts as the same word.
function alignmentWordScore(a, b) {
    if (a === b) return 2;
    const minLen = Math.min(a.length, b.length);
    if (minLen >= 5 && (a.startsWith(b) || b.startsWith(a))) return 1;
    return -1;
}

/**
 * Needleman-Wunsch alignment of the whole committed translation against a PREFIX of the new full
 * translation (free end in full). Replaces the v160 greedy window-3 scan, which could drift
 * forward over runs of common words ("the", "of", "to") and swallow genuinely new content
 * (2026-11-15 row 288: ~40 source words never shown) and which fell over on scattered rewording
 * (row 287: previous segment shown twice). The global score penalises overshoot, so the split
 * lands where the committed text really ends.
 * Returns { matches, split } — split is the index in fullNorm where the new content begins.
 */
// Function words match unrelated English sentences by chance; they must not carry a match decision.
const ALIGN_STOPWORDS = new Set(['the','of','to','and','a','an','is','are','was','were','in','on','at','by','for','with','as','be','that','this','it','i','we','you','he','she','they','not','but','or','if','so','do','does','did','have','has','had','from','my','our','your','his','her','their','will','can','what','who','which','there']);

function alignCommittedToFull(committedNorm, fullNorm) {
    const n = committedNorm.length;
    const m = fullNorm.length;
    if (n * m > 4e6) return { matches: 0, contentMatches: 0, split: 0, emitFrom: 0 }; // pathological size: treat as unrelated
    const GAP = -1;
    const w = m + 1;
    const score = new Int32Array((n + 1) * w);
    const hits = new Uint16Array((n + 1) * w);        // counts stay far below 65k (guard above)
    const contentHits = new Uint16Array((n + 1) * w);
    const dir = new Uint8Array((n + 1) * w);          // 0 = diagonal, 1 = up (committed word skipped), 2 = left (full word inserted)
    for (let j = 1; j <= m; j++) dir[j] = 2;
    for (let i = 1; i <= n; i++) dir[i * w] = 1;
    for (let j = 1; j <= m; j++) score[j] = j * GAP;
    for (let i = 1; i <= n; i++) {
        score[i * w] = i * GAP;
        for (let j = 1; j <= m; j++) {
            const sub = alignmentWordScore(committedNorm[i - 1], fullNorm[j - 1]);
            const diag = score[(i - 1) * w + j - 1] + sub;
            const up = score[(i - 1) * w + j] + GAP;
            const left = score[i * w + j - 1] + GAP;
            const idx = i * w + j;
            if (diag >= up && diag >= left) {
                score[idx] = diag;
                hits[idx] = hits[(i - 1) * w + j - 1] + (sub > 0 ? 1 : 0);
                contentHits[idx] = contentHits[(i - 1) * w + j - 1] + (sub > 0 && !ALIGN_STOPWORDS.has(committedNorm[i - 1]) ? 1 : 0);
            } else if (up >= left) {
                score[idx] = up;
                hits[idx] = hits[(i - 1) * w + j];
                contentHits[idx] = contentHits[(i - 1) * w + j];
                dir[idx] = 1;
            } else {
                score[idx] = left;
                hits[idx] = hits[i * w + j - 1];
                contentHits[idx] = contentHits[i * w + j - 1];
                dir[idx] = 2;
            }
        }
    }
    let bestJ = 0;
    let bestScore = -Infinity;
    for (let j = 0; j <= m; j++) {
        const sc = score[n * w + j];
        if (sc > bestScore) { bestScore = sc; bestJ = j; }
    }
    return {
        matches: hits[n * w + bestJ],
        contentMatches: contentHits[n * w + bestJ],
        // `split` is where the committed text ends; decisions ("nothing new", over-run checks) use
        // it. `emitFrom` may be earlier (see below) and is used only to slice the emitted tail.
        split: bestJ,
        emitFrom: pullSplitBeforeReorderedInsert(dir, w, n, bestJ, committedNorm, fullNorm),
    };
}

/**
 * Google often moves NEW words in front of the last few words it had already returned: "...then
 * you will realize" became "...when your sister or brother who is inactive will realize that we
 * want..." (2026-11-19 row 216). The alignment then matches "will realize" by skipping the
 * inserted words, so the split lands after them and they are never shown. When the tail of the
 * aligned region is a run of 3+ inserted full-text words (2+ of them content words) followed by
 * at most 4 matched words, move the split back to the start of that run: re-showing up to 4 words
 * is far better than silently dropping a clause. Bounds: at most MAX_TRAILING words of any kind
 * may follow the run (so a heavily reworded tail cannot pull the split far back), and the start
 * extends back over up to 2 unmatched words just before the run (never shown either; a longer
 * unmatched stretch is reworded text that was shown).
 */
function pullSplitBeforeReorderedInsert(dir, w, n, split, committedNorm, fullNorm) {
    // Trace back the alignment path; record for each full index j (0-based) whether it was
    // inserted (left move) or consumed by a committed word (diagonal).
    const inserted = new Uint8Array(split);
    const consumed = new Uint8Array(split);
    let i = n;
    let j = split;
    while (i > 0 || j > 0) {
        const d = dir[i * w + j];
        if (i > 0 && j > 0 && d === 0) {
            if (alignmentWordScore(committedNorm[i - 1], fullNorm[j - 1]) > 0) consumed[j - 1] = 1;
            i--; j--;
        } else if (i > 0 && (j === 0 || d === 1)) {
            i--;
        } else {
            inserted[j - 1] = 1;
            j--;
        }
    }
    const MAX_REPEAT = 4;      // matched (already shown) words we accept re-showing
    const MAX_TRAILING = 7;    // words of any kind between the run and the split
    let matchedAfter = 0;
    let k = split - 1;
    while (k >= 0 && matchedAfter <= MAX_REPEAT && split - 1 - k <= MAX_TRAILING) {
        if (inserted[k]) {
            let start = k;
            while (start > 0 && inserted[start - 1]) start--;
            const run = fullNorm.slice(start, k + 1);
            const content = run.filter(wd => !ALIGN_STOPWORDS.has(wd)).length;
            if (matchedAfter >= 1 && run.length >= 3 && content >= 2 && start > 0) {
                // An unmatched word just before the run was never shown either, but a long
                // unmatched stretch is reworded text that WAS shown: extend by at most 2.
                for (let ext = 0; ext < 2 && start > 0 && !consumed[start - 1]; ext++) start--;
                return start;
            }
            k = start - 1;
            continue;
        }
        if (consumed[k]) matchedAfter++;
        k--;
    }
    return split;
}

/**
 * Extract the unemitted portion of a full translation by aligning it with the previous one.
 *
 * Returns:
 *   - the new tail (string) when the new translation continues the committed one,
 *   - '' when it does but adds nothing (e.g. the final result repeats the last interim) — the
 *     caller must NOT emit anything (v233 re-emitted the whole text here, 2026-11-15 row 239),
 *   - null when the two are unrelated (fresh utterance / heavy divergence) — caller falls back.
 *
 * Romanian diacritics (ă, â, î, ș, ț) are preserved as word characters via Unicode property
 * escapes (\p{L}\p{N} with /u flag).
 *
 * @param {string} translatedFull - Translation of the full STT transcript
 * @param {string} committedTranslation - Full translation from the previous call
 * @returns {string|null}
 */
function extractByWordLCP(translatedFull, committedTranslation) {
    const trimmedFull = translatedFull.trim();
    const trimmedCommitted = committedTranslation.trim();
    if (!trimmedCommitted) return trimmedFull;
    if (!trimmedFull) return null;

    const committedNorm = tokenizeForAlignment(trimmedCommitted).norm;
    const { norm: fullNorm, orig: fullOrigWords } = tokenizeForAlignment(trimmedFull);

    if (committedNorm.length === 0) return trimmedFull;
    if (fullNorm.length === 0) return null;

    const { matches, contentMatches, split, emitFrom } = alignCommittedToFull(committedNorm, fullNorm);
    // Short committed text matches unrelated sentences by chance on function words alone, so it
    // needs a stricter bar than a long one; and content (non-function) words must carry the match.
    // Google sometimes returns a SHORTER translation of a longer transcript (a trailing clause
    // trimmed). If nearly all of it is the start of what was already shown, there is nothing new.
    // It must also cover most of the committed text: a fresh short line ("Thank you, brothers")
    // can match as a subsequence of a long previous utterance and must not be swallowed.
    if (fullNorm.length <= committedNorm.length && split === fullNorm.length &&
        fullNorm.length / committedNorm.length >= 0.6 && matches / fullNorm.length >= 0.9) return '';
    const minRatio = committedNorm.length < 15 ? 0.75 : 0.55;
    if (matches / committedNorm.length < minRatio) return null;
    const contentWords = committedNorm.filter(wd => !ALIGN_STOPWORDS.has(wd)).length;
    if (contentWords > 0 && contentMatches / contentWords < 0.4) return null;

    return fullOrigWords.slice(emitFrom).join(' ').trim();
}

/**
 * Fallback for when extractByWordLCP rejects the match (<75%). The common cause is Google
 * rewording the end of a SHORT already-shown segment ("reinforcements next to us" → "a booster
 * with us": 5/8 words match), after which the caller re-emits the whole translation and the
 * audience sees everything twice. Here the scan's split point is trusted only when (a) at least
 * 40% of the committed words aligned, and (b) the split does not run past where the source word
 * counts say the new content starts (a scan that did would be eating new content via chance
 * matches). Returns null when either check fails, or when the source shows the segment is
 * essentially all new (a fresh utterance) — the caller then emits in full, as before.
 */
function extractByAlignmentFallback(translatedFull, committedTranslation, sourceFull, sourceNew) {
    const full = (translatedFull || '').trim();
    const committed = (committedTranslation || '').trim();
    if (!full || !committed) return null;

    const wordCount = (s) => (s || '').trim().split(/\s+/).filter(Boolean).length;
    const srcFull = wordCount(sourceFull);
    const srcCommitted = srcFull - wordCount(sourceNew);
    if (srcFull === 0 || srcCommitted < 2) return null;

    const committedNorm = tokenizeForAlignment(committed).norm;
    const { norm: fullNorm, orig: fullOrigWords } = tokenizeForAlignment(full);
    if (committedNorm.length === 0 || fullNorm.length === 0) return null;

    const { matches, contentMatches, split, emitFrom } = alignCommittedToFull(committedNorm, fullNorm);
    if (split <= 0 || matches / committedNorm.length < 0.4) return null;
    const contentWords = committedNorm.filter(wd => !ALIGN_STOPWORDS.has(wd)).length;
    // A committed text of only function words ("and so") aligns to anything by chance.
    if (contentWords === 0 || contentMatches / contentWords < 0.3) return null;

    const expectedSplit = Math.round(fullNorm.length * srcCommitted / srcFull);
    const tolerance = Math.max(3, Math.round(fullNorm.length * 0.15));
    if (split > expectedSplit + tolerance) return null;

    const tail = fullOrigWords.slice(emitFrom).join(' ').trim();
    return tail || null;
}

// Unicode-aware whole-word regex: "<" and ">" in the pattern mark word start/end.
function roWordRegex(pattern, flags) {
    // "<" marks a word start only where it is not part of a lookbehind "(?<!" / "(?<=".
    return new RegExp(pattern.replace(/(?<!\(\?)</g, '(?<![\\p{L}\\p{N}])').replace(/(?<!\(\?<[!=][^)]*)>/g, '(?![\\p{L}\\p{N}])'), flags + 'u');
}

// [pattern, flags, replacement] — see normalizeSourceForMT. Order matters only where noted.
const RO_STT_REPAIRS_2026_11_19 = [
    ['<(țăruș|țărușul) de (copt|porc)>', 'gi', '$1 de cort'],                 // "baking stake", "pig's stake"
    ['<(înfipt|înfige|înfigem|înfigă) (sărutul|perușul)>', 'gi', '$1 țărușul'], // "with a kiss", "the parrot"
    ['<departe a lui (Iehova|Dumnezeu)>', 'gi', 'de partea lui $1'],          // "stay away from Jehovah" (inverted)
    ['<se potrivească dușmanilor>', 'gi', 'se împotrivească dușmanilor'],     // "suit his enemies" (inverted)
    ['<(în|din) saună (\\d+) cu (\\d+)>', 'gi', '$1 Psalmul $2 cu $3'],             // "in the sauna 37" (citation form only)
    ['<condenția>', 'gi', 'campania'],                                        // "support the continence"
    ['<aluat în mână>', 'gi', 'a luat în mână'],                              // "dough in his hand"
    ['<a futut>', 'gi', 'a putut'],                                           // vulgar mishearing of "could"
    ['<cartea judecător>', 'gi', 'cartea Judecători'],                        // "the book judge"
    ['<cartea plângerii>', 'gi', 'cartea Plângerile'],                        // "the book of complaint"
    ['<este actor puternic>', 'gi', 'este atotputernic'],                     // "a powerful actor"
    ['<(bătrân|bătrânul|bătrâni) de complicații>', 'gi', '$1 de congregație'], // "old man of complications"
    ['<Biblie incognitate>', 'gi', 'biblic al congregației'],                 // "Bible study incognitate"
    ['<în dreapta atenția>', 'gi', 'îndreaptă atenția'],                      // "on the right attention"
    ['<întoarcă la YouTube>', 'gi', 'întoarcă la Iehova'],                    // "return to YouTube"
    // "s-au" heard as "sau" ("or"): "sau pregătit pentru noi" → "or prepared for us". Limited to
    // participles that need the reflexive and were seen in production.
    // Not after another participle: "au adunat sau pregătit" shares one auxiliary (real "or").
    ['(?<!\\p{L}(?:at|it|ut|ât|să) )<sau (pregătit|confruntat|întâmplat|îndepărtat|botezat|bucurat|adunat|întors)>', 'gi', 's-au $1'],
    // Only the coordinated form: a lone "o soră negativă" can mean "pessimistic".
    ['<un frate sau o soră negativă>', 'gi', 'un frate sau o soră inactivă'],    // "a negative brother or sister"
    // Iael (Jael) is heard as the two pronouns "ea el" ("she he"); STT never produces the
    // punctuation that would make the adjacent pair real speech.
    // Lowercase only: STT capitalises after a guessed sentence break ("cu ea El a plecat").
    ['<lui ia el>', 'g', 'lui Iael'],
    ['<ea el>', 'g', 'Iael'],
    ['<barac(u)?>', 'g', 'Barac'],                                            // lowercase → "hut"; "baracă" untouched
    ['<arma(?:geton|tedon|gedon)(ul|ului)?>', 'gi', 'Armaghedon$1'],          // "Armageddon" variants
];
// 2026-11-22 Sunday meeting (public talk on prophecy; Watchtower study on translation work).
// Each misheard form is not a Romanian word, or not valid in that position.
const RO_STT_REPAIRS_2026_11_22 = [
    ['<înțefania>', 'gi', 'în Țefania'],                                      // book name dropped in English
    ['<(?:ehova|efova|epova)>', 'gi', 'Iehova'],                              // "epova" → "God" (name dropped)
    ['<(scripturile|scripturilor) braice>', 'gi', '$1 ebraice'],              // "the Braic Scriptures"
    ['<(traducerea|traducerii) luminoi>', 'gi', '$1 lumii noi'],              // "the illuminated translation"
    ['<așezări fără riduri>', 'gi', 'așezări fără ziduri'],                   // Ezekiel 38:11 "wrinkle-free"
    ['<(?:yode|iude) ul>', 'gi', 'iudeul'],                                   // Zechariah 8:23 "the yode"
    ['<ziua unirii lui Iehova>', 'gi', 'ziua mâniei lui Iehova'],             // Zephaniah 2:3 "day of union"
    ['<agrafele (\\d+)>', 'gi', 'paragrafele $1'],                            // "time clips 10 and 11"
    ['<tonul Babel>', 'gi', 'Turnul Babel'],                                  // "the Babel tone"
];
// 2026-11-22 second (manual, row-by-row) pass: mishearings the automatic review missed.
const RO_STT_REPAIRS_2026_11_22_B = [
    // "sora X te rugăm" (calling on a sister) heard as "fără X te rugăm" → "without <Name> please".
    // Capitalised name only, case-sensitive; never words a prayer could use ("fără Tine te rugăm").
    ['<fără (?!(?:Tine|Tău|El|Ea|Dumnezeu|Iehova|Isus|Iisus|Isuse|Hristos|Doamne|Domnul|Tată|Tatăl|Părinte)>)(\\p{Lu}\\p{Ll}+) te rugăm>', 'g', 'sora $1 te rugăm'],
    ['<clanul fidel>', 'gi', 'sclavul fidel'],                                 // "faithful and discreet clan"
    ['<(sclav(?:ul|ului)?) (?:filtel|fider|fidelile)>', 'gi', '$1 fidel'],    // "sclav filtel", "fider slave"
    ['<pe cei urși care>', 'gi', 'pe cei unși care'],                         // "the bears who is the anointed class"
    ['<pe cei 11 Dumnezeu>', 'gi', 'pe cei unși de Dumnezeu'],                // "represents the 11 God"
    ['<primim un sat>', 'gi', 'primim un sfat'],                              // "when we receive a village"
    ['<ne o fuscăm>', 'gi', 'ne ofuscăm'],                                    // "o fuscăm" is not Romanian
    ['<lucrarea depozitare>', 'gi', 'lucrarea de predicare'],                 // "the work of storage"
    ['<(Dumnezeul(?:ui)?) lui Iancu>', 'gi', '$1 lui Iacov'],                 // Isaiah 2:3 "the God of Iancu"
    ['<Tudor Body>', 'gi', 'Turnul Babel'],                                   // "the effects at Tudor Body"
    ['<fototerama>', 'gi', 'Foto-Drama'],                                     // "creation phototheraphy"
    ['<armageddon(ul|ului)?>', 'gi', 'Armaghedon$1'],                         // English spelling, lowercase output
    ['<(aplicați(?:a|ei)) jelui>', 'gi', '$1 JW Library'],                    // "the jelui application"
    ['<penticostali din (\\d+)>', 'gi', 'Penticosta din $1'],               // "the Pentecostals of 33"
];
// 2026-11-26 Thursday meeting (Lamentations reading; Bible study on Gideon, Judges 6-8).
// Each misheard form is not a Romanian word, or not valid in that position.
const RO_STT_REPAIRS_2026_11_26 = [
    ['<înfrângerile (\\d+) cu (\\d+)>', 'gi', 'Plângerile $1 cu $2'],         // "defeats 3:24" (citation form only)
    ['<fiertat>', 'gi', 'fi iertat'],                                         // not a word; "consumed by their iniquity" (inverted)
    ['<ajută Huawei>', 'gi', 'ajută Iehova'],                                 // Iehova heard as a phone brand; also fires on "telefonul ajută Huawei" (accepted, negligible in a meeting)
    ['<pe hoba>', 'gi', 'pe Iehova'],                                         // "serve the hoba"
    ['<să pervers>', 'gi', 'să persevereze'],                                 // "să pervers" is ungrammatical; "to pervert"
    ['<(rămână|rămâne|rămânem|rămâi|rămânea) lui alb>', 'gi', '$1 loial'],    // "to remain white"
    ['<(de|din|spre|la) Clara curată>', 'g', '$1 închinarea curată'],         // "strayed from pure Clara"
    ['<exemplul ghidon>', 'gi', 'exemplul lui Ghedeon'],                      // "the example good handlebar"
    ['<lui ghidon>', 'gi', 'lui Ghedeon'],                                    // "lui" + bare noun is ungrammatical, so only the name fits
    // Ghedeon (Gideon) heard a dozen ways in one Bible study; none of these is a Romanian word.
    // "ghidon" (handlebar) is a real word, so it is only repaired in the anchored rule above;
    // "Gedeon" is a real surname, so it is left alone.
    ['<(?:gdeon|ghedon|chedeon|dedeon|dedon|edeon|edion|eghion|ghibion)>', 'gi', 'Ghedeon'],
];
// 2026-12-03 Thursday meeting (Ezekiel overview; JW Library update announcement).
// Each misheard form is not a Romanian word, or not valid in that position.
const RO_STT_REPAIRS_2026_12_03 = [
    ['<(domnul|domnului) (suveran) eu Hora>', 'gi', '$1 $2 Iehova'],                 // "sovereign lord I Hora"
    // Lower- and capitalised forms are separate rules so a sentence-initial capital survives.
    ['<cardul ceresc>', 'g', 'carul ceresc'],                                     // "the heavenly card"
    ['<Cardul ceresc>', 'g', 'Carul ceresc'],
    ['<nucar ceresc>', 'g', 'car ceresc'],                                        // "celestial nucar"
    ['<Nucar ceresc>', 'g', 'Car ceresc'],
    ['<bernacol(ul|ului)?>', 'g', 'tabernacol$1'],                                // "barnacle"
    ['<Bernacol(ul|ului)?>', 'g', 'Tabernacol$1'],
    // "JW live stream(ing)" is a plausible real phrase, so that one is left alone.
    ['<(aplicați(?:a|ei|i|ile|ilor)) (?:jb librărie|JW Life Care|JW live(?! stream))>', 'gi', '$1 JW Library'], // "JW Life Care app"
];
// 2026-12-17 Thursday meeting (Ezekiel 6; neutrality talk; 1 Samuel 3 Bible study; announcements).
// Each misheard form is not a Romanian word, or not valid in that position.
const RO_STT_REPAIRS_2026_12_17 = [
    ['<tavernator(ul|ului)?>', 'g', 'tabernacol$1'],                               // "Jehovah's tavern"
    ['<Tavernator(ul|ului)?>', 'g', 'Tabernacol$1'],
    ['<tavernacol(ul|ului)?>', 'g', 'tabernacol$1'],
    ['<Tavernacol(ul|ului)?>', 'g', 'Tabernacol$1'],
    ['<(tabernacol(?:ul|ului)?) din siloz>', 'gi', '$1 din Șilo'],               // "the tabernacle in the silo" (after the rules above)
    // Grammatical but absurd ("worships him only on Mondays"); accepted, like "ajută Huawei".
    ['<(i se închină) doar luni>(?! (?:și|sau|până|marți|miercuri|joi|vineri|sâmbăt|duminic|diminea|seara))', 'gi', '$1 doar lui'],
    ['<(întâi|întâia) asta miel>', 'gi', '$1 Samuel'],                            // "first this lamb chapter 3"
    ['<Piața de ([cC]reștin)>', 'g', 'Viața de $1'],                              // "the Christian Square" (meeting part)
    ['<piața de creștin>', 'g', 'viața de creștin'],
    ['<șatrag>', 'gi', 'Șadrac'],                                                 // "Shatrag"
    ['<a beat nego>', 'gi', 'Abed-Nego'],                                         // "Beat Nego"
    ['<nebucne[țt]ar(ul|ului)?>', 'gi', 'Nebucadnețar$1'],                           // "the wicked king"
    ['<nerutalitat(e|ea|ii)>', 'gi', 'neutralitat$1'],                            // "nerutality"
    ['<ohni>', 'gi', 'Hofni'],                                                    // 1 Samuel 2 (Eli's son)
    ['<incova>', 'g', 'Iehova'],                                                 // name dropped in English
    // A vizier is also an official (Joseph, Esther), so not when the utterance is about a court.
    ['(?<!(?:faraon|Iosif|Egipt|Ester|Haman|Mardoheu|Daniel|rege|împărat).*)<(la) vizier>(?!.*(?:faraon|Iosif|Egipt|Ester|Haman|Mardoheu|Daniel|rege|împărat))', 'gi', '$1 avizier'],                                          // "on the visor" (notice board)
    ['<(lucrarea|lucrării|lucrare|activitatea|activității) de piedicare>', 'gi', '$1 de predicare'], // "the work of prevention"
    ['<nestemat[ăe] de spirituale>', 'gi', 'nestemate spirituale'],               // "incredibly spiritual"
    ['<(ceremonii(?:le|lor)?) naționalizate>', 'gi', '$1 naționaliste'],          // "nationalized ceremonies"
    ['<serviciu sac>', 'gi', 'serviciu sacru'],                                   // Matthew 4:10 "do a favor"
    ['<cal de salutări>', 'g', 'calde salutări'],                                 // "horse of Christian greetings"
    ['<Cal de salutări>', 'g', 'Calde salutări'],
    // "6 cu 8" heard as "șase cu optim" → "six with an optimist"; "cu optim" is not valid Romanian.
    ['<(unu|una|doi|două|trei|patru|cinci|șase|sase|șapte|sapte|opt|nouă|zece|unsprezece|doisprezece|douăsprezece|\\d+) cu optim>', 'gi', '$1 cu opt'],
    // Elly, Ellie and Samuelina are also real people's names, so only the unmistakable forms.
    ['<(preot|preotul|preotului) (?:elly|ellie|ely)>', 'gi', '$1 Eli'],
    ['(?<!(?:sora|surorii) )<samuelina>', 'g', 'Samuel'],                         // "prin intermediul samuelina"
    ['<lui efta>', 'g', 'lui Iefta'],                                            // "fiica lui efta" (Jephthah)
    // "Hopa" is normally "Iehova" misheard. Only before a place in the material is it the
    // exclamation; dropped, because "Hopa"/"Oops" in the English is always turned into Jehovah.
    ['<Hopa (am ajuns la (?:lecția|paragraful|capitolul|pagina|versetul|întrebarea|cântarea))>', 'g', '$1'],
];
// 2026-12-20 Sunday meeting (talk on God's way of thinking; Watchtower study on modern miracles).
// Only forms that are not Romanian, or not valid in that position; garbled comments are left alone.
const RO_STT_REPAIRS_2026_12_20 = [
    // "sora Lili" (calling on a sister) was shown as "oral sex Lili". Listed names
    // only: STT capitalises ordinary words too, and the phrase itself can be genuine. Add names as they appear.
    ['<[sS]ex oral (Lili|Alina|Maria|Mioara|Betty|Angelica|Elena|Rodica|Nica|Adina|Adelina|Sorina|Ioana|Mădălina)>', 'g', 'sora $1'],
    // Iehova
    ['<Iva nu te consideră>', 'g', 'Iehova nu te consideră'],
    ['<(miracole(?:le)?) pe care le face Eva>', 'g', '$1 pe care le face Iehova'],  // "miracles that Eve performs"
    ['<prin puterea lui YouTube>', 'gi', 'prin puterea lui Iehova'],
    ['<pe cova>', 'g', 'pe Iehova'],                                             // "they love the cova"
    ['<lui hovas>', 'g', 'lui Iehova'],
    ['<(poporul(?:ui)?) Ova>', 'gi', '$1 lui Iehova'],
    ['<eu E o va voi>', 'g', 'eu Iehova voi'],                                  // Isaiah 60:22
    ['<lucrăm în unitate cu epoca>', 'gi', 'lucrăm în unitate cu Iehova'],
    ['<colului Iehova>', 'g', 'cu al lui Iehova'],
    // "nu" heard as "noi", which reverses the meaning. Anchored to the words heard: "noi" is also "new"
    // ("legile noi favorizează…") and follows prepositions ("la noi").
    ['<(adică) noi favorizează pe>', 'gi', '$1 nu favorizează pe'],                              // "we favor people based on race"
    ['<(corinteni) noi împiedică pe>', 'gi', '$1 nu îi împiedică pe'],
    // JW terms and Bible names
    ['<(spiritul(?:ui)?) stâng>', 'gi', '$1 sfânt'],                            // "the left spirit"
    ['<târg de tortură>', 'gi', 'stâlp de tortură'],                            // "a torture fair"
    ['<stâlpile tortură>', 'gi', 'stâlpul de tortură'],
    ['<i ați stâlp curgător tură>', 'gi', 'ia ți stâlpul de tortură'],
    ['<devine și boli ale lui (Isus|Iisus)>', 'gi', 'devin discipoli ai lui $1'],  // "diseases of Jesus"
    ['<(vestitor(?:i|ii)?) a irigatului>', 'gi', '$1 ai Regatului'],            // "Heralds of the Irrigated Land"
    ['<nisipoli>', 'gi', 'discipoli'],                                          // "true sands of Christ"
    ['<Cola lui Dumnezeu>', 'g', 'colaboratorii lui Dumnezeu'],
    ['<colaborator ai lui>', 'gi', 'colaboratori ai lui'],
    ['<rege pe Dafin>', 'g', 'rege pe David'],
    ['<Turnul de veche>', 'gi', 'Turnul de veghe'],
    ['<slaufidel>', 'gi', 'sclavul fidel'],
    ['<în Battle>', 'g', 'în Betel'],
    ['<Profetul mic a prezis>', 'gi', 'Profetul Mica a prezis'],                // "the little prophet"
    ['<(?:gamail|gamariel)>', 'gi', 'Gamaliel'],
    ['<(?:ertul|terțul) Iani>', 'gi', 'Tertulian'],
    ['<un(?:ul|ui) (?:corindeni|corinteni)>', 'gi', '1 Corinteni'],
    ['<(creștini(?:i|lor)?) din secolul al VIII>(?![ -]lea)', 'gi', '$1 din secolul întâi'],
    ['<Isaia 55 cu 89>', 'gi', 'Isaia 55 cu 8 și 9'],                           // the chapter has 13 verses
    ['<2 cu 20%(?= să mănânce)', 'g', '2 cu 24'],                               // Ecclesiastes 2:24
    // Other words
    ['<în pofida piersicilor>', 'gi', 'în pofida persecuției'],                 // "despite peaches"
    ['<împofida>', 'gi', 'în pofida'],
    ['<confruntat cu o poziție strânge>', 'gi', 'confruntat cu opoziție strânge'],
    ['<avut mereu o poziție din partea>', 'gi', 'avut mereu opoziție din partea'],
    ['<poziția din partea autorităților>', 'gi', 'opoziția din partea autorităților'],
    ['<să vănuiți>', 'gi', 'să vă înnoiți'],                                    // Ephesians 4:23
    ['<(împărț(?:eau|ea)) bonurile>', 'gi', '$1 bunurile'],                     // "shared the vouchers"
    ['<pe cei Slavi>', 'g', 'pe cei slabi'],                                    // 1 Thessalonians 5:14
    ['<acest miei>', 'gi', 'acest miracol'],
    ['<formă a lucrării de editare>', 'gi', 'formă a lucrării de predicare'],
    ['<uniți în nud doar>', 'gi', 'uniți nu doar'],                             // "united in the nude only"
    ['<maronie cu ceea>', 'gi', 'în armonie cu ceea'],                          // "live brown with"
    ['<apăsimativ>', 'gi', 'aproximativ'],
    ['<erau aproximativ cinci minute slujitorii>', 'gi', 'erau aproximativ cinci mii de slujitori'],
    ['<același sentimente>', 'gi', 'aceleași sentimente'],
];
// 2026-12-20 automatic review: forms the v243 pass left. Each is not Romanian, or not valid in that position.
const RO_STT_REPAIRS_2026_12_20_B = [
    // 2 Timothy 3:2-4 and 1 John 5:19, read in the Watchtower study ("like luminaries", "Cruze us lovers of good",
    // "the whole world we are taking away the power of the evil one").
    ['<ca luminatori fără stăpânire>', 'gi', 'calomniatori fără stăpânire'],
    ['<[cC]ruze ne iubitori>', 'g', 'cruzi neiubitori'],
    ['<năeloiali>', 'gi', 'neloiali'],
    ['<refractat la orice>', 'gi', 'refractari la orice'],
    ['<(lume|lumea) sacem puterea>', 'gi', '$1 zace în puterea'],
    ['<celule față de pământ>', 'gi', 'cerurile față de pământ'],               // Isaiah 55:9, "as high as cells"
    // Iehova heard as "o va": "o va" before a participle or "l a" is not Romanian.
    ['<lui o va crescut>', 'g', 'lui Iehova a crescut'],                        // "his people will grow"
    ['<pe care o va l a creat>', 'g', 'pe care Iehova l a creat'],              // "that you have created"
    // Meaning reversed or absurd
    ['<să (îl|l) limităm pe (Isus|Iisus)>', 'gi', 'să $1 imităm pe $2'],        // "to limit Jesus"
    ['<sau pe executați de>', 'gi', 'sau persecutați de'],                      // "executed by family members"
    ['<emotivul pentru care>', 'gi', 'motivul pentru care'],                    // "the emotional reason"
    ['<cherarul>', 'gi', 'chenarul'],                                           // "the cherar" (the box)
    ['<(îi|îl|ne) redifică>', 'gi', '$1 identifică'],                        // "it rebuilds Jehovah's servants"
    ['<zicetuial(?:ă|a)>', 'gi', 'zeciuială'],                                  // "tithe", dropped by MT
    ['<față de cei din comunicație>', 'gi', 'față de cei din congregație'],     // "those in communication"
    ['<pe clipul fiecăruia>', 'gi', 'pe chipul fiecăruia'],
    // STT writes "nu-i așa" ("isn't it so?") as "nu i așa"; MT then reads a negation: "Nu i așa că omul…" →
    // "It's not that man…" (meaning reversed), "nu i așa însă" → "but not so". With the hyphen it is "isn't it true that"
    // / "right?". Replayed through translate-check on the 10 rows of this meeting: 3 fixed, none worse.
    ['<(nu) i așa>', 'gi', '$1-i așa'],
];
// 2026-12-24 Thursday meeting (Ezekiel 7-8; talk on Jehovah's day; field-service demonstrations).
// Each misheard form is not a Romanian word, or not valid in that position.
const RO_STT_REPAIRS_2026_12_24 = [
    // "secolul I" (first century) lowercased by STT: "secolul i n au ținut" was read as "in" and the
    // negation was lost ("first-century Christians kept Christmas"). Not before a clitic verb
    // ("secolul i a adus" = "the century brought him").
    ['<(secolul|secolului) i>(?![-‐’\'])(?! (?:a|au|am|ai|ar|ați|va|vor|vom|veți|voi|s|se|l|le|o|e|i)>)', 'g', '$1 I'],
    ['<în duș (?:și )?în adevăr>', 'gi', 'în duh și în adevăr'],             // "worship in the shower"
    ['<sclavi del și prevăzători>', 'gi', 'sclavul fidel și prevăzător'],     // "the slaves of del and the overseers"
    ['<(cuvântul|cuvântului) lui epoca>', 'gi', '$1 lui Iehova'],              // "the word of the era"
    // Anchored on the words heard: "lucrare de creditare" is a real banking phrase.
    ['<(vizavi de|față de) (lucrarea|lucrare) de creditare>', 'gi', '$1 $2 de predicare'], // "the lending work"
    // "soarele" is masculine singular, so "soarele noastre" is never valid: "our sun".
    ['<soarele noastre>', 'g', 'surorile noastre'],
    ['<Soarele noastre>', 'g', 'Surorile noastre'],
    // Ezechiel heard as other words before a chapter, or as non-words.
    ['<Ezer (capitolul \\d+)>', 'g', 'Ezechiel $1'],                           // "Ezer chapter 7"
    ['<vechile (capitolul \\d+)>', 'gi', 'Ezechiel $1'],                       // "the Old Testament, chapter 7"
    ['<lazeckel>', 'gi', 'la Ezechiel'],
    ['<evețel>', 'gi', 'Ezechiel'],
    ['<l(\\d+) cu (\\d+)>', 'g', '$1 cu $2'],                                   // "l7 with 4" (citation not N:M)
    // Can be real ("din ochi cu 2 camere"), but not in a meeting; accepted, like "ajută Huawei".
    ['<din ochi cu (\\d+)>', 'gi', 'din 8 cu $1'],                             // "opt" heard as "ochi": "from the eyes of 16"
    ['<(site(?:-?ul)?) de pe Word>', 'g', '$1 jw.org'],                          // "this site on Word"
    ['<în pace cu Rahova>', 'gi', 'în pace cu Iehova'],
];
// Daniel 1-6 and Ecclesiastes 4, found by playing the audio of the study article for 21-27 December 2026
// through the recogniser. Phrase hints for the same names were tried and changed nothing.
const RO_STT_REPAIRS_2026_12_27 = [
    ['<(?:să )?(?:eclesestul|neclesiastul)>', 'gi', 'Eclesiastul'],
    ['<nebuca(?:tele sale|tele sar|dnisaj)>', 'gi', 'Nebucadnețar'],            // "reign of his fools"
    ['<și a drac meșac>', 'gi', 'Șadrac Meșac'],
    ['<atrag mesaj și apet me go>', 'gi', 'Șadrac Meșac și Abed-Nego'],         // "drawing a message"
    ['<(meșac și) (?:aveți|avet|apet) (?:negro|neco|nego|mega|me go)>', 'gi', '$1 Abed-Nego'],
    ['<de (?:mers|mezi) și pești>', 'gi', 'de mezi și perși'],                  // "conquered by walking and fishing"
    ['<(?:preotul|preoții) (?:maricheni|magicieni)>', 'gi', 'preoții magicieni'],
    ['<partea întinării (curate|adevărate)>', 'gi', 'partea închinării $1'],    // "the side of clean defilement"
    ['<departe de închinări[i]? (curate|adevărate)>', 'gi', 'de partea închinării $1'], // Gemini live text; reversed the meaning
    ['<groapa cu leu>', 'gi', 'groapa cu lei'],
    ['<al lui alității>', 'gi', 'al loialității'],
    ['<tineri respirați>', 'gi', 'tineri exilați'],
];
// 2026-12-27 automatic review (Sunday meeting).
const RO_STT_REPAIRS_2026_12_27_B = [
    ['<([Tt])urnu (de [Vv]eghe)>', 'g', '$1urnul $2'],                             // left untranslated as a place name
    ['<graful (\\d{1,2})>', 'gi', 'paragraful $1'],                             // "chart 2" (cut-off "paragraful")
];
// 2027-01-01 review of official recordings. The first two reversed the meaning.
const RO_STT_REPAIRS_2027_01_01 = [
    // "n-o" written without its hyphen: the lone "n" is ignored and the negation lost ("you will" for "you won't").
    // Only before a future or "să", where "n o" can be nothing else.
    ['(?<!(?:litera|literele) )<([nN]) o (voi|vei|va|vom|veți|vor|să)>', 'g', '$1u o $2'],
    // "nu mai" needs a verb after it, so before a name it is "numai" (only).
    ['<([nN])u mai (Iehova|Dumnezeu)>', 'g', '$1umai $2'],                       // "Jehovah can no longer" for "only Jehovah can"
    // Galaad. "Calad" is not a word. "Gala" is, and a name too (Școala Gala Galaction), so that one needs a word
    // for the school's students, graduates, teachers or class before it, and nothing after it that describes a gala.
    ['<(școlii) calad>', 'gi', '$1 Galaad'],                                    // "Calad High School"
    ['<((?:cursanți(?:i|lor)|absolvenți(?:i|lor)|profesorii|profesorilor|clasa|clase|clasei) (?:(?:a|ai|ale) )?școlii) gala>(?! (?:de|din|a|s|se|este|va|anual\\p{L}*|premiilor|Galaction)>)',
        'gi', '$1 Galaad'],                                                     // "the Gala School"
];
// 2027-01-02 review of official recordings.
const RO_STT_REPAIRS_2027_01_02 = [
    // Betel, like "în Battle" above. Not before a capital ("la Battle Creek"), nor for the English town.
    ['<([lL]a) Battle>(?! (?:\\p{Lu}|(?:în|din) Anglia))', 'g', '$1 Betel'],      // "I have been at battle for five years"
    // A capital in mid-sentence, which Google read as a new sentence: "Indeed" for "in the truth".
    ['<(crescu(?:t|tă|ți|te)) În adevăr>', 'g', '$1 în adevăr'],
    // "opoziție" heard as two words, like "confruntat cu o poziție" above. Not before an adjective ("o poziție dificilă").
    ['<(întâmpin(?:|ă|a|at|ăm|ați|i|au)) o poziție>(?! (?:\\p{L}*ă|mare|tare)>)', 'gi', '$1 opoziție'], // "baptized a challenge"
];
const RO_STT_REPAIRS_COMPILED = [...RO_STT_REPAIRS_2026_11_19, ...RO_STT_REPAIRS_2026_11_22,
    ...RO_STT_REPAIRS_2026_11_22_B, ...RO_STT_REPAIRS_2026_11_26, ...RO_STT_REPAIRS_2026_12_03,
    ...RO_STT_REPAIRS_2026_12_17, ...RO_STT_REPAIRS_2026_12_20, ...RO_STT_REPAIRS_2026_12_20_B, ...RO_STT_REPAIRS_2026_12_24,
    ...RO_STT_REPAIRS_2026_12_27, ...RO_STT_REPAIRS_2026_12_27_B, ...RO_STT_REPAIRS_2027_01_01,
    ...RO_STT_REPAIRS_2027_01_02].map(([p, f, r]) => [roWordRegex(p, f), r]);

/**
 * Pre-translation fixes to the Romanian STT text, for the MT call only (post-processing gates
 * still see the original). ro-RO STT output carries no punctuation, so Google must guess where
 * "nu" belongs; these repair the two cases where it predictably guesses wrong.
 */
// The recogniser sometimes emits speaker/language markup ("spk:0", "lang:English") as words
// (2026-12-27: 7 rows). Never genuine speech; both the Romanian and the English are cleaned.
const STT_MARKUP_RE = /(^|\s)(?:spk:\d+|lang:(?:English|Romanian|Română|Engleză))(?=\s|[.,;:!?]|$)/gi;
function stripSttMarkup(text) {
    if (!/(?:spk|lang):/i.test(text)) return text;
    return text.replace(STT_MARKUP_RE, '$1').replace(/\s{2,}/g, ' ').trim();
}
// Romanian sentence starters seen glued to the previous word by the recogniser
// ("templuChiar", "adevăruluiȘi"); only these are split, so brand names stay whole.
const RO_GLUED_STARTER_RE = /(\p{Ll}{3,})(Chiar|[ȘŞ]i|Să|Dar|Iar|Deci|Însă|Apoi|Atunci|A[șş]a|Pentru|Cum|Ce)(?![\p{L}\p{N}])/gu;
// The previous word must start lowercase, which keeps YouTube/LinkedIn whole (and leaves
// "JehovahAnd" unsplit); wikiHow is the one known brand that would still match.
const EN_GLUED_STARTER_RE = /\b(?!wikiHow\b)([a-z]{3,})(And|But|Even|So|The|Then|This|That|We|He|She|They|What|How|Why|Therefore|Also)\b/g;

function normalizeSourceForMT(text) {
    let s = text;
    // Markup only: if nothing else is left, keep the text (an empty MT call would fail) and let
    // cleanEnglishOutput empty the English, which the server then skips.
    const unmarked = stripSttMarkup(s);
    if (unmarked) s = unmarked;
    // Sentences glued without a space: "ușor.Să", "facem?Stabilim", "templuChiar".
    // Two lowercase letters before the dot keep "î.Hr." / "d.Hr." whole; Org/Com keeps "jw.Org".
    s = s.replace(/(\p{Ll}{2})([.?!])(?!(?:Org|ORG|Com|Net)(?!\p{L}))(\p{Lu})/gu, '$1$2 $3').replace(RO_GLUED_STARTER_RE, '$1 $2');
    // STT capitalises a verb right after "nu" when it guesses a sentence break, and Google then
    // splits the negation off: "nu Este meritul meu" → "no. It is my merit" (meaning inverted).
    // Lowercasing re-attaches it. Replayed on history: 2 rows fixed, the only other already read
    // as a negation, so nothing changes there. Deliberately limited to copula/modal verbs seen in
    // production — "Nu. Am fost ocupat" ("No. I was busy") is a genuine break that "am" would invert.
    s = s.replace(/\bnu (Este|Sunt|Era|Putem|Pot)\b/g, (m, verb) => 'nu ' + verb.toLowerCase());
    // "nu să" is not a Romanian negation (the subjunctive negates as "să nu"), so a bare "nu"
    // before "să" is the interjection "no": "dar nu să ne concentrăm" = "but no, let's focus",
    // which Google rendered "let's not focus". Guards: the stutter "să nu să dăm" (a real
    // negation) and the contrastive "nu să judec, ci să salvez" ("not to judge but to save").
    s = s.replace(/(\S+\s+)?\bnu (să|sa)(?=\s|$)/g, (m, prev, sa, offset, str) => {
        if (prev && /^(?:să|sa)\s+$/i.test(prev)) return m;
        const following = str.slice(offset + m.length).trim().split(/\s+/).slice(0, 8).join(' ');
        if (/(?:^|\s)ci(?=\s|$)/i.test(following)) return m;
        return (prev || '') + 'nu, ' + sa;
    });
    // STT mishearings of JW vocabulary seen in the 2026-11-15 meeting. Each was translated
    // faithfully by MT into nonsense ("spirit of the moon", "how detoxifying it is", "Quran with
    // Abram"), so repairing the Romanian before the MT call is the only place to fix them.
    // Every rule is anchored on neighbouring words so ordinary uses are left alone.
    s = s.replace(/\b(spiritul|spirit|duhul) lunii\b/gi, (m, w) => w + ' lumii');     // "spirit of the world"
    s = s.replace(/\badult e spiritual\b/gi, 'adulter spiritual');
    s = s.replace(/\bdetoxic\b/gi, 'de toxic');
    s = s.replace(/\btub de veghe\b/gi, 'turn de veghe');
    s = s.replace(/\bpervelagiu\b/gi, 'privilegiu');
    s = s.replace(/\bconcreția\b/gi, 'congregația');
    s = s.replace(/\bfătă ce vrei\b/gi, 'fă ce vrei');
    s = s.replace(/\b2:00 aspecte\b/gi, 'două aspecte');
    s = s.replace(/\bcoran cu\b/g, 'contemporan cu');
    s = s.replace(/\b(cucerit|cucerește|cucerit-a) (pastile|pastila|pastilia)\b/gi, '$1 Bastilia'); // the school joke
    s = s.replace(/^Isus ținuta de\b/, 'Discursul ținut de');                                   // "Talk given by"
    // 2026-11-19 meeting (Jael / Judges 4, inactive ones). Each misheard form is not valid
    // Romanian in that position, and each produced nonsense or an inverted meaning in English.
    // JS \b is ASCII-only (it treats ț, î, ă as non-word characters), so these use Unicode-aware
    // boundaries; with \b, "țăruș…" and "în…" never matched and "baracă" became "Baracă".
    for (const [re, replacement] of RO_STT_REPAIRS_COMPILED) s = s.replace(re, replacement);
    // STT filler vocalisations ("Ăă", "Äă") survive as stray tokens and come out as noise.
    s = s.replace(/(^|\s)[ĂÄ]ă(?=\s|$)/g, '$1').replace(/\s{2,}/g, ' ').replace(/^\s+/, '');
    return s;
}

/**
 * Final tidy of the English output. The glossary and Google leave artefacts that read badly on a
 * live caption: a space before punctuation ("work , you", "Jehovah 's"), zero-width characters, and
 * Romanian negative concord carried into English ("didn't know nothing"). Source-aware only for
 * the double negative (Romanian requires it; English forbids it).
 */
function cleanEnglishOutput(text, sourceIsRomanian = true) {
    if (!text) return text;
    const zeroWidthFree = text.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '');
    let s = stripSttMarkup(zeroWidthFree);
    // Markup was all there was (apart from punctuation): show nothing rather than a lone ".".
    if (s !== zeroWidthFree && !/[\p{L}\p{N}]/u.test(s)) return '';
    s = s.replace(/\s+([,.;:!?])/g, '$1');
    s = s.replace(/([a-z]{2})([.?!])(?!(?:Org|ORG|Com|Net)\b)([A-Z])(?=[a-z])/g, '$1$2 $3').replace(EN_GLUED_STARTER_RE, '$1 $2');
    s = s.replace(/(\w) (['’](?:s|re|ve|ll|d)|n['’]t)\b/g, '$1$2');
    s = s.replace(/\s{2,}/g, ' ');
    if (sourceIsRomanian) {
        // "nu știu nimic" → "I don't know nothing": a negation followed within 2 words by
        // nothing/nobody/no one takes "anything/anybody/anyone" in English. Not across a clause
        // ("never knew that nothing could…"), and not "not nothing" (a real idiom).
        const blockers = new Set(['that', 'why', 'what', 'if', 'because', 'whether', 'how', 'when', 'who', 'which', 'where', 'since', 'unless', 'until',
            'and', 'but', 'so', 'then', 'while', 'as', 'or', 'nor', 'though', 'after', 'before']);
        const swap = { nothing: 'anything', nobody: 'anybody', 'no one': 'anyone' };
        s = s.replace(/(\b(?:not|never|cannot)\b|n['’]t)((?:\s+\w+){0,2}?)(\s+)(nothing|nobody|no one)\b(?!\s+(?:can|could|will|would|is|was|are|were|has|have|had|should|may|might|must|does|did)\b)/gi, (m, neg, gap, sp, target) => {
            const gapWords = gap.trim().split(/\s+/).filter(Boolean);
            if (gapWords.length === 0 && /^not$/i.test(neg)) return m;
            if (gapWords.some(g => blockers.has(g.toLowerCase()))) return m;
            return neg + gap + sp + swap[target.toLowerCase()];
        });
        // "simplu ca bună ziua" = "plain as day", which MT renders literally.
        s = s.replace(/\bsimple as (?:hello|good day|good morning)\b/gi, 'plain as day');
        // Romanian money notation: "17.095,74 RON" / "17095,74 RON" → "17,095.74 RON" (2026-12-17).
        // Done here, after preserveSourceNumbers, which puts the source's own notation back.
        s = s.replace(/(?<![\d.,])(\d{1,3}(?:\.\d{3})+|\d+),(\d{2})(?= (?:RON|lei|euros?)\b)/gi, (m, whole, dec) =>
            `${whole.replace(/\./g, '').replace(/\B(?=(\d{3})+$)/g, ',')}.${dec}`);
    }
    return s;
}

module.exports = {
    normalizeSourceForMT,
    cleanEnglishOutput,
    applyTermMappings,
    verifyReligiousTerms,
    repairEnglish,
    preserveSourceNumbers,
    preserveDates,
    extractByWordLCP,
    extractByAlignmentFallback,
};
