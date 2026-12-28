/**
 * French → Romanian. Google does not know the words the publications use ("anciens" → "absolvenții", graduates).
 * Measured 2026-12-28 on 849 published passages: 107 of the 110 lines these rules changed came closer to the
 * published Romanian. Phrase hints for speech recognition were tried and did not help it to hear "Jéhovah".
 */
const { NO_PREDICATE, compileTerms } = require('./term-replacement');

const CONGREGATIE = { are: 'congregație', area: 'congregația', 'ării': 'congregației', 'ări': 'congregații', 'ările': 'congregațiile', 'ărilor': 'congregațiilor' };
const CONVENTION = /\bassemblées? (?:de circonscription|régionales?|annuelles?|internationales?|spéciales?)|\b(?:suivre|pendant) (?:les|l['’]) ?assemblées?|\baux assemblées\b|\bassemblée de l['’](?:été|année|automne|hiver)|\bsalles? d['’]assemblées?/i;
// "Congres" is masculine: not between words that agree with "adunarea".
const NOT_AFTER_FEMININE = '(?<!(?<!\\p{L})(?:noastră|voastră|această|acestă|acestei|acea|aceea|aceeași|prima|ultima|viitoarea|următoarea|noua|o|unei)\\s)';
const NOT_BEFORE_FEMININE = '(?!\\s+(?:noastră|noastre|voastră|voastre|viitoare|următoare|trecută|aceasta|acesta|specială|anuală|plăcută)(?!\\p{L}))';
const FRENCH_TERMS = compileTerms([
    [/\bchrist?\b/i, 'hristos|christos', () => 'Cristos'],
    [/\bjésus\b/i, 'iisus', () => 'Isus'],
    [/\bsatan\b/i, '(?:lui )?satanei', () => 'lui Satan'],
    [/\bsatan\b/i, 'satana|satană', () => 'Satan'],
    [/\b(?:révélation|apocalypse)\b/i, 'apocalips(a|ei)', (m, e) => (e === 'a' ? 'Revelația' : 'Revelației')],
    // "Regatul" is masculine: only where nothing after it can have to agree with "împărăția".
    [/\broyaume\b/i, `împărăți(a|ei)(?=\\s*(?:[.,;:!?”"»)]|$)|\\s+(?:lui|cerurilor|va|vor|a|are|și|care|în|din|pe|la|nu|ne|îi|își|să|pentru|cu|când|că)(?!\\p{L}))(?!(?:\\s+(?:lui \\p{L}+|cerurilor))?${NO_PREDICATE.slice(3)}`, (m, e) => (e === 'a' ? 'Regatul' : 'Regatului')],
    [/\broyaume\b/i, 'împărăția (ta|sa)(?=\\s*(?:[.,;:!?”"»)]|$))', (m, p) => `Regatul ${p === 'ta' ? 'tău' : 'său'}`],
    [/\bcie(?:l|ux)\b/i, 'rai(ul|ului)?', (m, e = '') => `cer${e}`, /\bparadis\b/i],
    [/\bréunions?\b/i, 'întâlnir(e|ea|ii|i|ile|ilor)(?!(?:\\s+(?:lui|dintre)\\s+\\p{L}+)?\\s+(?:cu|dintre)(?!\\p{L}))', (m, e) => `întrunir${e}`, /\brendez-vous\b/i],
    [/\besprit saint\b/i, 'duh(ul|ului)? sfânt', (m, e = '') => `spirit${e} sfânt`],
    [/\besprit\b/i, 'duhul(ui)?(?= (?:său|lui|sfânt))|roada duhului', (m) => m.replace(/duh/i, 'spirit')],
    [/\bcantiques?\b/i, '(?:imnul|cântecul)(?= (?:numărul |nr\\. ?)?\\d+(?!\\d|\\s+(?:este|e|era|va fi|a fost)(?!\\p{L})))', () => 'cântarea'],
    [/\bproclamat(?:eurs?|rices?)\b/i, '(?:editor|proclamator)(ul|ului|i|ii|ilor)?', (m, e = '') => `vestitor${e}`],
    [/\banciens?\b/i, 'colegiul(ui)? (?:absolvenților|bătrânilor|de bătrâni|de absolvenți|anciens)', (m, e = '') => `corpul${e} de bătrâni`],
    [/\banciens?\b/i, 'absolven(t|tul|tului|ți|ții|ților)', (m, e) => `bătrân${{ t: '', tul: 'ul', tului: 'ului', 'ți': 'i', 'ții': 'ii', 'ților': 'ilor' }[e]}`, /\banciens? (?:élèves?|étudiant|diplômé|stagiaire)/i],
    [/\bcollège central\b/i, 'colegiul(ui)? central', (m, e = '') => `Corpul${e} de Guvernare`],
    [/\bassistants? ministériels?\b/i, 'asisten(t|tul|tului|ți|ții|ților) ministeriali?', (m, e) => aux(e)],
    [/\bassistants?\b/i, 'asisten(t|tul|tului|ți|ții|ților)(?! (?:medical|social|ministerial|person|judiciar)\\p{L}*)', (m, e) => aux(e), /\bassistants? (?:sociaux|social|médica|personnel|vocal|numérique|dentaire)|\bassistante/i],
    [/\bassistants\b/i, '(?:miniștr|însoțitor)(i|ii|ilor)', (m, e) => ({ i: 'slujitori auxiliari', ii: 'slujitorii auxiliari', ilor: 'slujitorilor auxiliari' }[e]), /\bministres?\b|\baccompagn|\bassistants? (?:sociaux|social|médica|personnel)/i],
    [/\ble diable\b/i, 'diavol(ul|ului)', (m, e) => `Diavol${e}`],
    [/\bresponsables? de (?:la )?circonscription\b/i, '(?:administrator|lider|conducător|manager|responsabil|șef|supraveghetor)(ul|ului|i|ii|ilor)? (?:de circumscripți[ei]|(?:al |ai |a )?(?:circumscripției|circuitului|districtului)|de circuit|pentru circuit|pentru circumscripție)(?: electoral[ăe])?', (m, e = '') => `supraveghetor${e} de circumscripție`],
    [/\bassemblées? de circonscription\b/i, '(noastră|voastră|această|prima|ultima|viitoarea|o) adun(area|are)(?: electorală)?(?: de circumscripție(?: electorală)?)?', (m, w, e) => `${w} adun${e} de circumscripție`],
    [/\bassemblées? de circonscription\b/i, `${NOT_AFTER_FEMININE}adun(area|ării|ările|ări|are|ărilor)(?: electoral[ăe](?: (?:de|a) circumscripți(?:e|ei|i))?| (?:de|a) circumscripți(?:e|ei|i)(?: electoral[ăe])?)(?!\\s+(?:electoral|(?:de|a) circumscripți))${NOT_BEFORE_FEMININE}${NO_PREDICATE}`, (m, e) => `${congres(e)} de circumscripție`],
    [/\bassemblées? régionales?\b/i, `${NOT_AFTER_FEMININE}(?:adun|întrun)(area|ării|ările|ări|are|ărilor) regional[ăe]${NOT_BEFORE_FEMININE}${NO_PREDICATE}`, (m, e) => `${congres(e)} regional${/^(ările|ări|ărilor)$/.test(e) ? 'e' : ''}`],
    [/\bcirconscriptions?\b/i, '(circumscripți\\p{L}+) electoral[ăe]', (m, n) => n],
    [/\bsalles? d['’]assemblées?\b/i, 's(ala|ală|ălile|ăli) de adunări', (m, e) => `s${e} de congrese`],
    [/\bassemblées?\b/i, 'adun(area|are|ării|ările|ărilor|ări)(?! (?:regional|electoral|de circumscripți|anual|general|național))', (m, e) => CONGREGATIE[e], CONVENTION],
    [/\bpionniers?\b/i, 'pionier(ul|ului|i|ii|ilor)? permanen(?:t|ți)', (m, e = '') => `pionier${e} regular${/^i/.test(e) ? 'i' : ''}`],
    [/\bcours bibliques?\b/i, 'curs(ul|ului|uri|urile|urilor)? biblic(e)?', (m, e = '', p = '') => `studi${{ '': 'u', ul: 'ul', ului: 'ului', uri: 'i', urile: 'ile', urilor: 'ilor' }[e]} biblic${p}`],
    [/\besclave fidèle\b/i, '(sclav(?:ul|ului)? (?:fidel|credincios) și) (?:înțelept|avizat|chibzuit|judicios|discret)', (m, a) => `${a} prevăzător`],
    [/\bde (?:porte en porte|maison en maison)\b/i, 'din (?:ușă în ușă|poartă în poartă)', () => 'din casă în casă'],
    [/\bexcommuni/i, 'excomunic(at|ată|ați|ate|area|ării|are)', (m, e) => ({ at: 'exclus', 'ată': 'exclusă', 'ați': 'excluși', ate: 'excluse', area: 'excluderea', 'ării': 'excluderii', are: 'excludere' })[e]],
]);
function aux(e) { return { t: 'slujitor auxiliar', tul: 'slujitorul auxiliar', tului: 'slujitorului auxiliar', 'ți': 'slujitori auxiliari', 'ții': 'slujitorii auxiliari', 'ților': 'slujitorilor auxiliari' }[e]; }
function congres(e) { return { area: 'congresul', are: 'congres', 'ării': 'congresului', 'ările': 'congresele', 'ări': 'congrese', 'ărilor': 'congreselor' }[e]; }

// Words Google Speech mishears in French, repaired before translation (anchored on their neighbours).
const FR_REPAIRS = [
    [/\bg[ée]o va(?= )/gi, 'Jéhovah'],
    [/\b(l['’]aide|la main|la volonté|le nom) de géants?\b/gi, '$1 de Jéhovah'],
    [/\brendre un culte à jeunes\b/gi, 'rendre un culte à Jéhovah'],
    [/\bhébreux? (?=chapitre|\d)/gi, 'Hébreux '],
    [/\brévélation (?=chapitre|\d)/g, 'Révélation '],
    [/(^|[.!?] )mets (?=(?:J[ée]sus|J[ée]hovah)(?:[- ]Christ)? (?:a|est|nous|ne|va|avait|était|dit|leur|lui|veut|peut|sera|aime)(?!\p{L}))/giu, '$1Mais '],
    [/\bavec Chris (?=dans les (?:cieux|yeux)|au ciel)/g, 'avec Christ '],
    [/(?<![\d.,])(\d{2,3})000(?![.,]?\d)/g, '$1 000'], // as French writes it: Google then gives 144.000
];
const repairFrench = (s) => FR_REPAIRS.reduce((t, [re, to]) => t.replace(re, to), s);
module.exports = { FRENCH_TERMS, repairFrench };
