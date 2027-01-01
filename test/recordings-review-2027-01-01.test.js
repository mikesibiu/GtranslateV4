'use strict';

const { expect } = require('chai');
const { normalizeSourceForMT, applyTermMappings, repairEnglish, verifyReligiousTerms } = require('../translation-post-processor');

describe('2027-01-01 review of official recordings', () => {
    describe('Romanian speech recognition repairs', () => {
        [
            ['sigur n o veți uita', 'sigur nu o veți uita'],
            ['N o să plouă mâine', 'Nu o să plouă mâine'],
            ['nu mai Iehova poate ajuta', 'numai Iehova poate ajuta'],
            ['Nu mai Dumnezeu știe ziua', 'Numai Dumnezeu știe ziua'],
            ['cursanții școlii calad au ajuns', 'cursanții școlii Galaad au ajuns'],
            ['profesorii Școlii gala au vorbit', 'profesorii Școlii Galaad au vorbit'],
        ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => {
            expect(normalizeSourceForMT(heard)).to.equal(want);
            expect(normalizeSourceForMT(want)).to.equal(want);
        }));
        ['n-o veți uita', 'o veți vedea mâine', 'litera n o să fie mare', 'creștinii n au plecat',
            'nu mai vreau pâine', 'Iehova nu mai așteaptă', 'nu mai este timp', 'numai Iehova poate ajuta',
            'elevii școlii Gala Galaction', 'sala școlii gala de caritate', 'o gală de premiere', 'elevii școlii au plecat',
        ].forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
    });

    describe('Romanian → English wording', () => {
        [
            ['Maria a învățat un secret', 'Maria taught a secret', 'Maria learned a secret'],
            ['băiatul a învățat o lecție importantă', 'the boy has taught an important lesson', 'the boy has learned an important lesson'],
            ['avem nevoie de devoțiune sfântă', 'we need holy devotion', 'we need godly devotion'],
            ['Devoțiunea sfântă ne ajută', 'Holy devotion helps us', 'Godly devotion helps us'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(applyTermMappings(mt, src)).to.equal(want)));
        [
            ['el ne-a învățat o lecție', 'he taught a lesson'],
            ['el ne a învățat o lecție', 'he taught a lesson'],
            ['profesorul a predat o lecție', 'the teacher taught a lesson'],
            ['elevul a învățat lecția pe care a predat-o Ana', 'the pupil learned the lesson; Ana taught the lesson'],
            ['Ana a învățat o lecție', 'Ana was taught a lesson'],
            ['un loc sfânt și multă devoțiune', 'a place of holy devotion'],
        ].forEach(([src, mt]) => it(`leaves "${mt}" for "${src}"`, () => expect(applyTermMappings(mt, src)).to.equal(mt)));
    });

    describe('English "loyal love" split by a comma', () => {
        [
            ["Jehovah's loyal, love never ends.", "Jehovah's loyal love never ends."],
            ['He is rich in loyal, love and patience.', 'He is rich in loyal love and patience.'],
            ['We can show loyal, love to others.', 'We can show loyal love to others.'],
        ].forEach(([heard, want]) => it(heard, () => expect(repairEnglish(heard)).to.equal(want)));
        ['Be loyal, love your neighbor.', 'They are loyal, loving friends.', 'Stay loyal, love the truth.', 'His loyal love never ends.']
            .forEach(t => it(`leaves "${t}"`, () => expect(repairEnglish(t)).to.equal(t)));
    });

    describe('English → Romanian terms', () => {
        [
            ['She works at Bethel.', 'Ea lucrează la Bethel.', 'Ea lucrează la Betel.'],
            ['the Bethel family', 'familia Bethelului', 'familia Betelului'],
            ['Bethel is large', 'Bethel-ul este mare', 'Betelul este mare'],
            ['Thanksgiving is part of prayer.', 'Ziua Recunoștinței face parte din rugăciune.', 'Aducerea de mulțumiri face parte din rugăciune.'],
            ['We pray with thanksgiving.', 'Ne rugăm prin Ziua Recunoștinței.', 'Ne rugăm prin aducerea de mulțumiri.'],
            ['the value of thanksgiving when we pray', 'valoarea Zilei Recunoștinței când ne rugăm', 'valoarea aducerii de mulțumiri când ne rugăm'],
        ].forEach(([src, mt, want]) => it(`"${mt}" → "${want}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(want)));
        [
            ['They go to Bethel Church.', 'Merg la Bethel Church.'],
            ['We visited the office.', 'Am vizitat Bethel.'],
            ['The family eats together on Thanksgiving and they pray.', 'Familia mănâncă împreună de Ziua Recunoștinței și se roagă.'],
            ['Thanksgiving Day is a day when many pray.', 'Ziua Recunoștinței este o zi în care mulți se roagă.'],
            ['Thanksgiving is in November.', 'Ziua Recunoștinței este în noiembrie.'],
        ].forEach(([src, mt]) => it(`leaves "${mt}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(mt)));
    });

    describe('Thanksgiving: in prayer or the holiday', () => {
        [
            ['We say prayers of thanksgiving.', 'Spunem rugăciuni de Ziua Recunoștinței.', 'Spunem rugăciuni de mulțumire.'],
            ['He prayed to God with thanksgiving.', 'S-a rugat lui Dumnezeu cu Ziua Recunoștinței.', 'S-a rugat lui Dumnezeu cu aducerea de mulțumiri.'],
            ['Thanksgiving, giving thanks to God, calms us.', 'Ziua Recunoștinței ne liniștește.', 'Aducerea de mulțumiri ne liniștește.'],
        ].forEach(([src, mt, want]) => it(`"${src}" → "${want}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(want)));
        [
            ["We don't observe Thanksgiving, but we pray every day.", 'Nu ținem Ziua Recunoștinței, dar ne rugăm în fiecare zi.'],
            ['They keep Thanksgiving and pray together.', 'Ei țin Ziua Recunoștinței și se roagă împreună.'],
            ['This Thanksgiving our family will pray.', 'De Ziua Recunoștinței familia noastră se va ruga.'],
            ['Last Thanksgiving we prayed for him.', 'De Ziua Recunoștinței trecută ne-am rugat pentru el.'],
            ['Every Thanksgiving the family prays.', 'De Ziua Recunoștinței familia se roagă.'],
            ['We prayed before Thanksgiving.', 'Ne-am rugat înainte de Ziua Recunoștinței.'],
            ['During Thanksgiving they pray.', 'În timpul Zilei Recunoștinței ei se roagă.'],
            ['Since Thanksgiving I have prayed more.', 'De la Ziua Recunoștinței m-am rugat mai mult.'],
            ['Some pray only at Christmas and Thanksgiving.', 'Unii se roagă doar de Crăciun și de Ziua Recunoștinței.'],
            ['This Thanksgiving, expressing our gratitude to God is easy.', 'De Ziua Recunoștinței este ușor să-i mulțumim lui Dumnezeu.'],
            ['We prayed with Thanksgiving guests.', 'Ne-am rugat cu oaspeții de Ziua Recunoștinței.'],
            ['Prayers of thanksgiving are not only for Thanksgiving.', 'Rugăciunile de mulțumire nu sunt doar de Ziua Recunoștinței.'],
        ].forEach(([src, mt]) => it(`leaves the holiday in "${src}"`, () => expect(verifyReligiousTerms(mt, src, 'ro')).to.equal(mt)));
    });

    describe('"școlii gala" needs a word for the school before it', () => {
        [
            ['absolvenții școlii gala sunt misionari', 'absolvenții școlii Galaad sunt misionari'],
            ['o nouă clasă și apoi altei clase a școlii gala', 'o nouă clasă și apoi altei clase a școlii Galaad'],
        ].forEach(([heard, want]) => it(`repairs "${heard}"`, () => expect(normalizeSourceForMT(heard)).to.equal(want)));
        ['în curtea școlii gala anuală începe la șase', 'elevii școlii gala premiilor', 'în sala școlii gala începe acum',
            'profesorii școlii gala anuală o pregătesc', 'absolvenții școlii Gala Galaction',
        ].forEach(t => it(`leaves "${t}" alone`, () => expect(normalizeSourceForMT(t)).to.equal(t)));
    });

    describe('"taught" in the passive stays', () => {
        ['she was never taught the lesson', 'she was not taught the lesson', "she wasn't taught the lesson", 'she was also just taught the lesson']
            .forEach(t => it(`leaves "${t}"`, () => expect(applyTermMappings(t, 'nu a învățat lecția')).to.equal(t)));
        it('still repairs the active voice after an adverb', () =>
            expect(applyTermMappings('she never taught the lesson', 'nu a învățat lecția')).to.equal('she never learned the lesson'));
    });
});
