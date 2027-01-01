'use strict';

const { expect } = require('chai');
const { normalizeSourceForMT, applyTermMappings, repairEnglish, verifyReligiousTerms } = require('../translation-post-processor');

describe('2027-01-02 review of official recordings', () => {
    describe('"la Battle" is "la Betel"', () => {
        [
            ['lucrez la Battle de trei ani', 'lucrez la Betel de trei ani'],
            ['La Battle mâncăm împreună', 'La Betel mâncăm împreună'],
            ['am ajuns la Battle', 'am ajuns la Betel'],
        ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want)));
        ['locuiesc la Battle Creek', 'am fost la Battle în Anglia', 'lucrez la Betel', 'la bătălie au mers toți']
            .forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
    });

    describe('Romanian → English wording', () => {
        [
            ['ea face mărturia cu căruciorul', 'she enjoys the testimony With the stroller', 'she enjoys cart witnessing'],
            ['Mărturia publică cu căruciorul e simplă', 'The testimony with the cart is simple', 'Cart witnessing is simple'],
            ['a muncit aici ca celibatar', 'he worked here as a celibate', 'he worked here as a single person'],
            ['ca celibatar în Roma', 'As a celibate in Rome', 'As a single person in Rome'],
            ['legenda imaginii spune', 'the Picture Legend says', 'the Picture Caption says'],
            ['citim legenda fotografiei', "we read the photo's legend", "we read the photo's caption"],
            ['legenda imaginii este scurtă', 'the legend of the picture is short', 'the caption of the picture is short'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(applyTermMappings(mt, src)).to.equal(want)));
        [
            ['mama a venit cu căruciorul', 'the mother came with the stroller'],
            ['a dat mărturie unei mame cu un cărucior', 'she witnessed to a mother with a stroller'],
            ['preotul trăia ca celibatar', 'the priest lived as a celibate'],
            ['un om celibatar', 'a celibate man'],
            ['o legendă veche despre o imagine', 'an old legend about a picture'],
            ['legenda orașului', 'the legend of the city'],
        ].forEach(([src, mt]) => it(`leaves "${mt}" for "${src}"`, () => expect(applyTermMappings(mt, src)).to.equal(mt)));
    });

    describe('English put right before translation', () => {
        [
            ['C glossary, faith.', 'See glossary, faith.'],
            ['That is faith. C, glossary.', 'That is faith. See glossary.'],
            ['Mark 2:5 reads.', 'Mark 2:5 says.'],
            ['Mark 2:5 and 6 reads', 'Mark 2:5 and 6 says'],
            ['Psalm 20.3 through 5 reads.', 'Psalm 20.3 through 5 says.'],
            ['Now 1 John 2:3 reads as follows', 'Now 1 John 2:3 says as follows'],
        ].forEach(([heard, want]) => it(`"${heard}" → "${want}"`, () => {
            expect(repairEnglish(heard)).to.equal(want);
            expect(repairEnglish(want)).to.equal(want);
        }));
        ['See glossary, faith.', 'The vitamin C glossary is long.', 'Whoever opens Mark 2:5 reads about faith.',
            'Anyone who opens Mark 2:5 reads.', 'She reads Mark 2:5.', 'Our brother reads.', 'He opens Mark 2:5 and reads.',
        ].forEach(t => it(`leaves "${t}"`, () => expect(repairEnglish(t)).to.equal(t)));
    });

    describe('English → Romanian terms', () => {
        [
            ['We need counsel and reminders.', 'Avem nevoie de sfaturi și amintiri.', 'Avem nevoie de sfaturi și îndemnuri.'],
            ["Jehovah's loving reminders help us.", 'Amintirile iubitoare ale lui Iehova ne ajută.', 'Îndemnurile iubitoare ale lui Iehova ne ajută.'],
            ['You return to your respective branches.', 'Vă întoarceți la ramurile voastre respective.', 'Vă întoarceți la filialele voastre respective.'],
            ['She is serving at the branch.', 'Ea slujește la ramură.', 'Ea slujește la filială.'],
            ['the work of the branch office', 'lucrarea ramurii', 'lucrarea filialei'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(want)));
        [
            ['These photos are reminders of our trip.', 'Aceste fotografii sunt amintiri din călătoria noastră.'],
            ['We have happy memories.', 'Avem amintiri fericite.'],
            ['She shared encouragement and reminders and old memories.', 'Ea a împărtășit încurajări și amintiri.'],
            ['The bird sat on a branch.', 'Pasărea stătea pe o ramură.'],
            ['The branches of the vine bear fruit.', 'Ramurile viței fac rod.'],
            ['He served in a branch of the army.', 'A slujit într-o ramură a armatei.'],
        ].forEach(([src, mt]) => it(`leaves "${mt}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(mt)));
    });
});
