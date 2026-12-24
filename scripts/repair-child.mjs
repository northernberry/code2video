import {readFileSync,writeFileSync} from 'node:fs';
import {doJob} from '../src/render-jobs.mjs';
try{const result=await doJob(JSON.parse(readFileSync(0,'utf8')));writeFileSync(process.argv[2],JSON.stringify(result),{flag:'wx'});}
catch(e){console.error(e.message);process.exitCode=3;}
