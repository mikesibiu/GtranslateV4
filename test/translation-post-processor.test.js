'use strict';

/**
 * Unit tests for translation-post-processor.js
 *
 * Covers: extractByWordLCP, applyTermMappings, verifyReligiousTerms,
 *         preserveSourceNumbers, preserveDates
 *
 * Each test is named after the real production bug or regression it protects.
 */

const { expect } = require('chai');
const {
    extractByWordLCP,
    applyTermMappings,
    verifyReligiousTerms,
    repairEnglish,
    preserveSourceNumbers,
    preserveDates,
} = require('../translation-post-processor');

// ─────────────────────────────────────────────────────────────────────────────
// extractByWordLCP
// ─────────────────────────────────────────────────────────────────────────────
describe('extractByWordLCP', () => {

    describe('base cases', () => {
        it('returns full text when committedTranslation is empty', () => {
            expect(extractByWordLCP('Hello world today', '')).to.equal('Hello world today');
        });

        it('returns null when translatedFull is empty', () => {
            expect(extractByWordLCP('', 'Hello')).to.be.null;
        });

        it('returns "" (nothing new) when translatedFull adds nothing to committed', () => {
            // v234: was null, which made the caller re-emit the whole translation (2026-11-15 row 239)
            expect(extractByWordLCP('Hello world', 'Hello world')).to.equal('');
        });

        it('returns "" when the new translation is a shorter prefix of what was shown (Google trimmed a clause)', () => {
            expect(extractByWordLCP('we thank you for this day and for all', 'we thank you for this day and for all good things')).to.equal('');
        });

        it('does not swallow a fresh short line that happens to match inside a long previous utterance', () => {
            expect(extractByWordLCP('Hello', 'Hello world')).to.be.null;
            const committed = 'thank the brothers for the talk and you for coming today to the Kingdom Hall with your families';
            expect(extractByWordLCP('Thank you, brothers', committed)).to.be.null;
        });

        it('returns null when a shorter translation is unrelated', () => {
            expect(extractByWordLCP('Goodbye friends', 'Hello world today')).to.be.null;
        });
    });

    describe('happy path extraction', () => {
        it('extracts tail when prefix matches 100%', () => {
            const result = extractByWordLCP(
                'Hello world today is a great day',
                'Hello world today'
            );
            expect(result).to.equal('is a great day');
        });

        it('preserves original casing and punctuation in tail', () => {
            const result = extractByWordLCP(
                'Hello world. Today is great!',
                'Hello world.'
            );
            expect(result).to.equal('Today is great!');
        });

        it('handles leading/trailing whitespace in inputs', () => {
            const result = extractByWordLCP(
                '  Hello world today  ',
                '  Hello  '
            );
            expect(result).to.equal('world today');
        });
    });

    describe('75% threshold boundary', () => {
        it('returns tail when match ratio is exactly 75% (3 of 4 words)', () => {
            // committed = 4 words: "one two three four"
            // full = "one two three DIFFERENT plus more words"
            // Greedy scan: "one","two","three" match. "four" not found in window [3..5]
            // → skipped. lastMatchedInFull=2, tail starts at full[3] = "DIFFERENT plus more words".
            const result = extractByWordLCP(
                'one two three DIFFERENT plus more words',
                'one two three four'
            );
            expect(result).to.equal('DIFFERENT plus more words');
        });

        it('returns null when match ratio is below 75% (2 of 4 words = 50%)', () => {
            // "one","two" match. "three","four" not found in window → 2/4 = 50% < 75% → null.
            const result = extractByWordLCP(
                'one two completely different sentence here',
                'one two three four'
            );
            expect(result).to.be.null;
        });

        it('returns null when first word does not match (0%)', () => {
            const result = extractByWordLCP('Totally different text here', 'Hello world');
            expect(result).to.be.null;
        });

        it('greedy scan: synonym swap at position 0 absorbed, rest match', () => {
            // "would" not in window → skipped. "be" found at full[1], rest match → 7/8 = 87.5%.
            const committed = 'would be nice to have that feature implemented';
            const full      = 'will be nice to have that feature implemented now';
            const result = extractByWordLCP(full, committed);
            expect(result).to.equal('now');
        });

        it('greedy scan: single synonym swap does not re-emit already-shown content', () => {
            // "would" not found → skipped. "be" matched at full[2] (after "will"). 7/8 = 87.5%.
            const committed = 'It would be nice to have that feature';
            const full      = 'It will be nice to have that feature plus more context';
            const result = extractByWordLCP(full, committed);
            expect(result).to.equal('plus more context');
        });

        it('greedy scan: article insertion in full absorbed by window', () => {
            // full inserts "the" before "maintenance" — window finds "maintenance" 1 ahead.
            const committed = 'maintenance instructors serve as an important point';
            const full      = 'the maintenance instructors serve as an important point of this';
            const result = extractByWordLCP(full, committed);
            expect(result).to.equal('of this');
        });

        it('greedy scan: standalone punctuation tokens in full do not cause index misalignment', () => {
            // Bug: fullOrigWords included "—" but fullNorm filtered it → indices diverge.
            // Fix: both arrays built together, pure-punctuation tokens excluded from both.
            const committed = 'Hello world today';
            const full      = 'Hello — world today more';
            const result = extractByWordLCP(full, committed);
            expect(result).to.equal('more');
        });

        it('three consecutive substitutions in a long text still align (global alignment)', () => {
            // v234: the greedy window-3 scan could give null on scattered rewording and the caller
            // re-sent everything. The alignment sees one reworded run inside an otherwise identical text.
            const committed = 'the brothers gathered at the hall one two three four five six seven eight nine ten eleven twelve';
            const full      = 'the brothers gathered at the hall one two ALPHA BETA GAMMA six seven eight nine ten eleven twelve extra';
            expect(extractByWordLCP(full, committed)).to.equal('extra');
        });

        it('function-word matches alone do not carry a long committed text (content words must match)', () => {
            // 12 of 16 committed words align (0.75 ≥ 0.55) but they are all the/of/is/in/and/it/on;
            // none of house/king/city/hill/stone does, so this is a fresh utterance.
            const committed = 'the house of the king is in the city and it is on the hill of stone';
            const full      = 'the day of the lord is in the land and it is on the way of truth and more';
            expect(extractByWordLCP(full, committed)).to.be.null;
        });

        it('short committed text needs a strict match, so a reworded or unrelated short text is rejected', () => {
            const committed = 'one two three four five six seven eight';
            const full      = 'one two ALPHA BETA GAMMA six seven eight extra';
            expect(extractByWordLCP(full, committed)).to.be.null;
            expect(extractByWordLCP('this is the end of the day and it is what it is', 'it was the start of a day and we are in the place')).to.be.null;
        });

        it('unrelated text (fresh utterance) is rejected', () => {
            const committed = 'prayer Jehovah our Father we come before you and at this hour';
            const full      = 'That is why we kindly ask you to help us be careful';
            expect(extractByWordLCP(full, committed)).to.be.null;
        });

        it('does not drift over runs of common words and swallow new content (2026-11-15 row 288)', () => {
            const committed = 'who suffers is driven out of the house and refugees and Satan tries through this toxic gas to make us take sides and then we can hate the aggressor and stand on the side of';
            const full      = 'who suffers is driven out of the house and refugees and Satan tries through this toxic gas to make us take sides and then we can hate the aggressor and stand on the side of the other but the reality in this war of who is fighting is that in 2020 the faithful slave identified the king of the North';
            const tail = extractByWordLCP(full, committed);
            expect(tail.startsWith('the other but the reality')).to.equal(true);
            expect(tail).to.include('2020');
        });

        it('rewording scattered through a long committed text does not re-send it (2026-11-15 row 287)', () => {
            const committed = 'with Ukraine and who is with Russia in reality who do we must be with as if Stop thinking at first view is any war is an aggressor and the one who suffers who is driven out of the house and';
            const full      = 'with Ukraine and who is with Russia in reality who must we be with? Just think about it at first view, every war is an aggressor and the one who suffers. Who is driven out of their homes and refugees are the same but Satan tries through this toxic gas';
            const tail = extractByWordLCP(full, committed);
            expect(tail).to.be.a('string');
            expect(tail.startsWith('refugees are the same')).to.equal(true);
        });

        it('new words Google moved in front of already-shown words are not dropped (2026-11-19 row 216)', () => {
            const committed = "and we apply it as if without saying any more words you have to And that's it then you will realize";
            const full      = "and we apply that without saying a word you have to And that's when your sister or brother who is inactive will realize that We want them to come back and encourage them to be bold";
            const tail = extractByWordLCP(full, committed);
            expect(tail).to.include('your sister or brother who is inactive');
            expect(tail).to.include('We want them to come back');
            expect(tail.split(/\s+/).length).to.be.below(26); // re-shows at most a few words, never the whole line
        });

        describe('reordered-insert pull-back bounds (v235 QA)', () => {
            const W = (p, a, b) => Array.from({ length: b - a + 1 }, (_, i) => p + (a + i));
            it('keeps "nothing new" when a shorter final has an inserted run near its end', () => {
                const committed = W('word', 1, 40).join(' ');
                const full = [...W('word', 1, 33), 'zebra', 'yak', 'xylophone', 'word34', 'word35'].join(' ');
                expect(extractByWordLCP(full, committed)).to.equal('');
            });
            it('does not pull back when more than 7 words follow the inserted run', () => {
                const committed = [...W('cw', 1, 20), 'rwa', 'rwb', 'rwc', 'rwd', 'rwe', 'rwf', 'rwg', 'rwh'].join(' ');
                const full = [...W('cw', 1, 20), 'zebra', 'yak', 'xylophone', 'rwa', 'qa', 'qb', 'qc', 'qd', 'qe', 'qf', 'rwh', 'newa', 'newb'].join(' ');
                expect(extractByWordLCP(full, committed)).to.equal('newa newb');
            });
            it('pulls back to an inserted run followed by a short matched tail', () => {
                const committed = [...W('cw', 1, 20), 'will', 'realize'].join(' ');
                const full = [...W('cw', 1, 20), 'zebra', 'yak', 'xylophone', 'will', 'realize', 'newa', 'newb'].join(' ');
                expect(extractByWordLCP(full, committed)).to.equal('zebra yak xylophone will realize newa newb');
            });
            it('includes an unmatched word just before the run', () => {
                const tail = extractByWordLCP('we saw the brothers when your sister brother inactive will realize that we want them back',
                    'we saw the brothers then you will realize');
                expect(tail).to.equal('when your sister brother inactive will realize that we want them back');
            });
            it('a 1–2 word insertion is not treated as reordered new content', () => {
                expect(extractByWordLCP('so he fled to the old big tent quickly and rested', 'so he fled to the tent quickly'))
                    .to.equal('and rested');
            });
        });

        it('a plain continuation still splits exactly where the committed text ends', () => {
            expect(extractByWordLCP('so he fled to the tent of Heber the Kenite and rested', 'so he fled to'))
                .to.equal('the tent of Heber the Kenite and rested');
        });

        it('greedy scan: multiple scattered diffs (production regression — triple repeat)', () => {
            // Mirrors the screenshot bug: "connection"→"contact" (synonym), "the" inserted,
            // "congregate"→"congregation" (word form) — 3 differences in 13 committed words.
            // Old substitution-budget approach: exhausted after 1st diff → 58% < 75% → null → repeat.
            // Greedy scan: skips "connection" and "congregate" (not found in window), matches
            // "between" and "and" through the window → 11/13 = 84.6% → tail extracted correctly.
            const committed = 'we can look at point of connection between congregate and edify their role';
            const full      = 'we can look at point of contact between the congregation and edify their role plus more content';
            const result = extractByWordLCP(full, committed);
            expect(result).to.equal('plus more content');
        });
    });

    describe('Romanian diacritics (regression: unicode property escapes)', () => {
        it('matches words with ă correctly', () => {
            const result = extractByWordLCP(
                'Frații noștri buni să fie binecuvântați',
                'Frații noștri buni'
            );
            expect(result).to.equal('să fie binecuvântați');
        });

        it('matches words with â, î, ș, ț without stripping them', () => {
            // If unicode property escapes are broken, diacritics get stripped
            // and "Frații" → "" (empty), breaking matching
            const result = extractByWordLCP(
                'Frații buni din congregație sunt acolo',
                'Frații buni din'
            );
            expect(result).to.equal('congregație sunt acolo');
        });

        it('strips punctuation but keeps diacritics for comparison', () => {
            // "Frații," (with comma) should still match "Frații" in committed
            const result = extractByWordLCP(
                'Frații, noștri sunt buni',
                'Frații noștri'
            );
            expect(result).to.equal('sunt buni');
        });
    });

    describe('case-insensitive comparison', () => {
        it('matches committed lowercase against full mixed-case', () => {
            const result = extractByWordLCP('Hello World Today', 'hello world');
            expect(result).to.equal('Today');
        });

        it('matches committed mixed-case against full lowercase', () => {
            const result = extractByWordLCP('hello world today', 'Hello World');
            expect(result).to.equal('today');
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// applyTermMappings
// ─────────────────────────────────────────────────────────────────────────────
describe('applyTermMappings', () => {

    describe('static mappings (no source needed)', () => {
        it('vestitori → publishers', () => {
            expect(applyTermMappings('The vestitori of Jehovah work hard')).to.equal(
                "The publishers of Jehovah work hard"
            );
        });

        it('Martorii lui Iehova → Jehovah\'s Witnesses', () => {
            expect(applyTermMappings('Martorii lui Iehova are present')).to.equal(
                "Jehovah's Witnesses are present"
            );
        });

        it('congress → convention (singular)', () => {
            expect(applyTermMappings('The annual congress was held')).to.equal(
                'The annual convention was held'
            );
        });

        it('congresses → conventions (plural)', () => {
            expect(applyTermMappings('Three congresses happened this year')).to.equal(
                'Three conventions happened this year'
            );
        });

        it('Bible reference: "Proverbs of 7,3" → "Proverbs 7:3"', () => {
            expect(applyTermMappings('As written in Proverbs of 7,3 we learn')).to.equal(
                'As written in Proverbs 7:3 we learn'
            );
        });

        it('Bible reference: "Matthew of 5.3" → "Matthew 5:3"', () => {
            expect(applyTermMappings('Read Matthew of 5.3 today')).to.equal(
                'Read Matthew 5:3 today'
            );
        });

        it('say me → tell me (grammar fix)', () => {
            expect(applyTermMappings('He wants to say me the truth')).to.equal(
                'He wants to tell me the truth'
            );
        });

        it('says us → tells us (grammar fix)', () => {
            expect(applyTermMappings('The elder says us to study more')).to.equal(
                'The elder tells us to study more'
            );
        });

        it('duplicate 2-word phrase collapsed', () => {
            expect(applyTermMappings("you can't you can't do that")).to.equal(
                "you can't do that"
            );
        });

        it('duplicate 3-word phrase collapsed', () => {
            expect(applyTermMappings('we need to we need to pray')).to.equal(
                'we need to pray'
            );
        });

        it('will Decision → will decide', () => {
            expect(applyTermMappings('We will Decision together')).to.equal(
                'We will decide together'
            );
        });

        it('can Decision → can decide', () => {
            expect(applyTermMappings('You can Decision now')).to.equal(
                'You can decide now'
            );
        });
    });

    describe('source-aware: congregație (with and without diacritics)', () => {
        it('church → congregation when source contains "congregație"', () => {
            expect(applyTermMappings('The church met on Sunday', 'în congregație'))
                .to.equal('The congregation met on Sunday');
        });

        it('church → congregation when source has "congregatie" (no diacritics, Deepgram drop)', () => {
            // Regression: Deepgram sometimes transcribes "congregație" as "congregatie"
            expect(applyTermMappings('Visit our church today', 'la congregatie'))
                .to.equal('Visit our congregation today');
        });

        it('churches → congregations (plural)', () => {
            expect(applyTermMappings('The churches are active', 'în congregație'))
                .to.equal('The congregations are active');
        });

        it('does NOT replace church when source has no congregație', () => {
            expect(applyTermMappings('We visited the church', 'ne-am bucurat mult'))
                .to.equal('We visited the church');
        });
    });

    describe('source-aware: congres beast garble', () => {
        it('beast → convention when source has "congres"', () => {
            expect(applyTermMappings('The beast was large', 'la congres special'))
                .to.equal('The convention was large');
        });

        it('beasts → conventions (plural)', () => {
            expect(applyTermMappings('Two beasts were there', 'la congrese speciale'))
                .to.equal('Two conventions were there');
        });
    });

    describe('source-aware: bunătate → kindness', () => {
        it('money → kindness when source has "bunătate"', () => {
            expect(applyTermMappings('Show money to others', 'bunătate față de toți'))
                .to.equal('Show kindness to others');
        });

        it('money → kindness when source has "bunatate" (diacritic dropped by STT)', () => {
            expect(applyTermMappings('We need money', 'bunatate si iubire'))
                .to.equal('We need kindness');
        });
    });

    describe('source-aware: cu siguranță → certainly', () => {
        it('safety → certainly when source has "cu siguranță"', () => {
            expect(applyTermMappings('This is for our safety', 'cu siguranță vom fi'))
                .to.equal('This is for our certainly');
        });

        it('Safety (capitalized) → Certainly when source has "cu siguranta" (no diacritics)', () => {
            expect(applyTermMappings('Safety is paramount', 'cu siguranta'))
                .to.equal('Certainly is paramount');
        });
    });

    describe('source-aware: conștiință → clean conscience', () => {
        it('cleanse conscience → clean conscience when source has "conștiință"', () => {
            expect(applyTermMappings('We must cleanse conscience always', 'conștiință curată'))
                .to.equal('We must clean conscience always');
        });

        it('works with diacritic-stripped "constiinta" in source', () => {
            expect(applyTermMappings('to cleanse conscience', 'constiinta curata'))
                .to.equal('to clean conscience');
        });
    });

    describe('source-aware: adunare → congregation', () => {
        it('gathering → congregation when source has "adunare"', () => {
            expect(applyTermMappings('The gathering will meet', 'adunare de circuit'))
                .to.equal('The congregation will meet');
        });

        it('gatherings → congregations (plural)', () => {
            expect(applyTermMappings('All gatherings are invited', 'adunare de circuit'))
                .to.equal('All congregations are invited');
        });
    });

    describe('STT mishearing: construction type → circuit assembly', () => {
        it('construction type convention → circuit assembly', () => {
            expect(applyTermMappings("it wasn't until the construction type convention and"))
                .to.equal("it wasn't until the circuit assembly and");
        });

        it('construction type assembly → circuit assembly', () => {
            expect(applyTermMappings('attended the construction type assembly last week'))
                .to.equal('attended the circuit assembly last week');
        });

        it('Construction Type Convention (capitalized) → circuit assembly', () => {
            expect(applyTermMappings('The Construction Type Convention was in Cluj'))
                .to.equal('The circuit assembly was in Cluj');
        });

        it('construction type congress (defensive fallback) → circuit assembly', () => {
            expect(applyTermMappings('the construction type congress next month'))
                .to.equal('the circuit assembly next month');
        });

        it('does not touch unrelated "construction" text', () => {
            expect(applyTermMappings('the construction of the Kingdom Hall'))
                .to.equal('the construction of the Kingdom Hall');
        });
    });

    describe('source-aware: romani → Romani', () => {
        it('Romans → Romani when source has "romani" (people/language)', () => {
            expect(applyTermMappings('The Romans are here', 'frații romani din'))
                .to.equal('The Romani are here');
        });

        it('does NOT replace Romans when source has "cartea Romani" (biblical book)', () => {
            expect(applyTermMappings('As Paul wrote in Romans 5:8', 'cartea Romani'))
                .to.equal('As Paul wrote in Romans 5:8');
        });
    });

    describe('source-aware: Hopa → Jehovah (STT prayer mishear)', () => {
        it('Hopa → Jehovah when source has capitalised "Hopa" (prayer mishear)', () => {
            expect(applyTermMappings('Hopa, be with us', 'Hopa să fi alături de noi'))
                .to.equal('Jehovah, be with us');
        });

        it('does NOT replace lowercase hopa (Romanian exclamation "whoops") — gate is intentionally case-sensitive', () => {
            expect(applyTermMappings('hopa, am căzut', 'hopa, am căzut'))
                .to.equal('hopa, am căzut');
        });
    });

    describe('source-aware: blestemator → blasphemer (1 Tim 1:13)', () => {
        it('curser → blasphemer when source has "blestemator"', () => {
            expect(applyTermMappings('he was a curser and persecutor', 'a fost blestemator persecutor'))
                .to.equal('he was a blasphemer and persecutor');
        });

        it('cursers → blasphemers (plural)', () => {
            expect(applyTermMappings('they were cursers', 'erau blestematori'))
                .to.equal('they were blasphemers');
        });

        it('does NOT replace curser when source has no blestemator', () => {
            expect(applyTermMappings('he was a curser', 'a fost un om rău'))
                .to.equal('he was a curser');
        });
    });

    describe('source-aware: versuri → verses (not lyrics)', () => {
        it('lyrics → verses when source has "versuri"', () => {
            expect(applyTermMappings('organization of lyrics', 'organizarea versurilor'))
                .to.equal('organization of verses');
        });

        it('lyrics → verses when source has "versurilor" (genitive form)', () => {
            expect(applyTermMappings('arrangement of lyrics', 'aranjamentul versurilor'))
                .to.equal('arrangement of verses');
        });

        it('does NOT replace lyrics when source has no versur', () => {
            expect(applyTermMappings('beautiful song lyrics', 'melodie frumoasă'))
                .to.equal('beautiful song lyrics');
        });
    });

    describe('source-aware: sigur → certainly (STT capitalisation fix)', () => {
        it("Sigur's → certainly when source has lowercase sigur", () => {
            expect(applyTermMappings("discuss Sigur's side", 'pe marginea lui sigur'))
                .to.equal('discuss certainly side');
        });

        it('Sigur → certainly when source has lowercase sigur', () => {
            expect(applyTermMappings('as Sigur said', 'cum sigur a spus'))
                .to.equal('as certainly said');
        });

        it('does NOT replace when source has only uppercase Sigur (proper name)', () => {
            expect(applyTermMappings('Sigur spoke today', 'Sigur a vorbit'))
                .to.equal('Sigur spoke today');
        });

        it("does NOT corrupt Sigur's to certainly's (possessive replaced before bare form)", () => {
            const result = applyTermMappings("I read Sigur's notes", 'am citit notele lui sigur');
            expect(result).to.not.include("certainly's");
            expect(result).to.equal("I read certainly notes");
        });
    });

    describe('source-aware: Popa → Jehovah (STT prayer mishear)', () => {
        it('Popa → Jehovah when source has capitalised "Popa"', () => {
            expect(applyTermMappings('his mouth will live on Popa', 'gurița sa va trăi de Popa'))
                .to.equal('his mouth will live on Jehovah');
        });

        it('keeps surname "Popa" after a title (sora Alina Popa)', () => {
            expect(applyTermMappings('sister Alina Popa said', 'sora Alina Popa a spus'))
                .to.equal('sister Alina Popa said');
        });

        it('replaces a capitalised-word-prefixed mishear ("Praise Popa")', () => {
            // Source "pe Popa" is a mishear (ordinary word before it); the English word before
            // "Popa" is capitalised, which must NOT be mistaken for a given name.
            expect(applyTermMappings('Praise Popa', 'lăudați pe Popa'))
                .to.equal('Praise Jehovah');
        });

        it('replaces only the mishear when a surname and a mishear co-occur', () => {
            expect(applyTermMappings('sister Alina Popa lives on Popa', 'sora Alina Popa trăiește de Popa'))
                .to.equal('sister Alina Popa lives on Jehovah');
        });

        // Production passes the emitted TAIL with the FULL source (server.js), so counts differ.
        it('tail-only: keeps surname when the tail holds just "Alina Popa"', () => {
            expect(applyTermMappings('Alina Popa said', 'sora Alina Popa a spus și gurița sa va trăi de Popa'))
                .to.equal('Alina Popa said');
        });

        it('tail-only: still replaces "Praise Popa" when the source also has a surname', () => {
            expect(applyTermMappings('Praise Popa', 'sora Alina Popa a spus lăudați pe Popa'))
                .to.equal('Praise Jehovah');
        });

        it('tail-only: replaces a mishear after lowercase word', () => {
            expect(applyTermMappings('will live on Popa', 'sora Alina Popa a spus de Popa'))
                .to.equal('will live on Jehovah');
        });

        it('handles adjacent "Popa Popa" without miscounting', () => {
            // 1st follows "de" (mishear → Jehovah); 2nd follows a capitalised word (surname slot → kept).
            expect(applyTermMappings('on Popa Popa', 'de Popa Popa'))
                .to.equal('on Jehovah Popa');
        });

        it('handles Popa at string start and possessive', () => {
            expect(applyTermMappings("Popa's name", 'numele lui Popa'))
                .to.equal("Jehovah's name");
            expect(applyTermMappings('Popa is great', 'Popa este mare'))
                .to.equal('Jehovah is great');
        });

        it('keeps surname after a hyphenated given name (Ana-Maria Popa)', () => {
            expect(applyTermMappings('sister Ana-Maria Popa said', 'sora Ana-Maria Popa a spus'))
                .to.equal('sister Ana-Maria Popa said');
        });

        it('keeps surname after an initial (M. Popa)', () => {
            expect(applyTermMappings('M. Popa said', 'M. Popa a spus'))
                .to.equal('M. Popa said');
        });

        it('a sentence break before Popa does not make it a surname', () => {
            expect(applyTermMappings('Alina. Popa', 'Alina. Popa'))
                .to.equal('Alina. Jehovah');
        });

        it('does NOT replace when source has only lowercase popa (Romanian for priest)', () => {
            expect(applyTermMappings('the priest said', 'popa a spus'))
                .to.equal('the priest said');
        });
    });

    describe('source-aware: franci → brothers (STT mishear of frați)', () => {
        it('"the francs" → "the brothers" when source has "francii"', () => {
            expect(applyTermMappings('I felt with the francs around the world', 'am simțit cu francii în întreaga lume'))
                .to.equal('I felt with the brothers around the world');
        });

        it('"francs" → "brothers" when source has "franci"', () => {
            expect(applyTermMappings('over 450 francs were detained', 'peste 450 de franci au fost reținuți'))
                .to.equal('over 450 brothers were detained');
        });

        it('does NOT replace when source has no franci trigger', () => {
            expect(applyTermMappings('the exchange rate for francs', 'cursul de schimb'))
                .to.equal('the exchange rate for francs');
        });

        it('does NOT fire when source has "Francisc" (proper name — not frați mishear)', () => {
            expect(applyTermMappings('the francs changed hands', 'Francisc a schimbat'))
                .to.equal('the francs changed hands');
        });
    });

    describe('grammar fix: be friendship / consider friendship', () => {
        it('"be friendship with" → "be friends with"', () => {
            expect(applyTermMappings('be friendship with Jehovah', 'fi prieteni cu Iehova'))
                .to.equal('be friends with Jehovah');
        });

        it('"our friendship with" passes through unchanged (valid English, no gate trigger)', () => {
            expect(applyTermMappings('our friendship with Jehovah grows', 'prietenia noastră cu Iehova'))
                .to.equal('our friendship with Jehovah grows');
        });

        it('"consider friendship" → "consider friends" when source has considerăm', () => {
            expect(applyTermMappings('people who we consider friendship', 'persoane pe care le considerăm prieteni'))
                .to.equal('people who we consider friends');
        });

        it('"consider friendship" NOT replaced when no consideră trigger in source', () => {
            expect(applyTermMappings('we must consider friendship as a priority', 'trebuie să avem prietenie'))
                .to.equal('we must consider friendship as a priority');
        });
    });

    describe('source-aware: Boga → Jehovah (STT mishear of Iehova)', () => {
        it('Boga → Jehovah when source has capitalised "Boga"', () => {
            expect(applyTermMappings('the fact that Boga knows', 'faptul că îl cunoaște pe Boga'))
                .to.equal('the fact that Jehovah knows');
        });

        it('does NOT fire when source has only lowercase boga', () => {
            expect(applyTermMappings('Boga spoke', 'boga a vorbit'))
                .to.equal('Boga spoke');
        });
    });

    describe('source-aware: pulberabilă → vulnerable (STT mishear of vulnerabilă)', () => {
        it('"pulverizable" → "vulnerable" when source has "pulberabilă"', () => {
            expect(applyTermMappings('a pulverizable religious minority', 'o minoritate religioasă pulberabilă'))
                .to.equal('a vulnerable religious minority');
        });

        it('"pulverizable" passes through unchanged without pulberabil trigger', () => {
            expect(applyTermMappings('a pulverizable material', 'un material rezistent'))
                .to.equal('a pulverizable material');
        });
    });

    describe('source-aware: iertova → Jehovah (STT mishear of Iehova)', () => {
        it('"Forgiveness" → "Jehovah" when source has "iertova"', () => {
            expect(applyTermMappings('Forgiveness, you alone are the Most High', 'iertova numai tu ești cel preaînalt'))
                .to.equal('Jehovah, you alone are the Most High');
        });

        it('"forgiveness" (lowercase) → "Jehovah" when source has "iertova"', () => {
            expect(applyTermMappings('whose name is forgiveness', 'al cărui Nume este iertova'))
                .to.equal('whose name is Jehovah');
        });

        it('does NOT replace when source has no iertova trigger', () => {
            expect(applyTermMappings('he showed forgiveness', 'el a arătat iertare'))
                .to.equal('he showed forgiveness');
        });
    });

    describe('source-aware: prieteni → friends (not friendship)', () => {
        it('"three friendship" → "three friends" when source has "prieteni"', () => {
            expect(applyTermMappings('three friendship came to him', 'Trei prieteni au venit la el'))
                .to.equal('three friends came to him');
        });

        it('"friendship" → "friends" when source has "prieteni"', () => {
            expect(applyTermMappings('his friendship helped him', 'prietenii lui l-au ajutat'))
                .to.equal('his friends helped him');
        });

        it('does NOT replace when source has no prieteni trigger', () => {
            expect(applyTermMappings('our friendship with Jehovah grows', 'prietenia noastră cu Iehova crește'))
                .to.equal('our friendship with Jehovah grows');
        });
    });

    describe('source-aware: dioxive → difficult (STT garble)', () => {
        it('"dioxyves" → "difficult" when source has "dioxive"', () => {
            expect(applyTermMappings('trials are dioxyves', 'încercări sunt dioxive'))
                .to.equal('trials are difficult');
        });

        it('does NOT replace when source has no dioxive trigger', () => {
            expect(applyTermMappings('trials are dioxyves', 'încercări sunt grele'))
                .to.equal('trials are dioxyves');
        });
    });

    describe('source-aware: Ramură → Branch Committee (STT mishear)', () => {
        it('"Psychiatric committee" → "Branch committee" when source has "Ramură"', () => {
            expect(applyTermMappings(
                'for the Psychiatric committee',
                'pentru Comitetul de Ramură'
            )).to.equal('for the Branch committee');
        });

        it('"psychiatry" → "Branch" when source has "ramură" (lowercase)', () => {
            expect(applyTermMappings(
                'the psychiatry committee',
                'comitetul de ramură'
            )).to.equal('the Branch committee');
        });

        it('does NOT replace when source has no ramur trigger', () => {
            expect(applyTermMappings(
                'the psychiatric ward',
                'secția de psihiatrie'
            )).to.equal('the psychiatric ward');
        });
    });

    describe('source-aware: prevăzător → discreet (Matthew 24:45)', () => {
        it('"cautious slave" → "discreet slave" when source has "prevăzător"', () => {
            expect(applyTermMappings(
                'the faithfully and cautious slave',
                'sclavul fidel și prevăzător'
            )).to.equal('the faithful and discreet slave');
        });

        it('"cautiously" → "discreet" when source has "prevăzător"', () => {
            expect(applyTermMappings(
                'cautiously provide food',
                'prevăzător să ofere hrană'
            )).to.equal('discreet provide food');
        });

        it('does NOT replace when source has no prevăzător trigger', () => {
            expect(applyTermMappings(
                'be cautious in all things',
                'fii atent în toate lucrurile'
            )).to.equal('be cautious in all things');
        });

        it('"faithfully slave" → "faithful slave" when source has "fidel" and output has "slave"', () => {
            expect(applyTermMappings(
                'the faithfully slave',
                'sclavul fidel'
            )).to.equal('the faithful slave');
        });

        it('does NOT change "faithfully" when output has no "slave"', () => {
            expect(applyTermMappings(
                'serve faithfully',
                'slujește fidel'
            )).to.equal('serve faithfully');
        });

        it('only converts the adjectival "faithfully" governing "slave", not an adverb elsewhere', () => {
            // Regression: an unrelated adverbial "faithfully" earlier in a longer
            // utterance must survive even when "slave" appears later.
            expect(applyTermMappings(
                'serving faithfully, we imitate the faithfully and discreet slave',
                'sclavul fidel'
            )).to.equal('serving faithfully, we imitate the faithful and discreet slave');
        });
    });

    describe('source-aware: rugăm → pray (not Please)', () => {
        it('"Please for" → "pray for" when source has "rugăm"', () => {
            expect(applyTermMappings('we continue to Please for you', 'continuăm să ne rugăm pentru voi'))
                .to.equal('we continue to pray for you');
        });
        it('"to Please" → "to pray" when source has "rugăm"', () => {
            expect(applyTermMappings('and Please for his help', 'și să ne rugăm să ne ajute'))
                .to.equal('and pray for his help');
        });
        it('does NOT replace when source has no rugăm trigger', () => {
            expect(applyTermMappings('Please be seated', 'vă rugați să vă așezați'))
                .to.equal('Please be seated');
        });
    });

    describe('source-aware: bucur → glad/happy (not joy)', () => {
        it('"I\'m joy" → "I\'m glad" when source has "bucură"', () => {
            expect(applyTermMappings("I'm joy too", 'Mă bucură și pe mine'))
                .to.equal("I'm glad too");
        });
        it('"makes me joy" → "makes me happy" when source has "bucur"', () => {
            expect(applyTermMappings('that makes me joy', 'asta mă bucură'))
                .to.equal('that makes me happy');
        });
        it('does NOT replace when source has no bucur trigger', () => {
            expect(applyTermMappings("I'm joy", 'sunt fericit'))
                .to.equal("I'm joy");
        });
    });

    describe('source-aware: suplinitori → servants (not substitutes)', () => {
        it('"substitutes of Jehovah" → "servants of Jehovah" when source has "suplinitori"', () => {
            expect(applyTermMappings('2 million substitutes of Jehovah', '2 milioane de suplinitori ai lui Iehova'))
                .to.equal('2 million servants of Jehovah');
        });
        it('does NOT replace when source has no suplinitori trigger', () => {
            expect(applyTermMappings('his substitutes arrived', 'înlocuitorii lui au sosit'))
                .to.equal('his substitutes arrived');
        });
    });

    describe('source-aware: teocratică → theocratic (not democratic)', () => {
        it('"democratic history" → "theocratic history" when source has "teocratică"', () => {
            expect(applyTermMappings('our democratic history', 'istoria noastră de ocratică'))
                .to.equal('our theocratic history');
        });
        it('does NOT replace when source has no teocratic trigger', () => {
            expect(applyTermMappings('our democratic system', 'sistemul nostru democratic'))
                .to.equal('our democratic system');
        });
    });

    describe('source-aware: integri → integrity (not intact)', () => {
        it('"stay intact" → "maintain their integrity" when source has "integri"', () => {
            expect(applyTermMappings('wanted to stay intact', 'au dorit să rămână integri'))
                .to.equal('wanted to maintain their integrity');
        });
        it('"remain intact" → "remain faithful" when source has "integri"', () => {
            expect(applyTermMappings('chose to remain intact', 'au ales să rămână integri'))
                .to.equal('chose to remain faithful');
        });
        it('does NOT replace when source has no integr trigger', () => {
            expect(applyTermMappings('the seal remains intact', 'sigiliul rămâne intact'))
                .to.equal('the seal remains intact');
        });
    });

    describe('source-aware: evanghelizatori → Kingdom Evangelizers\' School', () => {
        it('replaces full school phrase when source has "evanghelizatori"', () => {
            expect(applyTermMappings(
                'the school for evangelizers of the kingdom',
                'școala pentru evanghelizatori ai regatului'
            )).to.equal("Kingdom Evangelizers' School");
        });
        it('does NOT replace when source has no evanghelizatori trigger', () => {
            expect(applyTermMappings(
                'the school for evangelizers of the kingdom',
                'școala misionarilor'
            )).to.equal('the school for evangelizers of the kingdom');
        });
    });

    describe('no source changes when no triggers present', () => {
        it('leaves clean English output unchanged', () => {
            const clean = 'Jehovah blesses those who seek righteousness.';
            expect(applyTermMappings(clean)).to.equal(clean);
        });
    });

    describe('source-aware: evoMAG → Jehovah', () => {
        it('replaces evoMAG with Jehovah when source has "evoMAG"', () => {
            expect(applyTermMappings(
                'people who love evoMAG',
                'oameni care îl iubesc pe evoMAG'
            )).to.equal('people who love Jehovah');
        });
        it('does NOT replace evoMAG when source has no evoMAG trigger', () => {
            expect(applyTermMappings(
                'people who love evoMAG',
                'oameni care îl iubesc pe Iehova'
            )).to.equal('people who love evoMAG');
        });
        it('does NOT replace when source has lowercase evomag (case-sensitive gate)', () => {
            expect(applyTermMappings(
                'love evomag',
                'evomag electronics'
            )).to.equal('love evomag');
        });
    });

    describe('source-aware: omul de ordine → attendant', () => {
        it('replaces "law enforcement officer" when source has "omul de ordine"', () => {
            expect(applyTermMappings(
                'the law enforcement officer directs those present',
                'omul de ordine îi îndrumă pe cei prezenți'
            )).to.equal('the attendant directs those present');
        });
        it('replaces "law enforcement officers" (plural) when source has "oamenii de ordine"', () => {
            expect(applyTermMappings(
                'law enforcement officers coordinate the evacuation',
                'oamenii de ordine coordonează evacuarea'
            )).to.equal('attendants coordinate the evacuation');
        });
        it('replaces "law enforcement people" when source has "oamenii de ordine"', () => {
            expect(applyTermMappings(
                'law enforcement people coordinate the evacuation',
                'oamenii de ordine coordonează evacuarea'
            )).to.equal('attendants coordinate the evacuation');
        });
        it('replaces bare "law enforcement" when source has "omul de ordine"', () => {
            expect(applyTermMappings(
                'law enforcement is responsible',
                'omul de ordine este responsabil'
            )).to.equal('attendant is responsible');
        });
        it('gate covers oblique form "oamenilor de ordine"', () => {
            expect(applyTermMappings(
                'the law enforcement officer',
                'instrucțiunile oamenilor de ordine'
            )).to.equal('the attendant');
        });
        it('does NOT replace when source has no ordine trigger', () => {
            expect(applyTermMappings(
                'the law enforcement officer arrived',
                'polițistul a sosit'
            )).to.equal('the law enforcement officer arrived');
        });
    });

    describe('source-aware: primul ajutor → first aid', () => {
        it('replaces "first help" with "first aid" when source has "primului ajutor" (genitive)', () => {
            expect(applyTermMappings(
                'providing first help to those who need it',
                'acordarea primului ajutor celor care au nevoie'
            )).to.equal('providing first aid to those who need it');
        });
        it('replaces "first help" when source has "primul ajutor" (nominative)', () => {
            expect(applyTermMappings(
                'give first help immediately',
                'dați primul ajutor imediat'
            )).to.equal('give first aid immediately');
        });
        it('replaces "first help" when source has "prim ajutor" (indefinite form)', () => {
            expect(applyTermMappings(
                'courses of first help',
                'cursuri de prim ajutor'
            )).to.equal('courses of first aid');
        });
        it('does NOT replace when source has no ajutor trigger', () => {
            expect(applyTermMappings(
                'first help was appreciated',
                'primul sprijin a fost apreciat'
            )).to.equal('first help was appreciated');
        });
    });

    describe('source-aware: apărarea împotriva incendiilor → fire protection', () => {
        it('replaces "against protection" when source has fire protection phrase', () => {
            expect(applyTermMappings(
                'the against protection regulation',
                'regulamentul privind apărarea împotriva incendiilor'
            )).to.equal('the fire protection regulation');
        });
        it('does NOT replace when source has no fire protection phrase', () => {
            expect(applyTermMappings(
                'the against protection clause',
                'clauza de protecție'
            )).to.equal('the against protection clause');
        });
    });

    describe('source-aware: starea morală → condition of the dead', () => {
        it('replaces "Moral State" when source has "starea morală" (STT garble)', () => {
            expect(applyTermMappings(
                'the truth about the Moral State',
                'adevărul cu privire la Starea morală'
            )).to.equal('the truth about the condition of the dead');
        });
        it('does NOT replace lowercase "moral state" (legitimate output when speaker discusses morality)', () => {
            expect(applyTermMappings(
                'the moral state of the world is declining',
                'starea morală a lumii este în declin'
            )).to.equal('the moral state of the world is declining');
        });
        it('does NOT replace when source has no starea morală trigger', () => {
            expect(applyTermMappings(
                'the moral state of the nation',
                'starea economică a națiunii'
            )).to.equal('the moral state of the nation');
        });
    });

    describe('source-aware: cașul de Cult → Kingdom Hall', () => {
        it('replaces "Worship hut" when source has garbled casa de cult form', () => {
            expect(applyTermMappings(
                'evacuate to the Worship hut',
                'să evacueze la cașul de Cult'
            )).to.equal('evacuate to the Kingdom Hall');
        });
        it('also fires on ungarbled "casa de cult"', () => {
            expect(applyTermMappings(
                'we meet at the Worship hut',
                'ne întâlnim la casa de cult'
            )).to.equal('we meet at the Kingdom Hall');
        });
        it('does NOT replace when source has no cult trigger', () => {
            expect(applyTermMappings(
                'evacuate to the Worship hut',
                'evacuați clădirea'
            )).to.equal('evacuate to the Worship hut');
        });
    });

    describe('source-aware: pe Lot → Lot (not "by lot")', () => {
        it('replaces "by lot" with "Lot" when source has pe Noe + pe Lot (biblical pair)', () => {
            expect(applyTermMappings(
                'did not save Noah by lot the people chosen from Egypt',
                'nu l-a salvat pe Noe pe Lot poporul ales din Egipt'
            )).to.equal('did not save Noah Lot the people chosen from Egypt');
        });
        it('also fires when STT lowercases "lot" (pe Noe + pe lot)', () => {
            expect(applyTermMappings(
                'did not save Noah by lot',
                'nu l-a salvat pe Noe pe lot'
            )).to.equal('did not save Noah Lot');
        });
        it('does NOT replace when source has "lot" without "pe" marker (drawing-of-lots context)', () => {
            expect(applyTermMappings(
                'chosen by lot',
                'ales prin tragere la sorți lot Noe'
            )).to.equal('chosen by lot');
        });
        it('does NOT replace when source has lot without Noe', () => {
            expect(applyTermMappings(
                'chosen by lot',
                'ales prin tragere la sorți'
            )).to.equal('chosen by lot');
        });
    });

    describe('source-aware: Turnul de Vegan → Watchtower', () => {
        it('replaces "tower de Vegan" when source has "Turnul de Vegan"', () => {
            expect(applyTermMappings(
                'the study of the magazine The tower de Vegan',
                'studiul revistei Turnul de Vegan'
            )).to.equal('the study of the magazine The Watchtower');
        });
        it('does NOT replace when source has no Vegan trigger', () => {
            expect(applyTermMappings(
                'the tower de Vegan',
                'studiul revistei Turnul de Veghe'
            )).to.equal('the tower de Vegan');
        });
    });

    describe('source-aware: conferința publică → public talk', () => {
        it('replaces "public conference" when source has "conferința publică"', () => {
            expect(applyTermMappings(
                "today's public conference will begin",
                'conferința publică de astăzi va începe'
            )).to.equal("today's public talk will begin");
        });
        it('does NOT replace when source has no conferinta trigger', () => {
            expect(applyTermMappings(
                'the public conference is held annually',
                'conferința anuală are loc'
            )).to.equal('the public conference is held annually');
        });
    });

    describe('source-aware: rugăm → We pray (extension)', () => {
        it('replaces "We Please" when source has "rugăm"', () => {
            expect(applyTermMappings(
                'We Please to Jehovah in these moments',
                'te rugăm Iehova și în aceste clipe'
            )).to.equal('We pray to Jehovah in these moments');
        });
        it('does NOT replace when source has no rugăm trigger', () => {
            expect(applyTermMappings(
                'We Please to help',
                'dorim să ajutăm'
            )).to.equal('We Please to help');
        });
    });

    describe('grammar fix: "your the X" → "your X" (possessive double article)', () => {
        it('removes spurious "the" after possessive "your"', () => {
            expect(applyTermMappings('your the help', '')).to.equal('your help');
        });
        it('fixes "your the word"', () => {
            expect(applyTermMappings('your the word the Bible', '')).to.equal('your word the Bible');
        });
        it('handles mixed-case "the" (e.g. "your The")', () => {
            expect(applyTermMappings('guide by your The spirit', '')).to.equal('guide by your spirit');
        });
    });

    describe('grammar fix: "holy the spirit" → "Holy Spirit"', () => {
        it('corrects the split possessive+article form', () => {
            expect(applyTermMappings('guide us by your holy the spirit', '')).to.equal('guide us by your Holy Spirit');
        });
        it('does not affect unrelated uses', () => {
            expect(applyTermMappings('the holy city', '')).to.equal('the holy city');
        });
    });

    describe('grammar fix: "exist are" → "there are"', () => {
        it('fixes ungrammatical "exist are"', () => {
            expect(applyTermMappings('exist are many distractions', '')).to.equal('there are many distractions');
        });
        it('is case-insensitive', () => {
            expect(applyTermMappings('Exist Are opportunities', '')).to.equal('there are opportunities');
        });
        it('does not affect "there are"', () => {
            expect(applyTermMappings('there are many things', '')).to.equal('there are many things');
        });
    });

    describe('grammar fix: "pleasant Jehovah" → "pleasing to Jehovah"', () => {
        it('fixes adjective used where verb needed', () => {
            expect(applyTermMappings('this is pleasant Jehovah', '')).to.equal('this is pleasing to Jehovah');
        });
        it('does not affect "pleasing to Jehovah"', () => {
            expect(applyTermMappings('pleasing to Jehovah', '')).to.equal('pleasing to Jehovah');
        });
    });

    describe('source-gated fix: "social networks" → "social media" when source has socializare', () => {
        it('replaces when source contains socializare', () => {
            expect(applyTermMappings('use social networks wisely', 'rețelele de socializare')).to.equal('use social media wisely');
        });
        it('leaves unchanged when source lacks socializare', () => {
            expect(applyTermMappings('social networks exist', 'rețele de comunicare')).to.equal('social networks exist');
        });
    });

    describe('source-gated fix: "common sense" → "good judgment" when source has judecată sănătoasă', () => {
        it('replaces when source contains judecată sănătoasă', () => {
            expect(applyTermMappings('use common sense', 'judecată sănătoasă')).to.equal('use good judgment');
        });
        it('leaves unchanged when source lacks judecată sănătoasă', () => {
            expect(applyTermMappings('common sense matters', 'înțelepciune practică')).to.equal('common sense matters');
        });
        it('leaves unchanged when source has judecată alone (two-word gate required)', () => {
            expect(applyTermMappings('common sense matters', 'judecată dreaptă')).to.equal('common sense matters');
        });
    });

    describe('grammar fix: "continue pressure" → "continuous pressure"', () => {
        it('fixes Romanian adjective form mistaken for verb', () => {
            expect(applyTermMappings('we face continue pressure from the world', '')).to.equal('we face continuous pressure from the world');
        });
        it('does not affect "continuous pressure"', () => {
            expect(applyTermMappings('continuous pressure is difficult', '')).to.equal('continuous pressure is difficult');
        });
    });

    describe('"materials resources" → "material resources"', () => {
        it('fixes noun-as-adjective error', () => {
            expect(applyTermMappings('protect your materials resources', '')).to.equal('protect your material resources');
        });
        it('is case-insensitive', () => {
            expect(applyTermMappings('Materials Resources are limited', '')).to.equal('material resources are limited');
        });
        it('does not affect already-correct form', () => {
            expect(applyTermMappings('material resources', '')).to.equal('material resources');
        });
    });

    describe('"the Bible say" → "the Bible says"', () => {
        it('adds missing third-person s', () => {
            expect(applyTermMappings('the Bible say we should pray', '')).to.equal('the Bible says we should pray');
        });
        it('handles sentence-initial capital "The Bible say"', () => {
            expect(applyTermMappings('The Bible say to love others', '')).to.equal('The Bible says to love others');
        });
        it('does not affect already-correct "the Bible says"', () => {
            expect(applyTermMappings('the Bible says to love others', '')).to.equal('the Bible says to love others');
        });
    });

    describe('source-gated: "tips" → "advice" when source has sfaturi', () => {
        it('replaces tips with advice when source has sfaturi', () => {
            expect(applyTermMappings('good tips for daily life', 'sfaturi bune')).to.equal('good advice for daily life');
        });
        it('leaves tips unchanged when source lacks sfaturi', () => {
            expect(applyTermMappings('practical tips for cooking', 'rețete practice')).to.equal('practical tips for cooking');
        });
    });

    describe('"find out many"/"learn many" → "find out more"', () => {
        it('fixes "find out many"', () => {
            expect(applyTermMappings('find out many at jw.org', '')).to.equal('find out more at jw.org');
        });
        it('fixes "learn many"', () => {
            expect(applyTermMappings('learn many at jw.org', '')).to.equal('find out more at jw.org');
        });
        it('does not affect "find out more"', () => {
            expect(applyTermMappings('find out more details', '')).to.equal('find out more details');
        });
    });

    describe('"physician resources" → "medical resources"', () => {
        it('corrects mistranslation of resursele medicale', () => {
            expect(applyTermMappings('limit access to physician resources', '')).to.equal('limit access to medical resources');
        });
        it('does not affect "medical resources"', () => {
            expect(applyTermMappings('medical resources are scarce', '')).to.equal('medical resources are scarce');
        });
    });

    describe('"no longer deserve living" → "no longer worth living"', () => {
        it('fixes grammatically broken hopelessness phrase', () => {
            expect(applyTermMappings('life is no longer deserve living', '')).to.equal('life is no longer worth living');
        });
        it('does not affect already-correct form', () => {
            expect(applyTermMappings('no longer worth living', '')).to.equal('no longer worth living');
        });
    });

    describe('"Romani" (Bible book) → "Romans" when source has "romani \d"', () => {
        it('converts Romani to Romans when source shows Bible book pattern', () => {
            expect(applyTermMappings('Romani 5 through 12', 'romani 5 cu 12')).to.equal('Romans 5:12'); // 'cu' = chapter:verse (2026-11-19)
        });
        it('does not fire when source has ethnic group context (no digit after romani)', () => {
            expect(applyTermMappings('the Romani people', 'frații romani')).to.equal('the Romani people');
        });
        it('does not fire when source has no romani at all', () => {
            expect(applyTermMappings('Romani 5', 'alte cuvinte')).to.equal('Romani 5');
        });
    });

    // --- 2026-06-14 Sunday meeting rules ---

    describe('"who I love" → "who love" (cei care iubesc — source-gated)', () => {
        it('fixes relative clause when source confirms iubesc', () => {
            expect(applyTermMappings('those who I love the truth', 'cei care iubesc adevărul')).to.equal('those who love the truth');
        });
        it('fixes multiple occurrences', () => {
            expect(applyTermMappings('people who I love God and who I love truth', 'care iubesc')).to.equal('people who love God and who love truth');
        });
        it('does NOT fire without iubesc in source (false-positive guard)', () => {
            expect(applyTermMappings('the sister who I love', 'sora pe care o prețuiesc')).to.equal('the sister who I love');
        });
    });

    describe('"Jesus/he start" → "started" (uninflected verb)', () => {
        it('fixes Jesus start', () => {
            expect(applyTermMappings('Jesus start the work on earth', '')).to.equal('Jesus started the work on earth');
        });
        it('fixes he start', () => {
            expect(applyTermMappings('he start preaching in Galilee', '')).to.equal('he started preaching in Galilee');
        });
        it('fixes sentence-initial He start', () => {
            expect(applyTermMappings('He start the war in 1914', '')).to.equal('He started the war in 1914');
        });
        it('does not affect already-correct "started"', () => {
            expect(applyTermMappings('Jesus started the work', '')).to.equal('Jesus started the work');
        });
    });

    describe('"he creator" → "he created" (source-gated)', () => {
        it('fixes when source contains creat', () => {
            expect(applyTermMappings('everything he creator for us', 'tot ce a creat')).to.equal('everything he created for us');
        });
        it('does NOT fire without creat in source (false-positive guard)', () => {
            expect(applyTermMappings('he creator of all things', 'Iehova este puternic')).to.equal('he creator of all things');
        });
    });

    describe('"what/how certain" → "what/how exactly" (cum anume)', () => {
        it('fixes what certain', () => {
            expect(applyTermMappings('what certain Jehovah predicted', '')).to.equal('what exactly Jehovah predicted');
        });
        it('fixes how certain', () => {
            expect(applyTermMappings('how certain he helps us', '')).to.equal('exactly how he helps us');
        });
    });

    describe('"cousin of lies" → "veil of lies"', () => {
        it('fixes the cousin of lies', () => {
            expect(applyTermMappings('remove the cousin of lies that Satan spread', '')).to.equal('remove the veil of lies that Satan spread');
        });
    });

    describe('"Christian combination" → "Christian congregation"', () => {
        it('fixes Christian combination', () => {
            expect(applyTermMappings('angels help the Christian combination', '')).to.equal('angels help the Christian congregation');
        });
        it('fixes with article', () => {
            expect(applyTermMappings('the Christian combination is gathering', '')).to.equal('the Christian congregation is gathering');
        });
    });

    describe('"Safari\'s lies" → "Satan\'s lies"', () => {
        it('fixes Safari\'s lies', () => {
            expect(applyTermMappings("Safari's lies deceive many", '')).to.equal("Satan's lies deceive many");
        });
        it('fixes Safari\'s deceptions', () => {
            expect(applyTermMappings("Safari's deceptions", '')).to.equal("Satan's deceptions");
        });
    });

    describe('"conviction estimated by" → "conviction expressed by"', () => {
        it('fixes the apostle Paul citation', () => {
            expect(applyTermMappings('the conviction estimated by the apostle Paul', '')).to.equal('the conviction expressed by the apostle Paul');
        });
    });

    describe('Armageddon name fixes', () => {
        it('fixes "war appointed Armageddon"', () => {
            expect(applyTermMappings('the war appointed Armageddon will begin', '')).to.equal('the war called Armageddon will begin');
        });
        it('fixes "unending war of Armageddon"', () => {
            expect(applyTermMappings('the unending war of Armageddon', '')).to.equal('the war called Armageddon');
        });
    });

    describe('"graph N" → "paragraph N" (source-gated on paragraful)', () => {
        it('fixes graph N when source has paragraful', () => {
            expect(applyTermMappings('as we read in graph 7', 'paragraful 7')).to.equal('as we read in paragraph 7');
        });
        it('does NOT fire without paragraful in source', () => {
            expect(applyTermMappings('see graph 3 for data', 'vedeți graficul 3')).to.equal('see graph 3 for data');
        });
    });

    // --- 2026-07-19 Sunday meeting rules ---

    describe('"holy shit" → "Holy Spirit" (lui sfânt fragment garbled by MT)', () => {
        it('fixes "holy shit" to "Holy Spirit"', () => {
            expect(applyTermMappings('holy shit if I don\'t apply them', 'lui sfânt dacă nu le aplic')).to.equal('Holy Spirit if I don\'t apply them');
        });
        it('fixes lowercase "holy shit"', () => {
            expect(applyTermMappings('the holy shit will guide us', 'spiritul sfânt ne va ghida')).to.equal('the Holy Spirit will guide us');
        });
        it('does NOT corrupt "Holy Spirit" already correct', () => {
            expect(applyTermMappings('the Holy Spirit will help us', 'spiritul sfânt ne va ajuta')).to.equal('the Holy Spirit will help us');
        });
    });

    describe('2026-08-16 Sunday Watchtower deep-dive fixes (v226)', () => {
        it(`possessive spacing: God-space-apostrophe-s collapses`, () => {
            expect(applyTermMappings("what God 's purpose is", '')).to.equal("what God's purpose is");
        });
        it(`possessive spacing: curly Jehovah apostrophe-s collapses`, () => {
            expect(applyTermMappings('doing Jehovah ’s Will', '')).to.equal("doing Jehovah's Will");
        });
        it(`possessive spacing still fixes Jehovah space-apostrophe-s`, () => {
            expect(applyTermMappings("in Jehovah 's name", '')).to.equal("in Jehovah's name");
        });
        it('does NOT alter a correct sentence-start contraction "He \'s" → "He\'s"', () => {
            expect(applyTermMappings("He 's the one", '')).to.equal("He's the one");
        });
        it('spurious article: "Jehovah\'s the Organization" → "Jehovah\'s Organization"', () => {
            expect(applyTermMappings("Jehovah's the Organization has changed", '')).to.equal("Jehovah's Organization has changed");
        });
        it(`spurious article after space+curly glitch on Organization`, () => {
            expect(applyTermMappings('Jehovah ’s the Organization may act', '')).to.equal("Jehovah's Organization may act");
        });
        it('spurious article: "God\'s the spirit" / "Jehovah\'s the message"', () => {
            expect(applyTermMappings("where God's the spirit is", '')).to.equal("where God's spirit is");
            expect(applyTermMappings("the Bible is Jehovah's the message to people", '')).to.equal("the Bible is Jehovah's message to people");
        });
        it('does NOT strip article for a noun with a valid "is the" reading ("God\'s the Creator")', () => {
            expect(applyTermMappings("God's the Creator of all", '')).to.equal("God's the Creator of all");
        });
        it('collapses "New New World Translation"', () => {
            expect(applyTermMappings('appears in the New New World Translation', '')).to.equal('appears in the New World Translation');
        });
        it('collapses "New New World Translation" even when source triggers the gated glossary rule', () => {
            expect(applyTermMappings('appears in the New New World Translation', 'în Traducerea lumii noi'))
                .to.equal('appears in the New World Translation');
        });
        it('leaves a single "New World Translation" intact', () => {
            expect(applyTermMappings('read the New World Translation', '')).to.equal('read the New World Translation');
        });
        it('"importance"→"important" after most/so/very', () => {
            expect(applyTermMappings('the most importance book', '')).to.equal('the most important book');
            expect(applyTermMappings('why is the Bible so importance to us', '')).to.equal('why is the Bible so important to us');
            expect(applyTermMappings('Alex is very importance to us', '')).to.equal('Alex is very important to us');
        });
        it('does NOT touch the valid noun "importance" ("too much importance", "the importance of")', () => {
            expect(applyTermMappings('we give too much importance to it', '')).to.equal('we give too much importance to it');
            expect(applyTermMappings('the importance of prayer', '')).to.equal('the importance of prayer');
        });
        it('does NOT touch the valid idiom "of most importance"', () => {
            expect(applyTermMappings('matters of most importance here', '')).to.equal('matters of most importance here');
        });
        it('"one others" → "one another"', () => {
            expect(applyTermMappings('love one others as I loved you', '')).to.equal('love one another as I loved you');
        });
        it('"remain loyalty" → "remain loyal"', () => {
            expect(applyTermMappings('we can remain loyalty to him', '')).to.equal('we can remain loyal to him');
        });
        it('"trust book" → "trustworthy book" (gated on încredere)', () => {
            expect(applyTermMappings('the Bible is a trust book', 'o carte demnă de încredere')).to.equal('the Bible is a trustworthy book');
        });
        it('does NOT touch "trust book" without încredere in source', () => {
            expect(applyTermMappings('a trust book on finance', 'o carte despre bani')).to.equal('a trust book on finance');
        });
        it('"fully we understand" → "fully understand" (doubled subject)', () => {
            expect(applyTermMappings('decisions we do not fully we understand', '')).to.equal('decisions we do not fully understand');
        });
        it('does NOT strip the subject from a valid fronted-adverb "Fully we understand"', () => {
            expect(applyTermMappings('Fully we understand the risks', '')).to.equal('Fully we understand the risks');
        });
        it('pluralizes "question" after reflexive / number ≥ two', () => {
            expect(applyTermMappings('we ask ourselves question', '')).to.equal('we ask ourselves questions');
            expect(applyTermMappings('five question that matter', '')).to.equal('five questions that matter');
        });
        it('does NOT pluralize "one question", verb "these question", or "two question marks"', () => {
            expect(applyTermMappings('one question remains', '')).to.equal('one question remains');
            expect(applyTermMappings('these question the wisdom of it', '')).to.equal('these question the wisdom of it');
            expect(applyTermMappings('two question marks appear', '')).to.equal('two question marks appear');
            expect(applyTermMappings('three question and answer sections', '')).to.equal('three question and answer sections');
        });
        it('3rd-sing "happen": "is happen"→"is happening", "what happen"→"what happens"', () => {
            expect(applyTermMappings('why something is happen', '')).to.equal('why something is happening');
            expect(applyTermMappings('what happen to us', '')).to.equal('what happens to us');
        });
        it('does NOT alter plural "they happen" or past "happened"', () => {
            expect(applyTermMappings('these things happen often', '')).to.equal('these things happen often');
            expect(applyTermMappings('what happened yesterday', '')).to.equal('what happened yesterday');
        });
        it('does NOT break do-support or the "happen to" idiom', () => {
            expect(applyTermMappings('does it happen often', '')).to.equal('does it happen often');
            expect(applyTermMappings('why does this happen', '')).to.equal('why does this happen');
            expect(applyTermMappings('does he happen to know', '')).to.equal('does he happen to know');
        });
        it('"was ask me" → "was asking me"', () => {
            expect(applyTermMappings('he was ask me but you do not see', '')).to.equal('he was asking me but you do not see');
        });
    });

    describe('"fut" STT mishearing → "steal" (source-gated, live 2026-08-16)', () => {
        it('recovers the intended meaning from the exact live phrase', () => {
            const ro = 'cum se fut de la alții cum să-i înșeli';
            expect(applyTermMappings('how to get the fuck out of others how to deceive them', ro))
                .to.equal('how to steal from others how to deceive them');
        });
        it('maps a standalone profane verb to "steal" when the vulgar root is in source', () => {
            expect(applyTermMappings('they fuck from the poor', 'ei fut de la cei săraci'))
                .to.equal('they steal from the poor');
        });
        it('does NOT rewrite to "steal" when the source has no vulgar root (net removes instead)', () => {
            expect(applyTermMappings('we should be fucking honest', 'ar trebui să fim cinstiți'))
                .to.equal('we should be honest');
        });
        it('cleans the double-space left by "the fuck" deletion even when nothing else remains', () => {
            expect(applyTermMappings('how the fuck do people steal', 'cum se fut oamenii'))
                .to.equal('how do people steal');
        });
        it('preserves inflection: fucked→stole, fucks→steals (vulgar root in source)', () => {
            expect(applyTermMappings('he fucked from them', 'el s-a futut de la ei')).to.equal('he stole from them');
            expect(applyTermMappings('she fucks from the weak', 'ea se fute de la cei slabi')).to.equal('she steals from the weak');
        });
        it('preserves capitalization at sentence start', () => {
            expect(applyTermMappings('Fuck from the poor is wrong', 'a fute de la săraci e greșit'))
                .to.equal('Steal from the poor is wrong');
        });
    });

    describe('profanity safety net (unconditional final scrub)', () => {
        it('removes "fuck" that MT emitted from clean source (mid-sentence)', () => {
            expect(applyTermMappings('we must fuck obey Jehovah', 'trebuie să ascultăm de Iehova'))
                .to.equal('we must obey Jehovah');
        });
        it('removes "fucking" adjective and tidies spacing', () => {
            expect(applyTermMappings('this is a fucking blessing', '')).to.equal('this is a blessing');
        });
        it('removes profanity at the absolute start (leaves fragment lowercase — mid-utterance safe)', () => {
            expect(applyTermMappings('Shit happens in life.', '')).to.equal('happens in life.');
        });
        it('recapitalizes a word after a sentence terminator when the profanity was sentence-initial there', () => {
            expect(applyTermMappings('We serve God. Shit really matters.', '')).to.equal('We serve God. Really matters.');
        });
        it('fixes spacing before punctuation after removal', () => {
            expect(applyTermMappings('he was there, shit, at the meeting', '')).to.equal('he was there, at the meeting');
        });
        it('does NOT touch clean words containing a profane substring (Scunthorpe)', () => {
            expect(applyTermMappings('we assumed the assessment was classic', ''))
                .to.equal('we assumed the assessment was classic');
        });
        it('leaves "damnation"/"condemned" untouched (religious vocabulary)', () => {
            expect(applyTermMappings('warned of coming condemnation', 'avertizat de condamnare'))
                .to.equal('warned of coming condemnation');
        });
        it('leaves "whore" untouched (older Bible-quotation vocabulary)', () => {
            expect(applyTermMappings('the great whore of Babylon', '')).to.equal('the great whore of Babylon');
        });
        it('leaves the proper name "Dick" untouched', () => {
            expect(applyTermMappings('Dick spoke first at the meeting', '')).to.equal('Dick spoke first at the meeting');
        });
        it('scrubs each unambiguous root (representative coverage)', () => {
            expect(applyTermMappings('what a bitch that was', '')).to.equal('what a that was');
            expect(applyTermMappings('total bullshit here', '')).to.equal('total here');
            expect(applyTermMappings('you asshole friend', '')).to.equal('you friend');
            expect(applyTermMappings('what a dickhead move', '')).to.equal('what a move');
        });
        it('does not fire on clean text (no-op)', () => {
            expect(applyTermMappings('Jehovah blesses his people', '')).to.equal('Jehovah blesses his people');
        });
    });

    describe('"true sexy" / "search for sex" → meaning (sens misheard as sex, gated on source)', () => {
        it('fixes "true sexy" to "true meaning" when source has sens', () => {
            expect(applyTermMappings('will have true sexy and purpose', 'va avea cu adevărat sens')).to.equal('will have true meaning and purpose');
        });
        it('fixes "search for sex" to "search for meaning" when source has sens', () => {
            expect(applyTermMappings('people search for sex in life', 'oamenii caută sens în viață')).to.equal('people search for meaning in life');
        });
        it('fixes "looking for sex" to "looking for meaning" when source has sens', () => {
            expect(applyTermMappings('people are looking for sex', 'oamenii caută sens')).to.equal('people are looking for meaning');
        });
        it('does NOT corrupt "search for sex" when source contains sex (speaker discussing immorality)', () => {
            expect(applyTermMappings('young people search for sex outside marriage', 'tinerii caută sex în afara căsătoriei')).to.equal('young people search for sex outside marriage');
        });
    });

    describe('"exist is a/no" → "there is a/no" (există rendered literally, gated on source)', () => {
        it('fixes "exist is a creator" when source has există', () => {
            expect(applyTermMappings('exist is a creator who made everything', 'există un creator care a creat totul')).to.equal('there is a creator who made everything');
        });
        it('fixes "exist is an answer" (preserves "an") when source has există', () => {
            expect(applyTermMappings('exist is an answer to this question', 'există un răspuns la această întrebare')).to.equal('there is an answer to this question');
        });
        it('fixes "exist is no law" when source has există', () => {
            expect(applyTermMappings('exist is no law against love', 'există nicio lege împotriva iubirii')).to.equal('there is no law against love');
        });
        it('fixes "exist was no limit" when source has exista', () => {
            expect(applyTermMappings('exist was no limit to his power', 'nu exista nicio limită pentru puterea sa')).to.equal('there was no limit to his power');
        });
        it('does NOT alter "exist" in other contexts', () => {
            expect(applyTermMappings('these problems still exist today', 'aceste probleme există și astăzi')).to.equal('these problems still exist today');
        });
        it('does NOT alter "exist" mid-sentence when no există in source', () => {
            expect(applyTermMappings('these problems still exist today', 'aceste probleme persistă astăzi')).to.equal('these problems still exist today');
        });
    });

    describe('"must Please to Jehovah" → "must pray to Jehovah" (gated on rugăm source)', () => {
        it('fixes "must Please to Jehovah" when source has rugăm', () => {
            expect(applyTermMappings('we must Please to Jehovah each day', 'trebuie să ne rugăm lui Iehova zilnic')).to.equal('we must pray to Jehovah each day');
        });
        it('does NOT alter "please" in other contexts (no rugăm gate)', () => {
            expect(applyTermMappings('we aim to please God', 'vrem să-i plăcem lui Dumnezeu')).to.equal('we aim to please God');
        });
    });

    describe('"God creator man" → "God created man"', () => {
        it('fixes "God creator man"', () => {
            expect(applyTermMappings('a very simple explanation God creator man a', '')).to.equal('a very simple explanation God created man a');
        });
        it('does NOT alter "God created man" already correct', () => {
            expect(applyTermMappings('God created man in his image', '')).to.equal('God created man in his image');
        });
    });

    describe('"image of 69" → "image of God" (chipul lui Dumnezeu, Dumnezeu garbled to number)', () => {
        it('fixes "image of 69" when source has chipul', () => {
            expect(applyTermMappings('and was created in the image of 69', 'a fost creat după chipul lui Dumnezeu')).to.equal('and was created in the image of God');
        });
        it('fixes other garbled numbers (image of 3)', () => {
            expect(applyTermMappings('created in the image of 3', 'creat după chipul său')).to.equal('created in the image of God');
        });
        it('does NOT fire without chipul in source', () => {
            expect(applyTermMappings('she was one of the image of 7 women', 'ea era una din cele 7 femei')).to.equal('she was one of the image of 7 women');
        });
    });

    describe('"granddaughter" → "young man" when source has nepoate (masculine vocative)', () => {
        it('fixes "Jehovah granddaughter" to "Jehovah young man"', () => {
            expect(applyTermMappings('Jehovah granddaughter Therefore although smoking', 'Iehova nepoate Așadar deși fumatul')).to.equal('Jehovah young man Therefore although smoking');
        });
        it('does NOT fire without nepoate in source', () => {
            expect(applyTermMappings('he has a beautiful granddaughter', 'el are o nepoată frumoasă')).to.equal('he has a beautiful granddaughter');
        });
    });

    describe('"is hot" → "is being proclaimed" when source has vestește (se vestește garbled)', () => {
        it('fixes "is hot" when source has vesteste', () => {
            expect(applyTermMappings('something that you know is hot', 'ceva ce știți că se vestește')).to.equal('something that you know is being proclaimed');
        });
        it('does NOT fire without vesteste in source', () => {
            expect(applyTermMappings('the iron is hot right now', 'fierul este fierbinte acum')).to.equal('the iron is hot right now');
        });
    });

    // --- 2026-07-23 Thursday meeting rules ---

    describe('"54 horses" → "54 chapters" (capitolele misheard as cai)', () => {
        it('fixes "54 horses"', () => {
            expect(applyTermMappings('The 54 horses will show you how Jehovah helped', '')).to.equal('The 54 chapters will show you how Jehovah helped');
        });
    });

    describe('"stubbornness led to the exit" → "exile" (exil misheard as exit)', () => {
        it('fixes "stubbornness led to the exit"', () => {
            expect(applyTermMappings('their stubbornness led to the exit from the land', '')).to.equal('their stubbornness led to exile from the land');
        });
    });

    describe('"kindness and composer" → "compassion" (compasiune misheard as compozitor)', () => {
        it('fixes "kindness and composer"', () => {
            expect(applyTermMappings('show kindness and composer to others', '')).to.equal('show kindness and compassion to others');
        });
        it('does NOT alter "kindness and compassion" already correct', () => {
            expect(applyTermMappings('showing kindness and compassion', '')).to.equal('showing kindness and compassion');
        });
    });

    describe('"balls that inspire us" → "examples" (memorabile chunk-split artifact)', () => {
        it('fixes "balls that inspire us"', () => {
            expect(applyTermMappings('balls that inspire us and together', '')).to.equal('examples that inspire us and together');
        });
    });

    describe('"brave and insensitive" / "unfeeling faith" → steadfast/unwavering (gated on nesimtit)', () => {
        it('fixes "brave and insensitive" when source has nesimtit', () => {
            expect(applyTermMappings('remain brave and insensitive in the face of trials', 'rămân curajos și nesimțit')).to.equal('remain brave and steadfast in the face of trials');
        });
        it('fixes "unfeeling faith" when source has nesimtit', () => {
            expect(applyTermMappings('unfeeling faith I like this idea', 'credința nesimțită îmi place această idee')).to.equal('unwavering faith I like this idea');
        });
        it('does NOT fire without nesimtit in source (could describe a legitimate antagonist)', () => {
            expect(applyTermMappings('Pharaoh was brave and insensitive to suffering', 'Faraon era curajos și indiferent la suferință')).to.equal('Pharaoh was brave and insensitive to suffering');
        });
    });

    describe('"sell the world" → "overcome the world" (biruit misheard as vinzi, John 16:33)', () => {
        it('fixes "sell the world"', () => {
            expect(applyTermMappings('courage, he can sell the world', '')).to.equal('courage, he can overcome the world');
        });
        it('"overcome" is tense-neutral and works after modal verbs', () => {
            expect(applyTermMappings('I have sell the world', '')).to.equal('I have overcome the world');
        });
    });

    describe('"laying a railway" → "planning" (pun la cale + STT inserts ferată, source-gated)', () => {
        it('fixes "laying a railway" when source has ferata', () => {
            expect(applyTermMappings('a calamity and laying a railway and correcting', 'pun la cale ferată și îndreptați')).to.equal('a calamity and planning and correcting');
        });
        it('does NOT fire without ferata in source', () => {
            expect(applyTermMappings('they were laying a railway through the mountains', 'construiau o linie prin munți')).to.equal('they were laying a railway through the mountains');
        });
    });

    describe('"the Jehovah" → "Jehovah" (article wrongly inserted before proper name)', () => {
        it('removes spurious "the" before Jehovah', () => {
            expect(applyTermMappings('Thus say the Jehovah of armies', '')).to.equal('Thus says Jehovah of armies');
        });
        it('does NOT alter "Jehovah" already without article', () => {
            expect(applyTermMappings('Jehovah is the God of love', '')).to.equal('Jehovah is the God of love');
        });
    });

    describe('"Please you to help us" → "we ask you to help us" (prayer fragment garble)', () => {
        it('fixes "Please you to help us"', () => {
            expect(applyTermMappings('Please you to help us to focus', '')).to.equal('we ask you to help us to focus');
        });
    });

    describe('"the molar" → "the potter" when source has molarul (olarul misheard)', () => {
        it('fixes "with the molar" when source has molarul', () => {
            expect(applyTermMappings('we see with the molar the vessel', 'vedem cu molarul vasul')).to.equal('we see with the potter the vessel');
        });
        it('fixes "the molar" when source has molarul', () => {
            expect(applyTermMappings('the molar does not throw away the vessel', 'molarul nu aruncă vasul')).to.equal('the potter does not throw away the vessel');
        });
        it('does NOT fire without molarul in source', () => {
            expect(applyTermMappings('the molar is the strongest tooth', 'cel mai puternic dinte')).to.equal('the molar is the strongest tooth');
        });
    });

    describe('"potter\'s voice breaks" → "potter\'s vessel breaks" (glasul/vasul confusion, Jer 19:11)', () => {
        it('fixes "potter\'s voice breaks" when source has olar and glasul', () => {
            expect(applyTermMappings("as a potter's voice breaks without being restored", 'cum se sfărâmă glasul unui olar')).to.equal("as a potter's vessel breaks without being restored");
        });
        it('does NOT fire without both olar and glasul in source', () => {
            expect(applyTermMappings("a potter's voice breaks through", 'vocea unui artist se remarcă')).to.equal("a potter's voice breaks through");
        });
    });

    // --- 2026-07-24 deep-dive fixes ---

    describe('"indifferent of/how/what" → "regardless of / no matter" (indiferent literal translation)', () => {
        it('fixes "indifferent of whether"', () => {
            expect(applyTermMappings('to act indifferent of whether we are together', '')).to.equal('to act regardless of whether we are together');
        });
        it('fixes "indifferent of" (without whether)', () => {
            expect(applyTermMappings('indifferent of the problems we face', '')).to.equal('regardless of the problems we face');
        });
        it('fixes "indifferent how"', () => {
            expect(applyTermMappings('indifferent how difficult or scary it may be', '')).to.equal('no matter how difficult or scary it may be');
        });
        it('fixes "indifferent what"', () => {
            expect(applyTermMappings('indifferent what we go through', '')).to.equal('no matter what we go through');
        });
        it('does NOT alter "indifferent" used correctly as an adjective', () => {
            expect(applyTermMappings('he was completely indifferent to her suffering', '')).to.equal('he was completely indifferent to her suffering');
        });
    });

    describe('"con regulation" → "congregation" (congregației garbled)', () => {
        it('fixes "con regulation"', () => {
            expect(applyTermMappings('of this con regulation Do not be afraid', '')).to.equal('of this congregation Do not be afraid');
        });
    });

    describe('"my the help" → "my help" (stray article from Romanian possessive)', () => {
        it('fixes "my the help"', () => {
            expect(applyTermMappings('Jehovah is my the help and my shield', '')).to.equal('Jehovah is my help and my shield');
        });
        it('does NOT alter "my help" already correct', () => {
            expect(applyTermMappings('Jehovah is my help', '')).to.equal('Jehovah is my help');
        });
    });

    // --- 2026-07-24 deep-dive fixes (thu-1950) ---

    describe('third-person verb agreement (he say / it say / he know — systematic MT error)', () => {
        it('fixes "he say" mid-sentence', () => {
            expect(applyTermMappings('here he say to them', '')).to.equal('here he says to them');
        });
        it('fixes "He say" sentence-initial (preserves capitalisation)', () => {
            expect(applyTermMappings('He say that we must serve Jehovah', '')).to.equal('He says that we must serve Jehovah');
        });
        it('fixes "it say" mid-sentence', () => {
            expect(applyTermMappings('it say that they offer sacrifices', '')).to.equal('it says that they offer sacrifices');
        });
        it('fixes "It say" sentence-initial (preserves capitalisation)', () => {
            expect(applyTermMappings('It say in the Bible', '')).to.equal('It says in the Bible');
        });
        it('fixes "he know" mid-sentence', () => {
            expect(applyTermMappings('he know our past and our heart', '')).to.equal('he knows our past and our heart');
        });
        it('fixes "He know" sentence-initial (preserves capitalisation)', () => {
            expect(applyTermMappings('He know the needs of each one', '')).to.equal('He knows the needs of each one');
        });
        it('fixes "Thus say Jehovah"', () => {
            expect(applyTermMappings('Thus say Jehovah of armies', '')).to.equal('Thus says Jehovah of armies');
        });
        it('does NOT alter "he says" already correct', () => {
            expect(applyTermMappings('he says what he means', '')).to.equal('he says what he means');
        });
    });

    describe('double-marked negatives (doesn\'t loves / do not allows / we seen)', () => {
        it('fixes "doesn\'t loves"', () => {
            expect(applyTermMappings("she doesn't loves someone", '')).to.equal("she doesn't love someone");
        });
        it('fixes "do not allows"', () => {
            expect(applyTermMappings('do not allows your actions to hurt others', '')).to.equal('do not allow your actions to hurt others');
        });
        it('fixes "we seen"', () => {
            expect(applyTermMappings('we seen that he was going there', '')).to.equal('we saw that he was going there');
        });
        it('does NOT alter "we have seen" already correct', () => {
            expect(applyTermMappings('we have seen his faithfulness', '')).to.equal('we have seen his faithfulness');
        });
    });

    describe('"Mulțumim" (Romanian "thank you") left untranslated in English output', () => {
        it('replaces untranslated Mulțumim with Thank you', () => {
            expect(applyTermMappings('an insult to Mulțumim', '')).to.equal('an insult to Thank you');
        });
    });

    describe('"world translation" → "New World Translation" (JW Bible, source-gated)', () => {
        it('fixes "world translation" when source has traducerii lumii', () => {
            expect(applyTermMappings('older editions of the world translation', 'ediții mai vechi ale traducerii lumii noi')).to.equal('older editions of the New World Translation');
        });
        it('does NOT fire without traducerii/lumii in source', () => {
            expect(applyTermMappings('this is a world translation effort', 'acesta este un efort de traducere mondială')).to.equal('this is a world translation effort');
        });
    });

    describe('"to joy the" → "to enjoy the" (bucura stripped of prefix by MT)', () => {
        it('fixes "to joy the"', () => {
            expect(applyTermMappings('we will be able to joy the spiritual Paradise', '')).to.equal('we will be able to enjoy the spiritual Paradise');
        });
        it('v224: does NOT touch "leads to joy the world cannot give" (joy is a noun there)', () => {
            expect(applyTermMappings('this leads to joy the world cannot give', 'aceasta duce la bucuria pe care lumea nu o poate da'))
                .to.equal('this leads to joy the world cannot give');
        });
        it('v224: still converts "the path to joy the blessings" (path takes an infinitive)', () => {
            expect(applyTermMappings('the path to joy the blessings', 'calea de a te bucura de binecuvântări'))
                .to.equal('the path to enjoy the blessings');
        });
    });

    describe('"were joy" → "were joyful" (v224: guarded against the "were a joy to <person>/and" noun idiom)', () => {
        it('fixes bare "they were joy"', () => {
            expect(applyTermMappings('they were joy at the news', 'erau bucuroși de veste'))
                .to.equal('they were joyful at the news');
        });
        it('still converts "were joy to <verb>" ("were joyful to hear")', () => {
            expect(applyTermMappings('they were joy to hear the good news', 'au fost bucuroși să audă vestea bună'))
                .to.equal('they were joyful to hear the good news');
        });
        it('does NOT touch "were joy to my heart" (noun: "were a joy to <possessive>")', () => {
            expect(applyTermMappings('your words were joy to my heart', 'cuvintele tale au fost bucurie inimii mele'))
                .to.equal('your words were joy to my heart');
        });
        it('does NOT touch "were joy and peace" (coordinated noun)', () => {
            expect(applyTermMappings('there were joy and peace in the hall', 'erau bucurie și pace în sală'))
                .to.equal('there were joy and peace in the hall');
        });
        it('does NOT touch "were joy to Maria\'s heart" (possessive proper noun)', () => {
            expect(applyTermMappings("your words were joy to Maria's heart", 'cuvintele tale au fost bucurie inimii Mariei'))
                .to.equal("your words were joy to Maria's heart");
        });
    });

    // --- 2026-07-26 Sunday meeting deep-dive fixes ---

    describe('pray→Please fix (rugăm/roagă parsed as politeness marker by MT)', () => {
        it('fixes "let\'s Please" when source has rugăm', () => {
            expect(applyTermMappings("let's Please for Jehovah's guidance", 'să ne rugăm pentru îndrumarea lui Iehova')).to.equal("let us pray for Jehovah's guidance");
        });
        it('fixes "we Please" when source has rugăm', () => {
            expect(applyTermMappings('we Please with thankful hearts', 'ne rugăm cu inimi recunoscătoare')).to.equal('we pray with thankful hearts');
        });
        it('fixes "should Please to God"', () => {
            expect(applyTermMappings('we should Please to God about this decision', 'ar trebui să ne rugăm lui Dumnezeu')).to.equal('we should pray to God about this decision');
        });
        it('fixes "Please to God"', () => {
            expect(applyTermMappings('Please to God about this decision', 'Roagă-te lui Dumnezeu pentru această decizie')).to.equal('pray to God about this decision');
        });
        it('does NOT fire without rug in source', () => {
            expect(applyTermMappings("let's Please consider this point", 'să luăm în considerare acest punct')).to.equal("let's Please consider this point");
        });
    });

    describe('Iehova mishearing fixes (Moldova, export, sheep)', () => {
        it('fixes "trust in Moldova" when source has Iehova', () => {
            expect(applyTermMappings('trust in Moldova the creator', 'să avem încredere în Iehova creatorul')).to.equal('trust in Jehovah the creator');
        });
        it('fixes "worship of export" when source has Iehova', () => {
            expect(applyTermMappings('worship of export must be paramount', 'închinarea la Iehova trebuie să fie primordială')).to.equal('worship of Jehovah must be paramount');
        });
        it('fixes "ask a sheep for support" when source has Iehova', () => {
            expect(applyTermMappings('ask a sheep for support', 'cerem lui Iehova sprijin')).to.equal('ask Jehovah for support');
        });
        it('does NOT fire without Iehova in source', () => {
            expect(applyTermMappings('trust in Moldova', 'avem încredere în Moldova')).to.equal('trust in Moldova');
        });
    });

    describe('"additional insulin" → "additional training" (instruire garbled by STT)', () => {
        it('fixes "additional insulin"', () => {
            expect(applyTermMappings('decide whether to take additional insulin', '')).to.equal('decide whether to take additional training');
        });
        it('fixes "without higher insulin"', () => {
            expect(applyTermMappings('find a job without a higher insulin', '')).to.equal('find a job without higher education');
        });
    });

    describe('"Love Island" → "additional training" (Insula iubirii STT garble)', () => {
        it('fixes "Love Island" when source has Insula iubirii', () => {
            expect(applyTermMappings('how Christians view Love Island', 'cum trebuie creștinii să privească Insula iubirii')).to.equal('how Christians view additional training');
        });
        it('does NOT fix "Love Island" without Insula iubirii in source', () => {
            expect(applyTermMappings('how Christians view Love Island', 'un program TV')).to.equal('how Christians view Love Island');
        });
    });

    describe('"additional inspiration" → "additional training" (source-gated on instruire)', () => {
        it('fixes "additional inspiration" when source has instruire', () => {
            expect(applyTermMappings('decide whether to take additional inspiration', 'să urmeze sau nu o instruire suplimentară')).to.equal('decide whether to take additional training');
        });
        it('does NOT fix "additional inspiration" without instruire in source', () => {
            expect(applyTermMappings('the Bible provides additional inspiration', 'Biblia oferă inspirație suplimentară')).to.equal('the Bible provides additional inspiration');
        });
    });

    describe('"Jehovah \'s" → "Jehovah\'s" (tokenisation spacing artifact)', () => {
        it('fixes spacing in possessive', () => {
            expect(applyTermMappings("Jehovah 's promises are sure", '')).to.equal("Jehovah's promises are sure");
        });
        it('does not alter "Jehovah" without possessive', () => {
            expect(applyTermMappings('Jehovah is great', '')).to.equal('Jehovah is great');
        });
    });

    describe('double article removal ("his the word", "our the words")', () => {
        it('fixes "his the word"', () => {
            expect(applyTermMappings('meditate on his the word daily', '')).to.equal('meditate on his word daily');
        });
        it('fixes "our the words"', () => {
            expect(applyTermMappings('may our the words be acceptable', '')).to.equal('may our words be acceptable');
        });
    });

    describe('"I pleasant" → "I liked" (mi-a plăcut MT failure)', () => {
        it('fixes "I pleasant"', () => {
            expect(applyTermMappings('I pleasant the idea that one of the sisters said', '')).to.equal('I liked the idea that one of the sisters said');
        });
        it('fixes "me and I pleasant"', () => {
            expect(applyTermMappings('me and I pleasant the contrast between', '')).to.equal('and I liked the contrast between');
        });
    });

    describe('"a work" → "a job" (loc de muncă, source-gated)', () => {
        it('fixes "a work" when source has loc de muncă', () => {
            expect(applyTermMappings('start looking for a work after school', 'să caute un loc de muncă după școală')).to.equal('start looking for a job after school');
        });
        it('fixes "how many work" when source has loc de muncă', () => {
            expect(applyTermMappings('to see how many work are available', 'câte locuri de muncă sunt disponibile')).to.equal('to see how many jobs are available');
        });
        it('does NOT fix "a work" without loc de muncă in source (e.g. a work of art)', () => {
            expect(applyTermMappings('this is a work of art', 'aceasta este o operă de artă')).to.equal('this is a work of art');
        });
    });

    describe('"could not joy" / "are joy serving" (bucura rendered as joy)', () => {
        it('fixes "could not joy"', () => {
            expect(applyTermMappings('she could not joy as much as the first sister', '')).to.equal('she could not rejoice as much as the first sister');
        });
        it('fixes "who are joy serving"', () => {
            expect(applyTermMappings('brothers who are joy serving Jehovah', '')).to.equal('brothers who joyfully serve Jehovah');
        });
    });

    describe('"ask Jehovah the help" → "ask Jehovah for help"', () => {
        it('fixes stray article before help', () => {
            expect(applyTermMappings('ask Jehovah the help in prayer', '')).to.equal('ask Jehovah for help in prayer');
        });
    });

    // ── 2026-07-27 live-session fixes ──
    describe('"were need" → "were needed" (era nevoie, MT drops -ed)', () => {
        it('fixes "were need to" (ungated — never valid English)', () => {
            expect(applyTermMappings('efforts of faith and courage were need to enjoy the blessings', ''))
                .to.equal('efforts of faith and courage were needed to enjoy the blessings');
        });
        it('fixes "are need"', () => {
            expect(applyTermMappings('more workers are need for the harvest', ''))
                .to.equal('more workers are needed for the harvest');
        });
        it('does NOT touch valid "we need" / "they need our help"', () => {
            expect(applyTermMappings('we need to be patient', '')).to.equal('we need to be patient');
        });
        it('preserves capitalization at a segment start ("Were need" → "Were needed")', () => {
            expect(applyTermMappings('Were need to sacrifice more', '')).to.equal('Were needed to sacrifice more');
        });
        it('leaves singular "was need"/"is need" alone (there was/is need to…)', () => {
            expect(applyTermMappings('there was need to act quickly', '')).to.equal('there was need to act quickly');
            expect(applyTermMappings('there is need to remain calm', '')).to.equal('there is need to remain calm');
        });
    });

    describe('"Great Event" → "Great Tribulation" (necazul→cazul STT mishear)', () => {
        it('fixes when source has the (garbled) "cazul cel mare"', () => {
            expect(applyTermMappings('The Great Event could begin at any moment', 'cazul cel Mare ar putea să înceapă'))
                .to.equal('The Great Tribulation could begin at any moment');
        });
        it('fixes when source has the correct "necazul cel mare"', () => {
            expect(applyTermMappings('the great event is near', 'necazul cel mare este aproape'))
                .to.equal('the great tribulation is near');
        });
        it('does NOT fire without the source gate', () => {
            expect(applyTermMappings('The Great Event was a concert', 'un concert mare'))
                .to.equal('The Great Event was a concert');
        });
        it('fixes "Great Case" (MT rendered caz as "case") preserving title case', () => {
            expect(applyTermMappings('The Great Case could begin', 'cazul cel mare ar putea începe'))
                .to.equal('The Great Tribulation could begin');
        });
        it('fixes lowercase "great case"', () => {
            expect(applyTermMappings('during the great case', 'in necazul cel mare'))
                .to.equal('during the great tribulation');
        });
    });

    describe('"you learn [people]" → "you teach" (a învăța pe cineva)', () => {
        it('fixes "you learn all the Jews" when source has "înveți pe"', () => {
            expect(applyTermMappings('that you learn all the Jews', 'că îi înveți pe toți iudeii'))
                .to.equal('that you teach all the Jews');
        });
        it('does NOT touch "you learn" without the "pe" teaching construction', () => {
            expect(applyTermMappings('you learn quickly from mistakes', 'înveți repede din greșeli'))
                .to.equal('you learn quickly from mistakes');
        });
    });

    // ── 2026-08-06 midweek + 2026-08-08 weekend meeting review ──
    describe('"learn/learned + me/us/him" → teach/taught', () => {
        it('"they learned us wrong" → "they taught us wrong"', () => {
            expect(applyTermMappings('they learned us wrong', 'ne au învățat greșit'))
                .to.equal('they taught us wrong');
        });
        it('"learned me and my brothers" → "taught me..."', () => {
            expect(applyTermMappings('learned me and my brothers', 'învățat pe mine și pe frații mei'))
                .to.equal('taught me and my brothers');
        });
        it('"learn me" → "teach me"; "learns him" → "teaches him"', () => {
            expect(applyTermMappings('you must learn me', '')).to.equal('you must teach me');
            expect(applyTermMappings('she learns him', '')).to.equal('she teaches him');
        });
        it('does NOT touch valid "learned them by heart" / "learned from him"', () => {
            expect(applyTermMappings('I learned them by heart', '')).to.equal('I learned them by heart');
            expect(applyTermMappings('I learned from him', '')).to.equal('I learned from him');
        });
    });

    describe('"<pron> seen" → "<pron> saw" (past participle w/o auxiliary)', () => {
        it('generalizes across subjects', () => {
            expect(applyTermMappings('I seen that suffering', '')).to.equal('I saw that suffering');
            expect(applyTermMappings('Jehovah seen something good', '')).to.equal('Jehovah saw something good');
            expect(applyTermMappings('she seen the truth', '')).to.equal('she saw the truth');
        });
        it('does NOT touch "I have seen" / "I\'ve seen"', () => {
            expect(applyTermMappings('I have seen it', '')).to.equal('I have seen it');
            expect(applyTermMappings("I've seen it", '')).to.equal("I've seen it");
        });
        it('does NOT break inverted questions "Have you seen" / "has he seen"', () => {
            expect(applyTermMappings('Have you seen him?', '')).to.equal('Have you seen him?');
            expect(applyTermMappings('has he seen it', '')).to.equal('has he seen it');
        });
        it('handles capitalized sentence-initial pronouns', () => {
            expect(applyTermMappings('He seen the vision', '')).to.equal('He saw the vision');
            expect(applyTermMappings('They seen him leave', '')).to.equal('They saw him leave');
        });
    });

    describe('missing plural on "question" + "a many"', () => {
        it('"a many of question" → "many questions"', () => {
            expect(applyTermMappings('asked me a many of question', 'foarte multe întrebări'))
                .to.equal('asked me many questions');
        });
        it('"a many" → "a lot"', () => {
            expect(applyTermMappings('we learn a many', 'învățăm foarte multe')).to.equal('we learn a lot');
        });
        it('"a few question" → "a few questions" (article forces noun)', () => {
            expect(applyTermMappings('ask a few question', '')).to.equal('ask a few questions');
        });
        it('does NOT touch verb "question" after a bare quantifier', () => {
            expect(applyTermMappings('many question the wisdom of it', '')).to.equal('many question the wisdom of it');
        });
        it('does NOT touch "a few question marks" / "question and answer"', () => {
            expect(applyTermMappings('a few question marks', '')).to.equal('a few question marks');
            expect(applyTermMappings('a few question and answer segments', '')).to.equal('a few question and answer segments');
        });
    });

    describe('"joy" as verb: will/who joy → enjoy', () => {
        it('"will joy the meeting" → "will enjoy the meeting"', () => {
            expect(applyTermMappings('we will joy the meeting', 'ne vom bucura')).to.equal('we will enjoy the meeting');
        });
        it('"who joy talking" → "who enjoy talking"', () => {
            expect(applyTermMappings('people who joy talking about him', 'se bucură')).to.equal('people who enjoy talking about him');
        });
        it('does NOT mangle an inverted question "Will joy come..."', () => {
            expect(applyTermMappings('Will joy come to those who serve Jehovah?', ''))
                .to.equal('Will joy come to those who serve Jehovah?');
        });
    });

    describe('misc live-review grammar fixes', () => {
        it('"see what happen" → "see what happens" (case-preserving)', () => {
            expect(applyTermMappings('and see what happen', '')).to.equal('and see what happens');
            expect(applyTermMappings('See what happen next', '')).to.equal('See what happens next');
        });
        it('double negative "don\'t lose nothing" → "don\'t lose anything"', () => {
            expect(applyTermMappings("you don't lose nothing", 'nu pierzi nimic')).to.equal("you don't lose anything");
        });
        it('"he pleasant" → "he liked" (gated on plăcut)', () => {
            expect(applyTermMappings('what he pleasant about the program', 'ce a plăcut'))
                .to.equal('what he liked about the program');
        });
        it('does NOT touch "he pleasant" without plăcut gate', () => {
            expect(applyTermMappings('he pleasant company', 'companie plăcută'.replace('plăcută', 'X')))
                .to.equal('he pleasant company');
        });
        it('"I start" → "I started" gated on "am început"', () => {
            expect(applyTermMappings('When I start secular work', 'Când am început munca laică'))
                .to.equal('When I started secular work');
        });
        it('does NOT touch habitual "I start" without past gate', () => {
            expect(applyTermMappings('I start work at nine', 'încep lucrul la nouă')).to.equal('I start work at nine');
        });
        it('does NOT touch biblical "the fathers" (rule dropped — idiom collision)', () => {
            expect(applyTermMappings('the God of our fathers', 'Dumnezeul părinților noștri'))
                .to.equal('the God of our fathers');
        });
        it('"Redhead" → "Roșca" (gate on sourceNorm, fires even if STT drops ș)', () => {
            expect(applyTermMappings('Redhead, are you smiling now?', 'Roșca zâmbești acum'))
                .to.equal('Roșca, are you smiling now?');
            expect(applyTermMappings('Redhead is here', 'Rosca este aici'))
                .to.equal('Roșca is here');
        });
    });

    describe('past-tense flattening (gated on Romanian past marker)', () => {
        it('"Jehovah change" → "Jehovah changed" when source has "a schimbat"', () => {
            expect(applyTermMappings('but Jehovah change the way he provided guidance', 'Iehova a schimbat modul'))
                .to.equal('but Jehovah changed the way he provided guidance');
        });
        it('does NOT change "Jehovah change" without the past-tense gate', () => {
            expect(applyTermMappings('Jehovah change hearts', 'Iehova schimbă inimi'))
                .to.equal('Jehovah change hearts');
        });
        it('"they need" → "they needed" when source has "aveau nevoie"', () => {
            expect(applyTermMappings('They need faith to accept that', 'ei aveau nevoie de credință'))
                .to.equal('They needed faith to accept that');
        });
        it('does NOT touch "they need" without the past-tense gate', () => {
            expect(applyTermMappings('they need our support today', 'au nevoie de sprijin'))
                .to.equal('they need our support today');
        });
    });

    describe('"a young to" → "a young person to" (persoană dropped by MT)', () => {
        it('fixes "a young to"', () => {
            expect(applyTermMappings('to help a young to make a wise decision', '')).to.equal('to help a young person to make a wise decision');
        });
    });

    describe('past-narrative "and say" → "and said" (Romanian historical present)', () => {
        it('fixes regular past "-ed and say"', () => {
            expect(applyTermMappings('my father kissed me and say "it will pass"', '')).to.equal('my father kissed me and said "it will pass"');
        });
        it('fixes irregular past "took and say"', () => {
            expect(applyTermMappings('he took me in his arms and say let it go', '')).to.equal('he took me in his arms and said let it go');
        });
        it('does NOT alter "come and say" (non-past modal)', () => {
            expect(applyTermMappings('you should come and say hello', '')).to.equal('you should come and say hello');
        });
        it('does NOT alter "-ed to V and say" (infinitive chain)', () => {
            expect(applyTermMappings('he loved to come and say a few words', '')).to.equal('he loved to come and say a few words');
        });
        it('does NOT alter "asked person to V and say" (would invert semantics)', () => {
            expect(applyTermMappings('he asked the brother to stand and say something', '')).to.equal('he asked the brother to stand and say something');
        });
    });

    describe('"everything/something that happen" → "happens" (singular subject agreement)', () => {
        it('fixes "everything that happen"', () => {
            expect(applyTermMappings('everything that happen in your life has to do with me', '')).to.equal('everything that happens in your life has to do with me');
        });
        it('fixes "something that happen"', () => {
            expect(applyTermMappings('something that happen to us', '')).to.equal('something that happens to us');
        });
        it('does NOT alter "things that happen" (plural subject)', () => {
            expect(applyTermMappings('things that happen in life', '')).to.equal('things that happen in life');
        });
    });

    describe('"Na te rog" → "Please don\'t" meaning inversion fix', () => {
        it('fixes "Please don\'t" when source has na as standalone word', () => {
            expect(applyTermMappings("Please don't.", 'Na te rog')).to.equal('Go ahead, please.');
        });
        it('does NOT fix "Please don\'t" without na in source', () => {
            expect(applyTermMappings("Please don't do that", 'Nu face asta')).to.equal("Please don't do that");
        });
    });

    describe('2026-08-09 Sunday review: "joy" as verb (gated on bucur)', () => {
        // v223: only "joy special privileges" is structurally unambiguous; every other slot leaves
        // "joy" alone because it is a valid NOUN there.
        it('does NOT convert "be joy to" (ambiguous with "be a joy to <someone>/behold")', () => {
            expect(applyTermMappings('she continues to be joy to her family', 'ea continuă să fie o bucurie pentru familia ei'))
                .to.equal('she continues to be joy to her family');
        });
        it('"joy special privileges" → "enjoyed special privileges" (past narrative)', () => {
            expect(applyTermMappings('Joseph joy special privileges', 'Iosif se bucura de privilegii speciale'))
                .to.equal('Joseph enjoyed special privileges');
        });
        it('whitelisted subject "God will joy special privileges" → "will enjoy …" (via will-joy rule)', () => {
            expect(applyTermMappings('God will joy special privileges', 'Dumnezeu se va bucura de privilegii'))
                .to.equal('God will enjoy special privileges');
        });
        it('sentence-initial "Joy special privileges" → "Enjoyed …" (case preserved)', () => {
            expect(applyTermMappings('Joy special privileges he received', 'S-a bucurat de privilegii'))
                .to.equal('Enjoyed special privileges he received');
        });
        it('does NOT touch the noun "joy" when source has no bucur (e.g. a person named Joy)', () => {
            expect(applyTermMappings('give the book to Joy', 'dă cartea lui Joy'))
                .to.equal('give the book to Joy');
        });
        // v223 regression guards: "joy" is a valid NOUN after these words — must NOT be verb-ified
        // even with the bucur gate open (the over-broad to/can/modal + joy rules were removed).
        it('does NOT mangle the blessing "May joy be with you all" (gate open)', () => {
            expect(applyTermMappings('May joy be with you all', 'Fie ca bucuria să fie cu voi toți'))
                .to.equal('May joy be with you all');
        });
        it('does NOT mangle the inverted question "Will joy come to those who serve Jehovah?"', () => {
            expect(applyTermMappings('Will joy come to those who serve Jehovah?', 'Se vor bucura cei ce slujesc lui Iehova?'))
                .to.equal('Will joy come to those who serve Jehovah?');
        });
        it('does NOT mangle the noun phrase "the path to joy and peace" (gate open)', () => {
            expect(applyTermMappings('this is the path to joy and peace', 'aceasta e calea spre bucurie și pace'))
                .to.equal('this is the path to joy and peace');
        });
        it('does NOT mangle the question "Can joy be real?" (gate open)', () => {
            expect(applyTermMappings('Can joy be real?', 'Poate bucuria să fie reală?'))
                .to.equal('Can joy be real?');
        });
    });

    describe('2026-08-09 Sunday review: "creator" as verb (gated on crea)', () => {
        it('"did not creator us" → "did not create us"', () => {
            expect(applyTermMappings('God did not creator us to die', 'Dumnezeu nu ne-a creat ca să murim'))
                .to.equal('God did not create us to die');
        });
        it('"was creator" → "was created"', () => {
            expect(applyTermMappings('man was creator in the image of God', 'omul a fost creat după chipul lui Dumnezeu'))
                .to.equal('man was created in the image of God');
        });
        it('"creator us" → "created us"', () => {
            expect(applyTermMappings('God creator us to be happy', 'Dumnezeu ne-a creat să fim fericiți'))
                .to.equal('God created us to be happy');
        });
        it('"didn\'t creator us like robots" → "create"', () => {
            expect(applyTermMappings("he didn't creator us like robots", 'nu ne-a creat ca pe niște roboți'))
                .to.equal("he didn't create us like robots");
        });
        it('does NOT touch the noun "Creator" when source has no crea', () => {
            expect(applyTermMappings('our Creator is loving', 'Făcătorul nostru este iubitor'))
                .to.equal('our Creator is loving');
        });
        it('does NOT invert the noun-title "God was Creator of the universe" (article dropped, gate open)', () => {
            expect(applyTermMappings('God was Creator of the universe', 'Dumnezeu a fost Creatorul universului'))
                .to.equal('God was Creator of the universe');
        });
    });

    describe('2026-08-09 Sunday review: "deserve" → worth (gated on merit)', () => {
        it('"it\'s not deserve it" → "it\'s not worth it"', () => {
            expect(applyTermMappings("it's not deserve it", 'nu merită'))
                .to.equal("it's not worth it");
        });
        it('"is deserve" → "is worthwhile"', () => {
            expect(applyTermMappings('any activity connected with it is deserve', 'orice activitate merită'))
                .to.equal('any activity connected with it is worthwhile');
        });
        it('leaves "deserve the effort" alone (rule dropped — "does not deserve the effort" is valid)', () => {
            expect(applyTermMappings('these two options deserve the effort', 'aceste două opțiuni merită efortul'))
                .to.equal('these two options deserve the effort');
        });
        it('does NOT alter a correct "does not deserve it"', () => {
            expect(applyTermMappings('he does not deserve it', 'nu merită asta'))
                .to.equal('he does not deserve it');
        });
    });

    describe('2026-08-09 Sunday review: "Careful" noun → "care" (gated on grij)', () => {
        it('"great Careful" → "great care"', () => {
            expect(applyTermMappings('take great Careful of the garden', 'ai mare grijă de grădină'))
                .to.equal('take great care of the garden');
        });
        it('"so much Careful" → "so much care"', () => {
            expect(applyTermMappings('so much Careful and consideration', 'atâta grijă și considerație'))
                .to.equal('so much care and consideration');
        });
        it('does NOT touch "be careful" (lowercase, and no grij gate)', () => {
            expect(applyTermMappings('you must be careful', 'trebuie să fii atent'))
                .to.equal('you must be careful');
        });
        it('does NOT touch lowercase "more careful analysis" even with the grij gate open', () => {
            expect(applyTermMappings('we need more careful analysis', 'avem nevoie de mai multă grijă'))
                .to.equal('we need more careful analysis');
        });
    });

    describe('2026-08-09 Sunday review: noun-subject "seen" → "saw"', () => {
        it('"his brothers seen that" → "his brothers saw that"', () => {
            expect(applyTermMappings('when his brothers seen that their father loved him', 'când frații lui au văzut că tatăl îl iubea'))
                .to.equal('when his brothers saw that their father loved him');
        });
        it('does NOT touch "the brothers have seen"', () => {
            expect(applyTermMappings('the brothers have seen the vision', 'frații au văzut viziunea'))
                .to.equal('the brothers have seen the vision');
        });
        it('does NOT touch inverted "Have the brothers seen …?" (auxiliary lookbehind)', () => {
            expect(applyTermMappings('Have the brothers seen this proof?', 'Au văzut frații dovada?'))
                .to.equal('Have the brothers seen this proof?');
        });
    });

    // ── 2026-09-17 Thursday review (v229) ─────────────────────────────────────────
    // Every positive case below is verbatim production output from the 09-17 meeting.

    describe('2026-09-17 Thursday: "aproape de" → "near" (Psalm 145:18 theme scripture)', () => {
        it('"Jehovah is almost to all who call" → "near to all"', () => {
            expect(applyTermMappings('Jehovah is almost to all who call upon him', 'Iehova este aproape de toți cei ce îl cheamă'))
                .to.equal('Jehovah is near to all who call upon him');
        });
        it('"proved to be almost to the brothers" → "near to the brothers"', () => {
            expect(applyTermMappings('Jehovah proved to be almost to the brothers and sisters', 'Iehova s-a dovedit a fi aproape de frații și surorile'))
                .to.equal('Jehovah proved to be near to the brothers and sisters');
        });
        it('preserves capitalisation of a sentence-initial "Almost to"', () => {
            expect(applyTermMappings('Almost to all who call upon him', 'aproape de toți cei ce îl cheamă'))
                .to.equal('Near to all who call upon him');
        });
        it('segment truncated mid-verse: "Jehovah is almost" → "Jehovah is near"', () => {
            expect(applyTermMappings('Psalm 145:18 Jehovah is almost', 'Psalmul 145 cu 18 Iehova este aproape de'))
                .to.equal('Psalm 145:18 Jehovah is near');
        });
        it('does NOT touch "almost 90 years" — aproape with a number really means almost', () => {
            expect(applyTermMappings('almost 90 years old', 'aproape 90 de ani'))
                .to.equal('almost 90 years old');
        });
        it('does NOT touch "almost to" when the source has no "aproape de"', () => {
            expect(applyTermMappings('we are almost to the end', 'suntem aproape la sfârșit'))
                .to.equal('we are almost to the end');
        });
        it('does NOT rewrite a truncated "is almost" when the source does not end in "aproape de"', () => {
            expect(applyTermMappings('the work is almost', 'lucrarea este aproape gata'))
                .to.equal('the work is almost');
        });
    });

    describe('2026-09-17 Thursday: noun-subject "seen" with a modifier ("half brothers")', () => {
        it('"his half brothers seen that" → "saw"', () => {
            expect(applyTermMappings('when his half brothers seen that Jacob loved him', 'când frații săi vitregi au văzut că Iacob îl iubea'))
                .to.equal('when his half brothers saw that Jacob loved him');
        });
        it('hyphenated "half-brothers seen" → "saw"', () => {
            expect(applyTermMappings('his half-brothers seen it', 'frații vitregi au văzut'))
                .to.equal('his half-brothers saw it');
        });
        it('does NOT touch inverted "Have his half brothers seen …?"', () => {
            expect(applyTermMappings('Have his half brothers seen this?', 'Au văzut frații vitregi asta?'))
                .to.equal('Have his half brothers seen this?');
        });
    });

    describe('2026-09-17 Thursday: "has creator" → "has created" (gated on crea)', () => {
        it('"has creator some relief committees" → "has created"', () => {
            expect(applyTermMappings("Jehovah's Organization on earth has creator some relief committees", 'organizația lui Iehova a creat unele comitete de ajutorare'))
                .to.equal("Jehovah's Organization on earth has created some relief committees");
        });
        it('does NOT touch "has a creator" (article present)', () => {
            expect(applyTermMappings('the universe has a creator', 'universul a fost creat'))
                .to.equal('the universe has a creator');
        });
        it('does NOT touch "has creator" when the source has no crea', () => {
            expect(applyTermMappings('it has creator rights', 'are drepturi de autor'))
                .to.equal('it has creator rights');
        });
    });

    describe('2026-09-17 Thursday: "is use <obj>" → "uses" (gated on folos)', () => {
        it('"Jehovah is use you to fulfill" → "Jehovah uses you"', () => {
            expect(applyTermMappings('Jehovah is use you to fulfill the promise', 'Iehova se folosește de voi pentru a împlini promisiunea'))
                .to.equal('Jehovah uses you to fulfill the promise');
        });
        it('does NOT touch "what is the use of it"', () => {
            expect(applyTermMappings('what is the use of it', 'la ce folosește'))
                .to.equal('what is the use of it');
        });
    });

    describe('2026-09-17 Thursday: "is care of" → "cares for" (gated on grij)', () => {
        it('"Jehovah is care of his people" → "cares for"', () => {
            expect(applyTermMappings('Jehovah is care of his people', 'Iehova are grijă de poporul său'))
                .to.equal('Jehovah cares for his people');
        });
        it('does NOT touch "in care of" (mail address phrase)', () => {
            expect(applyTermMappings('send it in care of the elders', 'trimite-l în grija bătrânilor'))
                .to.equal('send it in care of the elders');
        });
    });

    describe('2026-09-17 Thursday: "mai târziu" → "later" not "late" (gated on tarziu)', () => {
        it('clause-initial "Late," → "Later,"', () => {
            expect(applyTermMappings('who were passing through. Late, his brothers lied to Jacob', 'care treceau prin zonă mai târziu frații săi l-au mințit pe Iacob'))
                .to.equal('who were passing through. Later, his brothers lied to Jacob');
        });
        it('"flee again late" → "again later"', () => {
            expect(applyTermMappings('had to flee again late', 'au trebuit să fugă din nou mai târziu'))
                .to.equal('had to flee again later');
        });
        it('"she late showed it" → "she later showed it"', () => {
            expect(applyTermMappings('she late showed it to Potiphar', 'mai târziu ea i l-a arătat lui Potifar'))
                .to.equal('she later showed it to Potiphar');
        });
        it('does NOT touch "he was late for the meeting" (gate open)', () => {
            expect(applyTermMappings('he was late for the meeting', 'a întârziat, mai târziu a venit'))
                .to.equal('he was late for the meeting');
        });
        it('does NOT touch "Late," when the source has no târziu', () => {
            expect(applyTermMappings('Late, at night', 'Noaptea'))
                .to.equal('Late, at night');
        });
        // QA v229: bare "târziu" really means "late" — only "mai târziu" means "later".
        it('does NOT touch "he was again late" when the source is bare "târziu" (late, not later)', () => {
            expect(applyTermMappings('he was again late for the meeting', 'a ajuns din nou târziu la întrunire'))
                .to.equal('he was again late for the meeting');
        });
        it('does NOT touch "was again late" even when "mai târziu" opens the gate (be-verb lookbehind)', () => {
            expect(applyTermMappings('he was again late for the meeting', 'mai târziu a ajuns din nou târziu'))
                .to.equal('he was again late for the meeting');
        });
        it('does NOT touch a fronted tardy "Late, as always, he apologized" (bare târziu)', () => {
            expect(applyTermMappings('Late, as always, he apologized', 'Târziu, ca de obicei, și-a cerut scuze'))
                .to.equal('Late, as always, he apologized');
        });
        it('does NOT touch "arrived again late" when the tardy sense comes from "întârziat" plus an unrelated "mai târziu"', () => {
            expect(applyTermMappings('he arrived again late to the meeting, but later things changed',
                'a ajuns din nou întârziat la întrunire, dar mai târziu lucrurile s-au schimbat'))
                .to.equal('he arrived again late to the meeting, but later things changed');
        });
        it('does NOT touch a tardy "arrived again late" when the segment ALSO has an unrelated "mai târziu"', () => {
            expect(applyTermMappings('he arrived again late, but later things changed',
                'a ajuns din nou târziu la întrunire, dar mai târziu lucrurile s-au schimbat'))
                .to.equal('he arrived again late, but later things changed');
        });
    });

    describe('2026-09-17 Thursday: ungrammatical quantifiers', () => {
        it('"more and many people" → "more and more people"', () => {
            expect(applyTermMappings('more and many people are being forced to leave', 'tot mai mulți oameni sunt forțați să plece'))
                .to.equal('more and more people are being forced to leave');
        });
        it('"more many 40% of" → "more than 40% of"', () => {
            expect(applyTermMappings('fled their homes, more many 40% of', 'adică mai multe 40% din'))
                .to.equal('fled their homes, more than 40% of');
        });
        it('does NOT touch "more than many expected"', () => {
            expect(applyTermMappings('more than many expected', 'mai mult decât se aștepta'))
                .to.equal('more than many expected');
        });
    });

    describe('2026-09-17 Thursday: broken predicates', () => {
        it('"to keep us life" → "to keep us alive"', () => {
            expect(applyTermMappings('God sent me here before you to keep us life', 'Dumnezeu m-a trimis ca să rămânem în viață'))
                .to.equal('God sent me here before you to keep us alive');
        });
        it('"could feel safety" → "could feel safe"', () => {
            expect(applyTermMappings('a place where we could feel safety', 'un loc în care să ne simțim în siguranță'))
                .to.equal('a place where we could feel safe');
        });
        it('does NOT touch "we feel safety is important"', () => {
            expect(applyTermMappings('we feel safety is important', 'simțim că siguranța e importantă'))
                .to.equal('we feel safety is important');
        });
        it('does NOT alter the idiom "would feel safety in numbers"', () => {
            expect(applyTermMappings('people would feel safety in numbers', 'oamenii s-ar simți în siguranță'))
                .to.equal('people would feel safety in numbers');
        });
        it('"couldn\'t do nothing" → "couldn\'t do anything"', () => {
            expect(applyTermMappings("but he couldn't do nothing", 'dar el nu putea să facă nimic'))
                .to.equal("but he couldn't do anything");
        });
        it('"character can be see best" → "can be seen"', () => {
            expect(applyTermMappings('character can be see best in the moments', 'caracterul se poate vedea cel mai bine'))
                .to.equal('character can be seen best in the moments');
        });
        it('"when we speaks about" → "we speak"', () => {
            expect(applyTermMappings('the first time when we speaks about', 'prima dată când se vorbește despre'))
                .to.equal('the first time when we speak about');
        });
        it('"is in lead of everything" → "is in charge of"', () => {
            expect(applyTermMappings('Jehovah is in lead of everything', 'Iehova conduce totul'))
                .to.equal('Jehovah is in charge of everything');
        });
        it('"when we true forgive" → "truly forgive"', () => {
            expect(applyTermMappings('when we true forgive', 'când iertăm cu adevărat'))
                .to.equal('when we truly forgive');
        });
    });

    describe('2026-09-17 Thursday: bare verb where past tense is required', () => {
        it('"he trust that" → "he trusted that" (gated on incredere)', () => {
            expect(applyTermMappings('he trust that Jehovah would be with him', 'el avea încredere că Iehova îi e alături'))
                .to.equal('he trusted that Jehovah would be with him');
        });
        it('does NOT touch plural "they trust that"', () => {
            expect(applyTermMappings('they trust that Jehovah cares', 'au încredere că Iehova are grijă'))
                .to.equal('they trust that Jehovah cares');
        });
        it('clause-final "he need." → "he needed."', () => {
            expect(applyTermMappings('the doctors and specialists he need.', 'doctorii și specialiștii de care avea nevoie'))
                .to.equal('the doctors and specialists he needed.');
        });
        it('does NOT touch "he need not worry"', () => {
            expect(applyTermMappings('he need not worry', 'nu trebuie să-și facă griji'))
                .to.equal('he need not worry');
        });
        it('does NOT guess past tense for "he need." without a Romanian past marker', () => {
            expect(applyTermMappings('the specialists he need.', 'specialiștii de care are nevoie'))
                .to.equal('the specialists he need.');
        });
        it('"his life change overnight" → "changed" (gated on schimbat)', () => {
            expect(applyTermMappings('his life change overnight', 'viața lui s-a schimbat peste noapte'))
                .to.equal('his life changed overnight');
        });
        it('"Joseph\'s life change from" → "changed"', () => {
            expect(applyTermMappings("Joseph's life change from a much loved son", 'viața lui Iosif s-a schimbat'))
                .to.equal("Joseph's life changed from a much loved son");
        });
        it('does NOT touch the noun phrase "his life change was sudden"', () => {
            expect(applyTermMappings('his life change was sudden', 'viața lui s-a schimbat brusc'))
                .to.equal('his life change was sudden');
        });
        it('does NOT touch "his life change" when the source has no schimbat', () => {
            expect(applyTermMappings('his life change overnight', 'viața lui'))
                .to.equal('his life change overnight');
        });
        it('"Alina\'s status change not all at once" → "changed" (verbatim 09-17 output)', () => {
            expect(applyTermMappings("Alina's status change not all at once", 's-a schimbat statutul nu dintr-o dată'))
                .to.equal("Alina's status changed not all at once");
        });
        it('does NOT touch plural present "their lives change when…" (valid English)', () => {
            expect(applyTermMappings('their lives change when they learn the truth', 'viețile lor s-au schimbat'))
                .to.equal('their lives change when they learn the truth');
        });
        it('does NOT touch the noun phrase "her status change request"', () => {
            expect(applyTermMappings('she filed her status change request', 's-a schimbat ceva'))
                .to.equal('she filed her status change request');
        });
        it('"Joseph\'s life change always from" → "changed" (verbatim 09-17 output)', () => {
            expect(applyTermMappings("Joseph's life change always from his father's house", 'viața lui Iosif s-a schimbat mereu'))
                .to.equal("Joseph's life changed always from his father's house");
        });
        it('does NOT touch the noun phrase "his life change so far has been remarkable"', () => {
            expect(applyTermMappings('his life change so far has been remarkable', 'viața lui s-a schimbat'))
                .to.equal('his life change so far has been remarkable');
        });
        it('does NOT touch the noun phrase "his life change dramatically improved things"', () => {
            expect(applyTermMappings('his life change dramatically improved things', 'viața lui s-a schimbat'))
                .to.equal('his life change dramatically improved things');
        });
        it('does NOT touch the noun phrase "his life change not only affected him"', () => {
            expect(applyTermMappings('his life change not only affected him', 'viața lui s-a schimbat'))
                .to.equal('his life change not only affected him');
        });
        it('"they start to envy" → "started" (gated on au început)', () => {
            expect(applyTermMappings('they start to envy him', 'au început să-l invidieze'))
                .to.equal('they started to envy him');
        });
        it('does NOT touch "they start to" without au început', () => {
            expect(applyTermMappings('they start to sing', 'încep să cânte'))
                .to.equal('they start to sing');
        });
        it('"no one see him" → "no one saw him" (gated on vedea)', () => {
            expect(applyTermMappings('he was young no one see him', 'era tânăr, nu-l vedea nimeni'))
                .to.equal('he was young no one saw him');
        });
        it('does NOT touch "no one see" when the source has no vedea/văzut', () => {
            expect(applyTermMappings('let no one see it', 'să nu observe nimeni'))
                .to.equal('let no one see it');
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// repairEnglish
// ---------------------------------------------------------------------------
describe('repairEnglish', () => {
    [
        ['the Giliad class', 'the Gilead class'],
        ['How Moses knew Jehovah was mad.', 'How Moses knew Jehovah was angry.'],
        ['God got really mad at them', 'God got really angry at them'],
    ].forEach(([heard, sent]) => it(heard, () => expect(repairEnglish(heard)).to.equal(sent)));
    ['David pretended to be mad.', 'Many said Jesus was mad and had a demon.', 'They said God was made known', 'Moses made Jehovah mad', 'She got mad.', 'God made everything']
        .forEach(text => it(`leaves "${text}"`, () => expect(repairEnglish(text)).to.equal(text)));
});

// ---------------------------------------------------------------------------
// verifyReligiousTerms
// ─────────────────────────────────────────────────────────────────────────────
describe('verifyReligiousTerms', () => {

    describe('passthrough for non-Romanian targets', () => {
        it('does nothing when targetLang is "en"', () => {
            const text = 'We love Jehova and his Biblie';
            expect(verifyReligiousTerms(text, 'jehovah bible', 'en')).to.equal(text);
        });

        it('does nothing when targetLang is "fr"', () => {
            const text = 'Jehova est notre Seigneur';
            expect(verifyReligiousTerms(text, 'jehovah', 'fr')).to.equal(text);
        });
    });

    describe('Romanian term correction', () => {
        it('Jehova → Iehova when "jehovah" in source', () => {
            expect(verifyReligiousTerms('Jehova ne iubește', 'Jehovah loves us', 'ro'))
                .to.equal('Iehova ne iubește');
        });

        it('Iehvoa → Iehova (typo variant)', () => {
            expect(verifyReligiousTerms('Iehvoa este bun', 'jehovah', 'ro'))
                .to.equal('Iehova este bun');
        });

        it('Ievhova → Iehova (transposition variant)', () => {
            expect(verifyReligiousTerms('Ievhova ne ajută', 'jehovah', 'ro'))
                .to.equal('Iehova ne ajută');
        });

        const cases = [
            ['Jesus Christ', 'Iisus Hristos', 'Isus Cristos'],
            ['Satan the Devil', 'Satana diavolul', 'Satan Diavolul'],
            ["Satan's world", 'lumea Satanei', 'lumea lui Satan'],
            ["the Devil's influence", 'influența diavolului', 'influența Diavolului'],
            ['God calls us', 'Dumnezău ne cheamă', 'Dumnezeu ne cheamă'],
            ['Read Revelation 21', 'Citiți Apocalipsa 21', 'Citiți Revelația 21'],
            ['the book of Revelation', 'cartea Apocalipsei', 'cartea Revelației'],
            ["King of God's Kingdom", 'Regele Împărăției lui Dumnezeu', 'Regele Regatului lui Dumnezeu'],
            ['Kingdom of the heavens', 'Împărăția cerurilor', 'Regatul cerurilor'],
            ['a hope in heaven', 'o speranță în rai, raiul', 'o speranță în cer, cerul'],
            ['part of the meeting', 'partea întâlnirii', 'partea întrunirii'],
            ['Meetings help us', 'Întâlnirile ne ajută', 'Întrunirile ne ajută'],
            ['the great tribulation', 'Marele necaz', 'Necazul cel mare'],
            ['The ministerial servants', 'Slujitorii ministeriali', 'Slujitorii auxiliari'],
            ['a ministerial servant', 'un slujitor ministerial', 'un slujitor auxiliar'],
            ['the circuit assembly', 'la adunarea de circumscripție', 'la congresul de circumscripție'],
            ['the regional convention', 'la convenția regională de la', 'la congresul regional de la'],
            ['the regional convention program', 'programul convenției regionale', 'programul congresului regional'],
            ['Sing song number 45', 'Cântați cântecul numărul 45', 'Cântați cântarea numărul 45'],
            ['you leave Gilead', 'părăsiți Gilead-ul', 'părăsiți Galaadul'],
            ['A Gilead graduation', 'Absolvirea Universității Gilead', 'Absolvirea Școlii Galaad'],
            ['Gilead', 'Universitatea Gilead, diploma liceului Gilead', 'Școala Galaad, diploma Școlii Galaad'],
            ['the Gilead class', 'clasa Gilead', 'clasa Galaad'],
            ['new assignments', 'în noi misiuni, misiunile, misiunii, misiunea, o misiune', 'în noi repartiții, repartițiile, repartiției, repartiția, o repartiție'],
            ['in the field ministry', 'în ministerul de teren', 'în lucrarea de predicare'],
            ['in the ministry', 'în minister', 'în lucrarea de predicare'],
            ['The Life and Ministry Meeting', 'Întrunirea „Viața și predicarea”', 'Întrunirea „Viața creștină și predicarea”'],
        ];
        for (const [source, from, to] of cases) {
            it(`${from} → ${to}`, () => expect(verifyReligiousTerms(from, source, 'ro')).to.equal(to));
        }
    });

    describe('no false replacements', () => {
        it('does not replace when trigger term absent from source', () => {
            // "jehovah" not in source → no replacement
            const text = 'Jehova ne binecuvântează';
            expect(verifyReligiousTerms(text, 'God loves us', 'ro')).to.equal(text);
        });

        it('leaves words that are already right, and words that merely contain a term', () => {
            for (const text of [
                'Satan Diavolul este real, iar Regatul lui Dumnezeu va domni în cer.',
                'Cercetăm ce îi cerem lui Dumnezeu. Credința și rugăciunea ne ajută.',
                'Isus Cristos, o Biblie, din Biblie, traiul, raion, mă întâlnesc, împărăția este mare',
            ]) {
                expect(verifyReligiousTerms(text, 'Satan the Devil God heaven kingdom faith prayer Bible Jesus Christ meeting', 'ro')).to.equal(text);
            }
        });

        const same = [
            ['the life and ministry of Jesus', 'viața și lucrarea lui Isus'],
            ["God's Kingdom is real", 'Împărăția lui Dumnezeu este reală'],
            ['the circuit assembly was wonderful', 'Adunarea de circumscripție a fost foarte minunată'],
            ['the regional convention will be held', 'Convenția regională va fi ținută în iulie'],
            ['our ministry is important', 'ministerul nostru este important'],
            ['a new ministry', 'noul minister, un minister, în minister nou'],
            ['his ministry on earth', 'în ministerul pământesc'],
            ['the Ministry of Health', 'din Ministerul Sănătății'],
            ['Gilead was founded', 'Liceul Galaad a fost înființat'],
            ['the mission and the assignment', 'misiunea'],
            ['song number 45 is beautiful', 'Cântecul numărul 45 este frumos'],
            ["this meeting: Jesus' meeting with the woman", 'întâlnirea lui Isus cu femeia'],
            ['I enjoy meeting new people', 'Îmi place întâlnirea cu oameni noi'],
        ];
        for (const [source, text] of same) {
            it(`leaves "${text}"`, () => expect(verifyReligiousTerms(text, source, 'ro')).to.equal(text));
        }

        it('still changes them when nothing agrees with the old gender', () => {
            const fix = (text) => verifyReligiousTerms(text, "God's Kingdom, circuit assembly, regional convention, song", 'ro');
            expect(fix('Împărăția lui Dumnezeu este aproape')).to.equal('Regatul lui Dumnezeu este aproape');
            expect(fix('Adunarea de circumscripție va avea loc sâmbătă')).to.equal('Congresul de circumscripție va avea loc sâmbătă');
            expect(fix('Cântecul 45 și rugăciunea')).to.equal('Cântarea 45 și rugăciunea');
        });

        it('keeps "rai" when paradise is spoken of', () => {
            expect(verifyReligiousTerms('raiul pe pământ', 'paradise under the heavens', 'ro')).to.equal('raiul pe pământ');
        });

        it('does not do partial word matches (word boundary check)', () => {
            // "godly" contains "god" but must not trigger the "god" fix
            const text = 'diavol este prezent';
            expect(verifyReligiousTerms(text, 'godly behaviour', 'ro')).to.equal(text);
        });
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// preserveSourceNumbers
// ─────────────────────────────────────────────────────────────────────────────
describe('preserveSourceNumbers', () => {

    it('returns translated unchanged when source has no numbers', () => {
        expect(preserveSourceNumbers('Hello world', 'Hello world translated')).to.equal(
            'Hello world translated'
        );
    });

    it('preserves a simple integer from source', () => {
        expect(preserveSourceNumbers('psalm 23', 'psalm 24')).to.equal('psalm 23');
    });

    it('preserves decimal numbers from source', () => {
        expect(preserveSourceNumbers('rata de 3,5%', 'rate of 3.8%')).to.equal('rate of 3,5%');
    });

    it('does NOT replace Romanian thousands separator (68.128 → stays as 68,128 in English)', () => {
        // Romanian "68.128" = 68,128 in English; Google correctly converts to "68,128"
        // We must NOT restore the dot-format back (would make English readers see a decimal)
        const result = preserveSourceNumbers('68.128 de frați', '68,128 brothers');
        expect(result).to.equal('68,128 brothers');
    });

    it('does NOT replace multi-group Romanian thousands (1.234.567)', () => {
        const result = preserveSourceNumbers('1.234.567 de membri', '1,234,567 members');
        expect(result).to.equal('1,234,567 members');
    });

    it('preserves year numbers (non-thousands)', () => {
        const result = preserveSourceNumbers('în 2024', 'in 2025');
        expect(result).to.equal('in 2024');
    });

    it('restores numbers positionally when a value repeats in the translation', () => {
        // Regression: source [3,5] vs translation [3,3]. The 2nd source number (5)
        // must land on the 2nd translated number, not clobber the first "3".
        expect(preserveSourceNumbers('3 versete și 5 capitole', '3 verses and 3 chapters'))
            .to.equal('3 verses and 5 chapters');
    });

    it('restores two distinct numbers in order', () => {
        expect(preserveSourceNumbers('psalm 23 și 24', 'psalm 25 and 26'))
            .to.equal('psalm 23 and 24');
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// preserveDates
// ─────────────────────────────────────────────────────────────────────────────
describe('preserveDates', () => {

    it('returns translated unchanged when source has no date', () => {
        expect(preserveDates('Hello world', 'Hello world')).to.equal('Hello world');
    });

    it('restores missing month in translated output', () => {
        // Google dropped "martie" from translation
        const result = preserveDates(
            'conferința din 15 martie 2024',
            'the conference on 15 2024'
        );
        expect(result).to.equal('the conference on 15 martie 2024');
    });

    it('leaves translation unchanged when month already present', () => {
        const result = preserveDates(
            'în 10 ianuarie 2023',
            'on January 10, 2023'
        );
        // Month already present ("January") → no change
        expect(result).to.equal('on January 10, 2023');
    });

    it('handles Romanian diacritic month names in source', () => {
        const result = preserveDates(
            'adunarea din 3 septembrie 2025',
            'the meeting on 3 2025'
        );
        expect(result).to.equal('the meeting on 3 septembrie 2025');
    });
});

// ─── v217: 2026-07-26 deep-dive second-pass fixes ─────────────────────────

describe('applyTermMappings — v217 fixes', () => {
    const T = (text, src = '') => applyTermMappings(text, src);

    // Homa → Jehovah
    it('replaces "Homa" with "Jehovah" when source contains "Homa"', () => {
        expect(T("Homa's thoughts can become our thoughts", 'gândurile lui Homa pot deveni')).to.equal("Jehovah's thoughts can become our thoughts");
    });
    it('replaces bare "Homa" in output', () => {
        expect(T('we thank Homa for his care', 'mulțumim lui Homa')).to.equal('we thank Jehovah for his care');
    });
    it('does not touch "Homa" when source does not contain it', () => {
        expect(T('we thank Homa', 'mulțumim')).to.equal('we thank Homa');
    });

    // Hopa → Oops catch
    it('replaces "Oops" with "Jehovah" when source contains "Hopa"', () => {
        expect(T('How does he offer us comfort Oops', 'Cum ne oferă Hopa mângâiere')).to.equal('How does he offer us comfort Jehovah');
    });

    // P4: differently → different before nouns
    it('replaces "differently" with "different" before a noun', () => {
        expect(T('we have differently situations', '')).to.equal('we have different situations');
    });
    it('replaces "differently" before adjective+noun', () => {
        expect(T('differently biblical characters', '')).to.equal('different biblical characters');
    });
    it('replaces "differently" before "ages"', () => {
        expect(T('friends of differently ages', '')).to.equal('friends of different ages');
    });
    it('does NOT replace "differently" before "from"', () => {
        expect(T('done differently from before', '')).to.equal('done differently from before');
    });
    it('does NOT replace "differently" before a past participle', () => {
        expect(T('done differently situated', '')).to.equal('done differently situated');
    });
    it('does NOT replace "differently" before "to"', () => {
        expect(T('respond differently to stress', '')).to.equal('respond differently to stress');
    });

    // Scripture citation "N with M" → "N:M"
    it('converts "Romans 14 through 12" to "Romans 14:12" (2026-11-19 row 54)', () => {
        expect(T('What Romans 14 through 12 says', 'Ce romani 14 cu 12 spune')).to.equal('What Romans 14:12 says');
    });
    it('keeps a genuine English "10 through 20" that the source did not join with "cu"', () => {
        expect(T('read verses 10 through 20 and Psalm 94 with 19', 'citiți versetele 10 până la 20 și Psalmul 94 cu 19'))
            .to.equal('read verses 10 through 20 and Psalm 94:19');
    });
    it('converts "Psalm 94 with 19" to "Psalm 94:19" when source has cu pattern', () => {
        expect(T('Psalm 94 with 19', 'Psalmul 94 cu 19')).to.equal('Psalm 94:19');
    });
    it('converts "Galatians 6 with 5" to "Galatians 6:5" when source has cu pattern', () => {
        expect(T('Galatians 6 with 5', 'Galateni 6 cu 5')).to.equal('Galatians 6:5');
    });
    it('converts "Isaiah 41 with 10" to "Isaiah 41:10" when source has cu pattern', () => {
        expect(T('in Isaiah 41 with 10 we read', 'Isaia 41 cu 10')).to.equal('in Isaiah 41:10 we read');
    });
    it('leaves already-formatted citation unchanged', () => {
        expect(T('Psalm 94:19', 'Psalmul 94 cu 19')).to.equal('Psalm 94:19');
    });
    it('does NOT convert "N with M" when source has no "digit cu digit" pattern', () => {
        expect(T('he divided it into 2 with 3 equal parts', 'l-a împărțit în 2 și 3 egale')).to.equal('he divided it into 2 with 3 equal parts');
    });

    // "second cold" → "2 Kings"
    it('replaces "second cold" with "2 Kings"', () => {
        expect(T('we read the second cold 19:35', '')).to.equal('we read the 2 Kings 19:35');
    });
    it('combines "second cold" and citation rules: "second cold 19 with 35"', () => {
        expect(T('we read the second cold 19 with 35', 'a doua reci 19 cu 35')).to.equal('we read the 2 Kings 19:35');
    });

    // Verb agreement: Promise/promises
    it('fixes "Jehovah Promise" to "Jehovah promises"', () => {
        expect(T('Jehovah Promise us that he cares', '')).to.equal('Jehovah promises us that he cares');
    });
    it('fixes "He promise" to "He promises"', () => {
        expect(T('He promise to continue to sustain us', '')).to.equal('He promises to continue to sustain us');
    });
    it('does NOT change "He promised" (already past tense)', () => {
        expect(T('He promised us', '')).to.equal('He promised us');
    });
    it('does NOT change "He promises" (already correct)', () => {
        expect(T('He promises us', '')).to.equal('He promises us');
    });

    // Verb agreement: Jehovah support/supports
    it('fixes "Jehovah support" to "Jehovah supports"', () => {
        expect(T('Jehovah support us through our friends', '')).to.equal('Jehovah supports us through our friends');
    });
    it('does NOT change "Jehovah supported"', () => {
        expect(T('Jehovah supported us', '')).to.equal('Jehovah supported us');
    });

    // "who care of us" → "who cares for us"
    it('fixes "who care of us"', () => {
        expect(T('We thank Jehovah who care of us', '')).to.equal('We thank Jehovah who cares for us');
    });

    // Missing possessive: "Jehovah servants"
    it('fixes "Jehovah servants" to "Jehovah\'s servants"', () => {
        expect(T("Jehovah servants can feel overwhelmed", '')).to.equal("Jehovah's servants can feel overwhelmed");
    });
    it('fixes "Jehovah servant" singular', () => {
        expect(T("Jehovah servant Hannah", '')).to.equal("Jehovah's servant Hannah");
    });
    it('does NOT modify "Jehovah\'s servants" (already correct)', () => {
        expect(T("Jehovah's servants", '')).to.equal("Jehovah's servants");
    });

    // "was full with" → "was filled with"
    it('fixes "was full with bitterness"', () => {
        expect(T('Hannah was full with bitterness', '')).to.equal('Hannah was filled with bitterness');
    });

    // "Will We Ever Joy" → "Will We Ever Enjoy"
    it('fixes "Will We Ever Joy True Justice?"', () => {
        expect(T('Will We Ever Joy True Justice?', '')).to.equal('Will We Ever Enjoy True Justice?');
    });

    // "are happen" → "are happening"
    it('fixes "are happen" to "are happening"', () => {
        expect(T('How many good things are happen in our life', '')).to.equal('How many good things are happening in our life');
    });

    // Mid-sentence "Decision" → "decision"
    it('lowercases "the Decision" mid-sentence', () => {
        expect(T('the Decision to pursue additional training', '')).to.equal('the decision to pursue additional training');
    });
    it('lowercases "a Decision"', () => {
        expect(T('making a Decision is personal', '')).to.equal('making a decision is personal');
    });
    it('does NOT lowercase "The Decision" at sentence start (capital The not matched)', () => {
        // The regex pattern only matches lowercase article forms: the|a|this|that|an
        // "The Decision" starts with capital "The" which is not in the alternation (no /i flag)
        expect(T('The Decision was made by the elders', '')).to.equal('The Decision was made by the elders');
    });
    it('does NOT change modal + Decision (handled by earlier rule)', () => {
        // "will Decision" → "will decide" (existing rule on line 141)
        expect(T('they will Decision', '')).to.equal('they will decide');
    });

    // P6: Jesus learned → taught
    it('fixes "Jesus also learned his listeners"', () => {
        expect(T('Jesus also learned his listeners not to worry', '')).to.equal('Jesus also taught his listeners not to worry');
    });
    it('fixes "Jesus learned his listeners" without "also"', () => {
        expect(T('Jesus learned his listeners in Galilee', '')).to.equal('Jesus taught his listeners in Galilee');
    });

    // "the verse say" → "the verse says"
    it('fixes "as the verse say"', () => {
        expect(T('as the verse say', '')).to.equal('as the verse says');
    });

    // "and start to pray" → "and started to pray"
    it('fixes "and start to pray" in past narrative', () => {
        expect(T('Hannah was full with bitterness and started to pray', '')).to.equal('Hannah was filled with bitterness and started to pray');
    });
    it('fixes "and start to pray" → "and started to pray"', () => {
        expect(T('she wept and start to pray', '')).to.equal('she wept and started to pray');
    });

    // instruire: or skating
    it('fixes "additional training or skating" when source has instruire', () => {
        expect(T('additional training or skating', 'instruire suplimentară')).to.equal('additional training');
    });
    it('fixes "additional education or skating" when source has instruire', () => {
        expect(T('additional education or skating', 'instruire suplimentară')).to.equal('additional training');
    });
    it('does NOT change "or skating" without instruire in source', () => {
        expect(T('additional training or skating', '')).to.equal('additional training or skating');
    });

    // instruire: inspired by a higher power
    it('fixes "inspired by a higher power" when source has instruire', () => {
        expect(T('whether they might be inspired by a higher power', 'instruire superioară')).to.equal('whether they might be higher education');
    });
    it('does NOT change "inspired by a higher power" without instruire in source', () => {
        expect(T('inspired by a higher power', '')).to.equal('inspired by a higher power');
    });
});


// v234: fixes from the 2026-11-15 Sunday meeting review.
describe('normalizeSourceForMT — STT mishearing repairs (2026-11-15)', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    const cases = [
        ['spiritul lunii ne influențează', 'spiritul lumii ne influențează'],
        ['ce înseamnă adult e spiritual', 'ce înseamnă adulter spiritual'],
        ['cât este detoxic', 'cât este de toxic'],
        ['un tub de veghe', 'un turn de veghe'],
        ['un pervelagiu mare', 'un privilegiu mare'],
        ['în concreția creștină', 'în congregația creștină'],
        ['fătă ce vrei', 'fă ce vrei'],
        ['2:00 aspecte', 'două aspecte'],
        ['coran cu Avraam', 'contemporan cu Avraam'],
        ['Cine a cucerit pastile acum', 'Cine a cucerit Bastilia acum'],
        ['Isus ținuta de Fratele Ion', 'Discursul ținut de Fratele Ion'],
        ['Ăă sclavul fidel', 'sclavul fidel'],
        // 2026-11-19 (Judges 4 / inactive ones)
        ['un țăruș de porc și un ciocan', 'un țăruș de cort și un ciocan'],
        ['un țăruș de copt', 'un țăruș de cort'],
        ['înfipt sărutul bătându l', 'înfipt țărușul bătându l'],
        ['să înfigem perușul', 'să înfigem țărușul'],
        ['a ales să stea departe a lui Iehova', 'a ales să stea de partea lui Iehova'],
        ['să li se potrivească dușmanilor', 'să li se împotrivească dușmanilor'],
        ['în saună 37 cu 10', 'în Psalmul 37 cu 10'],
        ['susținem condenția', 'susținem campania'],
        ['aluat în mână un țăruș', 'a luat în mână un țăruș'],
        ['instrumentele simple a futut doborî', 'instrumentele simple a putut doborî'],
        ['din cartea judecător', 'din cartea Judecători'],
        ['cartea plângerii de nu', 'cartea Plângerile de nu'],
        ['Iehova este actor puternic', 'Iehova este atotputernic'],
        ['bătrânul de complicații', 'bătrânul de congregație'],
        ['studiul Biblie incognitate', 'studiul biblic al congregației'],
        ['capitolul 4 în dreapta atenția', 'capitolul 4 îndreaptă atenția'],
        ['să se întoarcă la YouTube', 'să se întoarcă la Iehova'],
        ['sau pregătit pentru noi', 's-au pregătit pentru noi'],
        ['lecții sau confruntat cu', 'lecții s-au confruntat cu'],
        ['un frate sau o soră negativă', 'un frate sau o soră inactivă'],
        ['despre ea el o femeie', 'despre Iael o femeie'],
        ['curajul lui ia el', 'curajul lui Iael'],
        ['barac și Debora', 'Barac și Debora'],
        ['bătălia armagetonul', 'bătălia Armaghedonul'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    it('leaves ordinary uses alone', () => {
        expect(normalizeSourceForMT('luna aceasta am luat pastile')).to.equal('luna aceasta am luat pastile');
        expect(normalizeSourceForMT('Isus a ținut un discurs')).to.equal('Isus a ținut un discurs');
        expect(normalizeSourceForMT('un semn de la Dumnezeu')).to.equal('un semn de la Dumnezeu');
    });
    it('leaves ordinary uses alone (2026-11-19 rules)', () => {
        for (const t of ['fie azi sau mâine', 'pregătit sau nu', 'o baracă de lemn', 'în sauna de lângă casă',
                         'o plantă negativă', 'aici sau acolo', 'departe de casă', 'realea el',
                         // v235 QA: shared auxiliary, sentence-break capital, lone "pessimistic", non-citation
                         'cei care au adunat sau pregătit materiale', 'cu ea El a plecat', 'o soră negativă',
                         'în saună 20 de minute']) {
            expect(normalizeSourceForMT(t)).to.equal(t);
        }
    });
});

describe('cleanEnglishOutput (2026-11-15)', () => {
    const { cleanEnglishOutput } = require('../translation-post-processor');
    it('removes the space before punctuation and before clitics', () => {
        expect(cleanEnglishOutput('work , you have a car . Jehovah \'s creation')).to.equal('work, you have a car. Jehovah\'s creation');
    });
    it('strips zero-width characters', () => {
        expect(cleanEnglishOutput('a\u200bb\ufeffc')).to.equal('abc');
    });
    it('fixes Romanian negative concord', () => {
        expect(cleanEnglishOutput("I didn't know nothing")).to.equal("I didn't know anything");
        expect(cleanEnglishOutput("I don't know nothing")).to.equal("I don't know anything");
        expect(cleanEnglishOutput('he never saw nobody')).to.equal('he never saw anybody');
        expect(cleanEnglishOutput("we can't see no one")).to.equal("we can't see anyone");
    });
    it('does not rewrite across a clause or the "not nothing" idiom', () => {
        expect(cleanEnglishOutput("That's not nothing")).to.equal("That's not nothing");
        expect(cleanEnglishOutput('never knew that nothing could separate us')).to.equal('never knew that nothing could separate us');
        expect(cleanEnglishOutput('did not know why nothing changed')).to.equal('did not know why nothing changed');
    });
    it('does not rewrite across a coordinator or a subject "nothing"', () => {
        expect(cleanEnglishOutput("He didn't come and nobody called")).to.equal("He didn't come and nobody called");
        expect(cleanEnglishOutput("I don't think nothing can separate us")).to.equal("I don't think nothing can separate us");
    });
    it('handles curly apostrophes', () => {
        expect(cleanEnglishOutput('I didn\u2019t know nothing')).to.equal('I didn\u2019t know anything');
    });
    it('leaves genuine "nothing" alone', () => {
        expect(cleanEnglishOutput('I know nothing')).to.equal('I know nothing');
        expect(cleanEnglishOutput('nothing is impossible')).to.equal('nothing is impossible');
    });
    it('renders "simplu ca bună ziua" as plain as day', () => {
        expect(cleanEnglishOutput('the king fights as simple as Hello so')).to.equal('the king fights as plain as day so');
    });
    it('skips the double-negative rule for non-Romanian sources', () => {
        expect(cleanEnglishOutput("I don't know nothing", false)).to.equal("I don't know nothing");
    });
});


describe('extractByAlignmentFallback (v234)', () => {
    const { extractByAlignmentFallback } = require('../translation-post-processor');

    it('rescues a short segment whose ending Google reworded, when the source word counts agree', () => {
        const committed = 'we need to have reinforcements next to us';
        const full      = 'we need to have a booster with us so that we can endure';
        // 16 source words, 8 of them new → the split is expected about half-way through
        const tail = extractByAlignmentFallback(full, committed, 'a b c d e f g h i j k l m n o p', 'i j k l m n o p');
        expect(tail).to.be.a('string');
        expect(tail.endsWith('so that we can endure')).to.equal(true);
        expect(tail).to.not.include('we need to have');
    });

    it('returns null when the split runs far past where the source says new content starts', () => {
        const committed = 'we need to have reinforcements next to us';
        const full      = 'we need to have a booster with us so that we can endure';
        // source says only 2 of 16 words were committed → split near the start expected
        expect(extractByAlignmentFallback(full, committed, 'a b c d e f g h i j k l m n o p', 'c d e f g h i j k l m n o p')).to.be.null;
    });

    it('returns null for a fresh utterance (fewer than 2 committed source words)', () => {
        expect(extractByAlignmentFallback('one two three four', 'one two', 'a b c d', 'a b c d')).to.be.null;
        expect(extractByAlignmentFallback('one two three four', 'one two', 'a b c d', 'b c d')).to.be.null;
    });

    it('returns null when the committed text is only function words', () => {
        expect(extractByAlignmentFallback('and so we went to the hall and sang', 'and so', 'a b c d e f g h', 'c d e f g h')).to.be.null;
    });
});


describe('normalizeSourceForMT — STT mishearing repairs (2026-11-22)', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    const cases = [
        ['cum ne pregătim înțefania 2', 'cum ne pregătim în Țefania 2'],
        ['și epova Dumnezeu', 'și Iehova Dumnezeu'],
        ['numele efova în Biblie', 'numele Iehova în Biblie'],
        ['ehova cunoaște viitorul', 'Iehova cunoaște viitorul'],
        ['în scripturile braice totuși', 'în scripturile ebraice totuși'],
        ['studierea traducerii luminoi asupra', 'studierea traducerii lumii noi asupra'],
        ['ei locuiesc în așezări fără riduri', 'ei locuiesc în așezări fără ziduri'],
        ['paragraful 3 yode ul din profeție', 'paragraful 3 iudeul din profeție'],
        ['cei care reprezintă iude ul', 'cei care reprezintă iudeul'],
        ['ascunși în ziua unirii lui Iehova', 'ascunși în ziua mâniei lui Iehova'],
        ['continuăm cu agrafele 10 și 11', 'continuăm cu paragrafele 10 și 11'],
        ['efectele de la tonul Babel', 'efectele de la Turnul Babel'],
        ['Epova este Dumnezeu', 'Iehova este Dumnezeu'],
        ['Yode ul reprezintă', 'iudeul reprezintă'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    it('leaves ordinary uses alone (2026-11-22 rules)', () => {
        for (const t of ['o față fără riduri', 'agrafele de birou', 'tonul vocii lui', 'ziua unirii principatelor',
                         'vreau să mă duc acasă', 'un iudeu și un grec', 'traducerea lumii noi', 'scripturile ebraice',
                         'Lipova este un oraș', 'un ehovar', 'numele Iehova în Biblie', 'iehova',
                         'Turnul Babel', 'în Țefania 2', 'agrafele 10a']) {
            expect(normalizeSourceForMT(t)).to.equal(t);
        }
    });
});


describe('normalizeSourceForMT — second-pass repairs (2026-11-22 B)', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    const cases = [
        ['continuăm fără Lavinia te rugăm', 'continuăm sora Lavinia te rugăm'],
        ['clanul fidel și prevăzător', 'sclavul fidel și prevăzător'],
        ['A sclavului fider și', 'A sclavului fidel și'],
        ['dar sclav filtel a înțeles', 'dar sclav fidel a înțeles'],
        ['reprezintă pe cei urși care este clasa unsă', 'reprezintă pe cei unși care este clasa unsă'],
        ['reprezintă pe cei 11 Dumnezeu cu Spirit', 'reprezintă pe cei unși de Dumnezeu cu Spirit'],
        ['când primim un sat ne', 'când primim un sfat ne'],
        ['nu ne o fuscăm sau', 'nu ne ofuscăm sau'],
        ['să luăm parte la lucrarea depozitare', 'să luăm parte la lucrarea de predicare'],
        ['la casa Dumnezeului lui Iancu el', 'la casa Dumnezeului lui Iacov el'],
        ['efectele acțiunii de la Tudor Body', 'efectele acțiunii de la Turnul Babel'],
        ['prezentau deja fototerama creațiunii', 'prezentau deja Foto-Drama creațiunii'],
        ['este numit armageddonul acesta', 'este numit Armaghedonul acesta'],
        ['cu ajutorul aplicației jelui el', 'cu ajutorul aplicației JW Library el'],
        ['la penticostali din 33 era noastră', 'la Penticosta din 33 era noastră'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    it('leaves ordinary uses alone (2026-11-22 B rules)', () => {
        for (const t of ['nu putem fără Tine te rugăm ajută-ne', 'fără Doamne te rugăm', 'fără Tată te rugăm', 'fără ajutorul lui te rugăm', 'fără Dumnezeu te rugăm',
                         'fără să te rugăm', 'urșii din pădure', 'un sat frumos', 'am primit un sat întreg',
                         'depozitare de alimente', 'fratele Iancu a citit', 'clanul lor', 'cei 11 apostoli',
                         'penticostalii din oraș', 'jelui-te', 'sclavul fidel']) {
            expect(normalizeSourceForMT(t)).to.equal(t);
        }
    });
});

describe('applyTermMappings — chapter:verse spoken as "and" or as a number word (2026-11-22)', () => {
    const { applyTermMappings } = require('../translation-post-processor');
    it('"Psalmul 9 cu 10" rendered "Psalm 9 and 10" becomes "Psalm 9:10"', () => {
        expect(applyTermMappings('as it says in Psalm 9 and 10 that', 'așa cum spune la Psalmul 9 cu 10 că')).to.equal('as it says in Psalm 9:10 that');
    });
    it('keeps a genuine "9 and 10" (source "9 și 10")', () => {
        expect(applyTermMappings('verses 9 and 10 say', 'versetele 9 și 10 spun')).to.equal('verses 9 and 10 say');
    });
    it('converts only the pair the source joins with "cu"', () => {
        expect(applyTermMappings('Psalm 9 and 10 and verses 3 and 4', 'Psalmul 9 cu 10 și versetele 3 și 4'))
            .to.equal('Psalm 9:10 and verses 3 and 4');
    });
    it('"maleahi trei cu 16" rendered "Malachi three with 16" becomes "Malachi 3:16"', () => {
        expect(applyTermMappings('what is written in Malachi three with 16 says', 'ce scrie în maleahi trei cu 16 zice'))
            .to.equal('what is written in Malachi 3:16 says');
    });
    it('leaves a number word alone when the source has no matching "word cu verse"', () => {
        expect(applyTermMappings('three with the brothers', 'trei cu frații')).to.equal('three with the brothers');
        expect(applyTermMappings('two with 5 others', 'doi și cu 5 alții')).to.equal('two with 5 others');
    });
});

describe('normalizeSourceForMT — STT mishearing repairs (2026-11-26)', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    const cases = [
        ['citim înfrângerile 9 cu 99 acum', 'citim Plângerile 9 cu 99 acum'],
        ['omul va fiertat de datorie', 'omul va fi iertat de datorie'],
        ['cum ajută Huawei pe oameni', 'cum ajută Iehova pe oameni'],
        ['vrem să l lăudăm pe hoba mereu', 'vrem să l lăudăm pe Iehova mereu'],
        ['ne ajută să pervers în ascultare', 'ne ajută să persevereze în ascultare'],
        ['vrea să rămână lui alb mereu', 'vrea să rămână loial mereu'],
        ['s au abătut de la Clara curată', 's au abătut de la închinarea curată'],
        ['imităm exemplul ghidon acum', 'imităm exemplul lui Ghedeon acum'],
        ['atunci dedon a ascultat', 'atunci Ghedeon a ascultat'],
        ['Edeon a ascultat', 'Ghedeon a ascultat'],
        ['curajul lui ghibion', 'curajul lui Ghedeon'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    ['am avut o înfrângere grea', 'înfrângerile din trecut', 'am fiert apa', 'va fi iertat',
     'am un telefon Huawei', 'compania Huawei', 'un om pervers', 'rămâne lui alături', 'Clara curată a venit',
     'sora Maria a citit', 'o casă curată', 'ghidonul bicicletei', 'ține ghidonul drept', 'avea alți bani',
     'Ghedeon a ascultat', 'domnul Gedeon a sunat'].forEach(t => {
        it(`leaves "${t}" unchanged`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });
});

describe('applyTermMappings — chapter:verse rendered "N to M" (2026-11-26)', () => {
    const { applyTermMappings } = require('../translation-post-processor');
    it('"Plângerile 9 cu 99" rendered "Lamentations 9 to 99" becomes "Lamentations 9:99"', () => {
        expect(applyTermMappings('read Lamentations 9 to 99 now', 'citim Plângerile 9 cu 99 acum'))
            .to.equal('read Lamentations 9:99 now');
    });
    it('keeps a genuine "3 to 5" (source "3 la 5")', () => {
        expect(applyTermMappings('chapters 3 to 5', 'capitolele 3 la 5')).to.equal('chapters 3 to 5');
    });
    it('converts only the pair the source joins with "cu"', () => {
        expect(applyTermMappings('Psalm 9 to 10 and chapters 3 to 5', 'Psalmul 9 cu 10 și capitolele 3 la 5'))
            .to.equal('Psalm 9:10 and chapters 3 to 5');
    });
});

describe('normalizeSourceForMT — 2026-12-03 STT repairs', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    const cases = [
        ['expresia domnul suveran eu Hora apare des', 'expresia domnul suveran Iehova apare des'],
        ['vom vorbi despre cardul ceresc al lui Iehova', 'vom vorbi despre carul ceresc al lui Iehova'],
        ['este foarte manevrabil acest nucar ceresc', 'este foarte manevrabil acest car ceresc'],
        ['a slujit la bernacol în acea perioadă', 'a slujit la tabernacol în acea perioadă'],
        ['actualizarea aplicației jb librărie', 'actualizarea aplicației JW Library'],
        ['noile funcții ale aplicației JW Life Care', 'noile funcții ale aplicației JW Library'],
        ['câteva aplicații JW live noi', 'câteva aplicații JW Library noi'],
        ['slujea la bernacolul din Șilo', 'slujea la tabernacolul din Șilo'],
        ['Domnul Suveran eu Hora a spus', 'Domnul Suveran Iehova a spus'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    it('leaves ordinary uses alone (2026-12-03 rules)', () => {
        for (const t of ['eu Hora o dansez', 'am pierdut cardul bancar', 'carul ceresc al lui Iehova',
                         'un car ceresc', 'cerul senin', 'aplicația JW Library', 'aplicația live de știri',
                         'Hora Unirii', 'tabernacol', 'tabernacolul', 'la tabernacol', 'domnul suveran Iehova']) {
            expect(normalizeSourceForMT(t)).to.equal(t);
        }
    });
});

describe('applyTermMappings — chapter and verse both spoken as number words (2026-12-03)', () => {
    const { applyTermMappings } = require('../translation-post-processor');
    it('"unu cu șase" rendered "one with six" becomes "1:6"', () => {
        expect(applyTermMappings('read chapter one with six and ten', 'citim capitolul unu cu șase și zece'))
            .to.equal('read chapter 1:6 and ten');
    });
    it('leaves number words alone when the source has no matching "word cu word"', () => {
        expect(applyTermMappings('two with two', 'doi cu doi')).to.equal('two with two');
        expect(applyTermMappings('one with six others', 'unul și cu șase alții')).to.equal('one with six others');
        expect(applyTermMappings('multiply three by four', 'înmulțim trei cu patru')).to.equal('multiply three by four');
        expect(applyTermMappings('one with six', 'unu cu șapte')).to.equal('one with six');
        expect(applyTermMappings('one with six')).to.equal('one with six');
    });
    it('handles capitalised words and alternate Romanian forms', () => {
        expect(applyTermMappings('Two with three says', 'două cu trei spune')).to.equal('2:3 says');
    });
});

describe('v239 combined review fixes (QA follow-ups)', () => {
    const { normalizeSourceForMT, applyTermMappings } = require('../translation-post-processor');
    const positives = [
        ['Cardul ceresc era uimitor', 'Carul ceresc era uimitor'],
        ['Nucar ceresc avea roți', 'Car ceresc avea roți'],
        ['Bernacolul era portabil', 'Tabernacolul era portabil'],
        ['în aplicațiile JW live noi', 'în aplicațiile JW Library noi'],
        ['curajul lui ghidon a crescut', 'curajul lui Ghedeon a crescut'],
        // one sentence firing rules from both the 2026-11-26 and 2026-12-03 sets
        ['dedon a slujit la bernacol și citim înfrângerile 3 cu 24',
         'Ghedeon a slujit la tabernacol și citim Plângerile 3 cu 24'],
    ];
    positives.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    ['urmărim JW live stream acum', 'ghidonul lui Andrei'].forEach(t => {
        it(`leaves "${t}" unchanged`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });
    it('repairs are idempotent (no rule re-fires on another rule\'s output)', () => {
        for (const [input] of positives) {
            const once = normalizeSourceForMT(input);
            expect(normalizeSourceForMT(once)).to.equal(once);
        }
    });
    it('real citation "Plângerile 3 cu 24" rendered "3 to 24" becomes "3:24"', () => {
        expect(applyTermMappings('read Lamentations 3 to 24', 'citim Plângerile 3 cu 24')).to.equal('read Lamentations 3:24');
    });
    it('number words followed by a counted noun stay a count, not a citation', () => {
        expect(applyTermMappings('a sister, one with two children', 'o soră, una cu doi copii'))
            .to.equal('a sister, one with two children');
        expect(applyTermMappings('three with four children', 'trei cu patru copii')).to.equal('three with four children');
    });
    it('number-word citation still converts at the end of the text', () => {
        expect(applyTermMappings('read chapter one with six', 'citim capitolul unu cu șase')).to.equal('read chapter 1:6');
    });
});

describe('v239 number-word citation followers', () => {
    const { applyTermMappings, normalizeSourceForMT } = require('../translation-post-processor');
    it('converts when a verb or preposition follows the citation', () => {
        expect(applyTermMappings('Isaiah one with six describes it', 'Isaia unu cu șase descrie')).to.equal('Isaiah 1:6 describes it');
        expect(applyTermMappings('read one with six in your Bible', 'citiți unu cu șase în Biblie')).to.equal('read 1:6 in your Bible');
    });
    it('leaves "JW live streaming" alone', () => {
        expect(normalizeSourceForMT('aplicația JW live streaming')).to.equal('aplicația JW live streaming');
    });
});

describe('v239 number-word count guard with "of"', () => {
    const { applyTermMappings } = require('../translation-post-processor');
    it('"three with four of the children" stays a count', () => {
        expect(applyTermMappings('three with four of the children', 'trei cu patru dintre copii')).to.equal('three with four of the children');
    });
});

describe('normalizeSourceForMT — 2026-12-17 STT repairs', () => {
    const { normalizeSourceForMT, applyTermMappings } = require('../translation-post-processor');
    const cases = [
        ['se afla tavernatorul lui Iehova', 'se afla tabernacolul lui Iehova'],
        ['erau oameni la tavernator', 'erau oameni la tabernacol'],
        ['slujea la tavernacolul din siloz', 'slujea la tabernacolul din Șilo'],
        ['Tavernacolul era mare', 'Tabernacolul era mare'],
        ['familia noastră i se închină doar luni', 'familia noastră i se închină doar lui'],
        ['citim din întâi asta miel capitolul 3', 'citim din întâi Samuel capitolul 3'],
        ['vorbim despre Piața de creștin', 'vorbim despre Viața de creștin'],
        ['vorbim despre piața de creștin', 'vorbim despre viața de creștin'],
        ['Tavernatorul era mare', 'Tabernacolul era mare'],
        ['din întâia asta miel', 'din întâia Samuel'],
        ['despre nerutalitatea lor', 'despre neutralitatea lor'],
        ['I se închină doar luni', 'I se închină doar lui'],
        ['La vizier este lista', 'La avizier este lista'],
        ['Cal de salutări tuturor', 'Calde salutări tuturor'],
        ['relatarea despre șatrag meșac și a beat nego', 'relatarea despre Șadrac meșac și Abed-Nego'],
        ['când regele nebucnețar a poruncit', 'când regele Nebucadnețar a poruncit'],
        ['are o poziție de nerutalitate', 'are o poziție de neutralitate'],
        ['cei doi fii ai săi ohni și Fineas', 'cei doi fii ai săi Hofni și Fineas'],
        ['a dorit incova de la început', 'a dorit Iehova de la început'],
        ['lista este la vizier', 'lista este la avizier'],
        ['eforturi în lucrarea de piedicare', 'eforturi în lucrarea de predicare'],
        ['am găsit nestemată de spirituale', 'am găsit nestemate spirituale'],
        ['nu participăm la ceremoniile naționalizate', 'nu participăm la ceremoniile naționaliste'],
        ['să-i aduci un serviciu sac', 'să-i aduci un serviciu sacru'],
        ['trimitem cal de salutări', 'trimitem calde salutări'],
        ['citim în șase cu optim', 'citim în șase cu opt'],
        ['citim 6 cu optim', 'citim 6 cu opt'],
    ];
    cases.forEach(([input, expected]) => {
        it(`"${input}" -> "${expected}"`, () => expect(normalizeSourceForMT(input)).to.equal(expected));
    });
    it('leaves ordinary uses alone (2026-12-17 rules)', () => {
        for (const t of ['grâul din siloz', 'mergem la piață luni', 'ne vedem doar luni', 'piața de legume',
                         'tabernacolul din Șilo', 'un serviciu sacru', 'un sac de cartofi', 'un cal frumos',
                         'calde salutări', 'rezultatul optim', 'cu optimism', 'lucrarea de predicare',
                         'împiedicare', 'o vizieră', 'nestemate spirituale', 'ceremonii naționaliste',
                         'Șadrac Meșac și Abed-Nego', 'neutralitatea', 'taverna din sat',
                         'piedicarea calului', 'doi cu optimism']) {
            expect(normalizeSourceForMT(t)).to.equal(t);
        }
    });
    it('repairs are idempotent', () => {
        for (const [input] of cases) {
            const once = normalizeSourceForMT(input);
            expect(normalizeSourceForMT(once)).to.equal(once);
        }
    });
    it('repaired "șase cu opt" then reads as a citation', () => {
        // production passes the RAW source here, not the repaired one
        expect(applyTermMappings('in six with eight says', 'în șase cu optim spune')).to.equal('in 6:8 says');
    });
});

describe('v241: 2026-12-17 fixes corrected, through the full live path', () => {
    const { normalizeSourceForMT, applyTermMappings, verifyReligiousTerms, preserveSourceNumbers,
        preserveDates, cleanEnglishOutput } = require('../translation-post-processor');
    // Same order and same (raw) source as performTranslation in server.js. `mt` is Google's output.
    const live = (src, mt) => {
        let s = applyTermMappings(mt, src);
        s = verifyReligiousTerms(s, src, 'en');
        s = preserveSourceNumbers(src, s);
        s = preserveDates(src, s);
        return cleanEnglishOutput(s, true);
    };
    const repairs = [
        ['Hopa am ajuns la lecția numărul 21', 'am ajuns la lecția numărul 21'],
        ['marelui preot Ely', 'marelui preot Eli'],
        ['prin intermediul samuelina', 'prin intermediul Samuel'],
        ['fiica lui efta', 'fiica lui Iefta'],
        ['despre Piața de Creștin', 'despre Viața de Creștin'],
        ['regele nebucnetar', 'regele Nebucadnețar'],
        ['citim în sase cu optim', 'citim în sase cu opt'],
    ];
    repairs.forEach(([input, expected]) => {
        it(`repairs "${input}"`, () => {
            expect(normalizeSourceForMT(input)).to.equal(expected);
            expect(normalizeSourceForMT(expected)).to.equal(expected);
        });
    });
    ['Hopa am ajuns să te cunoaștem', 'Hopa am ajuns la tine în rugăciune', 'Hopa să fi alături de noi',
        'sora Elly a comentat', 'sora Ellie Popescu', 'Ely a răspuns', 'sora Samuelina Pop', 'sora samuelina',
        'familia Efta', 'a mers la vizier și i-a spus lui faraon', 'Iosif a ajuns la vizier', 'Incova',
        'i se închină doar luni și marți', 'doi cu optimism'].forEach(t => {
        it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });

    it('never loses Jehovah\'s name in a prayer', () => {
        expect(live('Hopa am ajuns să te cunoaștem', 'Oops, we have come to know you')).to.equal('Jehovah, we have come to know you');
        expect(live('Hopa să fi alături de noi Hopa am ajuns la lecția 21', 'Hopa, be with us. We have reached lesson 21'))
            .to.equal('Jehovah, be with us. We have reached lesson 21');
    });
    it('converts a chapter and verse range only when the source has that same one', () => {
        expect(live('1 Samuel capitolul 3 de la versetele 15 la 18', '1 Samuel chapter 3 from verses 15 to 18')).to.equal('1 Samuel 3:15-18');
        expect(live('capitolul 5 versetele 2 la 9 apoi capitolul 3 de la versetele 15 la 18',
            'chapter 5 verses 2 to 9 then chapter 3 from verses 15 to 18')).to.equal('chapter 5 verses 2 to 9 then 3:15-18');
        expect(live('capitolul 5 din versetele 2 și 9 apoi capitolul 3 de la versetele 15 la 18',
            'chapter 5 of verses 2 and 9 then chapter 3 from verses 15 to 18')).to.equal('chapter 5 of verses 2 and 9 then 3:15-18');
    });
    [['copii trei de la 5 la 7 ani', 'children three from 5 to 7 years old'],
        ['cinci de la 1 la 4:00 arată', 'five from 1 to 4:00 shows'],
        ['Isaia douăzeci și cinci cu 4', 'Isaiah twenty-five with 4']].forEach(([src, mt]) => {
        it(`does not turn "${src}" into a wrong citation`, () => expect(live(src, mt)).to.equal(mt));
    });
    it('reads "șase cu optim" as 6:8', () => {
        expect(live('citim în șase cu optim', 'we read in six with eight')).to.equal('we read in 6:8');
        // Google's real output, 2026-12-20
        expect(live('Judecata în șase cu optim vă va spune', 'The judgment in six by eight will tell you')).to.equal('The judgment in 6:8 will tell you');
        expect(live('înmulțim trei cu patru', 'we multiply three by four')).to.equal('we multiply three by four');
    });
    it('keeps Google\'s real wording for the other 2026-12-17 phrases correct', () => {
        expect(live('citim din întâi Samuel capitolul 3 de la versetele 15 la 18', "Let's read from 1 Samuel chapter 3, verses 15 to 18."))
            .to.equal("Let's read from 1 Samuel 3:15-18.");
        expect(live('au fost de 17095,74 RON', 'were 17095.74 RON')).to.equal('were 17,095.74 RON');
    });
    [['a fost de 17095,74 RON', 'was 17095,74 RON', 'was 17,095.74 RON'],
        ['a fost de 17095,74 RON', 'was 17,095.74 RON', 'was 17,095.74 RON'],
        ['a fost de 17.095,74 RON', 'was 17.095,74 RON', 'was 17,095.74 RON'],
        ['a costat 950,50 lei', 'cost 950.50 lei', 'cost 950.50 lei'],
        ['a fost de 3.770 RON', 'was 3,770 RON', 'was 3,770 RON'],
        ['totalul 3044 RON', 'the total 3044 RON', 'the total 3044 RON']].forEach(([src, mt, want]) => {
        it(`money: "${src}" with "${mt}" -> "${want}"`, () => expect(live(src, mt)).to.equal(want));
    });
});

describe('v243: 2026-12-20 Sunday meeting', () => {
    const { normalizeSourceForMT, applyTermMappings, verifyReligiousTerms, preserveSourceNumbers,
        preserveDates, cleanEnglishOutput } = require('../translation-post-processor');
    // Same order and sources as performTranslation in server.js.
    const live = (src, mt) => {
        let s = applyTermMappings(mt, src);
        s = verifyReligiousTerms(s, src, 'en');
        s = preserveSourceNumbers(normalizeSourceForMT(src), s);
        s = preserveDates(src, s);
        return cleanEnglishOutput(s, true);
    };
    const cases = [
        ['sex oral Lili atunci deși tendința', 'sora Lili atunci deși tendința'],
        ['miracolele pe care le face Eva la care noi participăm', 'miracolele pe care le face Iehova la care noi participăm'],
        ['prin puterea lui YouTube am', 'prin puterea lui Iehova am'],
        ['Îl iubesc pe cova și au încredere', 'Îl iubesc pe Iehova și au încredere'],
        ['cu ajutorul lui hovas', 'cu ajutorul lui Iehova'],
        ['în cadrul Poporului Ova prin armonia', 'în cadrul Poporului lui Iehova prin armonia'],
        ['eu E o va voi grăbi lucrul acesta', 'eu Iehova voi grăbi lucrul acesta'],
        ['Adică noi favorizează pe oameni', 'Adică nu favorizează pe oameni'],
        ['în întâi Corinteni noi împiedică pe oamenii sinceri', 'în întâi Corinteni nu îi împiedică pe oamenii sinceri'],
        ['adică cu spiritul stâng', 'adică cu spiritul sfânt'],
        ['oameni devine și boli ale lui Isus', 'oameni devin discipoli ai lui Isus'],
        ['drept nisipoli adevărați ai lui Hristos', 'drept discipoli adevărați ai lui Hristos'],
        ['a devenit Vestitorii a irigatului', 'a devenit Vestitorii ai Regatului'],
        ['ca rege pe Dafin', 'ca rege pe David'],
        ['creștinii din secolul al VIII s au confruntat cu o poziție strânge', 'creștinii din secolul întâi s au confruntat cu opoziție strânge'],
        ['Isaia 55 cu 89', 'Isaia 55 cu 8 și 9'],
        ['în pofida piersicilor', 'în pofida persecuției'],
        ['citim unul corindeni capitolul 3', 'citim 1 Corinteni capitolul 3'],
        ['să i sprijiniți pe cei Slavi', 'să i sprijiniți pe cei slabi'],
    ];
    cases.forEach(([input, expected]) => {
        it(`repairs "${input}"`, () => {
            expect(normalizeSourceForMT(input)).to.equal(expected);
            expect(normalizeSourceForMT(expected)).to.equal(expected);
        });
    });
    ['Adam și Eva au păcătuit', 'ce face Eva acum', 'sora Iva a răspuns', 'un clip pe YouTube', 'noi îi favorizăm pe ei',
        'secolul al VIII lea', 'creștinii din secolul al VIII lea', 'pe partea stângă', 'boli ale inimii', 'o poziție bună',
        'am cumpărat piersici', 'într un plic', 'bonurile fiscale', 'popoarele slave', 'sex oral Biblia spune', 'o ediție nouă',
        'în 5 minute slujitorii vin', 'în cinci minute slujitorii vin la ușă', 'avem cinci minute slujitorii pregătesc',
        'legile noi favorizează pe cei bogați', 'restricțiile noi împiedică pe frați să predice',
        'clima de la noi favorizează agricultura', 'zidul dintre noi împiedică pe mulți să vină',
        'include și sex oral Martorii lui Iehova evită', 'sex oral Sau', 'practica sex oral Pavel a spus',
        'nu subestimați puterea lui YouTube asupra copiilor', 'în unitate cu epoca',
        'locul este o poziție din partea stângă a sălii', 's a confruntat cu o poziție dificilă la serviciu'].forEach(t => {
        it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });
    it('says torture stake, not cross, when the speaker did', () => {
        expect(live('să și ia stâlpul de tortură și să mă urmeze', 'let him take up his cross and follow me'))
            .to.equal('let him take up his torture stake and follow me');
        expect(live('au trecut strada', 'they cross the street')).to.equal('they cross the street');
        expect(live('a purtat crucea', 'he carried his cross')).to.equal('he carried his cross');
        expect(live('stâlpul de tortură și să treacă râul', 'the torture stake and to cross the river')).to.equal('the torture stake and to cross the river');
    });
    it('keeps both words when the speaker contrasts the stake with a cross', () => {
        expect(live('Isus a murit pe un stâlp de tortură nu pe o cruce', 'Jesus died on a torture stake not on a cross'))
            .to.equal('Jesus died on a torture stake not on a cross');
        expect(live('mulți cred că Isus a murit pe cruce dar Biblia vorbește despre un stâlp de tortură', 'many believe Jesus died on the cross but the Bible speaks of a torture stake'))
            .to.equal('many believe Jesus died on the cross but the Bible speaks of a torture stake');
    });
    it('says tea bag only when tea is being discussed', () => {
        expect(live('facem un ceai apa din cană iar plicul un pasaj biblic', 'we make tea, the water in the cup and the envelope a Bible passage'))
            .to.equal('we make tea, the water in the cup and the tea bag a Bible passage');
        expect(live('după ceai găsiți un plic pentru contribuții', 'after tea you will find an envelope for contributions'))
            .to.equal('after tea you will find an envelope for contributions');
        expect(live('am băut o cană de ceai și am pus scrisoarea în plic', 'I drank a cup of tea and put the letter in the envelope'))
            .to.equal('I drank a cup of tea and put the letter in the envelope');
        expect(live('pune banii în plic', 'put the money in the envelope')).to.equal('put the money in the envelope');
    });
    it('keeps repaired verse numbers', () => {
        expect(live('Eclesiastul 2 cu 20% să mănânce', 'Ecclesiastes 2:24 to eat')).to.equal('Ecclesiastes 2:24 to eat');
        expect(live('Isaia 55 cu 89', 'Isaiah 55:8 and 9')).to.equal('Isaiah 55:8 and 9');
        expect(live('a crescut cu 20% anul acesta', 'grew by 20% this year')).to.equal('grew by 20% this year');
    });
    it('"chapter N with verse M" reads as a citation', () => {
        expect(live('faptele capitolul 10 cu versetele 34 și 35', 'Acts chapter 10 with verses 34 and 35')).to.equal('Acts chapter 10, verses 34 and 35');
        expect(live('Mica capitolul 2 cu versetul 12', 'Micah chapter 2 with verse 12')).to.equal('Micah chapter 2, verse 12');
    });
});

describe('2026-12-20 automatic review: repairs the v243 pass left', () => {
    const { normalizeSourceForMT, applyTermMappings } = require('../translation-post-processor');
    [
        ['ca luminatori fără stăpânire de sine', 'calomniatori fără stăpânire de sine'],
        ['Cruze ne iubitori de bine', 'cruzi neiubitori de bine'],
        ['oamenii sunt năeloiali', 'oamenii sunt neloiali'],
        ['refractat la orice acord', 'refractari la orice acord'],
        ['întreaga lume sacem puterea celui rău', 'întreaga lume zace în puterea celui rău'],
        ['pe cât de înalte sunt celule față de Pământ', 'pe cât de înalte sunt cerurile față de pământ'],
        ['poporul lui o va crescut', 'poporul lui Iehova a crescut'],
        ['miracol pe care o va l a creat', 'miracol pe care Iehova l a creat'],
        ['ne ajută să îl limităm pe Iisus', 'ne ajută să îl imităm pe Iisus'],
        ['respinși sau pe executați de membrii familiei', 'respinși sau persecutați de membrii familiei'],
        ['acesta e emotivul pentru care venim', 'acesta e motivul pentru care venim'],
        ['am folosit cherarul', 'am folosit chenarul'],
        ['îi redifică pe slujitori', 'îi identifică pe slujitori'],
        ['nu ni se cere zicetuială', 'nu ni se cere zeciuială'],
        ['și față de cei din comunicație', 'și față de cei din congregație'],
        ['bucuria pe clipul fiecăruia', 'bucuria pe chipul fiecăruia'],
        ['Nu i așa că omul imperfect', 'Nu-i așa că omul imperfect'],
        ['infuzia nu i așa însă', 'infuzia nu-i așa însă'],
    ].forEach(([heard, want]) => {
        it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want));
    });
    ['lumina e un luminator', 'celule față de alte celule', 'o va crește', 'nu o va face', 'limităm timpul',
        'au fost executați de naziști', 'un om emotiv', 'clipul de pe site', 'ne vede comunicația', 'nu i a spus',
        'nu i-a spus așa', 'cruzime fără margini', 'lumea în care trăim'].forEach(t => {
        it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });
    it('formats "chapter N, with M and K" only when the source says "capitolul N cu M"', () => {
        expect(applyTermMappings('the book of Isaiah, chapter 55, with 8 and 9', 'Isaia capitolul 55 cu 8 și 9'))
            .to.equal('the book of Isaiah, chapter 55, verses 8 and 9');
        expect(applyTermMappings('chapter 4, with 2 people', 'capitolul 4 are doi oameni')).to.equal('chapter 4, with 2 people');
        expect(applyTermMappings('chapter 55 with 8 and 9', 'Isaia capitolul 55 cu 8 și 9')).to.equal('chapter 55, verses 8 and 9');
        expect(applyTermMappings('Chapter 55, with 8', 'capitolul 55 cu 8')).to.equal('Chapter 55, verse 8');
        expect(applyTermMappings('chapter 4, with 2 and 3 children', 'capitolul 4 cu 2 copii și 3 adulți')).to.equal('chapter 4, with 2 and 3 children');
    });
    it('puts the verse back when MT moves the verb into the citation', () => {
        expect(applyTermMappings('what Mark 9 says with 50 to keep peace', 'ceea ce spune Marcu 9 cu 50 să păstrăm pacea'))
            .to.equal('what Mark 9:50 says to keep peace');
        expect(applyTermMappings('he says with 50 people', 'el spune cu 50 de oameni')).to.equal('he says with 50 people');
    });
});

describe('v244: 2026-12-24 Thursday meeting', () => {
    const { normalizeSourceForMT, applyTermMappings, verifyReligiousTerms, preserveSourceNumbers,
        preserveDates, cleanEnglishOutput } = require('../translation-post-processor');
    // Same order and sources as performTranslation in server.js.
    const live = (src, mt) => {
        let s = applyTermMappings(mt, src);
        s = verifyReligiousTerms(s, src, 'en');
        s = preserveSourceNumbers(normalizeSourceForMT(src), s);
        s = preserveDates(src, s);
        return cleanEnglishOutput(s, true);
    };
    const cases = [
        ['creștinii din secolul i n au ținut sărbătoarea', 'creștinii din secolul I n au ținut sărbătoarea'],
        ['o închinare curată în duș în adevăr', 'o închinare curată în duh și în adevăr'],
        ['mulțumim de sclavi del și prevăzători', 'mulțumim de sclavul fidel și prevăzător'],
        ['ce învățăm din cuvântul lui epoca', 'ce învățăm din cuvântul lui Iehova'],
        ['atitudinea față de lucrarea de creditare', 'atitudinea față de lucrarea de predicare'],
        ['din casă în casă soarele noastre au pregătit', 'din casă în casă surorile noastre au pregătit'],
        ['citim în Ezer capitolul 7 versetul 3', 'citim în Ezechiel capitolul 7 versetul 3'],
        ['aici vechile capitolul 7 versetul 4', 'aici Ezechiel capitolul 7 versetul 4'],
        ['să deschidem lazeckel capitolul 7', 'să deschidem la Ezechiel capitolul 7'],
        ['din timpul lui evețel', 'din timpul lui Ezechiel'],
        ['aici l7 cu 4 citim', 'aici 7 cu 4 citim'],
        ['din ochi cu 16 se arată', 'din 8 cu 16 se arată'],
        ['găsiți pe acest site de pe Word articole', 'găsiți pe acest site jw.org articole'],
        ['nu putem avea pace dacă nu suntem în pace cu Rahova', 'nu putem avea pace dacă nu suntem în pace cu Iehova'],
    ];
    cases.forEach(([input, expected]) => {
        it(`repairs "${input}"`, () => {
            expect(normalizeSourceForMT(input)).to.equal(expected);
            expect(normalizeSourceForMT(expected)).to.equal(expected);
        });
    });
    ['secolul i a adus multe schimbări', 'soarele nostru strălucește', 'am făcut un duș în baie', 'în epoca lui Iehova',
        'în timpul lui epoca era grea', 'locuiește în cartierul Rahova', 'am deschis un document Word', 'vechile capitole ale cărții',
        'o lucrare de creditare bancară', 'regele Ezer a domnit', 'secolul i-a adus multe schimbări',
        'secolul i va aduce schimbări', 'vechile capitole sunt citite', 'sclavii delfinului și prevăzători'].forEach(t => {
        it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t));
    });
    it('reads the repaired citations as chapter:verse', () => {
        expect(live('aici l7 cu 4 ochiul meu', 'here 7 by 4 my eye')).to.equal('here 7:4 my eye');
        expect(live('din ochi cu 16 se arată', 'from 8 to 16 it is shown')).to.equal('from 8:16 it is shown');
    });
    it('does not join numbers across the raw and repaired source', () => {
        expect(applyTermMappings('7 and 5', 'cu 5 ani în urmă aveam 7')).to.equal('7 and 5');
    });
    it('repairs site-ul de pe Word', () => {
        expect(normalizeSourceForMT('pe site-ul de pe Word găsiți')).to.equal('pe site-ul jw.org găsiți');
    });
});

describe('v244: names in Daniel 1-6 and Ecclesiastes 4', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    [
        ['în eclesestul 4 cu 9', 'în Eclesiastul 4 cu 9'],
        ['17 cu 17 să neclesiastul 4 cu 9', '17 cu 17 Eclesiastul 4 cu 9'],
        ['domniei lui nebucatele sale', 'domniei lui Nebucadnețar'],
        ['regele nebucatele sar a avut', 'regele Nebucadnețar a avut'],
        ['Daniel și a drac meșac Și aveți negro știm', 'Daniel Șadrac Meșac Și Abed-Nego știm'],
        ['Daniel și atrag mesaj și apet me go care', 'Daniel și Șadrac Meșac și Abed-Nego care'],
        ['cucerit de mers și pești', 'cucerit de mezi și perși'],
        ['pe preotul maricheni și', 'pe preoții magicieni și'],
        ['de partea întinării curate', 'de partea închinării curate'],
        ['la groapa cu leu când', 'la groapa cu lei când'],
        ['primul test al lui alității', 'primul test al loialității'],
        ['ceilalți tineri respirați', 'ceilalți tineri exilați'],
    ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want)));
    ['aveți mega oferte', 'bucatele sale', 'pâine și pești', 'atrag mesaj', 'preotul a spus', 'întinării cu păcat', 'tineri care respiră adânc']
        .forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
});

describe('v245: "cu înțelepciune" is "wisely"', () => {
    const { applyTermMappings } = require('../translation-post-processor');
    [
        ['Alege-ți prietenii cu înțelepciune', 'Choose your friends wisdom.', 'Choose your friends wisely.'],
        ['să ne alegem cu înțelepciune prietenii', 'to choose our friends wisdom ?', 'to choose our friends wisely ?'],
        ['folosim banii cu înțelepciune și ajutăm', 'we use money wisdom and help', 'we use money wisely and help'],
        ['Cu înțelepciune, el a răspuns regelui', 'Wisdom, he answered the king', 'Wisely, he answered the king'],
        ['a acționat cu multă înțelepciune', 'acted very wisdom', 'acted very wisely'],
        // The noun is right in these, so they stay as they are.
        ['Era un om cu înțelepciune', 'He was a man of wisdom.', null],
        ['Dumnezeu l-a umplut cu înțelepciune', 'God filled him with wisdom.', null],
        ['Umblați cu înțelepciune față de cei din afară', 'Walk in wisdom toward outsiders', null],
        ['a vorbit cu înțelepciune și discernământ', 'spoke clearly wisdom and discernment', null],
        ['Cu înțelepciunea lui Dumnezeu reușim', "With God's wisdom we succeed", null],
        ['Avem nevoie de înțelepciune ca să alegem cu înțelepciune', 'We require wisdom to choose wisdom', null],
        ['cartea vorbește despre altceva', 'choose friends wisdom', null],
        ['Trebuie să procedăm cu înțelepciune', 'We must use wisdom.', null],
        ['să acționăm cu înțelepciune', 'It takes wisdom to act.', null],
        ['a răspuns cu mare înțelepciune', 'He answered with remarkable wisdom.', null],
        ['a ales cu înțelepciune', 'He chose friends wisdom that lasts', null],
        ['alege prietenii cu înţelepciune', 'choose friends wisdom', 'choose friends wisely'],
        ['alege prietenii cu intelepciune', 'choose friends wisdom', 'choose friends wisely'],
    ].forEach(([src, mt, want]) => {
        it(`"${src}" → "${want || mt}"`, () => {
            const once = applyTermMappings(mt, src);
            expect(once).to.equal(want || mt);
            expect(applyTermMappings(once, src)).to.equal(want || mt);
        });
    });
});

describe('v246: "de partea închinării" heard as "departe de închinări"', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    it('restores the meaning', () => {
        expect(normalizeSourceForMT('să rămână departe de închinări curate')).to.equal('să rămână de partea închinării curate');
        expect(normalizeSourceForMT('să fim departe de închinării adevărate')).to.equal('să fim de partea închinării adevărate');
    });
    it('leaves the grammatical "departe de închinarea curată" alone', () => {
        expect(normalizeSourceForMT('au ajuns departe de închinarea curată')).to.equal('au ajuns departe de închinarea curată');
    });
});

describe('v248: 2026-12-27 automatic review', () => {
    const { normalizeSourceForMT, cleanEnglishOutput } = require('../translation-post-processor');
    [
        ['la Turnu de Veghe, să', 'la Turnul de Veghe, să'],
        ['graful 2 ne spune', 'paragraful 2 ne spune'],
        ['spune ceva lang:Romanian și apoi', 'spune ceva și apoi'],
        ['a fost aici spk:0 și acolo', 'a fost aici și acolo'],
        ['a mers la templuChiar atunci', 'a mers la templu Chiar atunci'],
        ['lumina adevăruluiȘi avem', 'lumina adevărului Și avem'],
        ['ce facem?Stabilim planul', 'ce facem? Stabilim planul'],
        ['nu era ușor.Să mergem', 'nu era ușor. Să mergem'],
    ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want)));
    ['Turnu Măgurele e un oraș', 'avem graful complet', 'YouTube și WhatsApp', 'citim pe jw.org azi', 'Dacă vrei, Ce faci?',
        'în 607 î.Hr. Ierusalimul', 'în anul 33 d.Hr. Isus', 'citim pe jw.Org azi']
        .forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
    it('keeps a markup-only source (empty MT call would fail)', () => {
        expect(normalizeSourceForMT('spk:0 spk:0')).to.equal('spk:0 spk:0');
    });
    [
        ['spk:0 spk:0 spk:0', ''],
        ['everything was fine. spk:0', 'everything was fine.'],
        ['lang:English As we all know', 'As we all know'],
        ['the temple fraudEven so', 'the temple fraud Even so'],
        ['the light of truthAnd we have it', 'the light of truth And we have it'],
        ['he said yes.Then he left', 'he said yes. Then he left'],
        ['spk:0.', ''],
        ['Amen spk:0.Then we sang', 'Amen. Then we sang'],
    ].forEach(([mt, want]) => it(`cleans "${mt}"`, () => expect(cleanEnglishOutput(mt, true)).to.equal(want)));
    ['We watched it on YouTube and WhatsApp.', 'Open PowerPoint, JavaScript or LinkedIn.', 'Visit jw.org today.', 'His language: English.',
        'Search wikiHow for it.', 'Visit jw.Org today.', 'In 607 B.C.E. Jerusalem fell.']
        .forEach(t => it(`leaves "${t}" alone`, () => expect(cleanEnglishOutput(t, true)).to.equal(t)));
    it('cleanEnglishOutput is idempotent on markup next to punctuation', () => {
        const once = cleanEnglishOutput('Amen spk:0.Then we sang', true);
        expect(cleanEnglishOutput(once, true)).to.equal(once);
    });
    it('markup in the source is not taken for a spoken number', () => {
        const { preserveSourceNumbers } = require('../translation-post-processor');
        expect(preserveSourceNumbers('spk:0', 'Chapter 5')).to.equal('Chapter 5');
    });
    it('cedilla forms of glued starters are split too', () => {
        expect(normalizeSourceForMT('lumina adevăruluiŞi avem')).to.equal('lumina adevărului Şi avem');
    });
});

describe('v264: 2026-12-31 automatic review', () => {
    const { normalizeSourceForMT } = require('../translation-post-processor');
    [
        ['Ieh hova nu vede', 'Iehova nu vede'],
        ['Iepova a părăsit țara', 'Iehova a părăsit țara'],
        ['iepureva nu vede', 'Iehova nu vede'],
        ['Vai, Doamne peveranihova', 'Vai, Doamne Suverane Iehova'],
        ['și la turul de veghe avem', 'și la Turnul de veghe avem'],
        ['Reciem această demonstrație', 'Apreciem această demonstrație'],
        ['cum va fi lăsplădit omul', 'cum va fi răsplătit omul'],
        ['va îndepărta batjocula', 'va îndepărta batjocura'],
        ['se simțeau mici și neajsodorați', 'se simțeau mici și neajutorați'],
        ['de vii la mine cu băiețe', 'de vii la mine cu bețe'],
        ['ai condus această parte, însemnate spirituale', 'ai condus această parte, nestemate spirituale'],
        ['partea însemnate spirituale', 'partea nestemate spirituale'],
        ['noi reciem efortul', 'noi apreciem efortul'],
    ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want)));
    ['un iepure va fugi', 'turul orașului de mâine', 'a stat de veghe toată noaptea', 'reci și ude',
        'hai, băiețe, vino aici', 'au realizări însemnate și spirituale', 'Iehova nu vede',
        'o parte însemnată din viața spirituală']
        .forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
});
