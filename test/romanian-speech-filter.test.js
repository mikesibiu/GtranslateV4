'use strict';
const { expect } = require('chai');
const { filterRomanian, EchoDetector } = require('../romanian-speech-filter');

describe('Romanian speech filter', () => {
    [ // invented text and English echo
        "Let's check if $n=1$ works. * $n=1$: $a_1=1$.",
        'Step 1: Identify the Target:** The user wants to know the "best" way to get there.',
        'If $n=1$, $n^2=1$, $n^3=1$, $n^4=1',
        'python import sys def solve(): input = sys.stdin.read().split() if not input:',
        'span className="text-sm font-medium text-gray-700',
        'spk:0 spk:0 spk:0',
        'Who taught Daniel these laws and who helped him make the decision?',
        'which is a very difficult age.',
        'They can change, they can be adjusted.',
        'And his',
    ].forEach(t => it(`leaves out "${t.slice(0, 50)}"`, () => expect(filterRomanian(t).text).to.equal('')));

    [
        ['Evităm unele decizii care ne afectează relația cu Iehova. We avoid making decisions that will affect us.', 'Evităm unele decizii care ne afectează relația cu Iehova.'],
        ["Vom citi istoria poporului lui Dumnezeu. Okay, we're going to", 'Vom citi istoria poporului lui Dumnezeu.'],
        ['did not allow people ca să îl îndepărteze de Iehova.', 'ca să îl îndepărteze de Iehova.'],
        ['lang:Romanian și de prietenie cu el', 'și de prietenie cu el'],
        ['Dar când That is what we want to know now. vom ajunge acolo', 'Dar când vom ajunge acolo'],
    ].forEach(([t, want]) => it(`keeps "${want.slice(0, 40)}"`, () => expect(filterRomanian(t).text).to.equal(want)));

    [
        'Amin.', 'Iehova', 'Da, așa e.', 'Fratele Daniel', 'Psalmul 90 cu 10', 'care are o casa mare in oras',
        'Am văzut pe JW Broadcasting un film despre Caleb și Sophia.', 'Aplicația JW Library ne ajută mult.',
        'Bill și George au venit din New York.', '',
    ].forEach(t => it(`does not change "${t}"`, () => expect(filterRomanian(t)).to.deep.equal({ text: t, removed: [] })));
});

describe('Echo detector', () => {
    let now, d;
    beforeEach(() => { now = 1e6; d = new EchoDetector({ now: () => now }); });
    const line = 'Who taught Daniel these laws and who helped him?';

    it('needs one long match', () => {
        d.shown(line);
        expect(d.isEcho('who taught Daniel these laws and')).to.equal(true);
    });
    it('knows an echo that runs from one line into the next', () => {
        d.shown('They refused the food.'); d.shown('Why?'); d.shown('Because they were loyal.');
        expect(d.matches('the food why because they were')).to.equal(true);
    });
    it('does not take a similar translation for an echo', () => {
        d.shown('When they were taken captive they were exposed to temptations at home.');
        expect(d.isEcho('When they were taken prisoner they were exposed to things at their home.')).to.equal(false);
    });
    it('or two short ones within a minute', () => {
        d.shown(line);
        expect(d.isEcho('who taught Daniel these laws')).to.equal(false);
        now += 10000;
        expect(d.isEcho('laws and who helped him.')).to.equal(true);
    });
    it('forgets a single match', () => {
        d.shown(line);
        expect(d.isEcho('and who helped him')).to.equal(false);
        now += 70000;
        expect(d.isEcho('and who helped him')).to.equal(false);
    });
    it('ignores invented text, short pieces and lines spoken long ago', () => {
        d.shown(line);
        for (let i = 0; i < 4; i++) {
            expect(d.isEcho('The user wants to know the main character')).to.equal(false);
            expect(d.isEcho('these laws and')).to.equal(false);
        }
        now += 130000;
        expect(d.isEcho(line)).to.equal(false);
        expect(d.isEcho(line)).to.equal(false);
    });
});
