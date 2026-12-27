'use strict';
const { expect } = require('chai');
const { useGrammaticalForms: fix } = require('../glossary-grammar');

describe('glossary words take the grammatical form of the plain translation', () => {
    [
        ['But sometimes, instead of acting wise,', 'But sometimes, instead of acting wisely,', 'But sometimes, instead of acting wisely,'],
        ['He was a wise man and acted wise.', 'He was a wise man and acted wisely.', 'He was a wise man and acted wisely.'],
        ['and the wise decisions were made.', 'and the wisest decisions were made.', 'and the wisest decisions were made.'],
        ['in the context of a families.', 'in the context of a family.', 'in the context of a family.'],
        ['We will make an efforts to show them love.', 'we will make an effort to show them love.', 'We will make an effort to show them love.'],
    ].forEach(([g, p, want]) => it(want, () => expect(fix(g, p)).to.equal(want)));

    it('never replaces the term the glossary chose', () => {
        expect(fix('We go in the ministry each week.', 'We go in the service every week.')).to.equal('We go in the ministry each week.');
        expect(fix('The Kingdom Hall is full.', 'The kingdom hall is full.')).to.equal('The Kingdom Hall is full.');
        expect(fix('a man of wisdom', 'a man of wit')).to.equal('a man of wisdom');
    });
    [
        ['Ask the elders for help.', 'Ask the elderly for help.'],
        ['They work hard.', 'They work hardly.'],
        ['Each publisher helps.', 'Each publish helps.'],
        ['He made heavens and earth.', 'He made heaven and earthly.'],
        ["We are Jehovah's Witnesses today.", "We are Jehovah's Witness today."],
    ].forEach(([g, p]) => it(`leaves "${g}"`, () => expect(fix(g, p)).to.equal(g)));
    it('keeps capitals, punctuation and spacing', () => {
        expect(fix('"Efforts",  he said.', '"Effort", he said.')).to.equal('"Effort",  he said.');
    });
    it('still lines up when words were added or removed', () => {
        expect(fix('Jehovah our God asks us to act wise today.', 'God asks us to act very wisely today.')).to.equal('Jehovah our God asks us to act wise today.');
        expect(fix('Jehovah our God asks us to act wise today.', 'God asks us to act wisely today.')).to.equal('Jehovah our God asks us to act wisely today.');
    });
    it('handles missing text', () => {
        expect(fix('', 'x')).to.equal('');
        expect(fix('same', undefined)).to.equal('same');
    });
});
