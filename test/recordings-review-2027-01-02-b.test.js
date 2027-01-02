'use strict';

const { expect } = require('chai');
const { normalizeSourceForMT, applyTermMappings, repairEnglish, verifyReligiousTerms } = require('../translation-post-processor');

describe('2027-01-02 second review of official recordings', () => {
    describe('Romanian speech recognition repairs', () => {
        [
            ['un copil crescut În adevăr', 'un copil crescut în adevăr'],
            ['fetele crescute În adevăr cântă', 'fetele crescute în adevăr cântă'],
            ['băieții crescuți În adevăr', 'băieții crescuți în adevăr'],
            ['Ana a întâmpinat o poziție', 'Ana a întâmpinat opoziție'],
            ['vom întâmpina o poziție din partea lor', 'vom întâmpina opoziție din partea lor'],
        ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => {
            expect(normalizeSourceForMT(heard)).to.equal(want);
            expect(normalizeSourceForMT(want)).to.equal(want);
        }));
        ['În adevăr găsim pace', 'a crescut În oraș', 'are o poziție bună', 'a întâmpinat o poziție dificilă', 'a întâmpinat oaspeții']
            .forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
    });

    describe('Romanian → English wording', () => {
        [
            ['fiecare tânăr crescut În adevăr', 'each young raised In truth', 'each young person raised in the truth'],
            ['copiii crescuți în adevăr', 'Children brought up in truth', 'Children brought up in the truth'],
            ['ne bucurăm de răscumpărarea oferită', 'we enjoy the Redemption provided', 'we enjoy the ransom provided'],
            ['Răscumpărarea ne ajută', 'The redemption helps us', 'The ransom helps us'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(applyTermMappings(mt, src)).to.equal(want)));
        [
            ['trebuie să ne închinăm în adevăr', 'we must worship in truth'],
            ['un tânăr crescut în adevăr', 'a young man raised in the truth'],
            ['un copil crescut la țară', 'a child raised in the country'],
            ['răscumpărarea întâilor născuți', 'the redemption of the firstborn'],
            ['răscumpărarea era un drept', 'the redemption right was his'],
            ['o poveste despre schimbare', 'the redemption story'],
        ].forEach(([src, mt]) => it(`leaves "${mt}" for "${src}"`, () => expect(applyTermMappings(mt, src)).to.equal(mt)));
    });

    describe('"happen" after a modal or "make"', () => {
        ['How could this happen?', 'Can it happen again?', "Won't this happen soon?", "Couldn't it happen here?", 'Will something happen today?',
            'He made it happen.', 'We saw this happen.',
        ].forEach(t => it(`leaves "${t}"`, () => expect(applyTermMappings(t, '')).to.equal(t)));
        [
            ['and this happen every day', 'and this happens every day'],
            ['according to what happen here', 'according to what happens here'],
            ['they saw what happen', 'they saw what happens'],
        ].forEach(([mt, want]) => it(`still repairs "${mt}"`, () => expect(applyTermMappings(mt, '')).to.equal(want)));
    });

    describe('English put right before translation', () => {
        [
            ['Is it in the sky? Know, the garden is here.', 'Is it in the sky? No, the garden is here.'],
            ['Is he at the door? Know it says he is inside.', 'Is he at the door? No, it says he is inside.'],
            ['In Romans 5 this 8.', 'In Romans 5:8.'],
            ['Read Psalm 119 this 20, please.', 'Read Psalm 119:20, please.'],
            ['James 1 this 5 and 6', 'James 1:5 and 6'],
            ['There are 250,000 publishes there.', 'There are 250,000 publishers there.'],
        ].forEach(([heard, want]) => it(`"${heard}" → "${want}"`, () => {
            expect(repairEnglish(heard)).to.equal(want);
            expect(repairEnglish(want)).to.equal(want);
        }));
        ['As you. Know, the earth is round.', 'Is it as you? Know, the earth is round.', 'Why do you ask? Know that he cares.',
            'Is this hard? Know it well.', 'Who is ready? Know your neighbor.', 'They know, the day is near.',
            'In Romans 5 this 8-year-old found hope.', 'In Exodus 12 this 600 is a large number.', 'In Numbers 1 this 600,000 is a total.',
            'In chapter 5 this 8.', 'The company publishes books.', 'In 2020 publishes were few.',
        ].forEach(t => it(`leaves "${t}"`, () => expect(repairEnglish(t)).to.equal(t)));
    });

    describe('"salvation" is "salvare"', () => {
        [
            ['Salvation is near.', 'Mântuirea este aproape.', 'Salvarea este aproape.'],
            ['the hope of salvation', 'speranța mântuirii', 'speranța salvării'],
            ['He prays for their salvation.', 'Se roagă pentru mântuirea lor.', 'Se roagă pentru salvarea lor.'],
            ['a great salvation', 'o mântuire mare', 'o salvare mare'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(want)));
        [
            ['Salvation and redemption', 'Salvarea și mântuirea'],
            ['He spoke about deliverance.', 'A vorbit despre mântuire.'],
            ['Salvation comes from the Savior.', 'Salvarea vine de la Mântuitorul.'],
        ].forEach(([src, mt]) => it(`leaves "${mt}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(mt)));
    });
});
