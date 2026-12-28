const { expect } = require('chai');
const { Audience, withoutGreeting } = require('../audience');

describe('who is being addressed', () => {
    let now, audience;
    const greets = (text, from = 'en-US', to = 'ro') => audience.greetingFor(text, from, to) !== null;
    beforeEach(() => { now = 0; audience = new Audience(() => now); });

    it('puts a greeting before English speech that becomes Romanian, and nothing else', () => {
        expect(greets('Do you remember when you arrived?')).to.equal(true);
        expect(greets('Vă amintiți?', 'ro-RO', 'en')).to.equal(false);
        expect(greets('Do you remember?', 'en-US', 'fr')).to.equal(false);
        expect(greets('Brothers and sisters, welcome.')).to.equal(false);
    });

    for (const start of [
        'Jehovah, our loving heavenly Father, we thank you for this day.', 'Our Father in heaven, we come before you.',
        'Thank you, Jehovah, for your holy spirit.', 'We thank you for your Word, the Bible.',
        'Heavenly Father, thank you for today.', 'Jehovah, thank you for this day.', 'Dear Jehovah God, we humbly ask you to listen.',
        'on this day we thank you very much Jehovah that we can be here', 'we ask through your beloved son Jesus',
        'Jehovah God, we would like to thank you for this day.', 'Heavenly Father, we are so grateful to you for this day.', 'Jehovah, we come to you today.', 'Let your name be sanctified.',
    ]) {
        it(`does not in a prayer: ${start}`, () => {
            expect(greets(start)).to.equal(false);
            now += 20000;
            expect(greets('You have given us so many good things.')).to.equal(false);
            expect(greets('Please help us to apply this.')).to.equal(false);
            now += 40000;
            expect(greets('We ask this in the name of your Son. Amen.')).to.equal(false);
            now += 3000;
            expect(greets('Please be seated.')).to.equal(true);
        });
    }

    it('ends a prayer whose amen was not heard', () => {
        greets('Jehovah God, we thank you.');
        now += 46000;
        expect(greets('You may be seated.')).to.equal(true);
    });

    for (const text of [
        'Jehovah loves you and he will help you.', 'Do you pray to your Father every day?', 'We thank you for your comment.',
        'We ask you to turn to page five.', 'Jehovah, our Father, cares for you.', 'How has Jehovah helped you?',
        'If we love Jehovah, we want to obey him.', 'When we serve Jehovah, we are happy.', 'Jehovah, we know, is love.', 'Do not let your will weaken.',
        'I ask you: what does your name stand for?', 'We thank you for cleaning your Kingdom Hall.', 'We love you, Father\'s Day or not.', 'Friends can influence you.',
    ]) it(`is not a prayer: ${text}`, () => expect(greets(text)).to.equal(true));

    it('is over after amen, also in a text that keeps growing', () => {
        greets('Jehovah God, we thank you.');
        const end = 'Hear us in the name of your Son. Amen.';
        for (const more of ['', ' Please be seated.', ' Please be seated. Open your Bibles.']) expect(greets(end + more), 'one text, one way').to.equal(false);
        expect(greets('Our first speaker will help you.')).to.equal(true);
    });

    it('is not kept going by a talk about Jehovah', () => {
        greets('Jehovah God, we thank you.');
        now += 30000; greets('Jehovah will help us and you.');
        now += 20000;
        expect(greets('Do you love Jehovah?')).to.equal(true);
    });

    it('takes the greeting off, in the forms Google uses', () => {
        const greeting = audience.greetingFor('Hello', 'en-US', 'ro');
        const off = (translated, source = 'You arrived') => withoutGreeting(translated, greeting, source);
        expect(off('Dragi frați și surori,\nAți ajuns')).to.equal('Ați ajuns');
        expect(off('Dragi frați și surori, ați ajuns')).to.equal('Ați ajuns');
        expect(off('Iubiți frați și surori,\n\n și voi', 'and you')).to.equal('și voi');
        expect(off('Dragi frați și surori,\nBună seara, frați și surori')).to.equal('Bună seara, frați și surori');
        expect(off('Ați ajuns')).to.equal(null);
        expect(off('Dragi frați și surori,')).to.equal(null);
    });
});
