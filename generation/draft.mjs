import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,realpathSync} from 'node:fs';
import {resolve,dirname,join} from 'node:path';
import {readJSON,digest,safeAssetPath} from '../src/contracts.mjs';
import {admitAuthor} from '../src/author.mjs';
import {directorRequest,writerRequest,checkPlan,packageScene,sceneFiles} from './plan.mjs';

function ungraded(brief,response,base,root) {
  const assets=new Map();
  for(const a of brief.assets??[]) {
    if (!safeAssetPath(a.path) || !a.path.startsWith('public/') || assets.has(a.path)) throw Error('Invalid asset');
    const path=resolve(root,a.path);
    if (realpathSync(path)!==path) throw Error('Unexpected asset link');
    const data=readFileSync(path);
    if (digest(data)!==a.sha256) throw Error('Asset changed');
    assets.set(a.path,data);
  }
  mkdirSync(base,{recursive:true});
  const out=mkdtempSync(join(base,'ungraded-'));
  const project=join(out,'project');mkdirSync(project);
  for(const [p,data] of [...Object.entries(response.files),...assets]) {
    mkdirSync(dirname(join(project,p)),{recursive:true});
    writeFileSync(join(project,p),data,{flag:'wx'});
  }
  writeFileSync(join(project,'project.json'),JSON.stringify(response.project),{flag:'wx'});
  return out;
}

// All paths supplied by the operator. Accept a saved director response; never
// launch an inference provider or execute arbitrary generated JSX in this CLI.
const [op,path,planPath,scenePath,base] = process.argv.slice(2);
const brief = readJSON(path);
const plan = planPath && readJSON(planPath);
const print = v=>console.log(JSON.stringify(v,null,2));
if (op==='request') print(directorRequest(brief));
else if (op==='writer') print(writerRequest(brief,plan));
else if (op==='plan') {
  checkPlan(brief,plan);
  print({status:'structural-only',beats:plan.beats.length,issuedRules:brief.requirements?.length??0});
} else if (op==='build') {
  const scene=readFileSync(scenePath,'utf8');
  const root=realpathSync(dirname(resolve(path)));
  const graded=Boolean(brief.requirements?.length);
  const response=graded?packageScene(brief,plan,scene):sceneFiles(brief,plan,scene);
  const out=graded?admitAuthor(brief,response,resolve(base),root):ungraded(brief,response,resolve(base),root);
  const save=(name,value)=>writeFileSync(join(out,name),JSON.stringify(value,null,2),{flag:'wx'});
  save('direction.json', {input:directorRequest(brief).input,plan});
  save('draft.json',{scope:'first draft, not a verification verdict',briefHash:plan.briefHash,
    planHash:digest(JSON.stringify(plan)),files:Object.fromEntries(Object.entries(response.files).map(([p,s])=>[p,digest(s)]))});
  print({status:graded?'admitted-only':'ungraded',out});
} else throw Error('Usage: draft.mjs request BRIEF | plan BRIEF PLAN | writer BRIEF PLAN | build BRIEF PLAN SCENE OUTPUT');
