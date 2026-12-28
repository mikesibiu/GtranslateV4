const { expect } = require('chai');
const { verifyReligiousTerms } = require('../translation-post-processor');
const { repairFrench } = require('../french-romanian');
const { Audience } = require('../audience');

describe('French to Romanian', () => {
    describe('uses the words of the publications', () => {
        [
            ['les anciens', 'absolvenții', 'bătrânii'],
            ['le collège des anciens', 'colegiul de bătrâni', 'corpul de bătrâni'],
            ["les frères de l'assemblée", 'frații din adunare, adunarea, adunării', 'frații din congregație, congregația, congregației'],
            ["l'assemblée de circonscription", 'Adunarea electorală de circumscripție', 'Congresul de circumscripție'],
            ["l'assemblée régionale", 'la adunarea regională', 'la congresul regional'],
            ['le responsable de circonscription', 'Managerul de circumscripție electorală', 'Supraveghetorul de circumscripție'],
            ['les assistants ministériels', 'asistenții ministeriali', 'slujitorii auxiliari'],
            ['Les assistants et les anciens', 'Miniștrii și bătrânii', 'Slujitorii auxiliari și bătrânii'],
            ['chaque proclamateur', 'fiecare editor', 'fiecare vestitor'],
            ['le cantique 35', 'imnul 35', 'cântarea 35'],
            ['notre réunion', 'întâlnirea noastră', 'întrunirea noastră'],
            ['Révélation chapitre 21', 'Apocalipsa, capitolul 21', 'Revelația, capitolul 21'],
            ['Le Royaume de Dieu', 'Împărăția lui Dumnezeu', 'Regatul lui Dumnezeu'],
            ["l'esprit saint", 'Duhul Sfânt. Pentru Duhul Sfânt', 'Spiritul sfânt. Pentru spiritul sfânt'],
            ['le Collège central', 'Colegiul Central', 'Corpul de Guvernare'],
            ['Satan le Diable', 'Satana diavolul', 'Satan Diavolul'],
            ['Jésus Christ', 'Iisus Hristos', 'Isus Cristos'],
            ['Que ton Royaume vienne', 'Vie Împărăția ta.', 'Vie Regatul tău.'],
            ['le Royaume va apporter la paix', 'Împărăția va aduce pace', 'Regatul va aduce pace'],
            ['à la prochaine assemblée de circonscription', 'la adunarea electorală', 'la congresul de circumscripție'],
            ["les assistants", 'însoțitorii', 'slujitorii auxiliari'],
            ["L'ASSEMBLÉE", 'ADUNAREA', 'CONGREGAȚIA'],
        ].forEach(([source, from, to]) => it(`${from} → ${to}`, () => expect(verifyReligiousTerms(from, source, 'ro', 'fr')).to.equal(to)));
    });

    describe('leaves other words alone', () => {
        [
            ...['adunarea de circumscripție a fost minunată', 'adunarea noastră de circumscripție', 'următoarea adunare de circumscripție', 'adunarea de circumscripție trecută', 'adunarea locală']
                .map(text => ["l'assemblée de circonscription", text]),
            ["l'assemblée régionale", 'următoarea adunare regională'],
            ...['binecuvântările împărăției sale', 'Împărăția mesianică', 'Împărăția aceasta', 'Împărăția ta este veșnică', 'împărăția sa cerească', 'Împărăția lui Dumnezeu este reală']
                .map(text => ['le Royaume', text]),
            ['les anciens élèves de Galaad', 'absolvenții Școlii'],
            ['prendre rendez-vous avant la réunion', 'o întâlnire'],
            ['la réunion avec le directeur', 'întâlnirea cu directorul'],
            ['un assistant social', 'un asistent social'],
            ['les ministres et leurs assistants', 'miniștrii'],
            ["l'assemblée générale", 'adunarea generală'],
            ['le paradis sous les cieux', 'raiul'],
            ['rien de cela', 'absolvenții, adunarea, imnul 35, Apocalipsa'],
        ].forEach(([source, text]) => it(text, () => expect(verifyReligiousTerms(text, source, 'ro', 'fr')).to.equal(text)));
        it('any language but Romanian', () => expect(verifyReligiousTerms('adunarea', "l'assemblée", 'en', 'fr')).to.equal('adunarea'));
        it('English speech does not use the French rules', () => expect(verifyReligiousTerms('adunarea', "l'assemblée", 'ro', 'en')).to.equal('adunarea'));
    });

    describe('repairs what speech recognition mishears', () => {
        [
            ['géo va essuiera toute larme', 'Jéhovah essuiera toute larme'],
            ["avec l'aide de géant", "avec l'aide de Jéhovah"],
            ['rendre un culte à jeunes', 'rendre un culte à Jéhovah'],
            ['Dans hébreu chapitre 11', 'Dans Hébreux chapitre 11'],
            ['mets Jésus a dit', 'Mais Jésus a dit'],
            ['Mets Jésus-Christ a donné sa vie', 'Mais Jésus-Christ a donné sa vie'],
            ['Les 144000 régneront', 'Les 144 000 régneront'],
        ].forEach(([heard, said]) => it(heard, () => expect(repairFrench(heard)).to.equal(said)));
        ['un géant de deux mètres', 'David et le géant', 'la géographie va bien', 'il parle hébreu', "en l'an 2000", '1000 personnes', '1.144000', 'tu mets la table', 'Mets Jéhovah à la première place.']
            .forEach(text => it(`leaves "${text}"`, () => expect(repairFrench(text)).to.equal(text)));
    });

    describe('"vous" is a group', () => {
        const greets = (text) => new Audience().greetingFor(text, 'fr-FR', 'ro') !== null;
        ['Vous souvenez-vous de votre arrivée ?', 'Ouvrez vos Bibles.'].forEach(t => it(t, () => expect(greets(t)).to.equal(true)));
        ['Jéhovah, nous te remercions.', 'Merci pour ta Parole.', 'Nous te prions pour vous tous.', "Je t'aime, et vous ?", 'La foi grandit.', 'Chers frères et sœurs, ouvrez vos Bibles.']
            .forEach(t => it(`no greeting: ${t}`, () => expect(greets(t)).to.equal(false)));
    });
});
