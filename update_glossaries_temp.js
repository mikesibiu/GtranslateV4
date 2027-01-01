const { TranslationServiceClient } = require('@google-cloud/translate').v3;
const credentials = JSON.parse(require('fs').readFileSync('/Users/mfarace/ClaudeProjects/GtranslateV4/google-credentials.json'));
const client = new TranslationServiceClient({ credentials });
const projectId = credentials.project_id;
const location = 'us-central1';
const parent = `projects/${projectId}/locations/${location}`;

async function deleteGlossary(id) {
    const name = `${parent}/glossaries/${id}`;
    try {
        const [op] = await client.deleteGlossary({ name });
        await op.promise();
        console.log(`Deleted: ${id}`);
    } catch (e) {
        if (e.code === 5) console.log(`Not found (ok): ${id}`);
        else throw e;
    }
}

async function createGlossary(id, srcLang, tgtLang) {
    const name = `${parent}/glossaries/${id}`;
    const glossary = {
        name,
        languagePair: { sourceLanguageCode: srcLang, targetLanguageCode: tgtLang },
        inputConfig: { gcsSource: { inputUri: `gs://mlf-gtranslate-glossaries/${id}.csv` } }
    };
    const [op] = await client.createGlossary({ parent, glossary });
    const [result] = await op.promise();
    console.log(`Created: ${id} — ${result.entryCount} entries`);
}

(async () => {
    await deleteGlossary('ro-en-religious-terms');
    await deleteGlossary('en-ro-religious-terms');
    await createGlossary('ro-en-religious-terms', 'ro', 'en');
    await createGlossary('en-ro-religious-terms', 'en', 'ro');
    console.log('Done');
})().catch(e => { console.error(e.message); process.exit(1); });
