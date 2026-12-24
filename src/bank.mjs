import {cpSync,readFileSync,writeFileSync,mkdirSync,mkdtempSync} from 'node:fs';
import {join,resolve} from 'node:path';import {fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
import {digest,readJSON,assertContract} from './contracts.mjs';import {descriptor} from './project.mjs';
export const corpusRoot=fileURLToPath(new URL('../corpus/',import.meta.url));
const save=(f,v)=>writeFileSync(f,JSON.stringify(v,null,2)+'\n',{flag:'wx'});
const groups={lower:'rve',skills:'rve',count:'rve',chart:'life',ring:'life',toggle:'life',quote:'rve',logo:'rve',counter:'life',stats:'life'};
const primary={lower:'name',skills:'react',count:'number',chart:'weekday',ring:'track',toggle:'knob',quote:'quote',logo:'company',counter:'label',stats:'revenue'};
const shift={lower:'{delay: 4}',skills:'{dx: -1000}',count:'{length: 59}',chart:'{startDelay: 3}',ring:'{dx: 400}',toggle:'{shift: -3}'};
const expected={lower:['T03_visible_interval:accent','T03_visible_interval:name'],skills:['S02_safe_area:marker','S02_safe_area:react'],count:['T01_clock_or_stage:composition'],chart:['T03_visible_interval:dot','T03_visible_interval:weekday','T03_visible_interval:weekend'],ring:['S02_safe_area:track'],toggle:['T03_visible_interval:dark','T03_visible_interval:knob']};
const extra={
 quote:['./upstream/templates/quote-card','default','quote','p','Design is not just what it looks like. Design is how it works.',11],
 logo:['./upstream/templates/logo-fade-reveal','default','company','h2','Company Name',16],
 counter:['./upstream/src/scenes/TextAnimations/TextCounter','TextCounter','label','div','ACTIVE USERS',41],
 stats:['./upstream/src/scenes/DataAnimations/DataStatsCards','DataStatsCards','revenue','div','TOTAL REVENUE',1]};
function newTask(name){const [path,exp,id,selector,text,start]=extra[name];
  const entry="import React from 'react';\nimport {Composition,Sequence,registerRoot} from 'remotion';\nimport "+(exp==='default'?'Artwork':'{'+exp+' as Artwork}')+" from '"+path+"';\nfunction Screen(){return <Sequence from={0} layout=\"none\"><Artwork/></Sequence>}\nregisterRoot(()=> <Composition id=\"ArtworkScene\" component={Screen} width={960} height={720} fps={30} durationInFrames={64}/>);\n";
  return {entry,d:{version:1,composition:'ArtworkScene',entry:'entry.tsx',bindings:{[id]:{selector,text}}},c:{version:'0.1-frame',master_clock:{fps:30,frames:64},stage:{width:960,height:720},objects:[id],constraints:[{type:'visible_interval',id,start,end:64,tolerance:0}],declared_overlaps:[]}};}
export function bankData(){const out=[];const lock=readJSON(join(corpusRoot,'freeze.json')),extension=readJSON(join(corpusRoot,'extension-lock.json'));
  for(const [path,sha] of Object.entries(lock.sha256))if(digest(readFileSync(join(corpusRoot,path)))!==sha)throw Error('Frozen input drift: '+path);
  for(const [path,hash] of Object.entries({...lock.upstream_blobs,...extension.blobs})){const b=readFileSync(join(corpusRoot,path));if(createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')!==hash)throw Error('Upstream drift: '+path);}
  for(const [name,g] of Object.entries(groups)){
    const root=join(corpusRoot,g),{entry,d,c}=extra[name]?newTask(name):{entry:readFileSync(join(root,'entry.tsx'),'utf8'),d:readJSON(join(root,name+'.json')),c:readJSON(join(corpusRoot,'contracts',name+'.json'))};
    const id=primary[name];c.objects.push('signature');c.constraints.push({type:'visible_interval',id:'signature',start:0,end:c.master_clock.frames,tolerance:0},{type:'safe_area',id:'signature',margin:2});
    // Every scene has a distinct upstream artwork/brief. A common authorship rule is a corner signature.
    const match=entry.match(new RegExp('id="'+d.composition+'" component=\\{([A-Za-z_$][\\w$]*)\\}'));if(!match)throw Error('Host composition shape changed');
    const statement="const propsForArt = "+('{}')+";";
    const helper="\nfunction SignedArtwork(input){"+statement+"return <><"+match[1]+" {...input} {...propsForArt}/><div data-c2v-id=\"signature\" style={{position:'absolute',left:8,top:8,width:10,height:10,background:'#dcb864'}}/></>}\n";
    const clean=entry.replace(match[0],'id="'+d.composition+'" component={SignedArtwork}')+helper;
    // Count uses calculateMetadata before the component is rendered: mutate its author default, not child props.
    const broken=name==='count'?clean.replace('length:58','length:59'):extra[name]?clean.replace('from={0}','from={4}'):clean.replace(statement,'const propsForArt = '+shift[name]+';');
    const outside=clean.replace("left:8,top:8,width:10","left:-8,top:8,width:10");if(clean===broken||clean===outside)throw Error('Injection had no effect');
    descriptor(d);assertContract(c);const contract_sha256=digest(JSON.stringify(c,null,2)+'\n');
    const task_sha256=digest(JSON.stringify({name,contract_sha256,descriptor:d,sourceRevision:lock.revisions[g],extension:extension.revisions[g]}));
    for(const [kind,source,labels] of [['clean',clean,[]],['primary',broken,extra[name]?['T03_visible_interval:'+id]:expected[name]],['signature',outside,['S02_safe_area:signature']]]){
      const input_sha256=digest(JSON.stringify({task:task_sha256,source:digest(source)}));out.push({task:name,id:name+'-'+kind,kind:kind==='clean'?'clean':'defect',labels,task_sha256,input_sha256,source,group:g,contract:c,descriptor:d,contract_sha256});
    }
  }return out;}
// Author inputs, detector and evaluation labels stay separate. No answer/variant metadata passed to the project.
export function materializeBank(base){mkdirSync(base,{recursive:true});const out=mkdtempSync(join(resolve(base),'bank-')),rows=bankData(),cases=[];
  for(const r of rows){const dir=join(out,r.id),project=join(dir,'project');mkdirSync(project,{recursive:true});cpSync(join(corpusRoot,r.group,'upstream'),join(project,'upstream'),{recursive:true});
    if(r.group==='rve')cpSync(join(corpusRoot,'rve/public'),join(project,'public'),{recursive:true});
    writeFileSync(join(project,'entry.tsx'),r.source,{flag:'wx'});save(join(project,'project.json'),r.descriptor);save(join(dir,'contract.json'),r.contract);
    save(join(dir,'task.json'),{task_id:r.task,project:'project/project.json',contract:'contract.json',contract_sha256:r.contract_sha256,editable:['entry.tsx'],delivery:{...r.contract.stage,fps:r.contract.master_clock.fps,
      frame_count:r.contract.master_clock.frames,duration_s:Array(2).fill(r.contract.master_clock.frames/r.contract.master_clock.fps),audio_required:false,video_format:'MP4'}});
    cases.push(Object.fromEntries(['task','id','kind','labels','task_sha256','input_sha256'].map(k=>[k,r[k]])));
  }save(join(out,'cases.json'),cases);return {out,cases};}
