// Explicit local opt-in. Only run already-reviewed, trusted native sources.
import {doJob} from '../src/render-jobs.mjs';
import {readJSON,digest} from '../src/contracts.mjs';
import {readFileSync,mkdtempSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
const dir=resolve(process.argv[2]);
const receipt=readJSON(join(dir,'draft.json'));
for(const [file,hash] of Object.entries(receipt.files)) {
  if (digest(readFileSync(join(dir,'project',file)))!==hash) throw Error('Source changed: '+file);
}
const {input}=readJSON(join(dir,'direction.json'));
if(digest(JSON.stringify(input))!==receipt.briefHash) throw Error('Brief changed');
const out=mkdtempSync(join(dir,'render-'));
const result=await doJob({kind:'final',out,project:join(dir,'project/project.json'),task:input,checks:[]});
const record={scope:'encoded draft metadata only',file:result.file,sha256:result.sha256,media:result.media};
writeFileSync(join(out,'media.json'),JSON.stringify(record,null,2),{flag:'wx'});
console.log(JSON.stringify({out,...record}));
if(result.media.verdict!=='pass') process.exitCode=1;
