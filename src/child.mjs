import {spawn} from 'node:child_process';
// Deadline includes spawn, bundle, browser and encoder. Each child owns its POSIX process group.
export async function boundedChild(exe,args,{input='',ms,env=process.env,cwd}={}){
  if(!Number.isFinite(ms)||ms<1)throw Error('BUDGET:child');
  return new Promise((ok,fail)=>{
    const child=spawn(exe,args,{cwd,env,detached:true,stdio:['pipe','pipe','pipe'],shell:false});let stderr='',stdout='',timeout=false,overflow=false;
    const kill=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL');}catch(e){if(e.code!=='ESRCH')throw e;}};
    const timer=setTimeout(()=>{timeout=true;kill();},ms);
    child.on('error',e=>{clearTimeout(timer);fail(e);});child.stdin.on('error',()=>{});
    child.stdout.on('data',x=>{if(stdout.length+x.length>256*1024){overflow=true;kill();}else stdout+=x;});
    child.stderr.on('data',x=>{stderr=(stderr+x.toString()).slice(-2000);});
    child.on('close',(code,signal)=>{clearTimeout(timer);if(timeout)fail(Error('BUDGET:child'));else if(overflow)fail(Error('Child output limit'));else if(code!==0)fail(Error('Job failed ('+(signal??code)+'): '+stderr.slice(-800)));else ok(stdout);});
    child.stdin.end(input);
  });
}
